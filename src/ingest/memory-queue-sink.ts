import crypto from 'node:crypto'
import type { Logger } from 'pino'
import type { TelemetryMetrics } from '../observability/metrics.js'
import { ShortWindowDedupCache } from './dedup-cache.js'
import type { EnqueueResult, EventSink, SinkStats } from './sink.js'
import type { EventRepository, NormalizedEvent } from './types.js'
import { DiskWalFallback } from './wal.js'

export interface MemoryQueueSinkOptions {
  maxEvents: number
  maxBytes: number
  batchSize: number
  flushIntervalMs: number
  shardCount: number
  walDir: string
  walMaxBytes: number
  retryDelaysMs?: number[]
  walReplayIntervalMs?: number
}

function hashShard(uid: string, shardCount: number): number {
  if (shardCount <= 1) return 0
  const digest = crypto.createHash('md5').update(uid).digest()
  return digest.readUInt32BE(0) % shardCount
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Stage 1 高可靠异步写库引擎：
 * - UID 分片有界队列（消除同 UID 并发写 telemetry_users/telemetry_sessions 的行锁竞争）
 * - 80% 高水位自动加速 flush；100% 满载快速拒绝返回背压（503 QUEUE_OVERLOADED）
 * - 进程内短窗 LRU 去重（拦截瞬时重试）
 * - 满 batchSize 或定时 flushIntervalMs 双触发
 * - DB 故障指数退避 3 次后落盘受限 WAL，恢复后后台自动重放
 * - 优雅停机 drain(timeoutMs) 刷空全部在途分片，超时未写完安全转存 WAL 零丢数
 */
export class MemoryQueueSink implements EventSink {
  private readonly repo: EventRepository
  private readonly opts: MemoryQueueSinkOptions
  private readonly logger: Logger
  private readonly metrics?: TelemetryMetrics
  private readonly dedup: ShortWindowDedupCache
  private readonly wal: DiskWalFallback

  private readonly shards: NormalizedEvent[][]
  private readonly shardFlushing: boolean[]
  private readonly shardInFlightPromises: Array<Promise<void> | null>

  private totalEvents = 0
  private totalBytes = 0
  private shuttingDown = false
  private flushTimer: NodeJS.Timeout | null = null
  private walTimer: NodeJS.Timeout | null = null
  private walReplaying = false

  constructor(
    repo: EventRepository,
    opts: MemoryQueueSinkOptions,
    logger: Logger,
    metrics?: TelemetryMetrics,
  ) {
    this.repo = repo
    this.opts = opts
    this.logger = logger
    this.metrics = metrics
    this.dedup = new ShortWindowDedupCache(100_000, 15 * 60 * 1000)
    this.wal = new DiskWalFallback(opts.walDir, opts.walMaxBytes, logger, metrics)

    const count = Math.max(1, opts.shardCount)
    this.shards = Array.from({ length: count }, () => [])
    this.shardFlushing = Array.from({ length: count }, () => false)
    this.shardInFlightPromises = Array.from({ length: count }, () => null)
  }

  start(): void {
    if (this.flushTimer) return
    this.flushTimer = setInterval(() => {
      void this.triggerScheduledFlush()
    }, this.opts.flushIntervalMs)
    this.flushTimer.unref()

    const walInterval = this.opts.walReplayIntervalMs ?? 15_000
    this.walTimer = setInterval(() => {
      void this.replayWalOnce()
    }, walInterval)
    this.walTimer.unref()
  }

  private updateMetrics(): void {
    const ratio = this.computeUtilization()
    this.metrics?.queueDepth.set(this.totalEvents)
    this.metrics?.queueBytes.set(this.totalBytes)
    this.metrics?.queueUtilizationRatio.set(ratio)
  }

  private computeUtilization(): number {
    const countRatio = this.totalEvents / this.opts.maxEvents
    const bytesRatio = this.totalBytes / this.opts.maxBytes
    return Math.min(1, Math.max(countRatio, bytesRatio))
  }

  getStats(): SinkStats {
    return {
      depth: this.totalEvents,
      bytes: this.totalBytes,
      maxEvents: this.opts.maxEvents,
      maxBytes: this.opts.maxBytes,
      utilizationRatio: this.computeUtilization(),
      shuttingDown: this.shuttingDown,
    }
  }

  enqueue(events: NormalizedEvent[]): EnqueueResult {
    if (this.shuttingDown) {
      return { accepted: false, reason: 'shutting_down' }
    }
    if (events.length === 0) {
      return { accepted: true }
    }

    // 过滤短窗 LRU 已见过的瞬时重复事件
    const fresh: NormalizedEvent[] = []
    let incomingBytes = 0
    for (const ev of events) {
      const dedupKey = `${ev.event_date}:${ev.event_id}`
      if (this.dedup.has(dedupKey)) {
        this.metrics?.eventsDroppedTotal.inc({ reason: 'lru_dedup' })
        continue
      }
      fresh.push(ev)
      incomingBytes += ev.approx_bytes
    }

    if (fresh.length === 0) {
      return { accepted: true }
    }

    // 背压保护：超过条数或字节硬红线，快速失败返回 503
    if (
      this.totalEvents + fresh.length > this.opts.maxEvents ||
      this.totalBytes + incomingBytes > this.opts.maxBytes
    ) {
      this.metrics?.eventsDroppedTotal.inc({ reason: 'queue_full' }, fresh.length)
      return { accepted: false, reason: 'queue_full' }
    }

    const touchedShards = new Set<number>()
    for (const ev of fresh) {
      const idx = hashShard(ev.uid, this.shards.length)
      this.shards[idx]!.push(ev)
      this.totalEvents++
      this.totalBytes += ev.approx_bytes
      this.dedup.add(`${ev.event_date}:${ev.event_id}`)
      touchedShards.add(idx)
    }

    this.updateMetrics()

    // 达到单批阈值或高水位(>=80%)时立即异步触发对应分片 flush
    const highWatermark = this.computeUtilization() >= 0.8
    for (const idx of touchedShards) {
      const shardLen = this.shards[idx]!.length
      if (shardLen >= this.opts.batchSize || (highWatermark && shardLen > 0)) {
        void this.flushShard(idx)
      }
    }

    return { accepted: true }
  }

  private async triggerScheduledFlush(): Promise<void> {
    const tasks: Array<Promise<void>> = []
    for (let i = 0; i < this.shards.length; i++) {
      if (this.shards[i]!.length > 0) {
        tasks.push(this.flushShard(i))
      }
    }
    await Promise.all(tasks)
  }

  async flushNow(): Promise<void> {
    // 等待并循环刷空当前所有分片
    for (let round = 0; round < 50; round++) {
      let hasWork = false
      const tasks: Array<Promise<void>> = []
      for (let i = 0; i < this.shards.length; i++) {
        if (this.shards[i]!.length > 0 || this.shardInFlightPromises[i]) {
          hasWork = true
          tasks.push(this.flushShard(i))
        }
      }
      if (!hasWork) break
      await Promise.all(tasks)
    }
  }

  private flushShard(shardIdx: number): Promise<void> {
    if (this.shardFlushing[shardIdx]) {
      return this.shardInFlightPromises[shardIdx] ?? Promise.resolve()
    }

    const shard = this.shards[shardIdx]!
    if (shard.length === 0) return Promise.resolve()

    this.shardFlushing[shardIdx] = true
    const promise = (async () => {
      try {
        while (shard.length > 0) {
          const batch = shard.splice(0, this.opts.batchSize)
          let batchBytes = 0
          for (const ev of batch) batchBytes += ev.approx_bytes
          this.totalEvents = Math.max(0, this.totalEvents - batch.length)
          this.totalBytes = Math.max(0, this.totalBytes - batchBytes)
          this.updateMetrics()

          await this.writeBatchWithRetry(batch)
        }
      } finally {
        this.shardFlushing[shardIdx] = false
        this.shardInFlightPromises[shardIdx] = null
      }
    })()

    this.shardInFlightPromises[shardIdx] = promise
    return promise
  }

  private async writeBatchWithRetry(batch: NormalizedEvent[]): Promise<void> {
    const delays = this.opts.retryDelaysMs ?? [200, 600, 1800]
    let lastErr: unknown = null

    for (let attempt = 0; attempt <= delays.length; attempt++) {
      const startNs = process.hrtime.bigint()
      try {
        await this.repo.writeBatch(batch)
        const sec = Number(process.hrtime.bigint() - startNs) / 1e9
        this.metrics?.dbFlushDurationSeconds.observe(sec)
        return
      } catch (err) {
        lastErr = err
        this.metrics?.dbFlushErrorsTotal.inc()
        if (attempt < delays.length) {
          await sleep(delays[attempt]!)
        }
      }
    }

    this.logger.error(
      { err: lastErr, batchSize: batch.length },
      'MySQL batch flush failed after retries; spilling batch to local WAL',
    )
    await this.wal.append(batch)
  }

  async replayWalOnce(): Promise<number> {
    if (this.walReplaying || this.shuttingDown) return 0
    const bytes = await this.wal.currentBytes()
    if (bytes === 0) return 0

    this.walReplaying = true
    try {
      const healthy = await this.repo.ping().catch(() => false)
      if (!healthy) return 0
      const replayed = await this.wal.replayBatch(this.opts.batchSize, async (events) => {
        await this.repo.writeBatch(events)
      })
      if (replayed > 0) {
        this.logger.info({ replayed }, 'replayed buffered events from local WAL into MySQL')
      }
      return replayed
    } catch (err) {
      this.logger.warn({ err }, 'WAL replay attempt failed; will retry later')
      return 0
    } finally {
      this.walReplaying = false
    }
  }

  /**
   * 优雅停机排空：
   * 1) 拒收新入队；2) 停止定时器；3) 限时刷空所有分片；4) 超时剩余事件安全转存本地 WAL。
   */
  async drain(timeoutMs: number): Promise<{ remaining: number; flushedToWal: number }> {
    this.shuttingDown = true
    if (this.flushTimer) {
      clearInterval(this.flushTimer)
      this.flushTimer = null
    }
    if (this.walTimer) {
      clearInterval(this.walTimer)
      this.walTimer = null
    }

    const flushPromise = this.flushNow()
    let timedOut = false
    await Promise.race([
      flushPromise,
      sleep(timeoutMs).then(() => {
        timedOut = true
      }),
    ])

    let remaining = 0
    let flushedToWal = 0
    if (timedOut || this.totalEvents > 0) {
      const leftover: NormalizedEvent[] = []
      for (const shard of this.shards) {
        if (shard.length > 0) {
          leftover.push(...shard.splice(0, shard.length))
        }
      }
      this.totalEvents = 0
      this.totalBytes = 0
      this.updateMetrics()
      remaining = leftover.length
      if (leftover.length > 0) {
        const res = await this.wal.append(leftover)
        flushedToWal = res.written
      }
    }

    return { remaining, flushedToWal }
  }
}

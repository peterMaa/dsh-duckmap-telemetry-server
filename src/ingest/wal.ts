import fs from 'node:fs/promises'
import path from 'node:path'
import type { Logger } from 'pino'
import type { TelemetryMetrics } from '../observability/metrics.js'
import type { NormalizedEvent } from './types.js'

const WAL_FILENAME = 'telemetry-fallback.jsonl'

/**
 * 本地受限 JSONL WAL（Write-Ahead Log）兜底：
 * - 当 MySQL 持续不可用或优雅停机排空超时时，将未写库事件持久化到磁盘；
 * - 严格限制磁盘配额（默认 200 MB），超额宁丢不撑爆宿主机磁盘；
 * - DB 恢复后由后台分批读取重放并截断。
 */
export class DiskWalFallback {
  private readonly dir: string
  private readonly filePath: string
  private readonly maxBytes: number
  private readonly logger: Logger
  private readonly metrics?: TelemetryMetrics
  private ioLock: Promise<void> = Promise.resolve()

  constructor(
    dir: string,
    maxBytes: number,
    logger: Logger,
    metrics?: TelemetryMetrics,
  ) {
    this.dir = dir
    this.filePath = path.join(dir, WAL_FILENAME)
    this.maxBytes = maxBytes
    this.logger = logger
    this.metrics = metrics
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.ioLock.then(fn, fn)
    this.ioLock = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  async currentBytes(): Promise<number> {
    try {
      const st = await fs.stat(this.filePath)
      this.metrics?.walBacklogBytes.set(st.size)
      return st.size
    } catch {
      this.metrics?.walBacklogBytes.set(0)
      return 0
    }
  }

  async append(events: NormalizedEvent[]): Promise<{ written: number; dropped: number }> {
    if (events.length === 0) return { written: 0, dropped: 0 }

    return this.withLock(async () => {
      await fs.mkdir(this.dir, { recursive: true })
      let size = await this.currentBytes()
      const lines: string[] = []
      let written = 0
      let dropped = 0

      for (const ev of events) {
        const line = `${JSON.stringify(ev)}\n`
        const bytes = Buffer.byteLength(line, 'utf8')
        if (size + bytes > this.maxBytes) {
          dropped++
          continue
        }
        lines.push(line)
        size += bytes
        written++
      }

      if (lines.length > 0) {
        await fs.appendFile(this.filePath, lines.join(''), { encoding: 'utf8', mode: 0o600 })
      }
      this.metrics?.walBacklogBytes.set(size)

      if (dropped > 0) {
        this.metrics?.eventsDroppedTotal.inc({ reason: 'wal_quota_full' }, dropped)
        this.logger.warn({ written, dropped, maxBytes: this.maxBytes }, 'WAL quota exceeded; dropped overflow events')
      }

      return { written, dropped }
    })
  }

  /**
   * 尝试从 WAL 头部读取一批事件交给 handler 重放；
   * 仅当 handler 成功时才截断已消费的前缀（防止重放中途失败丢数）。
   */
  async replayBatch(
    maxEvents: number,
    handler: (events: NormalizedEvent[]) => Promise<void>,
  ): Promise<number> {
    return this.withLock(async () => {
      let raw: string
      try {
        raw = await fs.readFile(this.filePath, 'utf8')
      } catch {
        this.metrics?.walBacklogBytes.set(0)
        return 0
      }

      if (raw.trim() === '') {
        await fs.rm(this.filePath, { force: true })
        this.metrics?.walBacklogBytes.set(0)
        return 0
      }

      const lines = raw.split('\n').filter((l) => l.length > 0)
      const takeLines = lines.slice(0, maxEvents)
      const restLines = lines.slice(maxEvents)

      const parsed: NormalizedEvent[] = []
      for (const line of takeLines) {
        try {
          parsed.push(JSON.parse(line) as NormalizedEvent)
        } catch {
          this.metrics?.eventsDroppedTotal.inc({ reason: 'wal_corrupt_line' })
        }
      }

      if (parsed.length > 0) {
        await handler(parsed)
      }

      if (restLines.length === 0) {
        await fs.rm(this.filePath, { force: true })
        this.metrics?.walBacklogBytes.set(0)
      } else {
        const remaining = `${restLines.join('\n')}\n`
        const tmpPath = `${this.filePath}.tmp`
        await fs.writeFile(tmpPath, remaining, { encoding: 'utf8', mode: 0o600 })
        await fs.rename(tmpPath, this.filePath)
        this.metrics?.walBacklogBytes.set(Buffer.byteLength(remaining, 'utf8'))
      }

      return parsed.length
    })
  }
}

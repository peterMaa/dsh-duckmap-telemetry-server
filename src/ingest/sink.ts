import type { NormalizedEvent } from './types.js'

export interface EnqueueResult {
  accepted: boolean
  reason?: 'queue_full' | 'shutting_down'
}

export interface SinkStats {
  depth: number
  bytes: number
  maxEvents: number
  maxBytes: number
  utilizationRatio: number
  shuttingDown: boolean
}

/**
 * 统一接入下沉接口：
 * Stage 1 使用 MemoryQueueSink（UID 分片有界队列 + 批量写 MySQL + WAL）；
 * Stage 2A/2B 可平滑替换为 RedisStreamSink / KafkaSink，HTTP Collector 零改动。
 */
export interface EventSink {
  start(): void
  enqueue(events: NormalizedEvent[]): EnqueueResult
  flushNow(): Promise<void>
  drain(timeoutMs: number): Promise<{ remaining: number; flushedToWal: number }>
  getStats(): SinkStats
}

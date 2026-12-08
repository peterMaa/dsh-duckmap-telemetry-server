/**
 * 进程内短窗 LRU 去重缓存：在写库前拦截瞬时客户端重试的重复 (event_date:event_id)。
 */
export class ShortWindowDedupCache {
  private readonly maxSize: number
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly store = new Map<string, number>()

  constructor(
    maxSize = 100_000,
    ttlMs = 15 * 60 * 1000,
    nowFn: () => number = () => Date.now(),
  ) {
    this.maxSize = maxSize
    this.ttlMs = ttlMs
    this.now = nowFn
  }

  has(key: string): boolean {
    const exp = this.store.get(key)
    if (exp === undefined) return false
    if (this.now() >= exp) {
      this.store.delete(key)
      return false
    }
    // LRU touch
    this.store.delete(key)
    this.store.set(key, exp)
    return true
  }

  add(key: string): void {
    const exp = this.now() + this.ttlMs
    if (this.store.has(key)) {
      this.store.delete(key)
    } else if (this.store.size >= this.maxSize) {
      const oldest = this.store.keys().next().value
      if (oldest !== undefined) this.store.delete(oldest)
    }
    this.store.set(key, exp)
  }

  size(): number {
    return this.store.size
  }
}

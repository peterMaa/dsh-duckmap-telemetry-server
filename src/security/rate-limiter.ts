import crypto from 'node:crypto'

export interface RateLimitConfig {
  ipPerMin: number
  uidPerMin: number
  uidEventsPerHour: number
  feedbackIpPer10Min: number
  feedbackUidPerDay: number
  privacyIpPer10Min: number
  globalEventsPerSec: number
  ipCardinalityWindowMs: number
  ipCardinalityMaxUids: number
}

export type EventsLimitDecision =
  | { allowed: true; quarantine: false }
  | { allowed: true; quarantine: true; reason: 'ip_uid_cardinality' }
  | { allowed: false; retryAfterMs: number; reason: 'ip_rate' | 'uid_rate' | 'uid_hourly_events' | 'global_rate' }

export type SimpleLimitDecision =
  | { allowed: true }
  | { allowed: false; retryAfterMs: number; reason: string }

interface TokenBucketState {
  tokens: number
  lastRefillMs: number
}

interface CardinalityEntry {
  windowStartMs: number
  uids: Set<string>
}

const MAX_TRACKED_KEYS = 100_000

/**
 * 内存三级令牌桶限流 + IP-UID 基数异常检测（Shadow Quarantine）：
 * - 原始 IP 经按 UTC 自然日轮换的高熵随机盐做 HMAC-SHA256 哈希，永不落盘、永不打日志；
 * - 所有 Map 施加容量上限，防止随机 IP 洪水导致内存无限增长。
 */
export class TelemetryRateLimiter {
  private readonly cfg: RateLimitConfig
  private readonly now: () => number

  private saltDay = ''
  private dailySalt: Buffer = crypto.randomBytes(32)

  private readonly ipEventBuckets = new Map<string, TokenBucketState>()
  private readonly uidReqBuckets = new Map<string, TokenBucketState>()
  private readonly uidHourlyEventBuckets = new Map<string, TokenBucketState>()
  private readonly feedbackIpBuckets = new Map<string, TokenBucketState>()
  private readonly feedbackUidBuckets = new Map<string, TokenBucketState>()
  private readonly privacyIpBuckets = new Map<string, TokenBucketState>()
  private readonly ipCardinality = new Map<string, CardinalityEntry>()
  private globalEventsBucket: TokenBucketState

  constructor(cfg: RateLimitConfig, nowFn: () => number = () => Date.now()) {
    this.cfg = cfg
    this.now = nowFn
    this.globalEventsBucket = {
      tokens: cfg.globalEventsPerSec,
      lastRefillMs: this.now(),
    }
    this.ensureDailySalt()
  }

  private ensureDailySalt(): void {
    const day = new Date(this.now()).toISOString().slice(0, 10)
    if (day !== this.saltDay) {
      this.saltDay = day
      this.dailySalt = crypto.randomBytes(32)
      this.ipEventBuckets.clear()
      this.feedbackIpBuckets.clear()
      this.privacyIpBuckets.clear()
      this.ipCardinality.clear()
    }
  }

  hashIp(rawIp: string): string {
    this.ensureDailySalt()
    return crypto
      .createHmac('sha256', this.dailySalt)
      .update(rawIp || 'unknown', 'utf8')
      .digest('hex')
      .slice(0, 32)
  }

  private consumeBucket(
    map: Map<string, TokenBucketState>,
    key: string,
    capacity: number,
    refillPerMs: number,
    cost: number,
  ): { ok: boolean; retryAfterMs: number } {
    const now = this.now()
    let state = map.get(key)
    if (!state) {
      if (map.size >= MAX_TRACKED_KEYS) {
        const oldest = map.keys().next().value
        if (oldest !== undefined) map.delete(oldest)
      }
      state = { tokens: capacity, lastRefillMs: now }
      map.set(key, state)
    } else {
      const elapsed = Math.max(0, now - state.lastRefillMs)
      state.tokens = Math.min(capacity, state.tokens + elapsed * refillPerMs)
      state.lastRefillMs = now
    }

    if (state.tokens >= cost) {
      state.tokens -= cost
      return { ok: true, retryAfterMs: 0 }
    }

    const deficit = cost - state.tokens
    const retryAfterMs = Math.max(1000, Math.ceil(deficit / refillPerMs))
    return { ok: false, retryAfterMs }
  }

  private consumeGlobalEvents(cost: number): { ok: boolean; retryAfterMs: number } {
    const now = this.now()
    const capacity = this.cfg.globalEventsPerSec
    const refillPerMs = capacity / 1000
    const elapsed = Math.max(0, now - this.globalEventsBucket.lastRefillMs)
    this.globalEventsBucket.tokens = Math.min(
      capacity,
      this.globalEventsBucket.tokens + elapsed * refillPerMs,
    )
    this.globalEventsBucket.lastRefillMs = now

    if (this.globalEventsBucket.tokens >= cost) {
      this.globalEventsBucket.tokens -= cost
      return { ok: true, retryAfterMs: 0 }
    }
    const deficit = cost - this.globalEventsBucket.tokens
    return { ok: false, retryAfterMs: Math.max(1000, Math.ceil(deficit / refillPerMs)) }
  }

  private checkIpCardinality(ipHash: string, uid: string): boolean {
    const now = this.now()
    let entry = this.ipCardinality.get(ipHash)
    if (!entry || now - entry.windowStartMs >= this.cfg.ipCardinalityWindowMs) {
      if (!entry && this.ipCardinality.size >= MAX_TRACKED_KEYS) {
        const oldest = this.ipCardinality.keys().next().value
        if (oldest !== undefined) this.ipCardinality.delete(oldest)
      }
      entry = { windowStartMs: now, uids: new Set([uid]) }
      this.ipCardinality.set(ipHash, entry)
      return false
    }

    entry.uids.add(uid)
    return entry.uids.size > this.cfg.ipCardinalityMaxUids
  }

  checkEventsRequest(rawIp: string, uid: string, eventCount: number): EventsLimitDecision {
    const ipHash = this.hashIp(rawIp)

    // 1. IP 级限流（宽容企业 NAT）
    const ipCheck = this.consumeBucket(
      this.ipEventBuckets,
      ipHash,
      this.cfg.ipPerMin,
      this.cfg.ipPerMin / 60_000,
      1,
    )
    if (!ipCheck.ok) {
      return { allowed: false, retryAfterMs: ipCheck.retryAfterMs, reason: 'ip_rate' }
    }

    // 2. IP-UID 基数异常检测（防单 IP 爆刷随机假 UID → Shadow Quarantine，不泄露阈值）
    if (this.checkIpCardinality(ipHash, uid)) {
      return { allowed: true, quarantine: true, reason: 'ip_uid_cardinality' }
    }

    // 3. UID 级请求速率限流
    const uidReqCheck = this.consumeBucket(
      this.uidReqBuckets,
      uid,
      this.cfg.uidPerMin,
      this.cfg.uidPerMin / 60_000,
      1,
    )
    if (!uidReqCheck.ok) {
      return { allowed: false, retryAfterMs: uidReqCheck.retryAfterMs, reason: 'uid_rate' }
    }

    // 4. UID 级每小时事件总量配额
    const uidHourCheck = this.consumeBucket(
      this.uidHourlyEventBuckets,
      uid,
      this.cfg.uidEventsPerHour,
      this.cfg.uidEventsPerHour / 3_600_000,
      Math.max(1, eventCount),
    )
    if (!uidHourCheck.ok) {
      return {
        allowed: false,
        retryAfterMs: uidHourCheck.retryAfterMs,
        reason: 'uid_hourly_events',
      }
    }

    // 5. 全局入队速率护栏
    const globalCheck = this.consumeGlobalEvents(Math.max(1, eventCount))
    if (!globalCheck.ok) {
      return { allowed: false, retryAfterMs: globalCheck.retryAfterMs, reason: 'global_rate' }
    }

    return { allowed: true, quarantine: false }
  }

  checkFeedbackRequest(rawIp: string, uid: string): SimpleLimitDecision {
    const ipHash = this.hashIp(rawIp)

    const ipCheck = this.consumeBucket(
      this.feedbackIpBuckets,
      ipHash,
      this.cfg.feedbackIpPer10Min,
      this.cfg.feedbackIpPer10Min / 600_000,
      1,
    )
    if (!ipCheck.ok) {
      return { allowed: false, retryAfterMs: ipCheck.retryAfterMs, reason: 'feedback_ip_rate' }
    }

    const uidCheck = this.consumeBucket(
      this.feedbackUidBuckets,
      uid,
      this.cfg.feedbackUidPerDay,
      this.cfg.feedbackUidPerDay / 86_400_000,
      1,
    )
    if (!uidCheck.ok) {
      return { allowed: false, retryAfterMs: uidCheck.retryAfterMs, reason: 'feedback_uid_rate' }
    }

    return { allowed: true }
  }

  checkPrivacyDeleteRequest(rawIp: string): SimpleLimitDecision {
    const ipHash = this.hashIp(rawIp)
    const ipCheck = this.consumeBucket(
      this.privacyIpBuckets,
      ipHash,
      this.cfg.privacyIpPer10Min,
      this.cfg.privacyIpPer10Min / 600_000,
      1,
    )
    if (!ipCheck.ok) {
      return { allowed: false, retryAfterMs: ipCheck.retryAfterMs, reason: 'privacy_ip_rate' }
    }
    return { allowed: true }
  }
}

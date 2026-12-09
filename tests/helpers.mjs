import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { buildApp } from '../dist/app.js'
import { loadConfig } from '../dist/config.js'
import { DEFAULT_PUBLIC_CLIENT_TAG } from '../dist/contracts/constants.js'
import { MemoryQueueSink } from '../dist/ingest/memory-queue-sink.js'
import { createLogger } from '../dist/observability/logger.js'
import { TelemetryMetrics } from '../dist/observability/metrics.js'
import { computeTelemetryDigest } from '../dist/security/signature.js'
import { computeDeletionTokenHash, verifyDeletionTokenHash } from '../dist/storage/privacy-repo.js'

export function makeUid(seed = 'user-1') {
  return crypto.createHash('sha256').update(seed).digest('hex')
}

export function makeEventId(suffix = crypto.randomBytes(8).toString('hex')) {
  return `evt_01945f2a_${suffix}`
}

export function makeEvent(overrides = {}) {
  return {
    event_id: makeEventId(),
    event_source: 'host',
    event_type: 'tool',
    event_name: 'tool.invoked',
    client_ts: Date.now(),
    session_id: 's_0123456789abcdef0123456789abcdef',
    model_provider: 'deepseek',
    model_name: 'deepseek-chat',
    status: 'ok',
    error_code: null,
    duration_ms: 120,
    properties: {
      tool_name: 'webgis_load_dataset',
      file_ext: 'xlsx',
    },
    ...overrides,
  }
}

export function makeBatchBody(overrides = {}) {
  const now = Date.now()
  return {
    schema_version: 1,
    app_id: 'dsh-duckmap',
    sent_at: now,
    uid: makeUid('default-user'),
    consent: { granted: true, version: '1.0' },
    env: {
      dsh_version: '0.2.2-rc.5',
      plugin_version: '0.2.2',
      os: 'darwin',
      arch: 'arm64',
      locale: 'zh-CN',
      runtime: 'node-host',
    },
    events: [makeEvent({ client_ts: now - 500 })],
    ...overrides,
  }
}

export function makeFeedbackBody(overrides = {}) {
  const now = Date.now()
  return {
    schema_version: 1,
    app_id: 'dsh-duckmap',
    sent_at: now,
    uid: makeUid('feedback-user'),
    feedback_id: `fb_${crypto.randomBytes(12).toString('hex')}`,
    client_ts: now - 200,
    env: {
      dsh_version: '0.2.2-rc.5',
      plugin_version: '0.2.2',
      os: 'darwin',
      arch: 'arm64',
      locale: 'zh-CN',
      runtime: 'node-host',
    },
    session_id: 's_abcdef0123456789abcdef0123456789',
    model_provider: 'deepseek',
    model_name: 'deepseek-reasoner',
    rating: 5,
    category: 'gis_accuracy',
    comment: '高德底图纠偏非常精准，4K 导出清晰！',
    context_tags: ['amap_basemap', 'export_4k'],
    ...overrides,
  }
}

export function signPayload(bodyObj, opts = {}) {
  const rawJson = typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj)
  const sentAt = opts.sentAt ?? bodyObj.sent_at ?? Date.now()
  const tag = opts.publicClientTag ?? DEFAULT_PUBLIC_CLIENT_TAG
  const digest = computeTelemetryDigest(rawJson, sentAt, tag)
  const payload = opts.gzip ? zlib.gzipSync(Buffer.from(rawJson, 'utf8')) : rawJson
  const headers = {
    'content-type': opts.contentType ?? 'application/json',
    'x-telemetry-client': opts.clientHeader ?? 'dsh-duckmap/0.2.2',
    'x-telemetry-digest': opts.digest ?? digest,
    ...(opts.gzip ? { 'content-encoding': 'gzip' } : {}),
    ...(opts.extraHeaders ?? {}),
  }
  return { payload, headers, rawJson, digest }
}

export class InMemoryEventRepo {
  constructor() {
    this.events = new Map() // `${event_date}:${event_id}` -> NormalizedEvent
    this.users = new Map() // uid -> { total_events, total_sessions, consent_status, deletion_token_hash }
    this.sessions = new Map() // session_id -> { uid, event_count }
    this.dailyActive = new Set() // `${active_date}:${uid}`
    this.healthy = true
    this.failWrites = 0
    this.writeCalls = 0
  }

  async ping() {
    return this.healthy
  }

  async writeBatch(batch) {
    this.writeCalls++
    if (this.failWrites > 0) {
      this.failWrites--
      throw new Error('simulated MySQL transient failure')
    }

    let insertedEvents = 0
    let dedupedEvents = 0

    for (const ev of batch) {
      const key = `${ev.event_date}:${ev.event_id}`
      if (this.events.has(key)) {
        dedupedEvents++
        continue
      }
      this.events.set(key, ev)
      insertedEvents++
      this.dailyActive.add(`${ev.event_date}:${ev.uid}`)

      let newSession = 0
      if (ev.session_id) {
        const sess = this.sessions.get(ev.session_id)
        if (!sess) {
          this.sessions.set(ev.session_id, { uid: ev.uid, event_count: 1 })
          newSession = 1
        } else {
          sess.event_count++
        }
      }

      const user = this.users.get(ev.uid)
      if (!user) {
        this.users.set(ev.uid, {
          uid: ev.uid,
          deletion_token_hash: ev.deletion_token_hash,
          consent_status: 1,
          total_sessions: newSession,
          total_events: 1,
        })
      } else {
        if (ev.deletion_token_hash) user.deletion_token_hash = ev.deletion_token_hash
        user.total_sessions += newSession
        user.total_events++
      }
    }

    return { received: batch.length, insertedEvents, dedupedEvents }
  }
}

export class InMemoryFeedbackRepo {
  constructor() {
    this.rows = new Map()
  }

  async insertFeedback(fb) {
    if (this.rows.has(fb.feedback_id)) {
      return { inserted: false }
    }
    this.rows.set(fb.feedback_id, fb)
    return { inserted: true }
  }
}

export class InMemoryPrivacyRepo {
  constructor(eventRepo) {
    this.eventRepo = eventRepo
    this.jobs = new Map() // uid -> { job_id, status }
  }

  seedUserToken(uid, deletionSecret) {
    const hash = computeDeletionTokenHash(uid, deletionSecret)
    const existing = this.eventRepo.users.get(uid)
    if (existing) {
      existing.deletion_token_hash = hash
    } else {
      this.eventRepo.users.set(uid, {
        uid,
        deletion_token_hash: hash,
        consent_status: 1,
        total_sessions: 0,
        total_events: 0,
      })
    }
  }

  async requestDeletion(uid, deletionSecret) {
    const user = this.eventRepo.users.get(uid)
    if (!user || !verifyDeletionTokenHash(uid, deletionSecret, user.deletion_token_hash)) {
      return { matched: false }
    }
    user.consent_status = 2
    const active = this.jobs.get(uid)
    if (active) {
      return { matched: true, jobId: active.job_id, status: active.status }
    }
    const jobId = `job_${crypto.randomBytes(12).toString('hex')}`
    this.jobs.set(uid, { job_id: jobId, status: 'pending' })
    return { matched: true, jobId, status: 'pending' }
  }
}

export class InMemoryAdminRepo {
  constructor(eventRepo, feedbackRepo) {
    this.eventRepo = eventRepo
    this.feedbackRepo = feedbackRepo
    this.triageMap = new Map()
  }

  async getOverview(days) {
    const events = [...this.eventRepo.events.values()]
    const feedbacks = [...this.feedbackRepo.rows.values()]
    return {
      days,
      summary: {
        dau: this.eventRepo.dailyActive.size,
        wau: this.eventRepo.dailyActive.size,
        mau: this.eventRepo.dailyActive.size,
        stickiness_pct: this.eventRepo.dailyActive.size > 0 ? 100 : 0,
        total_opted_in_users: this.eventRepo.users.size,
        window_sessions: this.eventRepo.sessions.size,
        window_events: events.length,
        tool_calls: events.filter((e) => e.event_name === 'tool.invoked').length,
        tool_error_rate_pct: 0,
        open_feedback_count: feedbacks.filter((_, idx) => (this.triageMap.get(idx + 1) ?? 0) === 0).length,
        pending_deletions_count: 0,
      },
      daily_trend: [],
      models: [],
      versions: [],
      features: [],
      tools: [],
      errors: [],
      platforms: [],
      recent_events: events.slice(0, 30).map((e) => ({
        event_id: e.event_id,
        uid_preview: `${e.uid.slice(0, 8)}…${e.uid.slice(-4)}`,
        event_source: e.event_source,
        event_type: e.event_type,
        event_name: e.event_name,
        dsh_version: e.dsh_version,
        plugin_version: e.plugin_version,
        model_provider: e.model_provider,
        model_name: e.model_name,
        status: e.status,
        duration_ms: e.duration_ms,
        error_code: e.error_code,
        server_ts: new Date(e.server_ts_ms).toISOString(),
      })),
    }
  }

  async listFeedback(query) {
    const feedbacks = [...this.feedbackRepo.rows.values()]
    const all = feedbacks.map((fb, idx) => ({
      id: idx + 1,
      feedback_id: fb.feedback_id,
      uid_preview: `${fb.uid.slice(0, 8)}…${fb.uid.slice(-4)}`,
      session_id: fb.session_id,
      category: fb.category,
      rating: fb.rating,
      comment: fb.comment,
      context_tags: fb.context_tags ?? [],
      dsh_version: fb.dsh_version,
      plugin_version: fb.plugin_version,
      model_provider: fb.model_provider,
      model_name: fb.model_name,
      os_name: fb.os_name,
      locale: fb.locale,
      triage_status: this.triageMap.get(idx + 1) ?? 0,
      client_ts: new Date(fb.client_ts_ms).toISOString(),
      server_ts: new Date(fb.server_ts_ms).toISOString(),
    }))
    const counts = { '0': 0, '1': 0, '2': 0, '3': 0 }
    for (const item of all) counts[String(item.triage_status)] += 1
    const filtered = all.filter((item) => {
      if (query.status !== undefined && item.triage_status !== query.status) return false
      if (query.category && query.category !== 'all' && item.category !== query.category) return false
      if (query.q && !item.comment.includes(query.q)) return false
      return true
    })
    const start = (query.page - 1) * query.limit
    return {
      items: filtered.slice(start, start + query.limit),
      total: filtered.length,
      page: query.page,
      limit: query.limit,
      counts_by_status: counts,
    }
  }

  async updateFeedbackTriage(id, triageStatus) {
    if (id < 1 || id > this.feedbackRepo.rows.size) return false
    this.triageMap.set(id, triageStatus)
    return true
  }
}

export async function createTestHarness(envOverrides = {}, opts = {}) {
  const walDir = await fs.mkdtemp(path.join(os.tmpdir(), 'duckmap-telemetry-test-'))
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    WAL_DIR: walDir,
    FLUSH_INTERVAL_MS: '60000',
    ...envOverrides,
  })
  const logger = createLogger('silent', config.appVersion)
  const metrics = new TelemetryMetrics(false)
  const eventRepo = new InMemoryEventRepo()
  const feedbackRepo = new InMemoryFeedbackRepo()
  const privacyRepo = new InMemoryPrivacyRepo(eventRepo)
  const adminRepo = new InMemoryAdminRepo(eventRepo, feedbackRepo)

  const sink = new MemoryQueueSink(
    eventRepo,
    {
      maxEvents: config.queueMaxEvents,
      maxBytes: config.queueMaxBytes,
      batchSize: config.flushBatchSize,
      flushIntervalMs: config.flushIntervalMs,
      shardCount: config.flushConcurrency,
      walDir: config.walDir,
      walMaxBytes: config.walMaxBytes,
      retryDelaysMs: opts.retryDelaysMs ?? [5, 10, 15],
      walReplayIntervalMs: 60_000,
    },
    logger,
    metrics,
  )

  let shuttingDown = false
  const app = buildApp({
    config,
    logger,
    metrics,
    sink,
    eventRepo,
    feedbackRepo,
    privacyRepo,
    adminRepo,
    isShuttingDown: () => shuttingDown,
    now: opts.now,
  })

  await app.ready()

  return {
    app,
    config,
    metrics,
    sink,
    eventRepo,
    feedbackRepo,
    privacyRepo,
    adminRepo,
    walDir,
    setShuttingDown(v) {
      shuttingDown = v
    },
    async cleanup() {
      await sink.drain(1000)
      await app.close()
      await fs.rm(walDir, { recursive: true, force: true })
    },
  }
}

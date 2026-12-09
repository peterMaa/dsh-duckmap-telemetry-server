import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { DEFAULT_PUBLIC_CLIENT_TAG } from './contracts/constants.js'

const AppConfigSchema = Type.Object({
  nodeEnv: Type.Union([Type.Literal('production'), Type.Literal('development'), Type.Literal('test')]),
  logLevel: Type.String({ minLength: 1 }),
  appVersion: Type.String({ minLength: 1 }),
  host: Type.String({ minLength: 1 }),
  port: Type.Integer({ minimum: 0, maximum: 65535 }),
  metricsHost: Type.String({ minLength: 1 }),
  metricsPort: Type.Integer({ minimum: 0, maximum: 65535 }),
  trustProxy: Type.Boolean(),
  allowedOrigins: Type.Array(Type.String()),
  publicClientTag: Type.String({ minLength: 1 }),
  requireClientSignature: Type.Boolean(),
  maxBodyBytes: Type.Integer({ minimum: 1024, maximum: 10_485_760 }),
  maxInflatedBytes: Type.Integer({ minimum: 1024, maximum: 10_485_760 }),
  maxBatchEvents: Type.Integer({ minimum: 1, maximum: 500 }),
  rateLimitIpPerMin: Type.Integer({ minimum: 1 }),
  rateLimitUidPerMin: Type.Integer({ minimum: 1 }),
  rateLimitUidEventsPerHour: Type.Integer({ minimum: 1 }),
  rateLimitFeedbackIpPer10Min: Type.Integer({ minimum: 1 }),
  rateLimitFeedbackUidPerDay: Type.Integer({ minimum: 1 }),
  rateLimitPrivacyIpPer10Min: Type.Integer({ minimum: 1 }),
  rateLimitGlobalEventsPerSec: Type.Integer({ minimum: 1 }),
  ipCardinalityWindowMs: Type.Integer({ minimum: 1000 }),
  ipCardinalityMaxUids: Type.Integer({ minimum: 1 }),
  sentAtDriftMs: Type.Integer({ minimum: 1000 }),
  clientTsMaxPastMs: Type.Integer({ minimum: 60_000 }),
  clientTsMaxFutureMs: Type.Integer({ minimum: 1000 }),
  sinkType: Type.Union([Type.Literal('memory'), Type.Literal('redis'), Type.Literal('kafka')]),
  queueMaxEvents: Type.Integer({ minimum: 10 }),
  queueMaxBytes: Type.Integer({ minimum: 4096 }),
  flushBatchSize: Type.Integer({ minimum: 1, maximum: 5000 }),
  flushIntervalMs: Type.Integer({ minimum: 50 }),
  flushConcurrency: Type.Integer({ minimum: 1, maximum: 32 }),
  walDir: Type.String({ minLength: 1 }),
  walMaxBytes: Type.Integer({ minimum: 4096 }),
  shutdownDrainMs: Type.Integer({ minimum: 100 }),
  mysqlHost: Type.String({ minLength: 1 }),
  mysqlPort: Type.Integer({ minimum: 1, maximum: 65535 }),
  mysqlUser: Type.String({ minLength: 1 }),
  mysqlPassword: Type.String(),
  mysqlDatabase: Type.String({ minLength: 1 }),
  mysqlPoolLimit: Type.Integer({ minimum: 1, maximum: 200 }),
  geoipDbPath: Type.Optional(Type.String()),
  adminToken: Type.Optional(Type.String()),
  enableJobs: Type.Boolean(),
  retentionEventsDays: Type.Integer({ minimum: 7 }),
  retentionFeedbackDays: Type.Integer({ minimum: 30 }),
  partitionLookaheadMonths: Type.Integer({ minimum: 1, maximum: 12 }),
  metricsAggIntervalMs: Type.Integer({ minimum: 10_000 }),
  deletionWorkerIntervalMs: Type.Integer({ minimum: 1000 }),
})

export type AppConfig = Static<typeof AppConfigSchema>

function envInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n)) {
    throw new Error(`Invalid integer environment variable ${key}=${raw}`)
  }
  return n
}

function envBool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key]
  if (raw === undefined || raw.trim() === '') return fallback
  const v = raw.trim().toLowerCase()
  if (v === 'true' || v === '1' || v === 'yes') return true
  if (v === 'false' || v === '0' || v === 'no') return false
  throw new Error(`Invalid boolean environment variable ${key}=${raw}`)
}

function envStr(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const raw = env[key]
  return raw !== undefined && raw.trim() !== '' ? raw.trim() : fallback
}

function envList(env: NodeJS.ProcessEnv, key: string, fallback: string[]): string[] {
  const raw = env[key]
  if (raw === undefined) return fallback
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnvRaw = envStr(env, 'NODE_ENV', 'production')
  const nodeEnv =
    nodeEnvRaw === 'development' || nodeEnvRaw === 'test' || nodeEnvRaw === 'production'
      ? nodeEnvRaw
      : 'production'

  const sinkTypeRaw = envStr(env, 'SINK_TYPE', 'memory')
  const sinkType =
    sinkTypeRaw === 'memory' || sinkTypeRaw === 'redis' || sinkTypeRaw === 'kafka'
      ? sinkTypeRaw
      : 'memory'

  const cfg: AppConfig = {
    nodeEnv,
    logLevel: envStr(env, 'LOG_LEVEL', nodeEnv === 'test' ? 'silent' : 'info'),
    appVersion: envStr(env, 'APP_VERSION', 'V-0.2'),
    host: envStr(env, 'HOST', '0.0.0.0'),
    port: envInt(env, 'PORT', 8080),
    metricsHost: envStr(env, 'METRICS_HOST', '127.0.0.1'),
    metricsPort: envInt(env, 'METRICS_PORT', 9090),
    trustProxy: envBool(env, 'TRUST_PROXY', false),
    allowedOrigins: envList(env, 'ALLOWED_ORIGINS', ['http://1.15.112.25:8080']),
    publicClientTag: envStr(env, 'PUBLIC_CLIENT_TAG', DEFAULT_PUBLIC_CLIENT_TAG),
    requireClientSignature: envBool(env, 'REQUIRE_CLIENT_SIGNATURE', true),
    maxBodyBytes: envInt(env, 'MAX_BODY_BYTES', 131_072),
    maxInflatedBytes: envInt(env, 'MAX_INFLATED_BYTES', 262_144),
    maxBatchEvents: envInt(env, 'MAX_BATCH_EVENTS', 100),
    rateLimitIpPerMin: envInt(env, 'RATE_LIMIT_IP_PER_MIN', 300),
    rateLimitUidPerMin: envInt(env, 'RATE_LIMIT_UID_PER_MIN', 30),
    rateLimitUidEventsPerHour: envInt(env, 'RATE_LIMIT_UID_EVENTS_PER_HOUR', 3000),
    rateLimitFeedbackIpPer10Min: envInt(env, 'RATE_LIMIT_FEEDBACK_IP_PER_10MIN', 5),
    rateLimitFeedbackUidPerDay: envInt(env, 'RATE_LIMIT_FEEDBACK_UID_PER_DAY', 3),
    rateLimitPrivacyIpPer10Min: envInt(env, 'RATE_LIMIT_PRIVACY_IP_PER_10MIN', 10),
    rateLimitGlobalEventsPerSec: envInt(env, 'RATE_LIMIT_GLOBAL_EVENTS_PER_SEC', 5000),
    ipCardinalityWindowMs: envInt(env, 'IP_CARDINALITY_WINDOW_MS', 600_000),
    ipCardinalityMaxUids: envInt(env, 'IP_CARDINALITY_MAX_UIDS', 200),
    sentAtDriftMs: envInt(env, 'SENT_AT_DRIFT_MS', 900_000),
    clientTsMaxPastMs: envInt(env, 'CLIENT_TS_MAX_PAST_MS', 7 * 24 * 60 * 60 * 1000),
    clientTsMaxFutureMs: envInt(env, 'CLIENT_TS_MAX_FUTURE_MS', 5 * 60 * 1000),
    sinkType,
    queueMaxEvents: envInt(env, 'QUEUE_MAX_EVENTS', 20_000),
    queueMaxBytes: envInt(env, 'QUEUE_MAX_BYTES', 33_554_432),
    flushBatchSize: envInt(env, 'FLUSH_BATCH_SIZE', 500),
    flushIntervalMs: envInt(env, 'FLUSH_INTERVAL_MS', 2000),
    flushConcurrency: envInt(env, 'FLUSH_CONCURRENCY', 4),
    walDir: envStr(env, 'WAL_DIR', './wal'),
    walMaxBytes: envInt(env, 'WAL_MAX_BYTES', 209_715_200),
    shutdownDrainMs: envInt(env, 'SHUTDOWN_DRAIN_MS', 20_000),
    mysqlHost: envStr(env, 'MYSQL_HOST', '127.0.0.1'),
    mysqlPort: envInt(env, 'MYSQL_PORT', 3306),
    mysqlUser: envStr(env, 'MYSQL_USER', 'telemetry'),
    mysqlPassword: env.MYSQL_PASSWORD ?? '',
    mysqlDatabase: envStr(env, 'MYSQL_DATABASE', 'dsh_duckmap_telemetry'),
    mysqlPoolLimit: envInt(env, 'MYSQL_POOL_LIMIT', 16),
    geoipDbPath: env.GEOIP_DB_PATH?.trim() || undefined,
    adminToken: env.ADMIN_TOKEN?.trim() || undefined,
    enableJobs: envBool(env, 'ENABLE_JOBS', true),
    retentionEventsDays: envInt(env, 'RETENTION_EVENTS_DAYS', 180),
    retentionFeedbackDays: envInt(env, 'RETENTION_FEEDBACK_DAYS', 365),
    partitionLookaheadMonths: envInt(env, 'PARTITION_LOOKAHEAD_MONTHS', 3),
    metricsAggIntervalMs: envInt(env, 'METRICS_AGG_INTERVAL_MS', 900_000),
    deletionWorkerIntervalMs: envInt(env, 'DELETION_WORKER_INTERVAL_MS', 60_000),
  }

  if (!Value.Check(AppConfigSchema, cfg)) {
    const errs = [...Value.Errors(AppConfigSchema, cfg)]
      .map((e) => `${e.path}: ${e.message}`)
      .join('; ')
    throw new Error(`Invalid server configuration: ${errs}`)
  }

  return cfg
}

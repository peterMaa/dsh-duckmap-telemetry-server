import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify'
import type { Logger } from 'pino'
import type { AppConfig } from './config.js'
import { ERROR_CODES } from './contracts/constants.js'
import { generateUuidV7, noopCountryResolver, type CountryResolver } from './ingest/enricher.js'
import type { EventSink } from './ingest/sink.js'
import type {
  AdminRepository,
  EventRepository,
  FeedbackRepository,
  PrivacyRepository,
} from './ingest/types.js'
import { TelemetryMetrics } from './observability/metrics.js'
import { registerAdminRoutes } from './routes/admin.js'
import { registerHealthRoutes } from './routes/health.js'
import { registerPrivacyRoutes } from './routes/privacy.js'
import { registerTelemetryRoutes } from './routes/telemetry.js'
import { applyCorsHook, createCorsPolicy } from './security/cors.js'
import { registerSafeJsonBodyParsers, TelemetryHttpError } from './security/gzip-body.js'
import { TelemetryRateLimiter } from './security/rate-limiter.js'

export interface BuildAppDeps {
  config: AppConfig
  logger: Logger
  metrics: TelemetryMetrics
  sink: EventSink
  eventRepo: EventRepository
  feedbackRepo: FeedbackRepository
  privacyRepo: PrivacyRepository
  adminRepo?: AdminRepository
  rateLimiter?: TelemetryRateLimiter
  countryResolver?: CountryResolver
  isShuttingDown: () => boolean
  now?: () => number
}

export function buildApp(deps: BuildAppDeps): FastifyInstance {
  const nowFn = deps.now ?? (() => Date.now())

  const app: FastifyInstance = Fastify({
    loggerInstance: deps.logger as FastifyBaseLogger,
    trustProxy: deps.config.trustProxy,
    disableRequestLogging: true,
    genReqId: () => `req_${generateUuidV7(nowFn())}`,
    bodyLimit: deps.config.maxBodyBytes,
    ajv: {
      customOptions: {
        // 仅自动裁剪标注了 additionalProperties: false 的对象多余字段，保留 properties Map 交由 sanitizer 清洗
        removeAdditional: true,
        coerceTypes: false,
        useDefaults: false,
      },
    },
  })

  const corsPolicy = createCorsPolicy(deps.config.allowedOrigins)
  const rateLimiter =
    deps.rateLimiter ??
    new TelemetryRateLimiter(
      {
        ipPerMin: deps.config.rateLimitIpPerMin,
        uidPerMin: deps.config.rateLimitUidPerMin,
        uidEventsPerHour: deps.config.rateLimitUidEventsPerHour,
        feedbackIpPer10Min: deps.config.rateLimitFeedbackIpPer10Min,
        feedbackUidPerDay: deps.config.rateLimitFeedbackUidPerDay,
        privacyIpPer10Min: deps.config.rateLimitPrivacyIpPer10Min,
        globalEventsPerSec: deps.config.rateLimitGlobalEventsPerSec,
        ipCardinalityWindowMs: deps.config.ipCardinalityWindowMs,
        ipCardinalityMaxUids: deps.config.ipCardinalityMaxUids,
      },
      nowFn,
    )

  const countryResolver = deps.countryResolver ?? noopCountryResolver

  // 1. 严格 CORS 钩子（放行无 Origin 与回环/白名单，明确拒绝 Origin: null）
  app.addHook('onRequest', applyCorsHook(corsPolicy))

  // 2. 流式防 gzip 炸弹解析器（压缩前 <= 128KB，解压后 <= 256KB，保留未压缩 UTF-8 JSON 原文供验签）
  registerSafeJsonBodyParsers(app, {
    maxBodyBytes: deps.config.maxBodyBytes,
    maxInflatedBytes: deps.config.maxInflatedBytes,
  })

  // 3. 结构化脱敏请求指标 & 响应日志（绝不打印明文 IP 或敏感属性）
  app.addHook('onRequest', async (request) => {
    ;(request as unknown as { _startNs?: bigint })._startNs = process.hrtime.bigint()
  })

  app.addHook('onResponse', async (request, reply) => {
    const startNs = (request as unknown as { _startNs?: bigint })._startNs
    const durationSec = startNs ? Number(process.hrtime.bigint() - startNs) / 1e9 : 0
    const route = request.routeOptions?.url ?? request.url.split('?')[0] ?? 'unknown'
    const status = String(reply.statusCode)

    deps.metrics.httpRequestsTotal.inc({ route, status })
    deps.metrics.httpDurationSeconds.observe({ route, status }, durationSec)

    if (route !== '/healthz' && route !== '/readyz') {
      deps.logger.info(
        {
          request_id: request.id,
          method: request.method,
          route,
          status: reply.statusCode,
          latency_ms: Math.round(durationSec * 1000 * 100) / 100,
          wire_bytes: request.wireBodyBytes ?? 0,
          inflated_bytes: request.inflatedBodyBytes ?? 0,
        },
        'telemetry request completed',
      )
    }
  })

  // 4. 统一错误处理器
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof TelemetryHttpError) {
      if (error.retryAfterMs !== undefined) {
        reply.header('retry-after', String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))))
      }
      return reply.code(error.statusCode).send({
        ok: false,
        request_id: request.id,
        error: {
          code: error.code,
          message: error.message,
          retryable: error.retryable,
          ...(error.retryAfterMs !== undefined ? { retry_after_ms: error.retryAfterMs } : {}),
        },
      })
    }

    const fastifyErr = error as {
      validation?: unknown
      statusCode?: number
      code?: string
      message?: string
    }

    if (fastifyErr.validation) {
      deps.metrics.eventsDroppedTotal.inc({ reason: 'schema' })
      return reply.code(400).send({
        ok: false,
        request_id: request.id,
        error: {
          code: ERROR_CODES.SCHEMA_VALIDATION_FAILED,
          message: fastifyErr.message ?? 'Request schema validation failed',
          retryable: false,
        },
      })
    }

    if (fastifyErr.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || fastifyErr.statusCode === 415) {
      return reply.code(415).send({
        ok: false,
        request_id: request.id,
        error: {
          code: ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
          message: 'Content-Type must be application/json or text/plain',
          retryable: false,
        },
      })
    }

    if (fastifyErr.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || fastifyErr.statusCode === 413) {
      return reply.code(413).send({
        ok: false,
        request_id: request.id,
        error: {
          code: ERROR_CODES.PAYLOAD_TOO_LARGE,
          message: 'Request payload too large',
          retryable: false,
        },
      })
    }

    deps.logger.error({ err: error, request_id: request.id }, 'unhandled telemetry server error')
    return reply.code(500).send({
      ok: false,
      request_id: request.id,
      error: {
        code: ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal telemetry server error',
        retryable: true,
      },
    })
  })

  // 5. 注册路由
  registerHealthRoutes(app, {
    config: deps.config,
    sink: deps.sink,
    eventRepo: deps.eventRepo,
    isShuttingDown: deps.isShuttingDown,
  })

  registerTelemetryRoutes(app, {
    config: deps.config,
    sink: deps.sink,
    feedbackRepo: deps.feedbackRepo,
    rateLimiter,
    countryResolver,
    metrics: deps.metrics,
    isShuttingDown: deps.isShuttingDown,
    now: nowFn,
  })

  registerPrivacyRoutes(app, {
    config: deps.config,
    privacyRepo: deps.privacyRepo,
    rateLimiter,
    metrics: deps.metrics,
    isShuttingDown: deps.isShuttingDown,
    now: nowFn,
  })

  registerAdminRoutes(app, {
    config: deps.config,
    sink: deps.sink,
    adminRepo: deps.adminRepo,
    now: nowFn,
  })

  return app
}

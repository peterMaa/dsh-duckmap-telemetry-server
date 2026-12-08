import type { FastifyInstance } from 'fastify'
import type { AppConfig } from '../config.js'
import { ERROR_CODES, SCHEMA_VERSION } from '../contracts/constants.js'
import {
  TelemetryBatchRequestSchema,
  type TelemetryBatchRequest,
} from '../contracts/events.schema.js'
import { FeedbackRequestSchema, type FeedbackRequest } from '../contracts/feedback.schema.js'
import {
  normalizeEvent,
  normalizeFeedback,
  type CountryResolver,
} from '../ingest/enricher.js'
import type { EventSink } from '../ingest/sink.js'
import type { FeedbackRepository, NormalizedEvent } from '../ingest/types.js'
import type { TelemetryMetrics } from '../observability/metrics.js'
import type { TelemetryRateLimiter } from '../security/rate-limiter.js'
import {
  isClientTsWithinWindow,
  isSentAtWithinWindow,
  validateEventSemantics,
} from '../security/sanitizer.js'
import { verifyClientSignature } from '../security/signature.js'

export interface TelemetryRouteDeps {
  config: AppConfig
  sink: EventSink
  feedbackRepo: FeedbackRepository
  rateLimiter: TelemetryRateLimiter
  countryResolver: CountryResolver
  metrics: TelemetryMetrics
  isShuttingDown: () => boolean
  now?: () => number
}

export function registerTelemetryRoutes(app: FastifyInstance, deps: TelemetryRouteDeps): void {
  const nowFn = deps.now ?? (() => Date.now())

  app.post<{ Body: TelemetryBatchRequest }>(
    '/v1/telemetry/events',
    {
      schema: {
        body: TelemetryBatchRequestSchema,
      },
    },
    async (request, reply) => {
      const serverTs = nowFn()

      if (deps.isShuttingDown()) {
        reply.header('retry-after', '5')
        return reply.code(503).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.SERVER_SHUTTING_DOWN,
            message: 'Telemetry server is shutting down; please retry later',
            retryable: true,
            retry_after_ms: 5000,
          },
        })
      }

      const body = request.body

      if (body.schema_version !== SCHEMA_VERSION) {
        deps.metrics.eventsDroppedTotal.inc({ reason: 'schema' }, body.events.length)
        return reply.code(400).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.UNSUPPORTED_SCHEMA_VERSION,
            message: `Unsupported schema_version: ${body.schema_version}`,
            retryable: false,
          },
        })
      }

      if (body.consent.granted !== true) {
        deps.metrics.eventsDroppedTotal.inc({ reason: 'consent' }, body.events.length)
        return reply.code(403).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.CONSENT_REQUIRED,
            message: 'Explicit user consent is required to ingest telemetry events',
            retryable: false,
          },
        })
      }

      if (body.events.length > deps.config.maxBatchEvents) {
        deps.metrics.eventsDroppedTotal.inc({ reason: 'batch_too_large' }, body.events.length)
        return reply.code(400).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.BATCH_TOO_LARGE,
            message: `Batch size exceeds maximum of ${deps.config.maxBatchEvents} events`,
            retryable: false,
          },
        })
      }

      const sig = verifyClientSignature(request, body.sent_at, {
        publicClientTag: deps.config.publicClientTag,
        requireSignature: deps.config.requireClientSignature,
      })
      if (!sig.ok) {
        deps.metrics.eventsDroppedTotal.inc({ reason: 'signature' }, body.events.length)
        return reply.code(403).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.INVALID_CLIENT_SIGNATURE,
            message: 'Invalid or missing telemetry client digest',
            retryable: false,
          },
        })
      }

      if (!isSentAtWithinWindow(body.sent_at, serverTs, deps.config.sentAtDriftMs)) {
        deps.metrics.eventsDroppedTotal.inc({ reason: 'ts_window' }, body.events.length)
        return reply.code(400).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.TIMESTAMP_OUT_OF_WINDOW,
            message: 'Envelope sent_at is outside the allowed server drift window',
            retryable: false,
          },
        })
      }

      const rawIp = request.ip
      const limit = deps.rateLimiter.checkEventsRequest(rawIp, body.uid, body.events.length)
      if (!limit.allowed) {
        deps.metrics.eventsDroppedTotal.inc({ reason: 'rate_limit' }, body.events.length)
        const retryAfterSec = Math.max(1, Math.ceil(limit.retryAfterMs / 1000))
        reply.header('retry-after', String(retryAfterSec))
        return reply.code(429).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.RATE_LIMITED,
            message: 'Too many telemetry requests; please back off',
            retryable: true,
            retry_after_ms: limit.retryAfterMs,
          },
        })
      }

      // Shadow Quarantine：返回 202 不暴露精确检测阈值，但静默丢弃零污染数据库
      if (limit.quarantine) {
        deps.metrics.eventsDroppedTotal.inc({ reason: 'quarantine' }, body.events.length)
        return reply.code(202).send({
          ok: true,
          request_id: request.id,
          accepted: body.events.length,
          rejected: 0,
          rejected_items: [],
          server_ts: serverTs,
        })
      }

      // 原始 IP 仅用于可选离线 ISO-2 国家码解析后即弃，绝不落库
      const countryCode = deps.countryResolver.resolve(rawIp)

      const validEvents: NormalizedEvent[] = []
      const rejectedItems: Array<{ index: number; event_id: string; code: string }> = []

      for (let i = 0; i < body.events.length; i++) {
        const ev = body.events[i]!
        const check = validateEventSemantics(ev, serverTs, {
          clientTsMaxPastMs: deps.config.clientTsMaxPastMs,
          clientTsMaxFutureMs: deps.config.clientTsMaxFutureMs,
        })

        if (!check.ok) {
          const reason =
            check.code === ERROR_CODES.TIMESTAMP_OUT_OF_WINDOW ? 'ts_window' : 'unknown_event'
          deps.metrics.eventsDroppedTotal.inc({ reason })
          rejectedItems.push({ index: i, event_id: ev.event_id, code: check.code })
          continue
        }

        validEvents.push(normalizeEvent(body, ev, serverTs, countryCode, deps.metrics))
      }

      if (validEvents.length > 0) {
        const enq = deps.sink.enqueue(validEvents)
        if (!enq.accepted) {
          reply.header('retry-after', '5')
          const code =
            enq.reason === 'shutting_down'
              ? ERROR_CODES.SERVER_SHUTTING_DOWN
              : ERROR_CODES.QUEUE_OVERLOADED
          return reply.code(503).send({
            ok: false,
            request_id: request.id,
            error: {
              code,
              message:
                code === ERROR_CODES.SERVER_SHUTTING_DOWN
                  ? 'Telemetry server is shutting down'
                  : 'Telemetry ingestion queue is temporarily full',
              retryable: true,
              retry_after_ms: 5000,
            },
          })
        }

        for (const ev of validEvents) {
          deps.metrics.eventsIngestedTotal.inc({
            event_type: ev.event_type,
            plugin_version: ev.plugin_version,
          })
        }
      }

      return reply.code(202).send({
        ok: true,
        request_id: request.id,
        accepted: validEvents.length,
        rejected: rejectedItems.length,
        rejected_items: rejectedItems,
        server_ts: serverTs,
      })
    },
  )

  app.post<{ Body: FeedbackRequest }>(
    '/v1/telemetry/feedback',
    {
      schema: {
        body: FeedbackRequestSchema,
      },
    },
    async (request, reply) => {
      const serverTs = nowFn()

      if (deps.isShuttingDown()) {
        reply.header('retry-after', '5')
        return reply.code(503).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.SERVER_SHUTTING_DOWN,
            message: 'Telemetry server is shutting down',
            retryable: true,
            retry_after_ms: 5000,
          },
        })
      }

      const body = request.body

      if (body.schema_version !== SCHEMA_VERSION) {
        return reply.code(400).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.UNSUPPORTED_SCHEMA_VERSION,
            message: `Unsupported schema_version: ${body.schema_version}`,
            retryable: false,
          },
        })
      }

      const sig = verifyClientSignature(request, body.sent_at, {
        publicClientTag: deps.config.publicClientTag,
        requireSignature: deps.config.requireClientSignature,
      })
      if (!sig.ok) {
        return reply.code(403).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.INVALID_CLIENT_SIGNATURE,
            message: 'Invalid or missing telemetry client digest',
            retryable: false,
          },
        })
      }

      if (
        !isSentAtWithinWindow(body.sent_at, serverTs, deps.config.sentAtDriftMs) ||
        !isClientTsWithinWindow(body.client_ts, serverTs, {
          clientTsMaxPastMs: deps.config.clientTsMaxPastMs,
          clientTsMaxFutureMs: deps.config.clientTsMaxFutureMs,
        })
      ) {
        return reply.code(400).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.TIMESTAMP_OUT_OF_WINDOW,
            message: 'Feedback timestamp is outside allowed window',
            retryable: false,
          },
        })
      }

      const limit = deps.rateLimiter.checkFeedbackRequest(request.ip, body.uid)
      if (!limit.allowed) {
        const retryAfterSec = Math.max(1, Math.ceil(limit.retryAfterMs / 1000))
        reply.header('retry-after', String(retryAfterSec))
        return reply.code(429).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.RATE_LIMITED,
            message: 'Feedback rate limit exceeded; please try again later',
            retryable: true,
            retry_after_ms: limit.retryAfterMs,
          },
        })
      }

      const normalized = normalizeFeedback(body, serverTs)
      if (normalized.comment.length === 0) {
        return reply.code(400).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.SCHEMA_VALIDATION_FAILED,
            message: 'Feedback comment cannot be blank',
            retryable: false,
          },
        })
      }

      // 显式反馈仅写 telemetry_feedback，绝不写入 telemetry_users（保护未开启遥测用户隔离）
      await deps.feedbackRepo.insertFeedback(normalized)
      deps.metrics.feedbackSubmittedTotal.inc({ category: normalized.category })

      return reply.code(201).send({
        ok: true,
        request_id: request.id,
        feedback_id: normalized.feedback_id,
        server_ts: serverTs,
      })
    },
  )
}

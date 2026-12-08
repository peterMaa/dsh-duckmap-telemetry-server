import type { FastifyInstance } from 'fastify'
import type { AppConfig } from '../config.js'
import { ERROR_CODES, SCHEMA_VERSION } from '../contracts/constants.js'
import {
  PrivacyDeleteRequestSchema,
  type PrivacyDeleteRequest,
} from '../contracts/privacy.schema.js'
import type { PrivacyRepository } from '../ingest/types.js'
import type { TelemetryMetrics } from '../observability/metrics.js'
import type { TelemetryRateLimiter } from '../security/rate-limiter.js'
import { isSentAtWithinWindow } from '../security/sanitizer.js'
import { verifyClientSignature } from '../security/signature.js'

export interface PrivacyRouteDeps {
  config: AppConfig
  privacyRepo: PrivacyRepository
  rateLimiter: TelemetryRateLimiter
  metrics: TelemetryMetrics
  isShuttingDown: () => boolean
  now?: () => number
}

export function registerPrivacyRoutes(app: FastifyInstance, deps: PrivacyRouteDeps): void {
  const nowFn = deps.now ?? (() => Date.now())

  app.post<{ Body: PrivacyDeleteRequest }>(
    '/v1/telemetry/privacy/delete',
    {
      schema: {
        body: PrivacyDeleteRequestSchema,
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

      if (!isSentAtWithinWindow(body.sent_at, serverTs, deps.config.sentAtDriftMs)) {
        return reply.code(400).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.TIMESTAMP_OUT_OF_WINDOW,
            message: 'Request sent_at is outside allowed drift window',
            retryable: false,
          },
        })
      }

      const limit = deps.rateLimiter.checkPrivacyDeleteRequest(request.ip)
      if (!limit.allowed) {
        const retryAfterSec = Math.max(1, Math.ceil(limit.retryAfterMs / 1000))
        reply.header('retry-after', String(retryAfterSec))
        return reply.code(429).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.RATE_LIMITED,
            message: 'Too many privacy deletion requests; please try again later',
            retryable: true,
            retry_after_ms: limit.retryAfterMs,
          },
        })
      }

      const res = await deps.privacyRepo.requestDeletion(
        body.uid,
        body.deletion_secret,
        serverTs,
      )

      if (!res.matched) {
        // 统一不可枚举错误，防止攻击者探测特定 uid 是否存在于库中
        return reply.code(403).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.INVALID_DELETION_SECRET,
            message: 'Deletion credentials could not be verified',
            retryable: false,
          },
        })
      }

      deps.metrics.deletionJobsCreatedTotal.inc()

      return reply.code(202).send({
        ok: true,
        request_id: request.id,
        job_id: res.jobId,
        status: res.status ?? 'pending',
        server_ts: serverTs,
      })
    },
  )
}

import { createHash, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { AppConfig } from '../config.js'
import { ERROR_CODES, FEEDBACK_CATEGORIES } from '../contracts/constants.js'
import type { EventSink } from '../ingest/sink.js'
import type { AdminRepository } from '../ingest/types.js'
import { renderAdminHtml } from './admin-ui.js'

export interface AdminRouteDeps {
  config: AppConfig
  sink: EventSink
  adminRepo?: AdminRepository
  now?: () => number
}

const VALID_FEEDBACK_CATEGORIES = new Set<string>(FEEDBACK_CATEGORIES)
const AUTH_WINDOW_MS = 10 * 60 * 1000
const MAX_AUTH_FAILURES_PER_WINDOW = 15

function sha256Buf(input: string): Buffer {
  return createHash('sha256').update(input, 'utf8').digest()
}

function constantTimeTokenMatch(expected: string, actual: string): boolean {
  if (!expected || !actual) return false
  return timingSafeEqual(sha256Buf(expected), sha256Buf(actual))
}

function extractAdminToken(request: FastifyRequest): string {
  const auth = request.headers.authorization
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim())
    if (m && m[1]) return m[1].trim()
  }
  const headerToken = request.headers['x-admin-token']
  if (typeof headerToken === 'string' && headerToken.trim() !== '') {
    return headerToken.trim()
  }
  return ''
}

function applySecurityHeaders(reply: FastifyReply, isHtml = false): void {
  reply.header('cache-control', 'no-store')
  reply.header('x-frame-options', 'DENY')
  reply.header('x-content-type-options', 'nosniff')
  reply.header('referrer-policy', 'no-referrer')
  if (isHtml) {
    reply.header(
      'content-security-policy',
      "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    )
  }
}

export function registerAdminRoutes(app: FastifyInstance, deps: AdminRouteDeps): void {
  const adminToken = deps.config.adminToken?.trim()
  if (!adminToken || !deps.adminRepo) {
    // 默认 Fail-Closed：未配置 ADMIN_TOKEN 时不暴露任何 /admin 路由
    return
  }

  const adminRepo = deps.adminRepo
  const nowFn = deps.now ?? (() => Date.now())
  const failedAuthByIp = new Map<string, { count: number; resetAt: number }>()

  const checkAuth = (request: FastifyRequest, reply: FastifyReply): boolean => {
    applySecurityHeaders(reply, false)
    const now = nowFn()
    const ipKey = createHash('sha256')
      .update(`${request.ip || 'unknown'}:admin`)
      .digest('hex')
      .slice(0, 24)

    const existing = failedAuthByIp.get(ipKey)
    if (existing && now < existing.resetAt && existing.count >= MAX_AUTH_FAILURES_PER_WINDOW) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000))
      reply.header('retry-after', String(retryAfterSec))
      reply.code(429).send({
        ok: false,
        request_id: request.id,
        error: {
          code: ERROR_CODES.RATE_LIMITED,
          message: 'Too many failed admin authentication attempts; try again later',
          retryable: true,
          retry_after_ms: retryAfterSec * 1000,
        },
      })
      return false
    }

    const supplied = extractAdminToken(request)
    if (!constantTimeTokenMatch(adminToken, supplied)) {
      if (!existing || now >= existing.resetAt) {
        if (failedAuthByIp.size > 4096) failedAuthByIp.clear()
        failedAuthByIp.set(ipKey, { count: 1, resetAt: now + AUTH_WINDOW_MS })
      } else {
        existing.count += 1
      }
      reply.code(401).send({
        ok: false,
        request_id: request.id,
        error: {
          code: ERROR_CODES.ADMIN_UNAUTHORIZED,
          message: 'Invalid or missing admin token',
          retryable: false,
        },
      })
      return false
    }

    failedAuthByIp.delete(ipKey)
    return true
  }

  const html = renderAdminHtml(deps.config.appVersion)

  app.get('/admin', async (_request, reply) => {
    applySecurityHeaders(reply, true)
    return reply.type('text/html; charset=utf-8').send(html)
  })

  app.get('/admin/', async (_request, reply) => {
    applySecurityHeaders(reply, true)
    return reply.type('text/html; charset=utf-8').send(html)
  })

  app.get<{ Querystring: { days?: string } }>('/admin/api/overview', async (request, reply) => {
    if (!checkAuth(request, reply)) return
    const rawDays = Number(request.query.days ?? '30')
    const days = Number.isFinite(rawDays) ? Math.min(90, Math.max(1, Math.trunc(rawDays))) : 30

    const overview = await adminRepo.getOverview(days)
    return reply.code(200).send({
      ok: true,
      server: {
        version: deps.config.appVersion,
        uptime_s: Math.floor(process.uptime()),
        queue: deps.sink.getStats(),
      },
      data: overview,
    })
  })

  app.get<{
    Querystring: { status?: string; category?: string; q?: string; page?: string; limit?: string }
  }>('/admin/api/feedback', async (request, reply) => {
    if (!checkAuth(request, reply)) return

    let status: 0 | 1 | 2 | 3 | undefined
    const rawStatus = request.query.status?.trim()
    if (rawStatus !== undefined && rawStatus !== '' && rawStatus !== 'all') {
      const parsed = Number(rawStatus)
      if (parsed !== 0 && parsed !== 1 && parsed !== 2 && parsed !== 3) {
        return reply.code(400).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.SCHEMA_VALIDATION_FAILED,
            message: 'status must be one of all, 0, 1, 2, 3',
            retryable: false,
          },
        })
      }
      status = parsed
    }

    const rawCat = request.query.category?.trim()
    const category =
      rawCat && rawCat !== 'all' && VALID_FEEDBACK_CATEGORIES.has(rawCat) ? rawCat : undefined
    const q = request.query.q?.trim().slice(0, 100) || undefined
    const rawPage = Number(request.query.page ?? '1')
    const rawLimit = Number(request.query.limit ?? '20')
    const page = Number.isFinite(rawPage) ? Math.max(1, Math.trunc(rawPage)) : 1
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 20

    const result = await adminRepo.listFeedback({ status, category, q, page, limit })
    return reply.code(200).send({
      ok: true,
      data: result,
    })
  })

  app.patch<{ Params: { id: string }; Body: { triage_status?: unknown } }>(
    '/admin/api/feedback/:id/triage',
    async (request, reply) => {
      if (!checkAuth(request, reply)) return

      const id = Number(request.params.id)
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.SCHEMA_VALIDATION_FAILED,
            message: 'Invalid feedback id',
            retryable: false,
          },
        })
      }

      const nextStatus = request.body?.triage_status
      if (nextStatus !== 0 && nextStatus !== 1 && nextStatus !== 2 && nextStatus !== 3) {
        return reply.code(400).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.SCHEMA_VALIDATION_FAILED,
            message: 'triage_status must be 0, 1, 2, or 3',
            retryable: false,
          },
        })
      }

      const updated = await adminRepo.updateFeedbackTriage(id, nextStatus)
      if (!updated) {
        return reply.code(404).send({
          ok: false,
          request_id: request.id,
          error: {
            code: ERROR_CODES.SCHEMA_VALIDATION_FAILED,
            message: 'Feedback record not found',
            retryable: false,
          },
        })
      }

      return reply.code(200).send({
        ok: true,
        id,
        triage_status: nextStatus,
      })
    },
  )
}

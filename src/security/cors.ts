import type { FastifyReply, FastifyRequest } from 'fastify'
import { ERROR_CODES } from '../contracts/constants.js'

const LOOPBACK_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i

export interface CorsPolicy {
  allowedOrigins: ReadonlySet<string>
}

export function createCorsPolicy(origins: string[]): CorsPolicy {
  const normalized = new Set<string>()
  for (const o of origins) {
    const trimmed = o.trim().replace(/\/+$/, '')
    if (trimmed && trimmed.toLowerCase() !== 'null' && trimmed !== '*') {
      normalized.add(trimmed.toLowerCase())
    }
  }
  return { allowedOrigins: normalized }
}

/**
 * 严格 CORS 判定：
 * - 无 Origin 头（Node.js Host 进程直连）→ 放行
 * - Origin: null（沙箱 iframe / file:// / Electron null origin）→ 明确拒绝
 * - 命中回环地址或白名单配置 → 放行（严禁 Access-Control-Allow-Credentials）
 */
export function evaluateOrigin(
  originHeader: string | undefined,
  policy: CorsPolicy,
): { allowed: boolean; echoOrigin?: string } {
  if (originHeader === undefined || originHeader === '') {
    return { allowed: true }
  }
  const trimmed = originHeader.trim()
  if (trimmed.toLowerCase() === 'null') {
    return { allowed: false }
  }
  if (LOOPBACK_ORIGIN_RE.test(trimmed)) {
    return { allowed: true, echoOrigin: trimmed }
  }
  if (policy.allowedOrigins.has(trimmed.toLowerCase().replace(/\/+$/, ''))) {
    return { allowed: true, echoOrigin: trimmed }
  }
  return { allowed: false }
}

export function applyCorsHook(policy: CorsPolicy) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const originHeader =
      typeof request.headers.origin === 'string' ? request.headers.origin : undefined
    const check = evaluateOrigin(originHeader, policy)

    if (!check.allowed) {
      return reply.code(403).send({
        ok: false,
        request_id: request.id,
        error: {
          code: ERROR_CODES.ORIGIN_NOT_ALLOWED,
          message: 'Origin is not allowed by telemetry CORS policy',
          retryable: false,
        },
      })
    }

    if (check.echoOrigin) {
      reply.header('access-control-allow-origin', check.echoOrigin)
      reply.header('vary', 'Origin')
      reply.header('access-control-allow-methods', 'POST, OPTIONS')
      reply.header(
        'access-control-allow-headers',
        'Content-Type, Content-Encoding, X-Telemetry-Client, X-Telemetry-Digest',
      )
      reply.header('access-control-max-age', '86400')
    }

    if (request.method === 'OPTIONS') {
      return reply.code(204).send()
    }
  }
}

import crypto from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { APP_ID } from '../contracts/constants.js'

/**
 * 计算与客户端 100% 一致的轻量摘要：
 * sha256(uncompressedUtf8JsonBody + "." + sent_at + "." + PUBLIC_CLIENT_TAG)
 */
export function computeTelemetryDigest(
  uncompressedUtf8JsonBody: string,
  sentAt: number,
  publicClientTag: string,
): string {
  return crypto
    .createHash('sha256')
    .update(`${uncompressedUtf8JsonBody}.${sentAt}.${publicClientTag}`, 'utf8')
    .digest('hex')
}

export function verifyClientSignature(
  request: FastifyRequest,
  sentAt: number,
  opts: { publicClientTag: string; requireSignature: boolean },
): { ok: boolean; reason?: string } {
  const clientHeader =
    typeof request.headers['x-telemetry-client'] === 'string'
      ? request.headers['x-telemetry-client'].trim()
      : ''

  if (clientHeader && !clientHeader.startsWith(`${APP_ID}/`)) {
    return { ok: false, reason: 'invalid_client_header' }
  }

  if (!opts.requireSignature) {
    return { ok: true }
  }

  const digestHeader =
    typeof request.headers['x-telemetry-digest'] === 'string'
      ? request.headers['x-telemetry-digest'].trim().toLowerCase()
      : ''

  if (!/^[a-f0-9]{64}$/.test(digestHeader)) {
    return { ok: false, reason: 'missing_or_malformed_digest' }
  }

  const rawBody = request.rawJsonBody
  if (typeof rawBody !== 'string') {
    return { ok: false, reason: 'missing_raw_body' }
  }

  const expected = computeTelemetryDigest(rawBody, sentAt, opts.publicClientTag)
  const expectedBuf = Buffer.from(expected, 'hex')
  const actualBuf = Buffer.from(digestHeader, 'hex')

  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return { ok: false, reason: 'digest_mismatch' }
  }

  return { ok: true }
}

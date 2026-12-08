import crypto from 'node:crypto'
import { EVENT_STATUS_CODE } from '../contracts/constants.js'
import type { TelemetryBatchRequest, TelemetryEventInput } from '../contracts/events.schema.js'
import type { FeedbackRequest } from '../contracts/feedback.schema.js'
import type { TelemetryMetrics } from '../observability/metrics.js'
import { sanitizeFeedbackComment, sanitizeProperties } from '../security/sanitizer.js'
import type { NormalizedEvent, NormalizedFeedback } from './types.js'

export interface CountryResolver {
  resolve(rawIp: string): string
}

export const noopCountryResolver: CountryResolver = {
  resolve: () => '',
}

/**
 * 纯确定性 UTC 日期 YYYY-MM-DD（基于经时间窗校验后的 client_ts，严禁使用动态 server_date 钳制）
 */
export function formatUtcDate(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10)
}

/**
 * UTC DATETIME(3) 字符串：YYYY-MM-DD HH:MM:SS.mmm
 */
export function formatMysqlUtcDateTime3(tsMs: number): string {
  const iso = new Date(tsMs).toISOString()
  return `${iso.slice(0, 10)} ${iso.slice(11, 23)}`
}

/**
 * RFC 9562 UUIDv7（时间有序，适合 request_id 与 deletion job_id）
 */
export function generateUuidV7(nowMs: number = Date.now()): string {
  const bytes = crypto.randomBytes(16)
  const ts = BigInt(nowMs)
  bytes[0] = Number((ts >> 40n) & 0xffn)
  bytes[1] = Number((ts >> 32n) & 0xffn)
  bytes[2] = Number((ts >> 24n) & 0xffn)
  bytes[3] = Number((ts >> 16n) & 0xffn)
  bytes[4] = Number((ts >> 8n) & 0xffn)
  bytes[5] = Number(ts & 0xffn)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80

  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function normalizeEvent(
  envelope: TelemetryBatchRequest,
  ev: TelemetryEventInput,
  serverTsMs: number,
  countryCode: string,
  metrics?: TelemetryMetrics,
): NormalizedEvent {
  const sanitizedProps = sanitizeProperties(ev.properties, metrics)
  const propsBytes = sanitizedProps ? Buffer.byteLength(JSON.stringify(sanitizedProps), 'utf8') : 0

  return {
    event_id: ev.event_id,
    event_date: formatUtcDate(ev.client_ts),
    uid: envelope.uid,
    deletion_token_hash: envelope.deletion_token_hash ?? null,
    consent_version: envelope.consent.version,
    session_id: ev.session_id ?? '',
    event_source: ev.event_source,
    event_type: ev.event_type,
    event_name: ev.event_name,
    dsh_version: envelope.env.dsh_version,
    plugin_version: envelope.env.plugin_version,
    model_provider: ev.model_provider ?? '',
    model_name: ev.model_name ?? '',
    os_name: envelope.env.os,
    os_arch: envelope.env.arch,
    locale: envelope.env.locale,
    country_code: countryCode.length === 2 ? countryCode.toUpperCase() : '',
    status: EVENT_STATUS_CODE[ev.status],
    error_code: ev.error_code ?? '',
    duration_ms: ev.duration_ms ?? null,
    properties: sanitizedProps,
    client_ts_ms: ev.client_ts,
    server_ts_ms: serverTsMs,
    approx_bytes: 512 + propsBytes,
  }
}

export function normalizeFeedback(
  req: FeedbackRequest,
  serverTsMs: number,
): NormalizedFeedback {
  return {
    feedback_id: req.feedback_id,
    uid: req.uid,
    session_id: req.session_id ?? '',
    category: req.category,
    rating: req.rating ?? null,
    comment: sanitizeFeedbackComment(req.comment),
    context_tags: req.context_tags && req.context_tags.length > 0 ? req.context_tags : null,
    dsh_version: req.env.dsh_version,
    plugin_version: req.env.plugin_version,
    model_provider: req.model_provider ?? '',
    model_name: req.model_name ?? '',
    os_name: req.env.os,
    locale: req.env.locale,
    client_ts_ms: req.client_ts,
    server_ts_ms: serverTsMs,
  }
}

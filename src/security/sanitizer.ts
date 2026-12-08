import { ERROR_CODES, isWhitelistedEvent } from '../contracts/constants.js'
import type { TelemetryEventInput } from '../contracts/events.schema.js'
import type { TelemetryMetrics } from '../observability/metrics.js'

const MAX_PROP_KEYS = 24
const MAX_PROP_KEY_LEN = 48
const MAX_PROP_STR_LEN = 256
const MAX_PROP_BYTES = 4096

const VALID_PROP_KEY_RE = /^[a-zA-Z0-9_.-]{1,48}$/

// 二级兜底敏感键名黑名单（防止旧版或魔改客户端误采隐私入库）
const SENSITIVE_KEY_RE =
  /(prompt|message|user_?input|assistant|content|api[_-]?key|secret|token|password|passwd|cookie|authorization|bearer|credential|email|phone|mobile|ssn|id[_-]?card|home_?dir|abs_?path|file_?path|workspace_?path|sql|query|dsn|connection_?string)/i

// 敏感值特征：绝对路径、常见密钥前缀、邮箱、高精度经纬度串
const ABS_UNIX_PATH_RE = /(^|[\s"'])\/(Users|home|root|var|etc|opt|private|Volumes)\/[^\s"']+/i
const ABS_WIN_PATH_RE = /[A-Za-z]:\\[^\s"']+/
const API_KEY_VALUE_RE = /\b(sk-[a-zA-Z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|ghp_[0-9A-Za-z]{20,}|Bearer\s+[a-zA-Z0-9._-]{16,})\b/
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/
const HIGH_PREC_COORD_RE = /[-+]?\d{1,3}\.\d{5,}\s*,\s*[-+]?\d{1,3}\.\d{5,}/
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g

export type FlatPropertyValue = string | number | boolean | null
export type SanitizedProperties = Record<string, FlatPropertyValue>

export interface TimeWindowConfig {
  sentAtDriftMs: number
  clientTsMaxPastMs: number
  clientTsMaxFutureMs: number
}

export function isSentAtWithinWindow(
  sentAt: number,
  serverTs: number,
  driftMs: number,
): boolean {
  return Number.isFinite(sentAt) && Math.abs(serverTs - sentAt) <= driftMs
}

export function isClientTsWithinWindow(
  clientTs: number,
  serverTs: number,
  cfg: { clientTsMaxPastMs: number; clientTsMaxFutureMs: number },
): boolean {
  if (!Number.isFinite(clientTs)) return false
  return (
    clientTs >= serverTs - cfg.clientTsMaxPastMs &&
    clientTs <= serverTs + cfg.clientTsMaxFutureMs
  )
}

export function validateEventSemantics(
  event: TelemetryEventInput,
  serverTs: number,
  timeCfg: { clientTsMaxPastMs: number; clientTsMaxFutureMs: number },
): { ok: true } | { ok: false; code: string } {
  if (!isWhitelistedEvent(event.event_type, event.event_name)) {
    return { ok: false, code: ERROR_CODES.UNKNOWN_EVENT_NAME }
  }
  if (!isClientTsWithinWindow(event.client_ts, serverTs, timeCfg)) {
    return { ok: false, code: ERROR_CODES.TIMESTAMP_OUT_OF_WINDOW }
  }
  return { ok: true }
}

export function sanitizeProperties(
  raw: Record<string, unknown> | null | undefined,
  metrics?: TelemetryMetrics,
): SanitizedProperties | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }

  const out: SanitizedProperties = {}
  let keyCount = 0

  for (const [key, val] of Object.entries(raw)) {
    if (keyCount >= MAX_PROP_KEYS) {
      metrics?.piiFieldsStrippedTotal.inc({ reason: 'max_keys' })
      break
    }

    if (key.length === 0 || key.length > MAX_PROP_KEY_LEN || !VALID_PROP_KEY_RE.test(key)) {
      metrics?.piiFieldsStrippedTotal.inc({ reason: 'invalid_key' })
      continue
    }

    if (SENSITIVE_KEY_RE.test(key)) {
      metrics?.piiFieldsStrippedTotal.inc({ reason: 'sensitive_key' })
      continue
    }

    if (val === null) {
      out[key] = null
      keyCount++
      continue
    }

    if (typeof val === 'boolean') {
      out[key] = val
      keyCount++
      continue
    }

    if (typeof val === 'number') {
      if (Number.isFinite(val)) {
        out[key] = val
        keyCount++
      } else {
        metrics?.piiFieldsStrippedTotal.inc({ reason: 'invalid_value' })
      }
      continue
    }

    if (typeof val === 'string') {
      const cleaned = val.replace(CONTROL_CHARS_RE, '').trim()
      if (
        ABS_UNIX_PATH_RE.test(cleaned) ||
        ABS_WIN_PATH_RE.test(cleaned) ||
        API_KEY_VALUE_RE.test(cleaned) ||
        EMAIL_RE.test(cleaned) ||
        HIGH_PREC_COORD_RE.test(cleaned)
      ) {
        metrics?.piiFieldsStrippedTotal.inc({ reason: 'sensitive_value' })
        continue
      }
      const truncated =
        cleaned.length > MAX_PROP_STR_LEN ? cleaned.slice(0, MAX_PROP_STR_LEN) : cleaned
      out[key] = truncated
      keyCount++
      continue
    }

    // 拒绝嵌套对象/数组（仅允许扁平 KV）
    metrics?.piiFieldsStrippedTotal.inc({ reason: 'non_flat_value' })
  }

  if (keyCount === 0) return null

  // 保证序列化总大小 <= 4096 字节
  let serialized = JSON.stringify(out)
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PROP_BYTES) {
    const keys = Object.keys(out)
    while (keys.length > 0 && Buffer.byteLength(serialized, 'utf8') > MAX_PROP_BYTES) {
      const dropKey = keys.pop()!
      delete out[dropKey]
      metrics?.piiFieldsStrippedTotal.inc({ reason: 'max_bytes' })
      serialized = JSON.stringify(out)
    }
    if (keys.length === 0) return null
  }

  return out
}

export function sanitizeFeedbackComment(raw: string): string {
  // 保留换行和制表符，去除其余不可见控制字符
  const cleaned = raw.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim()
  return cleaned.length > 1000 ? cleaned.slice(0, 1000) : cleaned
}

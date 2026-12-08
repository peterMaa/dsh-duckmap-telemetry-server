import type {
  EventSource,
  EventType,
  FeedbackCategory,
  OsArch,
  OsName,
} from '../contracts/constants.js'
import type { SanitizedProperties } from '../security/sanitizer.js'

export interface NormalizedEvent {
  event_id: string
  event_date: string // 纯确定性 UTC_DATE(client_ts): YYYY-MM-DD
  uid: string
  deletion_token_hash: string | null
  consent_version: string
  session_id: string // 非会话事件为空串 ''
  event_source: EventSource
  event_type: EventType
  event_name: string
  dsh_version: string
  plugin_version: string
  model_provider: string
  model_name: string
  os_name: OsName
  os_arch: OsArch
  locale: string
  country_code: string
  status: 0 | 1 | 2 // 0=error, 1=ok, 2=canceled
  error_code: string
  duration_ms: number | null
  properties: SanitizedProperties | null
  client_ts_ms: number
  server_ts_ms: number
  approx_bytes: number
}

export interface NormalizedFeedback {
  feedback_id: string
  uid: string
  session_id: string
  category: FeedbackCategory
  rating: number | null
  comment: string
  context_tags: string[] | null
  dsh_version: string
  plugin_version: string
  model_provider: string
  model_name: string
  os_name: OsName
  locale: string
  client_ts_ms: number
  server_ts_ms: number
}

export interface BatchWriteStats {
  received: number
  insertedEvents: number
  dedupedEvents: number
}

export interface EventRepository {
  writeBatch(events: NormalizedEvent[]): Promise<BatchWriteStats>
  ping(): Promise<boolean>
}

export interface FeedbackRepository {
  insertFeedback(feedback: NormalizedFeedback): Promise<{ inserted: boolean }>
}

export interface PrivacyDeleteResult {
  matched: boolean
  jobId?: string
  status?: 'pending' | 'running'
}

export interface PrivacyRepository {
  requestDeletion(uid: string, deletionSecret: string, serverTsMs: number): Promise<PrivacyDeleteResult>
}

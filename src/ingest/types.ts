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

export interface AdminOverviewData {
  days: number
  summary: {
    dau: number
    wau: number
    mau: number
    stickiness_pct: number
    total_opted_in_users: number
    window_sessions: number
    window_events: number
    tool_calls: number
    tool_error_rate_pct: number
    open_feedback_count: number
    pending_deletions_count: number
  }
  daily_trend: Array<{
    date: string
    dau: number
    sessions: number
    events: number
    errors: number
  }>
  models: Array<{
    model_provider: string
    model_name: string
    session_count: number
    session_share_pct: number
    active_users: number
    gis_mode_rate_pct: number
    export_conv_pct: number
    tool_error_rate_pct: number
  }>
  versions: Array<{
    dsh_version: string
    plugin_version: string
    active_users: number
    user_share_pct: number
  }>
  features: Array<{
    event_type: string
    event_name: string
    total_calls: number
    success_rate_pct: number
    p95_duration_ms: number | null
  }>
  tools: Array<{
    tool_name: string
    total_calls: number
    success_rate_pct: number
    p95_duration_ms: number | null
  }>
  errors: Array<{
    error_code: string
    event_name: string
    occurrences: number
    affected_users: number
  }>
  platforms: Array<{
    os_name: string
    os_arch: string
    active_users: number
  }>
  recent_events: Array<{
    event_id: string
    uid_preview: string
    event_source: string
    event_type: string
    event_name: string
    dsh_version: string
    plugin_version: string
    model_provider: string
    model_name: string
    status: number
    duration_ms: number | null
    error_code: string
    server_ts: string
  }>
}

export interface AdminFeedbackItem {
  id: number
  feedback_id: string
  uid_preview: string
  session_id: string
  category: string
  rating: number | null
  comment: string
  context_tags: string[]
  dsh_version: string
  plugin_version: string
  model_provider: string
  model_name: string
  os_name: string
  locale: string
  triage_status: 0 | 1 | 2 | 3
  client_ts: string
  server_ts: string
}

export interface AdminFeedbackListQuery {
  status?: 0 | 1 | 2 | 3
  category?: string
  q?: string
  page: number
  limit: number
}

export interface AdminFeedbackListResult {
  items: AdminFeedbackItem[]
  total: number
  page: number
  limit: number
  counts_by_status: Record<'0' | '1' | '2' | '3', number>
}

export interface AdminRepository {
  getOverview(days: number): Promise<AdminOverviewData>
  listFeedback(query: AdminFeedbackListQuery): Promise<AdminFeedbackListResult>
  updateFeedbackTriage(id: number, triageStatus: 0 | 1 | 2 | 3): Promise<boolean>
}

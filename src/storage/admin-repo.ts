import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type {
  AdminFeedbackItem,
  AdminFeedbackListQuery,
  AdminFeedbackListResult,
  AdminOverviewData,
  AdminRepository,
} from '../ingest/types.js'

function maskUid(uid: unknown): string {
  const s = typeof uid === 'string' ? uid.trim() : ''
  if (s.length <= 12) return s || 'unknown'
  return `${s.slice(0, 8)}…${s.slice(-4)}`
}

function toNum(v: unknown, fallback = 0): number {
  if (v === null || v === undefined || v === '') return fallback
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function toNullableNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function parseStringArray(v: unknown): string[] {
  if (Array.isArray(v)) {
    return v.filter((x): x is string => typeof x === 'string')
  }
  if (typeof v === 'string' && v.trim() !== '') {
    try {
      const parsed = JSON.parse(v)
      if (Array.isArray(parsed)) {
        return parsed.filter((x): x is string => typeof x === 'string')
      }
    } catch {
      return []
    }
  }
  return []
}

function formatDateYmd(d: Date): string {
  return d.toISOString().slice(0, 10)
}

export class MysqlAdminRepository implements AdminRepository {
  private readonly pool: Pool

  constructor(pool: Pool) {
    this.pool = pool
  }

  async getOverview(days: number): Promise<AdminOverviewData> {
    const safeDays = Math.min(90, Math.max(1, Math.trunc(days)))
    const now = new Date()
    const todayUtc = formatDateYmd(now)
    const startUtc = formatDateYmd(new Date(now.getTime() - (safeDays - 1) * 86_400_000))
    const d7StartUtc = formatDateYmd(new Date(now.getTime() - 6 * 86_400_000))
    const d30StartUtc = formatDateYmd(new Date(now.getTime() - 29 * 86_400_000))

    const [
      [dauRows],
      [userTotalRows],
      [sessionAggRows],
      [eventAggRows],
      [openFeedbackRows],
      [pendingDelRows],
      [dailyDauRows],
      [dailySessionRows],
      [dailyEventRows],
      [modelRows],
      [versionRows],
      [featureRows],
      [toolRows],
      [errorRows],
      [platformRows],
      [recentRows],
    ] = await Promise.all([
      this.pool.query<RowDataPacket[]>(
        `SELECT
           COUNT(DISTINCT CASE WHEN active_date = ? THEN uid END) AS dau,
           COUNT(DISTINCT CASE WHEN active_date >= ? THEN uid END) AS wau,
           COUNT(DISTINCT uid) AS mau
         FROM telemetry_user_daily_active
         WHERE active_date >= ? AND active_date <= ?`,
        [todayUtc, d7StartUtc, d30StartUtc, todayUtc],
      ),
      this.pool.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt FROM telemetry_users WHERE consent_status = 1`,
      ),
      this.pool.query<RowDataPacket[]>(
        `SELECT
           COUNT(*) AS window_sessions,
           COALESCE(SUM(tool_call_count), 0) AS tool_calls,
           COALESCE(SUM(tool_error_count), 0) AS tool_errors
         FROM telemetry_sessions
         WHERE session_date >= ? AND session_date <= ?`,
        [startUtc, todayUtc],
      ),
      this.pool.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS window_events
         FROM telemetry_events
         WHERE event_date >= ? AND event_date <= ?`,
        [startUtc, todayUtc],
      ),
      this.pool.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt FROM telemetry_feedback WHERE triage_status = 0`,
      ),
      this.pool.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt FROM telemetry_deletion_jobs WHERE status IN (0, 1)`,
      ),
      this.pool.query<RowDataPacket[]>(
        `SELECT active_date AS dt, COUNT(*) AS dau
         FROM telemetry_user_daily_active
         WHERE active_date >= ? AND active_date <= ?
         GROUP BY active_date
         ORDER BY active_date ASC`,
        [startUtc, todayUtc],
      ),
      this.pool.query<RowDataPacket[]>(
        `SELECT session_date AS dt, COUNT(*) AS sessions
         FROM telemetry_sessions
         WHERE session_date >= ? AND session_date <= ?
         GROUP BY session_date
         ORDER BY session_date ASC`,
        [startUtc, todayUtc],
      ),
      this.pool.query<RowDataPacket[]>(
        `SELECT event_date AS dt, COUNT(*) AS events, SUM(status = 0) AS errors
         FROM telemetry_events
         WHERE event_date >= ? AND event_date <= ?
         GROUP BY event_date
         ORDER BY event_date ASC`,
        [startUtc, todayUtc],
      ),
      this.pool.query<RowDataPacket[]>(
        `SELECT
           COALESCE(NULLIF(model_provider, ''), 'unknown') AS model_provider,
           COALESCE(NULLIF(model_name, ''), 'unknown') AS model_name,
           COUNT(*) AS session_count,
           COUNT(DISTINCT uid) AS active_users,
           ROUND(SUM(used_gis_mode) * 100.0 / NULLIF(COUNT(*), 0), 2) AS gis_mode_rate_pct,
           ROUND(SUM(has_export) * 100.0 / NULLIF(SUM(used_gis_mode), 0), 2) AS export_conv_pct,
           ROUND(SUM(tool_error_count) * 100.0 / NULLIF(SUM(tool_call_count), 0), 2) AS tool_error_rate_pct
         FROM telemetry_sessions
         WHERE session_date >= ? AND session_date <= ?
         GROUP BY COALESCE(NULLIF(model_provider, ''), 'unknown'), COALESCE(NULLIF(model_name, ''), 'unknown')
         ORDER BY session_count DESC
         LIMIT 20`,
        [startUtc, todayUtc],
      ),
      this.pool.query<RowDataPacket[]>(
        `SELECT
           COALESCE(NULLIF(last_dsh_version, ''), 'unknown') AS dsh_version,
           COALESCE(NULLIF(last_plugin_version, ''), 'unknown') AS plugin_version,
           COUNT(*) AS active_users
         FROM telemetry_users
         WHERE last_seen_date >= ? AND last_seen_date <= ? AND consent_status = 1
         GROUP BY COALESCE(NULLIF(last_dsh_version, ''), 'unknown'), COALESCE(NULLIF(last_plugin_version, ''), 'unknown')
         ORDER BY active_users DESC
         LIMIT 20`,
        [startUtc, todayUtc],
      ),
      this.pool.query<RowDataPacket[]>(
        `WITH base AS (
           SELECT event_type, event_name, status, duration_ms
           FROM telemetry_events
           WHERE event_date >= ? AND event_date <= ?
             AND event_type IN ('tool', 'map', 'export', 'project', 'ui', 'session')
         ),
         dur AS (
           SELECT
             event_type,
             event_name,
             duration_ms,
             ROW_NUMBER() OVER (PARTITION BY event_type, event_name ORDER BY duration_ms) AS rn,
             COUNT(*) OVER (PARTITION BY event_type, event_name) AS cnt
           FROM base
           WHERE duration_ms IS NOT NULL
         ),
         p95 AS (
           SELECT event_type, event_name, MAX(duration_ms) AS p95_duration_ms
           FROM dur
           WHERE rn = CEIL(cnt * 0.95)
           GROUP BY event_type, event_name
         )
         SELECT
           b.event_type,
           b.event_name,
           COUNT(*) AS total_calls,
           ROUND(SUM(b.status = 1) * 100.0 / NULLIF(COUNT(*), 0), 2) AS success_rate_pct,
           p.p95_duration_ms
         FROM base b
         LEFT JOIN p95 p ON p.event_type = b.event_type AND p.event_name = b.event_name
         GROUP BY b.event_type, b.event_name, p.p95_duration_ms
         ORDER BY total_calls DESC
         LIMIT 20`,
        [startUtc, todayUtc],
      ),
      this.pool.query<RowDataPacket[]>(
        `WITH base AS (
           SELECT
             COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(properties, '$.tool_name')), ''), 'unknown') AS tool_name,
             status,
             duration_ms
           FROM telemetry_events
           WHERE event_date >= ? AND event_date <= ?
             AND event_type = 'tool'
             AND event_name = 'tool.invoked'
         ),
         dur AS (
           SELECT
             tool_name,
             duration_ms,
             ROW_NUMBER() OVER (PARTITION BY tool_name ORDER BY duration_ms) AS rn,
             COUNT(*) OVER (PARTITION BY tool_name) AS cnt
           FROM base
           WHERE duration_ms IS NOT NULL
         ),
         p95 AS (
           SELECT tool_name, MAX(duration_ms) AS p95_duration_ms
           FROM dur
           WHERE rn = CEIL(cnt * 0.95)
           GROUP BY tool_name
         )
         SELECT
           b.tool_name,
           COUNT(*) AS total_calls,
           ROUND(SUM(b.status = 1) * 100.0 / NULLIF(COUNT(*), 0), 2) AS success_rate_pct,
           p.p95_duration_ms
         FROM base b
         LEFT JOIN p95 p ON p.tool_name = b.tool_name
         GROUP BY b.tool_name, p.p95_duration_ms
         ORDER BY total_calls DESC
         LIMIT 20`,
        [startUtc, todayUtc],
      ),
      this.pool.query<RowDataPacket[]>(
        `SELECT
           COALESCE(NULLIF(error_code, ''), 'UNKNOWN_ERROR') AS error_code,
           event_name,
           COUNT(*) AS occurrences,
           COUNT(DISTINCT uid) AS affected_users
         FROM telemetry_events
         WHERE event_date >= ? AND event_date <= ? AND status = 0
         GROUP BY COALESCE(NULLIF(error_code, ''), 'UNKNOWN_ERROR'), event_name
         ORDER BY occurrences DESC
         LIMIT 15`,
        [startUtc, todayUtc],
      ),
      this.pool.query<RowDataPacket[]>(
        `SELECT
           COALESCE(NULLIF(os_name, ''), 'unknown') AS os_name,
           COALESCE(NULLIF(os_arch, ''), 'unknown') AS os_arch,
           COUNT(*) AS active_users
         FROM telemetry_users
         WHERE last_seen_date >= ? AND last_seen_date <= ? AND consent_status = 1
         GROUP BY COALESCE(NULLIF(os_name, ''), 'unknown'), COALESCE(NULLIF(os_arch, ''), 'unknown')
         ORDER BY active_users DESC
         LIMIT 12`,
        [startUtc, todayUtc],
      ),
      this.pool.query<RowDataPacket[]>(
        `SELECT
           event_id, uid, event_source, event_type, event_name,
           dsh_version, plugin_version, model_provider, model_name,
           status, duration_ms, error_code, server_ts
         FROM telemetry_events
         WHERE event_date >= ? AND event_date <= ?
         ORDER BY server_ts DESC, id DESC
         LIMIT 30`,
        [startUtc, todayUtc],
      ),
    ])

    const dau = toNum(dauRows[0]?.dau)
    const wau = toNum(dauRows[0]?.wau)
    const mau = toNum(dauRows[0]?.mau)
    const stickinessPct = mau > 0 ? Math.round((dau * 10000) / mau) / 100 : 0
    const windowSessions = toNum(sessionAggRows[0]?.window_sessions)
    const toolCalls = toNum(sessionAggRows[0]?.tool_calls)
    const toolErrors = toNum(sessionAggRows[0]?.tool_errors)
    const toolErrorRatePct = toolCalls > 0 ? Math.round((toolErrors * 10000) / toolCalls) / 100 : 0

    // 构建连续日期序列，避免空白日断档
    const trendMap = new Map<string, { date: string; dau: number; sessions: number; events: number; errors: number }>()
    for (let i = safeDays - 1; i >= 0; i--) {
      const dt = formatDateYmd(new Date(now.getTime() - i * 86_400_000))
      trendMap.set(dt, { date: dt, dau: 0, sessions: 0, events: 0, errors: 0 })
    }
    for (const r of dailyDauRows) {
      const slot = trendMap.get(String(r.dt).slice(0, 10))
      if (slot) slot.dau = toNum(r.dau)
    }
    for (const r of dailySessionRows) {
      const slot = trendMap.get(String(r.dt).slice(0, 10))
      if (slot) slot.sessions = toNum(r.sessions)
    }
    for (const r of dailyEventRows) {
      const slot = trendMap.get(String(r.dt).slice(0, 10))
      if (slot) {
        slot.events = toNum(r.events)
        slot.errors = toNum(r.errors)
      }
    }

    const totalModelSessions = modelRows.reduce((acc, r) => acc + toNum(r.session_count), 0)
    const totalVersionUsers = versionRows.reduce((acc, r) => acc + toNum(r.active_users), 0)

    return {
      days: safeDays,
      summary: {
        dau,
        wau,
        mau,
        stickiness_pct: stickinessPct,
        total_opted_in_users: toNum(userTotalRows[0]?.cnt),
        window_sessions: windowSessions,
        window_events: toNum(eventAggRows[0]?.window_events),
        tool_calls: toolCalls,
        tool_error_rate_pct: toolErrorRatePct,
        open_feedback_count: toNum(openFeedbackRows[0]?.cnt),
        pending_deletions_count: toNum(pendingDelRows[0]?.cnt),
      },
      daily_trend: [...trendMap.values()],
      models: modelRows.map((r) => {
        const cnt = toNum(r.session_count)
        return {
          model_provider: String(r.model_provider ?? 'unknown'),
          model_name: String(r.model_name ?? 'unknown'),
          session_count: cnt,
          session_share_pct: totalModelSessions > 0 ? Math.round((cnt * 10000) / totalModelSessions) / 100 : 0,
          active_users: toNum(r.active_users),
          gis_mode_rate_pct: toNum(r.gis_mode_rate_pct),
          export_conv_pct: toNum(r.export_conv_pct),
          tool_error_rate_pct: toNum(r.tool_error_rate_pct),
        }
      }),
      versions: versionRows.map((r) => {
        const cnt = toNum(r.active_users)
        return {
          dsh_version: String(r.dsh_version ?? 'unknown'),
          plugin_version: String(r.plugin_version ?? 'unknown'),
          active_users: cnt,
          user_share_pct: totalVersionUsers > 0 ? Math.round((cnt * 10000) / totalVersionUsers) / 100 : 0,
        }
      }),
      features: featureRows.map((r) => ({
        event_type: String(r.event_type ?? ''),
        event_name: String(r.event_name ?? ''),
        total_calls: toNum(r.total_calls),
        success_rate_pct: toNum(r.success_rate_pct),
        p95_duration_ms: toNullableNum(r.p95_duration_ms),
      })),
      tools: toolRows.map((r) => ({
        tool_name: String(r.tool_name ?? 'unknown'),
        total_calls: toNum(r.total_calls),
        success_rate_pct: toNum(r.success_rate_pct),
        p95_duration_ms: toNullableNum(r.p95_duration_ms),
      })),
      errors: errorRows.map((r) => ({
        error_code: String(r.error_code ?? 'UNKNOWN_ERROR'),
        event_name: String(r.event_name ?? ''),
        occurrences: toNum(r.occurrences),
        affected_users: toNum(r.affected_users),
      })),
      platforms: platformRows.map((r) => ({
        os_name: String(r.os_name ?? 'unknown'),
        os_arch: String(r.os_arch ?? 'unknown'),
        active_users: toNum(r.active_users),
      })),
      recent_events: recentRows.map((r) => ({
        event_id: String(r.event_id ?? ''),
        uid_preview: maskUid(r.uid),
        event_source: String(r.event_source ?? ''),
        event_type: String(r.event_type ?? ''),
        event_name: String(r.event_name ?? ''),
        dsh_version: String(r.dsh_version ?? ''),
        plugin_version: String(r.plugin_version ?? ''),
        model_provider: String(r.model_provider ?? ''),
        model_name: String(r.model_name ?? ''),
        status: toNum(r.status, 1),
        duration_ms: toNullableNum(r.duration_ms),
        error_code: String(r.error_code ?? ''),
        server_ts: String(r.server_ts ?? ''),
      })),
    }
  }

  async listFeedback(query: AdminFeedbackListQuery): Promise<AdminFeedbackListResult> {
    const page = Math.max(1, Math.trunc(query.page))
    const limit = Math.min(100, Math.max(1, Math.trunc(query.limit)))
    const offset = (page - 1) * limit

    const where: string[] = []
    const params: unknown[] = []

    if (query.status !== undefined) {
      where.push('triage_status = ?')
      params.push(query.status)
    }
    if (query.category && query.category !== 'all') {
      where.push('category = ?')
      params.push(query.category)
    }
    if (query.q && query.q.trim() !== '') {
      where.push('(comment LIKE ? OR feedback_id LIKE ? OR model_name LIKE ?)')
      const like = `%${query.q.trim()}%`
      params.push(like, like, like)
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''

    const [[countRows], [statusRows], [itemRows]] = await Promise.all([
      this.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM telemetry_feedback ${whereSql}`, params),
      this.pool.query<RowDataPacket[]>(
        `SELECT triage_status, COUNT(*) AS cnt FROM telemetry_feedback GROUP BY triage_status`,
      ),
      this.pool.query<RowDataPacket[]>(
        `SELECT
           id, feedback_id, uid, session_id, category, rating, comment, context_tags,
           dsh_version, plugin_version, model_provider, model_name, os_name, locale,
           triage_status, client_ts, server_ts
         FROM telemetry_feedback
         ${whereSql}
         ORDER BY server_ts DESC, id DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      ),
    ])

    const counts: Record<'0' | '1' | '2' | '3', number> = { '0': 0, '1': 0, '2': 0, '3': 0 }
    for (const r of statusRows) {
      const k = String(r.triage_status)
      if (k === '0' || k === '1' || k === '2' || k === '3') {
        counts[k] = toNum(r.cnt)
      }
    }

    const items: AdminFeedbackItem[] = itemRows.map((r) => {
      const rawStatus = toNum(r.triage_status, 0)
      const triageStatus: 0 | 1 | 2 | 3 =
        rawStatus === 1 || rawStatus === 2 || rawStatus === 3 ? rawStatus : 0
      return {
        id: toNum(r.id),
        feedback_id: String(r.feedback_id ?? ''),
        uid_preview: maskUid(r.uid),
        session_id: String(r.session_id ?? ''),
        category: String(r.category ?? 'other'),
        rating: toNullableNum(r.rating),
        comment: String(r.comment ?? ''),
        context_tags: parseStringArray(r.context_tags),
        dsh_version: String(r.dsh_version ?? ''),
        plugin_version: String(r.plugin_version ?? ''),
        model_provider: String(r.model_provider ?? ''),
        model_name: String(r.model_name ?? ''),
        os_name: String(r.os_name ?? ''),
        locale: String(r.locale ?? ''),
        triage_status: triageStatus,
        client_ts: String(r.client_ts ?? ''),
        server_ts: String(r.server_ts ?? ''),
      }
    })

    return {
      items,
      total: toNum(countRows[0]?.total),
      page,
      limit,
      counts_by_status: counts,
    }
  }

  async updateFeedbackTriage(id: number, triageStatus: 0 | 1 | 2 | 3): Promise<boolean> {
    const [res] = await this.pool.query<ResultSetHeader>(
      `UPDATE telemetry_feedback SET triage_status = ? WHERE id = ?`,
      [triageStatus, id],
    )
    return res.affectedRows > 0
  }
}

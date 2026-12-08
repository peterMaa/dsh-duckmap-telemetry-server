import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise'
import type { Logger } from 'pino'
import { formatUtcDate } from '../ingest/enricher.js'

interface LockRow extends RowDataPacket {
  got: number | null
}

/**
 * 准实时/日级预聚合任务（兼容 MySQL 8.0.20+ / 8.4 LTS，采用 SELECT * FROM (...) AS n 语法）：
 * 汇总昨日与今日（UTC）的 global / model / tool / ui_event 至 telemetry_daily_metrics
 * （P50/P95 显式过滤 duration_ms IS NOT NULL 避免 NULL 排序偏移）。
 */
export async function runDailyMetricsAggregation(
  pool: Pool,
  logger: Logger,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const conn = await pool.getConnection()
  try {
    const [lockRows] = await conn.query<LockRow[]>(
      "SELECT GET_LOCK('telemetry_metrics_agg_job', 0) AS got",
    )
    if (lockRows[0]?.got !== 1) return false

    try {
      const today = formatUtcDate(nowMs)
      const yesterday = formatUtcDate(nowMs - 24 * 60 * 60 * 1000)

      for (const targetDate of [yesterday, today]) {
        await aggregateDate(conn, targetDate)
      }
      logger.debug({ dates: [yesterday, today] }, 'daily telemetry metrics aggregated')
      return true
    } finally {
      await conn.query("SELECT RELEASE_LOCK('telemetry_metrics_agg_job')").catch(() => undefined)
    }
  } finally {
    conn.release()
  }
}

async function aggregateDate(conn: PoolConnection, metricDate: string): Promise<void> {
  // 1. global 总览（与 sql/003_analytics_queries.sql Q10 对齐：dim_primary = 'all'）
  await conn.query(
    `INSERT INTO telemetry_daily_metrics (
      metric_date, metric_scope, dim_primary, dim_secondary,
      dau, new_users, session_count, event_count, success_count, error_count
    )
    SELECT * FROM (
      SELECT
        ? AS metric_date,
        'global' AS metric_scope,
        'all' AS dim_primary,
        '' AS dim_secondary,
        (SELECT COUNT(*) FROM telemetry_user_daily_active WHERE active_date = ?) AS dau,
        (SELECT COUNT(*) FROM telemetry_users WHERE first_seen_date = ? AND consent_status = 1) AS new_users,
        (SELECT COUNT(*) FROM telemetry_sessions WHERE session_date = ?) AS session_count,
        COUNT(*) AS event_count,
        COALESCE(SUM(status = 1), 0) AS success_count,
        COALESCE(SUM(status = 0), 0) AS error_count
      FROM telemetry_events
      WHERE event_date = ?
    ) AS n
    ON DUPLICATE KEY UPDATE
      dau = n.dau,
      new_users = n.new_users,
      session_count = n.session_count,
      event_count = n.event_count,
      success_count = n.success_count,
      error_count = n.error_count`,
    [metricDate, metricDate, metricDate, metricDate, metricDate],
  )

  // 2. 按模型维度聚合会话表现
  await conn.query(
    `INSERT INTO telemetry_daily_metrics (
      metric_date, metric_scope, dim_primary, dim_secondary,
      dau, new_users, session_count, event_count, success_count, error_count
    )
    SELECT * FROM (
      SELECT
        session_date AS metric_date,
        'model' AS metric_scope,
        COALESCE(NULLIF(model_provider, ''), 'unknown') AS dim_primary,
        COALESCE(NULLIF(model_name, ''), 'unknown') AS dim_secondary,
        COUNT(DISTINCT uid) AS dau,
        0 AS new_users,
        COUNT(*) AS session_count,
        COALESCE(SUM(event_count), 0) AS event_count,
        COALESCE(SUM(GREATEST(tool_call_count - tool_error_count, 0)), 0) AS success_count,
        COALESCE(SUM(error_count), 0) AS error_count
      FROM telemetry_sessions
      WHERE session_date = ?
      GROUP BY session_date, dim_primary, dim_secondary
    ) AS n
    ON DUPLICATE KEY UPDATE
      dau = n.dau,
      session_count = n.session_count,
      event_count = n.event_count,
      success_count = n.success_count,
      error_count = n.error_count`,
    [metricDate],
  )

  // 3. 按功能事件聚合（含精确 P50 / P95 耗时，显式过滤 duration_ms IS NOT NULL）
  await conn.query(
    `INSERT INTO telemetry_daily_metrics (
      metric_date, metric_scope, dim_primary, dim_secondary,
      dau, new_users, session_count, event_count, success_count, error_count,
      p50_duration_ms, p95_duration_ms
    )
    SELECT * FROM (
      WITH base AS (
        SELECT event_type, event_name, uid, session_id, status, duration_ms
        FROM telemetry_events
        WHERE event_date = ?
          AND event_type IN ('tool', 'map', 'export', 'project', 'ui')
      ),
      dur_ranked AS (
        SELECT
          event_type,
          event_name,
          duration_ms,
          ROW_NUMBER() OVER (PARTITION BY event_type, event_name ORDER BY duration_ms) AS rn,
          COUNT(*) OVER (PARTITION BY event_type, event_name) AS dur_cnt
        FROM base
        WHERE duration_ms IS NOT NULL
      ),
      pct AS (
        SELECT
          event_type,
          event_name,
          MAX(CASE WHEN rn = CEIL(dur_cnt * 0.50) THEN duration_ms END) AS p50_ms,
          MAX(CASE WHEN rn = CEIL(dur_cnt * 0.95) THEN duration_ms END) AS p95_ms
        FROM dur_ranked
        GROUP BY event_type, event_name
      )
      SELECT
        ? AS metric_date,
        IF(b.event_type = 'tool', 'tool', 'ui_event') AS metric_scope,
        b.event_name AS dim_primary,
        b.event_type AS dim_secondary,
        COUNT(DISTINCT b.uid) AS dau,
        0 AS new_users,
        COUNT(DISTINCT NULLIF(b.session_id, '')) AS session_count,
        COUNT(*) AS event_count,
        COALESCE(SUM(b.status = 1), 0) AS success_count,
        COALESCE(SUM(b.status = 0), 0) AS error_count,
        p.p50_ms AS p50_duration_ms,
        p.p95_ms AS p95_duration_ms
      FROM base b
      LEFT JOIN pct p ON p.event_type = b.event_type AND p.event_name = b.event_name
      GROUP BY metric_scope, b.event_name, b.event_type, p.p50_ms, p.p95_ms
    ) AS n
    ON DUPLICATE KEY UPDATE
      dau = n.dau,
      session_count = n.session_count,
      event_count = n.event_count,
      success_count = n.success_count,
      error_count = n.error_count,
      p50_duration_ms = n.p50_duration_ms,
      p95_duration_ms = n.p95_duration_ms`,
    [metricDate, metricDate],
  )
}

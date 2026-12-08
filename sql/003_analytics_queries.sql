-- ============================================================================
-- dsh-duckmap Production Analytics & Operational Queries (MySQL >= 8.0.20)
-- ============================================================================
-- Conventions:
--   - All date windows use UTC_DATE() matching UTC storage in all tables.
--   - Queries against telemetry_events always constrain `event_date` without
--     wrapping the column in functions so MySQL partition pruning & ICP trigger.
--   - Users with consent_status = 2 (erasure_requested) are excluded from
--     product analytics immediately while async deletion runs.
-- ============================================================================

USE dsh_duckmap_telemetry;

-- ----------------------------------------------------------------------------
-- Q1. 近 30 天各模型使用会话分布、占比、GIS 启用率、出图转化率与工具报错率
--     命中索引: telemetry_sessions.idx_date_model (session_date, model_provider, model_name)
-- ----------------------------------------------------------------------------
SELECT
  COALESCE(NULLIF(model_provider, ''), 'unknown')                           AS norm_model_provider,
  COALESCE(NULLIF(model_name, ''), 'unknown')                               AS norm_model_name,
  COUNT(*)                                                                  AS session_count,
  ROUND(COUNT(*) * 100.0 / SUM(COUNT(*)) OVER (), 2)                        AS session_share_pct,
  COUNT(DISTINCT uid)                                                       AS active_users,
  ROUND(SUM(used_gis_mode) * 100.0 / COUNT(*), 2)                           AS gis_mode_rate_pct,
  ROUND(SUM(has_export) * 100.0 / NULLIF(SUM(used_gis_mode), 0), 2)         AS export_conv_pct,
  SUM(model_switch_count)                                                   AS total_model_switches,
  SUM(tool_call_count)                                                      AS total_tool_calls,
  ROUND(SUM(tool_error_count) * 100.0 / NULLIF(SUM(tool_call_count), 0), 2) AS tool_error_rate_pct
FROM telemetry_sessions
WHERE session_date >= DATE_SUB(UTC_DATE(), INTERVAL 30 DAY)
  AND session_date < UTC_DATE()
GROUP BY norm_model_provider, norm_model_name
ORDER BY session_count DESC
LIMIT 30;

-- ----------------------------------------------------------------------------
-- Q2. 近 30 天活跃用户 DSH 客户端版本 × 插件版本分布
--     命中索引: telemetry_users.idx_last_seen_versions（覆盖索引）
-- ----------------------------------------------------------------------------
SELECT
  COALESCE(NULLIF(last_dsh_version, ''), 'unknown')    AS dsh_version,
  COALESCE(NULLIF(last_plugin_version, ''), 'unknown') AS plugin_version,
  COUNT(*)                                             AS active_users,
  ROUND(COUNT(*) * 100.0 / SUM(COUNT(*)) OVER (), 2)   AS user_share_pct
FROM telemetry_users
WHERE last_seen_date >= DATE_SUB(UTC_DATE(), INTERVAL 30 DAY)
  AND consent_status = 1
GROUP BY dsh_version, plugin_version
ORDER BY active_users DESC;

-- ----------------------------------------------------------------------------
-- Q3. DAU / WAU / MAU 及用户粘性（DAU/MAU）
--     命中索引: telemetry_user_daily_active PRIMARY (active_date, uid) + 季度分区裁剪
-- ----------------------------------------------------------------------------
SELECT
  DATE_SUB(UTC_DATE(), INTERVAL 1 DAY)                                                        AS ref_date_utc,
  COUNT(DISTINCT CASE WHEN active_date = DATE_SUB(UTC_DATE(), INTERVAL 1 DAY) THEN uid END)   AS dau,
  COUNT(DISTINCT CASE WHEN active_date >= DATE_SUB(UTC_DATE(), INTERVAL 7 DAY) THEN uid END)  AS wau,
  COUNT(DISTINCT uid)                                                                         AS mau,
  ROUND(
    COUNT(DISTINCT CASE WHEN active_date = DATE_SUB(UTC_DATE(), INTERVAL 1 DAY) THEN uid END) * 100.0
    / NULLIF(COUNT(DISTINCT uid), 0),
    2
  )                                                                                           AS dau_mau_stickiness_pct
FROM telemetry_user_daily_active
WHERE active_date >= DATE_SUB(UTC_DATE(), INTERVAL 30 DAY)
  AND active_date < UTC_DATE();

-- ----------------------------------------------------------------------------
-- Q4. 新增用户 Cohort 次日 (D1) / 7 日 (D7) / 30 日 (D30) 留存率
--     命中索引: telemetry_users.idx_first_seen_date + telemetry_user_daily_active.idx_uid_date
-- ----------------------------------------------------------------------------
WITH cohort AS (
  SELECT uid, first_seen_date
  FROM telemetry_users
  WHERE first_seen_date >= DATE_SUB(UTC_DATE(), INTERVAL 45 DAY)
    AND first_seen_date < DATE_SUB(UTC_DATE(), INTERVAL 1 DAY)
    AND consent_status = 1
)
SELECT
  c.first_seen_date                                                                                                                 AS cohort_date,
  COUNT(DISTINCT c.uid)                                                                                                             AS cohort_size,
  ROUND(COUNT(DISTINCT CASE WHEN a.active_date = DATE_ADD(c.first_seen_date, INTERVAL 1 DAY)  THEN c.uid END) * 100.0 / COUNT(DISTINCT c.uid), 2) AS d1_retention_pct,
  ROUND(COUNT(DISTINCT CASE WHEN a.active_date = DATE_ADD(c.first_seen_date, INTERVAL 7 DAY)  THEN c.uid END) * 100.0 / COUNT(DISTINCT c.uid), 2) AS d7_retention_pct,
  ROUND(COUNT(DISTINCT CASE WHEN a.active_date = DATE_ADD(c.first_seen_date, INTERVAL 30 DAY) THEN c.uid END) * 100.0 / COUNT(DISTINCT c.uid), 2) AS d30_retention_pct
FROM cohort c
LEFT JOIN telemetry_user_daily_active a
  ON a.uid = c.uid
  AND a.active_date IN (
    DATE_ADD(c.first_seen_date, INTERVAL 1 DAY),
    DATE_ADD(c.first_seen_date, INTERVAL 7 DAY),
    DATE_ADD(c.first_seen_date, INTERVAL 30 DAY)
  )
GROUP BY c.first_seen_date
ORDER BY c.first_seen_date DESC;

-- ----------------------------------------------------------------------------
-- Q5. 近 7 天核心功能/事件使用排行、成功率、取消率与精确 P50 / P95 耗时
--     命中索引: telemetry_events.idx_date_type_name + 月分区裁剪
--     关键修复: 独立子查询过滤 duration_ms IS NOT NULL，杜绝 MySQL ORDER BY NULL
--              排在最前导致百分位序号偏移的经典缺陷。
-- ----------------------------------------------------------------------------
WITH base AS (
  SELECT event_type, event_name, status, duration_ms
  FROM telemetry_events
  WHERE event_date >= DATE_SUB(UTC_DATE(), INTERVAL 7 DAY)
    AND event_date < UTC_DATE()
    AND event_type IN ('tool', 'map', 'export', 'project', 'ui')
),
dur_ranked AS (
  SELECT
    event_type,
    event_name,
    duration_ms,
    ROW_NUMBER() OVER (PARTITION BY event_type, event_name ORDER BY duration_ms) AS rn,
    COUNT(*)     OVER (PARTITION BY event_type, event_name)                      AS dur_cnt
  FROM base
  WHERE duration_ms IS NOT NULL
),
percentiles AS (
  SELECT
    event_type,
    event_name,
    MAX(CASE WHEN rn = CEIL(dur_cnt * 0.50) THEN duration_ms END) AS p50_duration_ms,
    MAX(CASE WHEN rn = CEIL(dur_cnt * 0.95) THEN duration_ms END) AS p95_duration_ms
  FROM dur_ranked
  GROUP BY event_type, event_name
)
SELECT
  b.event_type,
  b.event_name,
  COUNT(*)                                            AS total_calls,
  ROUND(SUM(b.status = 1) * 100.0 / COUNT(*), 2)      AS success_rate_pct,
  ROUND(SUM(b.status = 2) * 100.0 / COUNT(*), 2)      AS cancel_rate_pct,
  ROUND(SUM(b.status = 0) * 100.0 / COUNT(*), 2)      AS error_rate_pct,
  p.p50_duration_ms,
  p.p95_duration_ms
FROM base b
LEFT JOIN percentiles p
  ON p.event_type = b.event_type
 AND p.event_name = b.event_name
GROUP BY b.event_type, b.event_name, p.p50_duration_ms, p.p95_duration_ms
ORDER BY total_calls DESC
LIMIT 30;

-- ----------------------------------------------------------------------------
-- Q6. 近 7 天 webgis_* 工具细分排行（按 properties->'$.tool_name' 拆解）
-- ----------------------------------------------------------------------------
WITH tool_base AS (
  SELECT
    COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(properties, '$.tool_name')), ''), 'unknown') AS tool_name,
    status,
    duration_ms
  FROM telemetry_events
  WHERE event_date >= DATE_SUB(UTC_DATE(), INTERVAL 7 DAY)
    AND event_date < UTC_DATE()
    AND event_type = 'tool'
    AND event_name = 'tool.invoked'
),
tool_dur AS (
  SELECT
    tool_name,
    duration_ms,
    ROW_NUMBER() OVER (PARTITION BY tool_name ORDER BY duration_ms) AS rn,
    COUNT(*)     OVER (PARTITION BY tool_name)                      AS dur_cnt
  FROM tool_base
  WHERE duration_ms IS NOT NULL
),
tool_pct AS (
  SELECT
    tool_name,
    MAX(CASE WHEN rn = CEIL(dur_cnt * 0.50) THEN duration_ms END) AS p50_ms,
    MAX(CASE WHEN rn = CEIL(dur_cnt * 0.95) THEN duration_ms END) AS p95_ms
  FROM tool_dur
  GROUP BY tool_name
)
SELECT
  tb.tool_name,
  COUNT(*)                                        AS calls,
  ROUND(SUM(tb.status = 1) * 100.0 / COUNT(*), 2) AS ok_pct,
  ROUND(SUM(tb.status = 2) * 100.0 / COUNT(*), 2) AS canceled_pct,
  ROUND(SUM(tb.status = 0) * 100.0 / COUNT(*), 2) AS error_pct,
  tp.p50_ms,
  tp.p95_ms
FROM tool_base tb
LEFT JOIN tool_pct tp ON tp.tool_name = tb.tool_name
GROUP BY tb.tool_name, tp.p50_ms, tp.p95_ms
ORDER BY calls DESC
LIMIT 50;

-- ----------------------------------------------------------------------------
-- Q7. 近 14 天高频规范化错误码排行及影响匿名用户数
-- ----------------------------------------------------------------------------
SELECT
  event_source,
  event_type,
  event_name,
  COALESCE(NULLIF(error_code, ''), 'UNSPECIFIED') AS norm_error_code,
  COUNT(*)                                        AS error_events,
  COUNT(DISTINCT uid)                             AS affected_users,
  COUNT(DISTINCT NULLIF(session_id, ''))          AS affected_sessions
FROM telemetry_events
WHERE event_date >= DATE_SUB(UTC_DATE(), INTERVAL 14 DAY)
  AND event_date < UTC_DATE()
  AND status = 0
GROUP BY event_source, event_type, event_name, norm_error_code
ORDER BY error_events DESC
LIMIT 30;

-- ----------------------------------------------------------------------------
-- Q8. 显式用户反馈：近 30 天分类统计 & 待处理新反馈清单
-- ----------------------------------------------------------------------------
SELECT
  category,
  COUNT(*)                 AS total_feedback,
  ROUND(AVG(rating), 2)    AS avg_rating,
  SUM(triage_status = 0)   AS pending_new,
  SUM(triage_status = 2)   AS resolved_cnt
FROM telemetry_feedback
WHERE server_ts >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)
  AND triage_status <> 3
GROUP BY category
ORDER BY total_feedback DESC;

SELECT
  feedback_id,
  category,
  rating,
  comment,
  context_tags,
  dsh_version,
  plugin_version,
  model_provider,
  model_name,
  os_name,
  locale,
  server_ts
FROM telemetry_feedback
WHERE triage_status = 0
ORDER BY server_ts DESC
LIMIT 50;

-- ----------------------------------------------------------------------------
-- Q9. 运维巡检：分区健康度（p_max 溢出告警）与隐私删除队列积压
-- ----------------------------------------------------------------------------
-- 9a. 监控 p_max 行数（非 0 说明预建分区滞后，必须立即告警！）
SELECT
  TABLE_NAME,
  PARTITION_NAME,
  PARTITION_DESCRIPTION AS upper_bound,
  TABLE_ROWS,
  ROUND((DATA_LENGTH + INDEX_LENGTH) / 1024 / 1024, 2) AS size_mb
FROM information_schema.PARTITIONS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME IN ('telemetry_events', 'telemetry_user_daily_active')
ORDER BY TABLE_NAME, PARTITION_ORDINAL_POSITION;

-- 9b. 监控隐私删除任务积压与失败项
SELECT
  status,
  CASE status
    WHEN 0 THEN 'pending'
    WHEN 1 THEN 'running'
    WHEN 2 THEN 'completed'
    WHEN 3 THEN 'failed'
  END AS status_label,
  COUNT(*)           AS job_count,
  MIN(requested_at)  AS oldest_requested_at,
  MAX(attempts)      AS max_attempts
FROM telemetry_deletion_jobs
GROUP BY status
ORDER BY status ASC;

-- ----------------------------------------------------------------------------
-- Q10. 日级预聚合参考模板：幂等写入昨日 global 指标至 telemetry_daily_metrics
--      （供服务端 metrics-aggregator.ts 或人工重跑指定日期）
-- ----------------------------------------------------------------------------
-- SET @target_date = DATE_SUB(UTC_DATE(), INTERVAL 1 DAY);
-- INSERT INTO telemetry_daily_metrics (
--   metric_date, metric_scope, dim_primary, dim_secondary,
--   dau, new_users, session_count, event_count, success_count, error_count
-- )
-- SELECT * FROM (
--   SELECT
--     @target_date AS metric_date,
--     'global'     AS metric_scope,
--     'all'        AS dim_primary,
--     ''           AS dim_secondary,
--     (SELECT COUNT(*) FROM telemetry_user_daily_active WHERE active_date = @target_date) AS dau,
--     (SELECT COUNT(*) FROM telemetry_users WHERE first_seen_date = @target_date AND consent_status = 1) AS new_users,
--     (SELECT COUNT(*) FROM telemetry_sessions WHERE session_date = @target_date) AS session_count,
--     COUNT(*)                       AS event_count,
--     COALESCE(SUM(status = 1), 0)   AS success_count,
--     COALESCE(SUM(status = 0), 0)   AS error_count
--   FROM telemetry_events
--   WHERE event_date = @target_date
-- ) AS n
-- ON DUPLICATE KEY UPDATE
--   dau           = n.dau,
--   new_users     = n.new_users,
--   session_count = n.session_count,
--   event_count   = n.event_count,
--   success_count = n.success_count,
--   error_count   = n.error_count;

-- ============================================================================
-- dsh-duckmap Production Telemetry Schema (MySQL >= 8.0.20)
-- ============================================================================
-- Design invariants:
--   1. All DATETIME(3) and DATE values are stored in UTC (+00:00).
--   2. Partitioned tables (telemetry_events, telemetry_user_daily_active) include
--      the partition column in EVERY PRIMARY KEY and UNIQUE KEY (no ERROR 1503)
--      and define NO FOREIGN KEY constraints.
--   3. telemetry_events.event_date is deterministically derived as
--      UTC_DATE(client_ts) after server time-window validation
--      [server_ts - 7d, server_ts + 5min] (never clamped by dynamic server_date),
--      guaranteeing idempotent INSERT IGNORE across midnight/month-end retries.
--   4. telemetry_sessions is intentionally NOT time-partitioned so sessions
--      spanning UTC midnight never split across duplicate rows.
--   5. Pure ASCII identifier columns use ascii/ascii_bin to shrink secondary
--      index size by 50%-75% and prevent case-folding collisions.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci;
SET time_zone = '+00:00';

CREATE DATABASE IF NOT EXISTS dsh_duckmap_telemetry
  DEFAULT CHARACTER SET utf8mb4
  DEFAULT COLLATE utf8mb4_0900_ai_ci;

USE dsh_duckmap_telemetry;

-- ----------------------------------------------------------------------------
-- 1. telemetry_events: 原始埋点事件明细表（按月 RANGE COLUMNS 分区，热存 180 天）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS telemetry_events (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '代理自增主键（保障 InnoDB 顺序追加写）',
  event_id        VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '客户端幂等事件 ID（UUIDv7，16..64B ASCII）',
  event_date      DATE NOT NULL COMMENT 'UTC 事件日期（纯确定性取 UTC_DATE(client_ts)，分区键兼幂等键成员）',
  uid             VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '不可逆匿名用户/设备 ID（64-hex HMAC-SHA256）',
  session_id      VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '本地加盐匿名化会话 ID（s_<32hex>，非会话事件为空串）',
  event_source    ENUM('client', 'host') NOT NULL COMMENT '事件产生端：client / host',
  event_type      VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '8类白名单：lifecycle/session/tool/map/export/project/error/ui',
  event_name      VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '点分注册事件名，如 tool.invoked/export.completed',
  dsh_version     VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT 'DSH 客户端版本，如 0.2.2-rc.5（降级 unknown）',
  plugin_version  VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT 'dsh-duckmap 版本，如 0.2.2',
  model_provider  VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '会话模型供应商，如 deepseek/openai',
  model_name      VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL DEFAULT '' COMMENT '会话模型名，兼容 OpenRouter/Bedrock 长 ID',
  os_name         VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '脱敏 OS：darwin/win32/linux/unknown',
  os_arch         VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '脱敏架构：arm64/x64/ia32/unknown',
  locale          VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '界面语言，如 zh-CN/en-US',
  country_code    CHAR(2) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '服务端离线 GeoIP 脱敏国家码（可选，不落明文 IP）',
  status          TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '执行结果：1=ok, 0=error, 2=canceled',
  error_code      VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '脱敏规范化错误码（不含路径/堆栈/原始消息）',
  duration_ms     INT UNSIGNED DEFAULT NULL COMMENT '操作/工具/导出耗时（毫秒，0..86400000）',
  properties      JSON DEFAULT NULL COMMENT '脱敏扁平扩展属性（深度1，<=24键，<=4KB）',
  client_ts       DATETIME(3) NOT NULL COMMENT '客户端事件发生时间（UTC）',
  server_ts       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '服务端接收时间（UTC）',
  PRIMARY KEY (id, event_date),
  UNIQUE KEY uk_event_id_date (event_id, event_date),
  KEY idx_date_type_name (event_date, event_type, event_name),
  KEY idx_date_uid (event_date, uid),
  KEY idx_session_date_ts (session_id, event_date, client_ts)
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_0900_ai_ci
  ROW_FORMAT=DYNAMIC
  COMMENT='原始埋点事件明细表（按月分区，热存 180 天）'
PARTITION BY RANGE COLUMNS (event_date) (
  PARTITION p202611 VALUES LESS THAN ('2026-12-01'),
  PARTITION p202612 VALUES LESS THAN ('2027-01-01'),
  PARTITION p202701 VALUES LESS THAN ('2027-02-01'),
  PARTITION p202702 VALUES LESS THAN ('2027-03-01'),
  PARTITION p202703 VALUES LESS THAN ('2027-04-01'),
  PARTITION p202704 VALUES LESS THAN ('2027-05-01'),
  PARTITION p202705 VALUES LESS THAN ('2027-06-01'),
  PARTITION p202706 VALUES LESS THAN ('2027-07-01'),
  PARTITION p_max   VALUES LESS THAN (MAXVALUE)
);

-- ----------------------------------------------------------------------------
-- 2. telemetry_users: 匿名用户/设备画像与隐私授权状态表
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS telemetry_users (
  uid                  VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '不可逆匿名用户/设备 ID（64-hex）',
  deletion_token_hash  CHAR(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL COMMENT 'sha256(uid + ":" + deletion_secret)，防滥用云端删除鉴权',
  first_seen_at        DATETIME(3) NOT NULL COMMENT '首次活跃时间（UTC）',
  first_seen_date      DATE NOT NULL COMMENT '首次活跃日期（UTC，用于 Cohort 留存基准）',
  last_seen_at         DATETIME(3) NOT NULL COMMENT '最近活跃时间（UTC）',
  last_seen_date       DATE NOT NULL COMMENT '最近活跃日期（UTC）',
  first_dsh_version    VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  last_dsh_version     VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  first_plugin_version VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  last_plugin_version  VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  last_model_provider  VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  last_model_name      VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL DEFAULT '',
  os_name              VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  os_arch              VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  locale               VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  country_code         CHAR(2) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  consent_status       TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '1=opted_in, 0=opted_out, 2=erasure_requested',
  consent_version      VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '授权文案版本，如 1.0',
  consent_updated_at   DATETIME(3) NOT NULL COMMENT '授权状态最近更新时间（UTC）',
  total_sessions       INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '累计会话数（新建会话累加 + 日级校准）',
  total_events         BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '累计事件数',
  created_at           DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at           DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (uid),
  KEY idx_first_seen_date (first_seen_date),
  KEY idx_last_seen_versions (last_seen_date, last_dsh_version, last_plugin_version),
  KEY idx_consent_status (consent_status, updated_at)
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_0900_ai_ci
  ROW_FORMAT=DYNAMIC
  COMMENT='匿名设备/用户画像与隐私授权状态表';

-- ----------------------------------------------------------------------------
-- 3. telemetry_sessions: 会话维度聚合表（不按时间分区，防跨 UTC 午夜分裂）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS telemetry_sessions (
  session_id         VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '匿名化会话 ID（s_<32hex>）',
  uid                VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '匿名用户 ID',
  session_date       DATE NOT NULL COMMENT '会话开始 UTC 日期（保留最早值）',
  started_at         DATETIME(3) NOT NULL COMMENT '会话首事件时间（UTC）',
  ended_at           DATETIME(3) NOT NULL COMMENT '会话末事件时间（UTC）',
  dsh_version        VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  plugin_version     VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  initial_model_name VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL DEFAULT '' COMMENT '初始模型名',
  model_provider     VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '主用/最近模型供应商',
  model_name         VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL DEFAULT '' COMMENT '主用/最近模型名',
  model_switch_count SMALLINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '会话内切换模型次数',
  used_gis_mode      TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '是否启用过 Web 地图模式（0/1）',
  has_export         TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '是否完成过出图/发给Agent（0/1）',
  event_count        INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '会话总事件数',
  tool_call_count    INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'webgis_* 工具调用总次数',
  tool_error_count   INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'webgis_* 工具失败次数',
  error_count        INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '会话总异常数',
  updated_at         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (session_id),
  KEY idx_date_model (session_date, model_provider, model_name),
  KEY idx_date_versions (session_date, dsh_version, plugin_version),
  KEY idx_uid_date (uid, session_date),
  KEY idx_ended_at (ended_at)
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_0900_ai_ci
  ROW_FORMAT=DYNAMIC
  COMMENT='会话维度聚合表（按模型/版本/出图转化/报错率分析）';

-- ----------------------------------------------------------------------------
-- 4. telemetry_user_daily_active: 轻量日活去重表（按季度分区，保留 24 个月）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS telemetry_user_daily_active (
  active_date DATE NOT NULL COMMENT '活跃 UTC 日期',
  uid         VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '匿名用户 ID',
  PRIMARY KEY (active_date, uid),
  KEY idx_uid_date (uid, active_date)
) ENGINE=InnoDB
  DEFAULT CHARSET=ascii
  COLLATE=ascii_bin
  ROW_FORMAT=DYNAMIC
  COMMENT='轻量日活事实表（每行~40B，解耦明细表清理，毫秒级算 WAU/MAU 与留存）'
PARTITION BY RANGE COLUMNS (active_date) (
  PARTITION p2026q4 VALUES LESS THAN ('2027-01-01'),
  PARTITION p2027q1 VALUES LESS THAN ('2027-04-01'),
  PARTITION p2027q2 VALUES LESS THAN ('2027-07-01'),
  PARTITION p2027q3 VALUES LESS THAN ('2027-10-01'),
  PARTITION p2027q4 VALUES LESS THAN ('2028-01-01'),
  PARTITION p_max   VALUES LESS THAN (MAXVALUE)
);

-- ----------------------------------------------------------------------------
-- 5. telemetry_daily_metrics: 日级多维指标预聚合表（长期保留）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS telemetry_daily_metrics (
  metric_date     DATE NOT NULL COMMENT '统计 UTC 日期',
  metric_scope    VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'global/dsh_version/plugin_version/model/tool/ui_event/os/error_code',
  dim_primary     VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL DEFAULT '' COMMENT '主维度值',
  dim_secondary   VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL DEFAULT '' COMMENT '次维度值',
  dau             INT UNSIGNED NOT NULL DEFAULT 0,
  new_users       INT UNSIGNED NOT NULL DEFAULT 0,
  session_count   INT UNSIGNED NOT NULL DEFAULT 0,
  event_count     BIGINT UNSIGNED NOT NULL DEFAULT 0,
  success_count   BIGINT UNSIGNED NOT NULL DEFAULT 0,
  error_count     BIGINT UNSIGNED NOT NULL DEFAULT 0,
  p50_duration_ms INT UNSIGNED DEFAULT NULL,
  p95_duration_ms INT UNSIGNED DEFAULT NULL,
  updated_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (metric_date, metric_scope, dim_primary, dim_secondary),
  KEY idx_scope_date (metric_scope, metric_date)
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_0900_ai_ci
  ROW_FORMAT=DYNAMIC
  COMMENT='日级指标预聚合表（主键总长 1065B << 3072B，永久保留）';

-- ----------------------------------------------------------------------------
-- 6. telemetry_feedback: 显式用户反馈表（与后台遥测画像隔离）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS telemetry_feedback (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  feedback_id     VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '客户端幂等反馈 ID（UUIDv7）',
  uid             VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '匿名用户 ID（未开启遥测时绝不回写 telemetry_users）',
  session_id      VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '匿名化会话 ID（可选）',
  category        VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'other' COMMENT 'bug/feature/performance/ux/gis_accuracy/other',
  rating          TINYINT UNSIGNED DEFAULT NULL COMMENT '1~5 分满意度（可选）',
  comment         TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '用户主动提交反馈内容（服务端校验 1..1000 字符）',
  context_tags    JSON DEFAULT NULL COMMENT '上下文短标签数组（<=10项，每项<=32B）',
  dsh_version     VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  plugin_version  VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  model_provider  VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  model_name      VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL DEFAULT '',
  os_name         VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  locale          VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  triage_status   TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '0=new, 1=triaged, 2=resolved, 3=spam',
  client_ts       DATETIME(3) NOT NULL COMMENT '客户端提交时间（UTC）',
  server_ts       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '服务端接收时间（UTC）',
  PRIMARY KEY (id),
  UNIQUE KEY uk_feedback_id (feedback_id),
  KEY idx_status_server_ts (triage_status, server_ts),
  KEY idx_category_ts (category, server_ts),
  KEY idx_uid_ts (uid, server_ts)
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_0900_ai_ci
  ROW_FORMAT=DYNAMIC
  COMMENT='显式用户反馈表（支持产品工单流转，保留 365~730 天）';

-- ----------------------------------------------------------------------------
-- 7. telemetry_deletion_jobs: 隐私数据删除异步任务表（防滥用删除闭环）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS telemetry_deletion_jobs (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  job_id          VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '服务端生成的删除任务 ID（UUIDv7）',
  uid             VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '待删除匿名用户 ID',
  status          TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '0=pending, 1=running, 2=completed, 3=failed',
  attempts        SMALLINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '已重试次数',
  last_error      VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT '' COMMENT '最近一次失败摘要',
  requested_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '用户请求删除时间（UTC）',
  started_at      DATETIME(3) DEFAULT NULL COMMENT '开始执行时间（UTC）',
  completed_at    DATETIME(3) DEFAULT NULL COMMENT '完成删除时间（UTC）',
  updated_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uk_job_id (job_id),
  KEY idx_status_requested (status, requested_at),
  KEY idx_uid_status (uid, status)
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_0900_ai_ci
  ROW_FORMAT=DYNAMIC
  COMMENT='匿名用户云端数据删除异步任务表（低峰分批按分区 LIMIT 1000 清理）';

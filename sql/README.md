# `dsh-duckmap` Telemetry MySQL 8.0+ Schema & Operations Guide

本目录包含 `dsh-duckmap` 生产级埋点系统的 MySQL 8.0.20+ 建库脚本、分区维护存储过程与核心分析 SQL。

## 文件清单

| 文件 | 说明 |
| :--- | :--- |
| `001_init_telemetry.sql` | 幂等建库与 7 张核心表 DDL（含分区定义、字符集分层、索引与隐私删除任务表） |
| `002_partition_maintenance.sql` | 带 `GET_LOCK` 互斥保护的分区维护存储过程（预建未来分区 + `DROP PARTITION` 秒级清理） |
| `003_analytics_queries.sql` | 核心业务分析 SQL（模型分布、DSH/插件版本分布、DAU/WAU/MAU、留存、修复 NULL 偏移的 P50/P95 排行）与运维巡检查询 |

---

## 一、初始化与挂载方式

### 1. 手工命令行初始化（要求 MySQL >= 8.0.20）

```bash
mysql -h 127.0.0.1 -P 3306 -u root -p < sql/001_init_telemetry.sql
mysql -h 127.0.0.1 -P 3306 -u root -p < sql/002_partition_maintenance.sql
```

### 2. Docker Compose 自动初始化

将本目录挂载至 MySQL 官方镜像的 `/docker-entrypoint-initdb.d`（注意：`003_analytics_queries.sql` 为只读查询参考，生产挂载时建议仅挂载 `001_init_telemetry.sql` 与 `002_partition_maintenance.sql`）：

```yaml
volumes:
  - ./sql/001_init_telemetry.sql:/docker-entrypoint-initdb.d/01_init_telemetry.sql:ro
  - ./sql/002_partition_maintenance.sql:/docker-entrypoint-initdb.d/02_partition_maintenance.sql:ro
```

### 3. 最小权限业务账号建议

```sql
CREATE USER IF NOT EXISTS 'telemetry_app'@'%' IDENTIFIED BY '<STRONG_PASSWORD>';
GRANT SELECT, INSERT, UPDATE, DELETE, ALTER, EXECUTE
  ON dsh_duckmap_telemetry.* TO 'telemetry_app'@'%';
-- 如由独立 DBA/Cron 维护分区，可从应用账号回收 ALTER 权限，仅保留 SELECT/INSERT/UPDATE/DELETE。
FLUSH PRIVILEGES;
```

---

## 二、7 张表分层与核心不变量

| 表名 | 分区策略 | 默认保留周期 | 职责 |
| :--- | :--- | :--- | :--- |
| `telemetry_events` | 按月 `RANGE COLUMNS(event_date)` | 180 天（6 个月） | 原始埋点明细；`PRIMARY KEY (id, event_date)` + `UNIQUE KEY uk_event_id_date (event_id, event_date)` |
| `telemetry_users` | 不分区 | 长期（支持删除权） | 匿名设备画像、同意态、`deletion_token_hash` |
| `telemetry_sessions` | 不分区 | 180~365 天（按 `ended_at` 批删） | 会话聚合、模型占比、中途切模、出图转化与报错率；**不分区防止跨 UTC 午夜会话分裂** |
| `telemetry_user_daily_active` | 按季 `RANGE COLUMNS(active_date)` | 24 个月（8 季度） | 轻量日活表（~40B/行），在原始明细过期清理后仍精确支撑 WAU/MAU 与留存 |
| `telemetry_daily_metrics` | 不分区 | 永久 | 日级多维预聚合表，供看板/Grafana 亚毫秒级查询 |
| `telemetry_feedback` | 不分区 | 365~730 天 | 显式用户反馈与工单流转；未开遥测提交反馈时**绝不回写 `telemetry_users`** |
| `telemetry_deletion_jobs` | 不分区 | 完成后保留审计 90 天 | 防滥用隐私删除异步队列 |

### 关键架构不变量（严禁破坏）
1. **分区键与幂等键严格绑定**：服务端必须先校验 `client_ts ∈ [server_ts - 7d, server_ts + 5min]`（超窗单条拒收），再纯确定性计算 `event_date = UTC_DATE(client_ts)`；**严禁用动态 `server_date` 钳制 `event_date`**，否则客户端跨日/跨月重试会击穿 `uk_event_id_date` 产生重复数据。
2. **全链路 UTC**：MySQL 会话与应用连接池必须显式指定 `time_zone = '+00:00'`。
3. **字符集分层**：ASCII 标识列（`event_id`、`uid`、`session_id`、版本号、事件名、错误码等）统一 `ascii / ascii_bin`，缩小二级索引 50%~75% 并避免大小写折叠碰撞；`model_name` 使用 `utf8mb4_0900_bin`（长度 128B 兼容 OpenRouter/Bedrock 长模型 ID）。

---

## 三、生产环境 `my.cnf` 调优建议

```ini
[mysqld]
default_time_zone              = '+00:00'
character_set_server           = utf8mb4
collation_server               = utf8mb4_0900_ai_ci
transaction_isolation          = READ-COMMITTED      # 降低并发批量 UPSERT 的 Gap Lock 死锁概率
innodb_autoinc_lock_mode       = 2                   # interleaved，最大化并发批量 INSERT IGNORE 吞吐
innodb_flush_log_at_trx_commit = 2                   # 埋点非金融场景换取 5x+ 写吞吐（强零丢数可改 1）
innodb_buffer_pool_size        = 4G                  # 生产建议设为宿主机可用内存的 60%~70%
max_allowed_packet             = 64M                 # 支撑 500 条微批多值 INSERT
sql_mode                       = STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION
```

---

## 四、批量写入与防死锁约定（对齐服务端 Worker）

1. **UID 分片 + 覆盖索引预检去重**：
   - 服务端按 `hash(uid) % FLUSH_CONCURRENCY` 分片，确保同一 `uid` 串行落库；
   - 写入明细前通过 `(event_id, event_date)` 预检已存在事件，剔除重复项后再写 `telemetry_events`、`telemetry_user_daily_active`、`telemetry_sessions`、`telemetry_users`，杜绝重试/WAL 重放导致汇总计数翻倍。
2. **按主键字典序排序防死锁**：
   - 批量 `INSERT ... ON DUPLICATE KEY UPDATE` 更新 `telemetry_users`（按 `uid` 升序）和 `telemetry_sessions`（按 `session_id` 升序）前，先在批内合并同键事件并按主键排序，彻底消除并发死锁（Error 1213）。
3. **MySQL 8.0.20+ 别名语法**：
   - 统一使用 `INSERT INTO ... VALUES (...) AS n ON DUPLICATE KEY UPDATE ...`，避免使用已废弃的 `VALUES(col)` 语法。

---

## 五、日常分区维护与隐私删除运维

### 1. 分区维护（每日 UTC 00:05）

应用侧 `partition-maintainer` 任务（或 DBA 定时任务）每日调用：

```sql
-- 提前 3 个月建 telemetry_events 月分区、保留 6 个月；
-- 提前 4 个季度建 telemetry_user_daily_active 季分区、保留 8 个季度。
CALL sp_run_all_partition_maintenance(3, 6, 4, 8);
```

- **归档提示**：如需长期冷存原始明细，可在 `DROP PARTITION` 前对即将过期的月份导出 Parquet/CSV.gz 至对象存储（OSS/S3）。
- **核心告警**：巡检 `information_schema.PARTITIONS`，若 `telemetry_events` 或 `telemetry_user_daily_active` 的 `p_max` 分区 `TABLE_ROWS > 0`，立即告警排查分区维护任务。

### 2. 隐私删除温和清理规范

`deletion-worker` 消费 `telemetry_deletion_jobs`（`status = 0`）时：
1. 接收删除请求时已立即将 `telemetry_users.consent_status = 2`（所有分析视图即刻屏蔽）；
2. 清理 `telemetry_events` 时**禁止全表无限制 `DELETE`**，必须按月分区日期范围（命中 `idx_date_uid`）循环执行：
   ```sql
   DELETE FROM telemetry_events
   WHERE event_date >= ? AND event_date < ? AND uid = ?
   LIMIT 1000;
   ```
   每批间隔 50~100ms 直至 `affectedRows = 0`；
3. 同理分批清理 `telemetry_user_daily_active`、`telemetry_sessions`、`telemetry_feedback`，最后删除 `telemetry_users` 行并将任务置 `status = 2, completed_at = UTC_TIMESTAMP(3)`。

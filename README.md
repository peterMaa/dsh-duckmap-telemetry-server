# `dsh-duckmap-telemetry-server`

面向开源免费地图插件 `dsh-duckmap` 的生产级遥测与用户反馈收集服务端（**Node.js 24 LTS + TypeScript 5.9 ESM + Fastify 5 + TypeBox + `mysql2` + `pino` + `prom-client`**）。

## 核心特性

1. **严格端到端契约对齐**：
   - `POST /v1/telemetry/events`（批量/单条事件上报，`202 Accepted` 支持单条级部分剔除）
   - `POST /v1/telemetry/feedback`（显式用户反馈直写，`201 Created`，严禁污染未开启遥测用户的 `telemetry_users`）
   - `POST /v1/telemetry/privacy/delete`（防滥用云端数据删除，强校验 `deletion_secret` 哈希，返回 `202 Accepted`）
   - `GET /healthz`（Liveness）、`GET /readyz`（Readiness）、内网独立端口 `127.0.0.1:9090/metrics`（Prometheus）
2. **面向开源公开端点的 6 层纵深防刷**：
   - 流式防 `gzip` 炸弹解压（压缩前 `<= 128 KB`，解压后 `<= 256 KB`）
   - TypeBox + Ajv 白名单裁剪 + `properties` 二级 PII / 敏感键 / 路径 / 密钥 / 高精度坐标擦除
   - IP（UTC 日轮换盐 HMAC-SHA256 哈希，原始 IP 绝不落盘不打日志）+ UID + IP-UID 基数异常（Shadow Quarantine）+ 全局四重限流
   - 双时间窗防重放（`sent_at ±15m`，`client_ts ∈ [server_ts - 7d, server_ts + 5m]`）+ 纯确定性 `event_date = UTC_DATE(client_ts)`
   - 压缩前 UTF-8 JSON 字节级 `X-Telemetry-Digest` 反盲扫校验
   - 严格 CORS（放行无 `Origin` 的 Node Host 与回环/白名单域名，**明确拒绝 `Origin: null`**，严禁 `Allow-Credentials`）
3. **高吞吐写入、精确去重与优雅停机**：
   - UID 分片有界内存队列（上限 `20,000` 条 / `32 MB`），80% 高水位加速 flush，100% 背压 `503`
   - 覆盖索引预检去重 + 批内微聚合 + 按主键字典序排序防死锁，精准批量更新 `telemetry_events` / `telemetry_user_daily_active` / `telemetry_sessions` / `telemetry_users`
   - DB 故障指数退避 3 次后转写受限本地 WAL（200 MB 配额），恢复后自动重放
   - `SIGTERM` / `SIGINT` 优雅停机排空（`/readyz` 切 503 → 停 HTTP → 排空队列 → 溢出转 WAL → 关池退出）
4. **自动化数据治理**：
   - `partition-maintainer`（`GET_LOCK` 保护预建月/季分区 + 秒级 `DROP PARTITION` 清理过期明细）
   - `metrics-aggregator`（日级 `telemetry_daily_metrics` 预聚合，精确 P50/P95 排除 `NULL` 偏移）
   - `deletion-worker`（低峰按日期分片 `LIMIT 1000` 温和清除已认证删除请求）

## 快速启动

### 1. 本地开发与测试
```bash
npm install
npm run build
npm test
```

### 2. 公网 IP 直出部署（默认 `http://1.15.112.25:8080`）
```bash
cp .env.example .env
# 修改 .env 中的 MYSQL_PASSWORD 与 MYSQL_ROOT_PASSWORD
docker compose up -d --build
curl http://127.0.0.1:8080/healthz
curl http://127.0.0.1:8080/readyz
curl http://127.0.0.1:9090/metrics
```

### 3. 后期绑定域名秒切 HTTPS TLS（零代码改动）
1. 将域名（如 `telemetry.example.com`）A 记录解析至 `1.15.112.25`；
2. 修改 `.env`：`TRUST_PROXY=true`、`ALLOWED_ORIGINS=https://telemetry.example.com`；
3. 将 `docker-compose.yml` 中的 `8080:8080` 改为 `127.0.0.1:8080:8080`；
4. 选用 `deploy/Caddyfile`（推荐，自动续期 Let's Encrypt 证书）或 `deploy/nginx.conf` 启动反代；
5. 客户端设置环境变量 `DUCKMAP_TELEMETRY_ENDPOINT=https://telemetry.example.com` 或在 `cordis.patch.yml` 配置 `telemetry.endpoint` 即可无缝切换。

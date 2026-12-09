import type http from 'node:http'
import { buildApp } from './app.js'
import { loadConfig } from './config.js'
import { MemoryQueueSink } from './ingest/memory-queue-sink.js'
import { MaintenanceScheduler } from './jobs/scheduler.js'
import { createLogger } from './observability/logger.js'
import { startMetricsServer, TelemetryMetrics } from './observability/metrics.js'
import { MysqlAdminRepository } from './storage/admin-repo.js'
import { MysqlEventRepository } from './storage/event-repo.js'
import { MysqlFeedbackRepository } from './storage/feedback-repo.js'
import { createMysqlPool } from './storage/mysql-pool.js'
import { MysqlPrivacyRepository } from './storage/privacy-repo.js'

async function main(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger(config.logLevel, config.appVersion)
  const metrics = new TelemetryMetrics(true)
  const pool = createMysqlPool(config)

  const eventRepo = new MysqlEventRepository(pool)
  const feedbackRepo = new MysqlFeedbackRepository(pool)
  const privacyRepo = new MysqlPrivacyRepository(pool)
  const adminRepo = new MysqlAdminRepository(pool)

  if (config.sinkType !== 'memory') {
    throw new Error(
      `SINK_TYPE=${config.sinkType} adapter is not wired in Stage 1; use SINK_TYPE=memory or plug in Redis/Kafka EventSink`,
    )
  }

  const sink = new MemoryQueueSink(
    eventRepo,
    {
      maxEvents: config.queueMaxEvents,
      maxBytes: config.queueMaxBytes,
      batchSize: config.flushBatchSize,
      flushIntervalMs: config.flushIntervalMs,
      shardCount: config.flushConcurrency,
      walDir: config.walDir,
      walMaxBytes: config.walMaxBytes,
    },
    logger,
    metrics,
  )

  let shuttingDown = false

  const app = buildApp({
    config,
    logger,
    metrics,
    sink,
    eventRepo,
    feedbackRepo,
    privacyRepo,
    adminRepo,
    isShuttingDown: () => shuttingDown,
  })

  const scheduler = new MaintenanceScheduler(pool, config, logger)
  let metricsServer: http.Server | null = null

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info({ signal }, 'received shutdown signal; starting graceful drain')

    scheduler.stop()

    try {
      await app.close()
      logger.info('HTTP server closed; draining ingestion queue')
    } catch (err) {
      logger.error({ err }, 'error closing Fastify HTTP server')
    }

    try {
      const drainRes = await sink.drain(config.shutdownDrainMs)
      logger.info(drainRes, 'ingestion queue drain finished')
    } catch (err) {
      logger.error({ err }, 'error draining ingestion queue')
    }

    if (metricsServer) {
      await new Promise<void>((resolve) => {
        metricsServer!.close(() => resolve())
      })
    }

    try {
      await pool.end()
      logger.info('MySQL pool closed cleanly')
    } catch (err) {
      logger.error({ err }, 'error closing MySQL pool')
    }

    process.exit(0)
  }

  process.once('SIGTERM', () => {
    void shutdown('SIGTERM')
  })
  process.once('SIGINT', () => {
    void shutdown('SIGINT')
  })

  sink.start()
  metricsServer = await startMetricsServer(metrics, config.metricsHost, config.metricsPort, logger)
  scheduler.start()

  await app.listen({ host: config.host, port: config.port })
  logger.info(
    {
      host: config.host,
      port: config.port,
      metricsHost: config.metricsHost,
      metricsPort: config.metricsPort,
      sinkType: config.sinkType,
      adminDashboardEnabled: Boolean(config.adminToken),
    },
    'dsh-duckmap telemetry server listening',
  )
}

main().catch((err) => {
  console.error('Fatal startup error:', err)
  process.exit(1)
})

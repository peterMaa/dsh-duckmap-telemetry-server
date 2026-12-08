import type { Pool } from 'mysql2/promise'
import type { Logger } from 'pino'
import type { AppConfig } from '../config.js'
import { runDeletionWorkerOnce } from './deletion-worker.js'
import { runDailyMetricsAggregation } from './metrics-aggregator.js'
import { runPartitionMaintenance } from './partition-maintainer.js'

export class MaintenanceScheduler {
  private readonly pool: Pool
  private readonly config: AppConfig
  private readonly logger: Logger
  private readonly timers: NodeJS.Timeout[] = []
  private stopped = false

  constructor(pool: Pool, config: AppConfig, logger: Logger) {
    this.pool = pool
    this.config = config
    this.logger = logger
  }

  start(): void {
    if (!this.config.enableJobs) {
      this.logger.info('background maintenance jobs disabled via ENABLE_JOBS=false')
      return
    }

    // 1. 分区维护任务：启动延迟 30s 跑一次，之后每 6 小时检查一次（GET_LOCK 防多实例并发）
    const initPart = setTimeout(() => {
      if (!this.stopped) {
        void runPartitionMaintenance(this.pool, this.config, this.logger).catch((err) =>
          this.logger.error({ err }, 'partition maintenance job failed'),
        )
      }
    }, 30_000)
    initPart.unref()
    this.timers.push(initPart)

    const partTimer = setInterval(() => {
      if (!this.stopped) {
        void runPartitionMaintenance(this.pool, this.config, this.logger).catch((err) =>
          this.logger.error({ err }, 'partition maintenance job failed'),
        )
      }
    }, 6 * 60 * 60 * 1000)
    partTimer.unref()
    this.timers.push(partTimer)

    // 2. 日级指标聚合任务（默认 15 分钟）
    const aggTimer = setInterval(() => {
      if (!this.stopped) {
        void runDailyMetricsAggregation(this.pool, this.logger).catch((err) =>
          this.logger.error({ err }, 'metrics aggregation job failed'),
        )
      }
    }, this.config.metricsAggIntervalMs)
    aggTimer.unref()
    this.timers.push(aggTimer)

    // 3. 隐私数据删除异步 Worker（默认 60 秒）
    const delTimer = setInterval(() => {
      if (!this.stopped) {
        void runDeletionWorkerOnce(this.pool, this.logger).catch((err) =>
          this.logger.error({ err }, 'privacy deletion worker failed'),
        )
      }
    }, this.config.deletionWorkerIntervalMs)
    delTimer.unref()
    this.timers.push(delTimer)

    this.logger.info('background maintenance scheduler started')
  }

  stop(): void {
    this.stopped = true
    for (const t of this.timers) {
      clearInterval(t)
      clearTimeout(t)
    }
    this.timers.length = 0
  }
}

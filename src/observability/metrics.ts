import http from 'node:http'
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client'
import type { Logger } from 'pino'

export class TelemetryMetrics {
  readonly registry: Registry

  readonly httpRequestsTotal: Counter<'route' | 'status'>
  readonly httpDurationSeconds: Histogram<'route' | 'status'>
  readonly eventsIngestedTotal: Counter<'event_type' | 'plugin_version'>
  readonly eventsDroppedTotal: Counter<'reason'>
  readonly piiFieldsStrippedTotal: Counter<'reason'>
  readonly feedbackSubmittedTotal: Counter<'category'>
  readonly deletionJobsCreatedTotal: Counter
  readonly queueDepth: Gauge
  readonly queueBytes: Gauge
  readonly queueUtilizationRatio: Gauge
  readonly dbFlushDurationSeconds: Histogram
  readonly dbFlushErrorsTotal: Counter
  readonly walBacklogBytes: Gauge

  constructor(collectDefaults = true) {
    this.registry = new Registry()
    if (collectDefaults) {
      collectDefaultMetrics({ register: this.registry, prefix: 'telemetry_process_' })
    }

    this.httpRequestsTotal = new Counter({
      name: 'telemetry_http_requests_total',
      help: 'Total HTTP requests handled by telemetry server',
      labelNames: ['route', 'status'],
      registers: [this.registry],
    })

    this.httpDurationSeconds = new Histogram({
      name: 'telemetry_http_duration_seconds',
      help: 'HTTP request latency in seconds',
      labelNames: ['route', 'status'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
      registers: [this.registry],
    })

    this.eventsIngestedTotal = new Counter({
      name: 'telemetry_events_ingested_total',
      help: 'Total valid events accepted into ingestion sink',
      labelNames: ['event_type', 'plugin_version'],
      registers: [this.registry],
    })

    this.eventsDroppedTotal = new Counter({
      name: 'telemetry_events_dropped_total',
      help: 'Total events dropped or rejected',
      labelNames: ['reason'],
      registers: [this.registry],
    })

    this.piiFieldsStrippedTotal = new Counter({
      name: 'telemetry_pii_fields_stripped_total',
      help: 'Total property fields stripped by server-side PII sanitizer',
      labelNames: ['reason'],
      registers: [this.registry],
    })

    this.feedbackSubmittedTotal = new Counter({
      name: 'telemetry_feedback_submitted_total',
      help: 'Total explicit user feedback submissions stored',
      labelNames: ['category'],
      registers: [this.registry],
    })

    this.deletionJobsCreatedTotal = new Counter({
      name: 'telemetry_deletion_jobs_created_total',
      help: 'Total verified privacy deletion jobs queued',
      registers: [this.registry],
    })

    this.queueDepth = new Gauge({
      name: 'telemetry_queue_depth',
      help: 'Current number of events buffered in memory queue',
      registers: [this.registry],
    })

    this.queueBytes = new Gauge({
      name: 'telemetry_queue_bytes',
      help: 'Estimated byte size of buffered events in memory queue',
      registers: [this.registry],
    })

    this.queueUtilizationRatio = new Gauge({
      name: 'telemetry_queue_utilization_ratio',
      help: 'Max ratio of queue count/bytes capacity currently in use (0..1)',
      registers: [this.registry],
    })

    this.dbFlushDurationSeconds = new Histogram({
      name: 'telemetry_db_flush_duration_seconds',
      help: 'Duration of MySQL batch flush operations in seconds',
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers: [this.registry],
    })

    this.dbFlushErrorsTotal = new Counter({
      name: 'telemetry_db_flush_errors_total',
      help: 'Total MySQL batch flush errors',
      registers: [this.registry],
    })

    this.walBacklogBytes = new Gauge({
      name: 'telemetry_wal_backlog_bytes',
      help: 'Current disk WAL fallback backlog size in bytes',
      registers: [this.registry],
    })
  }
}

export function startMetricsServer(
  metrics: TelemetryMetrics,
  host: string,
  port: number,
  logger: Logger,
): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && (req.url === '/metrics' || req.url?.startsWith('/metrics?'))) {
        metrics.registry
          .metrics()
          .then((body) => {
            res.writeHead(200, {
              'content-type': metrics.registry.contentType,
              'cache-control': 'no-store',
            })
            res.end(body)
          })
          .catch((err: unknown) => {
            logger.error({ err }, 'failed to collect prometheus metrics')
            res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('metrics collection error')
          })
        return
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
    })

    server.once('error', reject)
    server.listen(port, host, () => {
      logger.info({ host, port }, 'internal prometheus metrics server listening')
      resolve(server)
    })
  })
}

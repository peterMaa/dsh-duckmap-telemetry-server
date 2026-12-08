import type { FastifyInstance } from 'fastify'
import type { AppConfig } from '../config.js'
import type { EventSink } from '../ingest/sink.js'
import type { EventRepository } from '../ingest/types.js'

export interface HealthRouteDeps {
  config: AppConfig
  sink: EventSink
  eventRepo: EventRepository
  isShuttingDown: () => boolean
}

export function registerHealthRoutes(app: FastifyInstance, deps: HealthRouteDeps): void {
  app.get('/healthz', async () => {
    return {
      ok: true,
      status: 'alive',
      version: deps.config.appVersion,
      uptime_s: Math.floor(process.uptime()),
    }
  })

  app.get('/readyz', async (_request, reply) => {
    const queue = deps.sink.getStats()
    if (deps.isShuttingDown() || queue.shuttingDown) {
      return reply.code(503).send({
        ok: false,
        status: 'not_ready',
        reason: 'shutting_down',
        queue,
      })
    }

    if (queue.utilizationRatio >= 0.98) {
      return reply.code(503).send({
        ok: false,
        status: 'not_ready',
        reason: 'queue_saturated',
        queue,
      })
    }

    const dbOk = await deps.eventRepo.ping().catch(() => false)
    if (!dbOk) {
      return reply.code(503).send({
        ok: false,
        status: 'not_ready',
        reason: 'database_unavailable',
        queue,
      })
    }

    return reply.code(200).send({
      ok: true,
      status: 'ready',
      queue,
    })
  })
}

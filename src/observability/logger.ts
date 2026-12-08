import pino, { type Logger } from 'pino'

export function createLogger(level: string, appVersion: string): Logger {
  return pino({
    level,
    base: {
      service: 'dsh-duckmap-telemetry-server',
      version: appVersion,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-forwarded-for"]',
        'req.headers["x-real-ip"]',
        'req.remoteAddress',
        '*.deletion_secret',
        '*.password',
        '*.api_key',
        '*.token',
      ],
      censor: '[REDACTED]',
    },
  })
}

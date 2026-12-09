export const APP_ID = 'dsh-duckmap' as const
export const SCHEMA_VERSION = 1 as const
export const DEFAULT_PUBLIC_CLIENT_TAG = 'dsh-duckmap-telemetry-v1' as const

export const EVENT_SOURCES = ['host', 'client'] as const
export type EventSource = (typeof EVENT_SOURCES)[number]

export const EVENT_TYPES = [
  'lifecycle',
  'session',
  'tool',
  'map',
  'export',
  'project',
  'error',
  'ui',
] as const
export type EventType = (typeof EVENT_TYPES)[number]

export const EVENT_STATUSES = ['ok', 'error', 'canceled'] as const
export type EventStatus = (typeof EVENT_STATUSES)[number]

export const EVENT_STATUS_CODE: Record<EventStatus, 0 | 1 | 2> = {
  error: 0,
  ok: 1,
  canceled: 2,
}

export const EVENT_WHITELIST_BY_TYPE: Record<EventType, ReadonlySet<string>> = {
  lifecycle: new Set(['plugin.activated', 'plugin.enabled_changed']),
  session: new Set([
    'session.gis_entered',
    'session.gis_exited',
    'session.model_changed',
    'session.ended',
  ]),
  tool: new Set(['tool.invoked']),
  map: new Set([
    'map.basemap_switched',
    'map.layer_imported',
    'map.layer_exported',
    'map.layer_styled',
    'map.measure_used',
    'map.draw_saved',
    'map.render_error',
  ]),
  export: new Set(['export.completed', 'export.sent_to_agent', 'export.cancelled']),
  project: new Set(['project.saved', 'project.imported']),
  ui: new Set(['ui.panel_toggled', 'ui.panel_resized', 'ui.gis_assistant_triggered']),
  error: new Set(['error.host_route', 'error.client_runtime', 'error.worker_job']),
}

export function isWhitelistedEvent(eventType: EventType, eventName: string): boolean {
  return EVENT_WHITELIST_BY_TYPE[eventType]?.has(eventName) ?? false
}

export const FEEDBACK_CATEGORIES = [
  'bug',
  'feature',
  'performance',
  'ux',
  'gis_accuracy',
  'other',
] as const
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number]

export const OS_NAMES = ['darwin', 'win32', 'linux', 'unknown'] as const
export type OsName = (typeof OS_NAMES)[number]

export const OS_ARCHS = ['arm64', 'x64', 'ia32', 'unknown'] as const
export type OsArch = (typeof OS_ARCHS)[number]

export const RUNTIMES = ['node-host', 'electron', 'web'] as const
export type ClientRuntime = (typeof RUNTIMES)[number]

export const ERROR_CODES = {
  INVALID_JSON: 'INVALID_JSON',
  SCHEMA_VALIDATION_FAILED: 'SCHEMA_VALIDATION_FAILED',
  BATCH_TOO_LARGE: 'BATCH_TOO_LARGE',
  TIMESTAMP_OUT_OF_WINDOW: 'TIMESTAMP_OUT_OF_WINDOW',
  UNSUPPORTED_SCHEMA_VERSION: 'UNSUPPORTED_SCHEMA_VERSION',
  UNKNOWN_EVENT_NAME: 'UNKNOWN_EVENT_NAME',
  PROPERTIES_INVALID: 'PROPERTIES_INVALID',
  CONSENT_REQUIRED: 'CONSENT_REQUIRED',
  ADMIN_UNAUTHORIZED: 'ADMIN_UNAUTHORIZED',
  INVALID_CLIENT_SIGNATURE: 'INVALID_CLIENT_SIGNATURE',
  INVALID_DELETION_SECRET: 'INVALID_DELETION_SECRET',
  ORIGIN_NOT_ALLOWED: 'ORIGIN_NOT_ALLOWED',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  RATE_LIMITED: 'RATE_LIMITED',
  QUEUE_OVERLOADED: 'QUEUE_OVERLOADED',
  SERVER_SHUTTING_DOWN: 'SERVER_SHUTTING_DOWN',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]

export const REGEX = {
  UID: '^[a-f0-9]{64}$',
  SHA256_HEX: '^[a-f0-9]{64}$',
  ID_ASCII: '^[a-zA-Z0-9_-]{16,64}$',
  SESSION_ID: '^[a-zA-Z0-9_-]{1,64}$',
  VERSION: '^[0-9a-zA-Z._-]{1,32}$',
  LOCALE: '^[a-zA-Z0-9_-]{1,16}$',
  EVENT_NAME: '^[a-z][a-z0-9_.-]{1,63}$',
  ASCII_TOKEN_64: '^[\\x20-\\x7E]{1,64}$',
  CONTEXT_TAG: '^[a-zA-Z0-9_.:-]{1,32}$',
} as const

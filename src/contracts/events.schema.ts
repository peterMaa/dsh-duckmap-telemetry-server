import { Type, type Static } from '@sinclair/typebox'
import {
  APP_ID,
  EVENT_SOURCES,
  EVENT_STATUSES,
  EVENT_TYPES,
  OS_ARCHS,
  OS_NAMES,
  REGEX,
  RUNTIMES,
} from './constants.js'

export const ConsentSchema = Type.Object(
  {
    granted: Type.Boolean(),
    version: Type.String({ pattern: REGEX.VERSION, maxLength: 16 }),
  },
  { additionalProperties: false },
)

export const EnvSchema = Type.Object(
  {
    dsh_version: Type.String({ pattern: REGEX.VERSION, maxLength: 32 }),
    plugin_version: Type.String({ pattern: REGEX.VERSION, maxLength: 32 }),
    os: Type.Union(OS_NAMES.map((v) => Type.Literal(v))),
    arch: Type.Union(OS_ARCHS.map((v) => Type.Literal(v))),
    locale: Type.String({ pattern: REGEX.LOCALE, maxLength: 16 }),
    runtime: Type.Optional(Type.Union(RUNTIMES.map((v) => Type.Literal(v)))),
  },
  { additionalProperties: false },
)

export const TelemetryEventSchema = Type.Object(
  {
    event_id: Type.String({ pattern: REGEX.ID_ASCII, minLength: 16, maxLength: 64 }),
    event_source: Type.Union(EVENT_SOURCES.map((v) => Type.Literal(v))),
    event_type: Type.Union(EVENT_TYPES.map((v) => Type.Literal(v))),
    event_name: Type.String({ pattern: REGEX.EVENT_NAME, minLength: 2, maxLength: 64 }),
    client_ts: Type.Integer({ minimum: 0 }),
    session_id: Type.Optional(
      Type.Union([Type.String({ pattern: REGEX.SESSION_ID, maxLength: 64 }), Type.Null()]),
    ),
    model_provider: Type.Optional(
      Type.Union([Type.String({ pattern: REGEX.ASCII_TOKEN_64, maxLength: 64 }), Type.Null()]),
    ),
    model_name: Type.Optional(
      Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()]),
    ),
    status: Type.Union(EVENT_STATUSES.map((v) => Type.Literal(v))),
    error_code: Type.Optional(
      Type.Union([Type.String({ pattern: REGEX.ASCII_TOKEN_64, maxLength: 64 }), Type.Null()]),
    ),
    duration_ms: Type.Optional(
      Type.Union([Type.Integer({ minimum: 0, maximum: 86_400_000 }), Type.Null()]),
    ),
    properties: Type.Optional(
      Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()]),
    ),
  },
  { additionalProperties: false },
)

export const TelemetryBatchRequestSchema = Type.Object(
  {
    schema_version: Type.Integer({ minimum: 1 }),
    app_id: Type.Literal(APP_ID),
    sent_at: Type.Integer({ minimum: 0 }),
    uid: Type.String({ pattern: REGEX.UID, minLength: 64, maxLength: 64 }),
    consent: ConsentSchema,
    deletion_token_hash: Type.Optional(
      Type.Union([Type.String({ pattern: REGEX.SHA256_HEX, minLength: 64, maxLength: 64 }), Type.Null()]),
    ),
    env: EnvSchema,
    events: Type.Array(TelemetryEventSchema, { minItems: 1, maxItems: 500 }),
  },
  { additionalProperties: false },
)

export type TelemetryEventInput = Static<typeof TelemetryEventSchema>
export type TelemetryBatchRequest = Static<typeof TelemetryBatchRequestSchema>
export type TelemetryEnvInput = Static<typeof EnvSchema>

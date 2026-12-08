import { Type, type Static } from '@sinclair/typebox'
import { APP_ID, FEEDBACK_CATEGORIES, REGEX } from './constants.js'
import { ConsentSchema, EnvSchema } from './events.schema.js'

export const FeedbackRequestSchema = Type.Object(
  {
    schema_version: Type.Integer({ minimum: 1 }),
    app_id: Type.Literal(APP_ID),
    sent_at: Type.Integer({ minimum: 0 }),
    uid: Type.String({ pattern: REGEX.UID, minLength: 64, maxLength: 64 }),
    feedback_id: Type.String({ pattern: REGEX.ID_ASCII, minLength: 16, maxLength: 64 }),
    client_ts: Type.Integer({ minimum: 0 }),
    consent: Type.Optional(ConsentSchema),
    env: EnvSchema,
    session_id: Type.Optional(
      Type.Union([Type.String({ pattern: REGEX.SESSION_ID, maxLength: 64 }), Type.Null()]),
    ),
    model_provider: Type.Optional(
      Type.Union([Type.String({ pattern: REGEX.ASCII_TOKEN_64, maxLength: 64 }), Type.Null()]),
    ),
    model_name: Type.Optional(
      Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()]),
    ),
    rating: Type.Optional(
      Type.Union([Type.Integer({ minimum: 1, maximum: 5 }), Type.Null()]),
    ),
    category: Type.Union(FEEDBACK_CATEGORIES.map((v) => Type.Literal(v))),
    comment: Type.String({ minLength: 1, maxLength: 1000 }),
    context_tags: Type.Optional(
      Type.Array(Type.String({ pattern: REGEX.CONTEXT_TAG, minLength: 1, maxLength: 32 }), {
        maxItems: 10,
      }),
    ),
  },
  { additionalProperties: false },
)

export type FeedbackRequest = Static<typeof FeedbackRequestSchema>

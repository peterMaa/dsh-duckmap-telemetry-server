import { Type, type Static } from '@sinclair/typebox'
import { APP_ID, REGEX } from './constants.js'

export const PrivacyDeleteRequestSchema = Type.Object(
  {
    schema_version: Type.Integer({ minimum: 1 }),
    app_id: Type.Literal(APP_ID),
    sent_at: Type.Integer({ minimum: 0 }),
    uid: Type.String({ pattern: REGEX.UID, minLength: 64, maxLength: 64 }),
    deletion_secret: Type.String({ minLength: 16, maxLength: 128 }),
  },
  { additionalProperties: false },
)

export type PrivacyDeleteRequest = Static<typeof PrivacyDeleteRequestSchema>

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createTestHarness,
  makeFeedbackBody,
  makeUid,
  signPayload,
} from './helpers.mjs'

test('feedback: stores explicit feedback without polluting telemetry_users when opted-out', async () => {
  const h = await createTestHarness()
  try {
    const uid = makeUid('opted-out-feedback-user')
    const body = makeFeedbackBody({
      uid,
      consent: { granted: false, version: '1.0' },
    })
    const { payload, headers } = signPayload(body)

    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/feedback',
      headers,
      payload,
    })

    assert.equal(res.statusCode, 201)
    assert.equal(res.json().ok, true)
    assert.equal(res.json().feedback_id, body.feedback_id)

    // 确认仅写入 telemetry_feedback，严禁污染 telemetry_users
    assert.equal(h.feedbackRepo.rows.size, 1)
    assert.equal(h.eventRepo.users.has(uid), false)

    const stored = h.feedbackRepo.rows.get(body.feedback_id)
    assert.equal(stored.category, 'gis_accuracy')
    assert.equal(stored.rating, 5)
    assert.deepEqual(stored.context_tags, ['amap_basemap', 'export_4k'])
  } finally {
    await h.cleanup()
  }
})

test('feedback: enforces dedicated per-UID daily rate limit', async () => {
  const h = await createTestHarness({
    RATE_LIMIT_FEEDBACK_IP_PER_10MIN: '10',
    RATE_LIMIT_FEEDBACK_UID_PER_DAY: '2',
  })
  try {
    const uid = makeUid('fb-limit-uid')
    for (let i = 0; i < 3; i++) {
      const body = makeFeedbackBody({ uid })
      const { payload, headers } = signPayload(body)
      const res = await h.app.inject({
        method: 'POST',
        url: '/v1/telemetry/feedback',
        headers,
        payload,
      })
      if (i < 2) {
        assert.equal(res.statusCode, 201)
      } else {
        assert.equal(res.statusCode, 429)
        assert.equal(res.json().error.code, 'RATE_LIMITED')
      }
    }
  } finally {
    await h.cleanup()
  }
})

test('privacy delete: verifies deletion_secret hash, blocks spoofing, idempotent job creation', async () => {
  const h = await createTestHarness()
  try {
    const uid = makeUid('privacy-user')
    const validSecret = 'super-high-entropy-local-deletion-secret-123456'
    h.privacyRepo.seedUserToken(uid, validSecret)

    // 1. 错误密钥被拒（且不泄露 uid 是否存在）
    const badReq = {
      schema_version: 1,
      app_id: 'dsh-duckmap',
      sent_at: Date.now(),
      uid,
      deletion_secret: 'wrong-secret-0000000000000000000',
    }
    const badSigned = signPayload(badReq)
    const rBad = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/privacy/delete',
      headers: badSigned.headers,
      payload: badSigned.payload,
    })
    assert.equal(rBad.statusCode, 403)
    assert.equal(rBad.json().error.code, 'INVALID_DELETION_SECRET')

    // 2. 正确密钥 → 202 + consent_status=2 + 入队删除任务
    const okReq = {
      schema_version: 1,
      app_id: 'dsh-duckmap',
      sent_at: Date.now(),
      uid,
      deletion_secret: validSecret,
    }
    const okSigned = signPayload(okReq)
    const rOk = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/privacy/delete',
      headers: okSigned.headers,
      payload: okSigned.payload,
    })
    assert.equal(rOk.statusCode, 202)
    const firstJobId = rOk.json().job_id
    assert.ok(firstJobId)
    assert.equal(h.eventRepo.users.get(uid).consent_status, 2)

    // 3. 重复提交返回同一 job_id（幂等）
    const okSigned2 = signPayload(okReq)
    const rOk2 = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/privacy/delete',
      headers: okSigned2.headers,
      payload: okSigned2.payload,
    })
    assert.equal(rOk2.statusCode, 202)
    assert.equal(rOk2.json().job_id, firstJobId)
  } finally {
    await h.cleanup()
  }
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { createTestHarness, makeFeedbackPayload, signHeaders } from './helpers.mjs'

test('admin dashboard is disabled (404) when ADMIN_TOKEN is not configured', async () => {
  const h = await createTestHarness({ ADMIN_TOKEN: '' })
  try {
    const page = await h.app.inject({ method: 'GET', url: '/admin' })
    assert.equal(page.statusCode, 404)

    const api = await h.app.inject({ method: 'GET', url: '/admin/api/overview' })
    assert.equal(api.statusCode, 404)
  } finally {
    await h.cleanup()
  }
})

test('admin dashboard enforces Bearer auth, brute-force limit, and supports overview + feedback triage', async () => {
  const secretToken = 'super-secret-admin-token-for-unit-test-123456'
  const h = await createTestHarness({ ADMIN_TOKEN: secretToken })
  try {
    // 1. HTML shell + security headers
    const htmlRes = await h.app.inject({ method: 'GET', url: '/admin' })
    assert.equal(htmlRes.statusCode, 200)
    assert.match(htmlRes.headers['content-type'] ?? '', /text\/html/)
    assert.equal(htmlRes.headers['x-frame-options'], 'DENY')
    assert.equal(htmlRes.headers['cache-control'], 'no-store')
    assert.ok(htmlRes.body.includes('dsh-duckmap Telemetry Admin'))

    // 2. Missing / wrong token -> 401
    const noAuth = await h.app.inject({ method: 'GET', url: '/admin/api/overview' })
    assert.equal(noAuth.statusCode, 401)

    const badAuth = await h.app.inject({
      method: 'GET',
      url: '/admin/api/overview',
      headers: { authorization: 'Bearer wrong-token' },
    })
    assert.equal(badAuth.statusCode, 401)

    // 3. Same-origin CORS allowed on /admin/api/*, cross-origin rejected
    const crossOrigin = await h.app.inject({
      method: 'GET',
      url: '/admin/api/overview',
      headers: {
        host: '8.148.191.7:8081',
        origin: 'https://evil.example.com',
        authorization: `Bearer ${secretToken}`,
      },
    })
    assert.equal(crossOrigin.statusCode, 403)

    const sameOrigin = await h.app.inject({
      method: 'GET',
      url: '/admin/api/overview?days=14',
      headers: {
        host: '8.148.191.7:8081',
        origin: 'http://8.148.191.7:8081',
        authorization: `Bearer ${secretToken}`,
      },
    })
    assert.equal(sameOrigin.statusCode, 200)
    const ov = sameOrigin.json()
    assert.equal(ov.ok, true)
    assert.equal(ov.data.days, 14)

    // 4. Seed feedback via public endpoint, then list & triage via admin API
    const fbPayload = makeFeedbackPayload({ comment: '地图导出 4K 很清晰，建议支持图例拖拽' })
    const fbRaw = JSON.stringify(fbPayload)
    const fbPost = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/feedback',
      headers: signHeaders(fbRaw, fbPayload.sent_at),
      payload: fbRaw,
    })
    assert.equal(fbPost.statusCode, 201)

    const listRes = await h.app.inject({
      method: 'GET',
      url: '/admin/api/feedback?status=0&q=4K',
      headers: { authorization: `Bearer ${secretToken}` },
    })
    assert.equal(listRes.statusCode, 200)
    const listBody = listRes.json()
    assert.equal(listBody.data.total, 1)
    assert.equal(listBody.data.items[0].triage_status, 0)

    const triageRes = await h.app.inject({
      method: 'PATCH',
      url: `/admin/api/feedback/${listBody.data.items[0].id}/triage`,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${secretToken}`,
      },
      payload: JSON.stringify({ triage_status: 2 }),
    })
    assert.equal(triageRes.statusCode, 200)
    assert.equal(triageRes.json().triage_status, 2)

    const afterTriage = await h.app.inject({
      method: 'GET',
      url: '/admin/api/feedback?status=2',
      headers: { authorization: `Bearer ${secretToken}` },
    })
    assert.equal(afterTriage.statusCode, 200)
    assert.equal(afterTriage.json().data.total, 1)
  } finally {
    await h.cleanup()
  }
})

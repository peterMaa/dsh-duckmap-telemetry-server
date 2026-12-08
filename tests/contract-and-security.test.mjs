import assert from 'node:assert/strict'
import test from 'node:test'
import zlib from 'node:zlib'
import {
  createTestHarness,
  makeBatchBody,
  makeEvent,
  makeUid,
  signPayload,
} from './helpers.mjs'

test('events: ingests valid batch (host/client, ok/error/canceled, 64B/128B model, deterministic event_date)', async () => {
  // 模拟 UTC 23:59:00 接收到客户端快 4 分钟（+4min 合法窗内）的事件 → 落入次日 00:03:00 UTC
  const serverNow = Date.parse('2026-12-31T23:59:00.000Z')
  const clientAhead = Date.parse('2027-01-01T00:03:00.000Z')
  const h = await createTestHarness({}, { now: () => serverNow })

  try {
    const longProvider = 'p'.repeat(64)
    const longModel = 'openrouter/' + 'm'.repeat(117) // 128 chars exact
    const body = makeBatchBody({
      sent_at: serverNow,
      events: [
        makeEvent({
          event_source: 'host',
          event_type: 'tool',
          event_name: 'tool.invoked',
          status: 'ok',
          client_ts: clientAhead,
          model_provider: longProvider,
          model_name: longModel,
        }),
        makeEvent({
          event_source: 'client',
          event_type: 'export',
          event_name: 'export.cancelled',
          status: 'canceled',
          client_ts: serverNow - 1000,
          duration_ms: 45,
        }),
        makeEvent({
          event_source: 'client',
          event_type: 'error',
          event_name: 'error.client_runtime',
          status: 'error',
          error_code: 'WEBGL_CONTEXT_LOST',
          client_ts: serverNow - 500,
        }),
      ],
    })

    const { payload, headers } = signPayload(body, { gzip: true })
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/events',
      headers,
      payload,
    })

    assert.equal(res.statusCode, 202)
    const json = res.json()
    assert.equal(json.ok, true)
    assert.equal(json.accepted, 3)
    assert.equal(json.rejected, 0)

    await h.sink.flushNow()
    assert.equal(h.eventRepo.events.size, 3)

    const stored = [...h.eventRepo.events.values()]
    const e1 = stored.find((e) => e.event_name === 'tool.invoked')
    const e2 = stored.find((e) => e.event_name === 'export.cancelled')
    const e3 = stored.find((e) => e.event_name === 'error.client_runtime')

    assert.equal(e1.event_date, '2027-01-01') // 纯确定性 UTC_DATE(client_ts)，绝不被 server_date 钳制
    assert.equal(e1.model_provider.length, 64)
    assert.equal(e1.model_name.length, 128)
    assert.equal(e1.status, 1)
    assert.equal(e2.status, 2)
    assert.equal(e2.event_source, 'client')
    assert.equal(e3.status, 0)
    assert.equal(e3.error_code, 'WEBGL_CONTEXT_LOST')
    assert.equal(h.eventRepo.dailyActive.has(`2027-01-01:${body.uid}`), true)
    assert.equal(h.eventRepo.dailyActive.has(`2026-12-31:${body.uid}`), true)
  } finally {
    await h.cleanup()
  }
})

test('security: rejects invalid X-Telemetry-Digest and consent.granted=false', async () => {
  const h = await createTestHarness()
  try {
    const body = makeBatchBody()
    const badSig = signPayload(body, { digest: '0'.repeat(64) })
    const r1 = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/events',
      headers: badSig.headers,
      payload: badSig.payload,
    })
    assert.equal(r1.statusCode, 403)
    assert.equal(r1.json().error.code, 'INVALID_CLIENT_SIGNATURE')

    const noConsent = makeBatchBody({ consent: { granted: false, version: '1.0' } })
    const s2 = signPayload(noConsent)
    const r2 = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/events',
      headers: s2.headers,
      payload: s2.payload,
    })
    assert.equal(r2.statusCode, 403)
    assert.equal(r2.json().error.code, 'CONSENT_REQUIRED')
  } finally {
    await h.cleanup()
  }
})

test('security: blocks gzip bomb exceeding MAX_INFLATED_BYTES with 413', async () => {
  const h = await createTestHarness({ MAX_BODY_BYTES: '131072', MAX_INFLATED_BYTES: '8192' })
  try {
    // 100KB 高度可压缩 JSON（压缩后仅几百字节，但解压超过 8KB）
    const hugeJson = JSON.stringify({ pad: 'A'.repeat(100_000) })
    const compressed = zlib.gzipSync(Buffer.from(hugeJson, 'utf8'))
    assert.ok(compressed.byteLength < 2048)

    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/events',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      payload: compressed,
    })
    assert.equal(res.statusCode, 413)
    assert.equal(res.json().error.code, 'PAYLOAD_TOO_LARGE')
  } finally {
    await h.cleanup()
  }
})

test('security: CORS allows loopback & whitelist, rejects Origin: null and unknown origin', async () => {
  const h = await createTestHarness({ ALLOWED_ORIGINS: 'https://telemetry.example.com' })
  try {
    // Origin: null 必须明确拒绝
    const rNull = await h.app.inject({
      method: 'OPTIONS',
      url: '/v1/telemetry/events',
      headers: { origin: 'null' },
    })
    assert.equal(rNull.statusCode, 403)
    assert.equal(rNull.json().error.code, 'ORIGIN_NOT_ALLOWED')

    // 未知域名拒绝
    const rEvil = await h.app.inject({
      method: 'OPTIONS',
      url: '/v1/telemetry/events',
      headers: { origin: 'https://evil.example.org' },
    })
    assert.equal(rEvil.statusCode, 403)

    // 回环与白名单放行，且不返回 Access-Control-Allow-Credentials
    const rLocal = await h.app.inject({
      method: 'OPTIONS',
      url: '/v1/telemetry/events',
      headers: { origin: 'http://127.0.0.1:4123' },
    })
    assert.equal(rLocal.statusCode, 204)
    assert.equal(rLocal.headers['access-control-allow-origin'], 'http://127.0.0.1:4123')
    assert.equal(rLocal.headers['access-control-allow-credentials'], undefined)
  } finally {
    await h.cleanup()
  }
})

test('security: PII sanitizer strips sensitive keys, paths, API keys, coordinates, nested objects', async () => {
  const h = await createTestHarness()
  try {
    const body = makeBatchBody({
      events: [
        makeEvent({
          properties: {
            tool_name: 'webgis_buffer',
            prompt: 'secret user conversation',
            api_key: 'sk-12345678901234567890',
            safe_path_leak: '/Users/jason/private/data.xlsx',
            safe_email_leak: 'user@company.com',
            safe_coord_leak: '31.230416, 121.473701',
            nested_obj: { a: 1 },
            feature_count_bucket: '100_1k',
          },
        }),
      ],
    })
    const { payload, headers } = signPayload(body)
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/events',
      headers,
      payload,
    })
    assert.equal(res.statusCode, 202)
    await h.sink.flushNow()

    const [ev] = [...h.eventRepo.events.values()]
    assert.deepEqual(ev.properties, {
      tool_name: 'webgis_buffer',
      feature_count_bucket: '100_1k',
    })
  } finally {
    await h.cleanup()
  }
})

test('contract: partial accept rejects out-of-window client_ts and unknown event_name', async () => {
  const now = Date.now()
  const h = await createTestHarness({}, { now: () => now })
  try {
    const body = makeBatchBody({
      sent_at: now,
      events: [
        makeEvent({ event_id: 'evt_valid_0000000001', client_ts: now - 1000 }),
        makeEvent({
          event_id: 'evt_stale_0000000002',
          client_ts: now - 8 * 24 * 60 * 60 * 1000, // > 7d
        }),
        makeEvent({
          event_id: 'evt_unknown_00000003',
          event_type: 'tool',
          event_name: 'tool.unregistered_attack',
          client_ts: now - 1000,
        }),
      ],
    })
    const { payload, headers } = signPayload(body)
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/events',
      headers,
      payload,
    })
    assert.equal(res.statusCode, 202)
    const json = res.json()
    assert.equal(json.accepted, 1)
    assert.equal(json.rejected, 2)
    assert.equal(json.rejected_items[0].code, 'TIMESTAMP_OUT_OF_WINDOW')
    assert.equal(json.rejected_items[1].code, 'UNKNOWN_EVENT_NAME')
  } finally {
    await h.cleanup()
  }
})

test('security: rate limiter enforces 429 and IP-UID cardinality triggers Shadow Quarantine', async () => {
  const h = await createTestHarness({
    RATE_LIMIT_IP_PER_MIN: '100',
    RATE_LIMIT_UID_PER_MIN: '2',
    IP_CARDINALITY_MAX_UIDS: '3',
  })
  try {
    const uid = makeUid('rate-limit-uid')
    // 1st & 2nd pass, 3rd hits UID rate limit (429)
    for (let i = 0; i < 3; i++) {
      const body = makeBatchBody({ uid, events: [makeEvent()] })
      const { payload, headers } = signPayload(body)
      const res = await h.app.inject({
        method: 'POST',
        url: '/v1/telemetry/events',
        headers,
        payload,
      })
      if (i < 2) {
        assert.equal(res.statusCode, 202)
      } else {
        assert.equal(res.statusCode, 429)
        assert.equal(res.json().error.code, 'RATE_LIMITED')
        assert.ok(Number(res.headers['retry-after']) >= 1)
      }
    }

    // 触发 IP-UID 基数异常（超过 3 个不同 UID → 第 4 个开始 Shadow Quarantine 返回 202 但零落库）
    await h.sink.flushNow()
    const beforeCount = h.eventRepo.events.size

    for (let k = 1; k <= 4; k++) {
      const body = makeBatchBody({ uid: makeUid(`fake-uid-${k}`), events: [makeEvent()] })
      const { payload, headers } = signPayload(body)
      const res = await h.app.inject({
        method: 'POST',
        url: '/v1/telemetry/events',
        headers,
        payload,
      })
      assert.equal(res.statusCode, 202)
    }

    await h.sink.flushNow()
    // 已有 1 个 uid（rate-limit-uid）+ fake-uid-1 + fake-uid-2 = 3 个正常，fake-uid-3 和 fake-uid-4 被影子隔离
    assert.equal(h.eventRepo.events.size, beforeCount + 2)
  } finally {
    await h.cleanup()
  }
})

test('health: /healthz and /readyz reflect DB & shutdown state', async () => {
  const h = await createTestHarness()
  try {
    const rHealth = await h.app.inject({ method: 'GET', url: '/healthz' })
    assert.equal(rHealth.statusCode, 200)

    const rReady1 = await h.app.inject({ method: 'GET', url: '/readyz' })
    assert.equal(rReady1.statusCode, 200)

    h.eventRepo.healthy = false
    const rReadyDbDown = await h.app.inject({ method: 'GET', url: '/readyz' })
    assert.equal(rReadyDbDown.statusCode, 503)
    assert.equal(rReadyDbDown.json().reason, 'database_unavailable')

    h.eventRepo.healthy = true
    h.setShuttingDown(true)
    const rReadyShutting = await h.app.inject({ method: 'GET', url: '/readyz' })
    assert.equal(rReadyShutting.statusCode, 503)
    assert.equal(rReadyShutting.json().reason, 'shutting_down')
  } finally {
    await h.cleanup()
  }
})

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import {
  computeMaxUpperBound,
  formatMonthPartition,
  formatQuarterPartition,
  selectExpiredPartitions,
  selectMonotonicNewPartitions,
} from '../dist/jobs/partition-maintainer.js'
import {
  createTestHarness,
  makeBatchBody,
  makeEvent,
  makeUid,
  signPayload,
} from './helpers.mjs'

test('queue: deduplicates retries and prevents double counting on users/sessions', async () => {
  const h = await createTestHarness()
  try {
    const uid = makeUid('dedup-user')
    const sharedEvent = makeEvent({ event_id: 'evt_idempotent_000001' })
    const body = makeBatchBody({ uid, events: [sharedEvent] })

    // 连续上报同一事件两次
    for (let i = 0; i < 2; i++) {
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
    assert.equal(h.eventRepo.events.size, 1)
    assert.equal(h.eventRepo.users.get(uid).total_events, 1)
    assert.equal(h.eventRepo.users.get(uid).total_sessions, 1)

    // 模拟绕过内存 LRU 直接重放同一批事件（如多副本/WAL 恢复），repo 级预检仍保证零重复累加
    const [storedEv] = [...h.eventRepo.events.values()]
    await h.eventRepo.writeBatch([storedEv])
    assert.equal(h.eventRepo.users.get(uid).total_events, 1)
    assert.equal(h.eventRepo.users.get(uid).total_sessions, 1)
  } finally {
    await h.cleanup()
  }
})

test('queue: enforces backpressure with 503 QUEUE_OVERLOADED when full', async () => {
  const h = await createTestHarness({
    QUEUE_MAX_EVENTS: '10',
    FLUSH_BATCH_SIZE: '100',
    FLUSH_INTERVAL_MS: '60000',
  })
  try {
    const uid = makeUid('backpressure-user')
    // 先入队 7 条（未达 80% 触发线，暂不自动刷空）
    const b1 = makeBatchBody({
      uid,
      events: Array.from({ length: 7 }, () => makeEvent()),
    })
    const s1 = signPayload(b1)
    const r1 = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/events',
      headers: s1.headers,
      payload: s1.payload,
    })
    assert.equal(r1.statusCode, 202)

    // 再塞 5 条（7 + 5 > 10）立即返回 503 背压保护
    const b2 = makeBatchBody({
      uid,
      events: Array.from({ length: 5 }, () => makeEvent()),
    })
    const s2 = signPayload(b2)
    const r2 = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/events',
      headers: s2.headers,
      payload: s2.payload,
    })
    assert.equal(r2.statusCode, 503)
    assert.equal(r2.json().error.code, 'QUEUE_OVERLOADED')
    assert.equal(r2.json().error.retryable, true)
    assert.equal(r2.headers['retry-after'], '5')
  } finally {
    await h.cleanup()
  }
})

test('resilience: spills failed batches to local WAL and replays cleanly after DB recovers', async () => {
  const h = await createTestHarness(
    { FLUSH_BATCH_SIZE: '50' },
    { retryDelaysMs: [2, 2, 2] },
  )
  try {
    const uid = makeUid('wal-user')
    const body = makeBatchBody({
      uid,
      events: [makeEvent(), makeEvent(), makeEvent()],
    })
    const { payload, headers } = signPayload(body)
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/events',
      headers,
      payload,
    })
    assert.equal(res.statusCode, 202)

    // 模拟 DB 连续 4 次失败（1 初始 + 3 重试）→ 落盘本地 WAL
    h.eventRepo.failWrites = 4
    await h.sink.flushNow()
    assert.equal(h.eventRepo.events.size, 0)

    const walFile = path.join(h.walDir, 'telemetry-fallback.jsonl')
    const walContent = await fs.readFile(walFile, 'utf8')
    assert.equal(walContent.trim().split('\n').length, 3)

    // DB 恢复后重放 WAL → 3 条完整入库且 WAL 文件自动清空
    const replayed = await h.sink.replayWalOnce()
    assert.equal(replayed, 3)
    assert.equal(h.eventRepo.events.size, 3)
    await assert.rejects(() => fs.stat(walFile))
  } finally {
    await h.cleanup()
  }
})

test('shutdown: rejects new writes with 503 and drains buffered events cleanly without data loss', async () => {
  const h = await createTestHarness({ FLUSH_BATCH_SIZE: '100', FLUSH_INTERVAL_MS: '60000' })
  try {
    const uid = makeUid('shutdown-user')
    const body = makeBatchBody({
      uid,
      events: [makeEvent(), makeEvent()],
    })
    const { payload, headers } = signPayload(body)
    const r1 = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/events',
      headers,
      payload,
    })
    assert.equal(r1.statusCode, 202)
    assert.equal(h.sink.getStats().depth, 2)

    // 触发优雅停机
    h.setShuttingDown(true)
    const body2 = makeBatchBody({ uid, events: [makeEvent()] })
    const s2 = signPayload(body2)
    const r2 = await h.app.inject({
      method: 'POST',
      url: '/v1/telemetry/events',
      headers: s2.headers,
      payload: s2.payload,
    })
    assert.equal(r2.statusCode, 503)
    assert.equal(r2.json().error.code, 'SERVER_SHUTTING_DOWN')

    const drainRes = await h.sink.drain(5000)
    assert.equal(drainRes.remaining, 0)
    assert.equal(drainRes.flushedToWal, 0)
    assert.equal(h.eventRepo.events.size, 2)
  } finally {
    await h.cleanup()
  }
})

test('partition-maintainer: enforces strict monotonic upper bound (no Error 1493) and 8-quarter DAU drop', () => {
  const eventRows = [
    { PARTITION_NAME: 'p202612', PARTITION_DESCRIPTION: "'2027-01-01'" },
    { PARTITION_NAME: 'p202703', PARTITION_DESCRIPTION: "'2027-04-01'" },
    { PARTITION_NAME: 'p_max', PARTITION_DESCRIPTION: 'MAXVALUE' },
  ]
  const maxEventUpper = computeMaxUpperBound(eventRows)
  assert.equal(maxEventUpper, '2027-04-01')

  // 即使 p202701/p202702 缺失，也不得向 p_max 插入 <= 2027-04-01 的区间，防止 MySQL Error 1493
  const newMonthParts = selectMonotonicNewPartitions(
    [
      formatMonthPartition(2027, 1),
      formatMonthPartition(2027, 2),
      formatMonthPartition(2027, 4),
      formatMonthPartition(2027, 5),
    ],
    new Set(['p202612', 'p202703', 'p_max']),
    maxEventUpper,
  )
  assert.deepEqual(
    newMonthParts.map((p) => p.name),
    ['p202704', 'p202705'],
  )

  // DAU 季分区清理：当前 2029Q1 保留 8 季 -> cutoff = 2027-01-01，upper <= 2027-01-01 的 p2026q4 应被清理
  const dauRows = [
    { PARTITION_NAME: 'p2026q3', PARTITION_DESCRIPTION: "'2026-10-01'" },
    { PARTITION_NAME: 'p2026q4', PARTITION_DESCRIPTION: "'2027-01-01'" },
    { PARTITION_NAME: 'p2027q1', PARTITION_DESCRIPTION: "'2027-04-01'" },
    { PARTITION_NAME: 'p_max', PARTITION_DESCRIPTION: 'MAXVALUE' },
  ]
  assert.deepEqual(
    selectExpiredPartitions(dauRows, '2027-01-01', /^p\d{4}q[1-4]$/),
    ['p2026q3', 'p2026q4'],
  )
  assert.deepEqual(
    selectMonotonicNewPartitions(
      [formatQuarterPartition(2027, 1), formatQuarterPartition(2027, 2)],
      new Set(['p2027q1', 'p_max']),
      computeMaxUpperBound(dauRows),
    ).map((p) => p.name),
    ['p2027q2'],
  )
})

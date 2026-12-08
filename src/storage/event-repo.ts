import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { formatMysqlUtcDateTime3, formatUtcDate } from '../ingest/enricher.js'
import type { BatchWriteStats, EventRepository, NormalizedEvent } from '../ingest/types.js'
import { pingMysqlPool } from './mysql-pool.js'

interface ExistingEventRow extends RowDataPacket {
  event_date: string
  event_id: string
}

interface ExistingSessionRow extends RowDataPacket {
  session_id: string
}

interface SessionAggregate {
  session_id: string
  uid: string
  session_date: string
  started_at_ms: number
  ended_at_ms: number
  dsh_version: string
  plugin_version: string
  initial_model_name: string
  model_provider: string
  model_name: string
  model_switch_count: number
  used_gis_mode: 0 | 1
  has_export: 0 | 1
  event_count: number
  tool_call_count: number
  tool_error_count: number
  error_count: number
}

interface UserAggregate {
  uid: string
  deletion_token_hash: string | null
  first_seen_at_ms: number
  last_seen_at_ms: number
  first_dsh_version: string
  last_dsh_version: string
  first_plugin_version: string
  last_plugin_version: string
  last_model_provider: string
  last_model_name: string
  os_name: string
  os_arch: string
  locale: string
  country_code: string
  consent_version: string
  consent_updated_at_ms: number
  total_sessions: number
  total_events: number
}

const GIS_EVENT_TYPES = new Set(['map', 'export', 'project', 'tool'])

function isGisModeEvent(ev: NormalizedEvent): boolean {
  return ev.event_name === 'session.gis_entered' || GIS_EVENT_TYPES.has(ev.event_type)
}

function isExportEvent(ev: NormalizedEvent): boolean {
  return ev.event_name === 'export.completed' || ev.event_name === 'export.sent_to_agent'
}

/**
 * 生产级 MySQL 8.0+ 批量事件存储：
 * 1. 批内按 (event_date, event_id) 去重；
 * 2. 按 event_date 分组走 uk_event_id_date 覆盖索引预检已入库事件（支持分区裁剪，防重试/WAL重放导致汇总表重复累加）；
 * 3. 仅对真正新事件执行批量 INSERT IGNORE telemetry_events；
 * 4. 批内微聚合 + 按主键字典序排序防死锁，批量更新：
 *    - telemetry_user_daily_active
 *    - telemetry_sessions（先查已知 session_id 精准计算新增会话数）
 *    - telemetry_users（保留 consent_status=2 删除标记不被在途批次覆盖）
 */
export class MysqlEventRepository implements EventRepository {
  private readonly pool: Pool

  constructor(pool: Pool) {
    this.pool = pool
  }

  async ping(): Promise<boolean> {
    return pingMysqlPool(this.pool)
  }

  async writeBatch(rawEvents: NormalizedEvent[]): Promise<BatchWriteStats> {
    if (rawEvents.length === 0) {
      return { received: 0, insertedEvents: 0, dedupedEvents: 0 }
    }

    // 1. 批内去重
    const uniqueMap = new Map<string, NormalizedEvent>()
    for (const ev of rawEvents) {
      const key = `${ev.event_date}:${ev.event_id}`
      if (!uniqueMap.has(key)) {
        uniqueMap.set(key, ev)
      }
    }
    const batchUnique = [...uniqueMap.values()]

    const conn = await this.pool.getConnection()
    try {
      // 2. 覆盖索引预检已存在的 (event_date, event_id)（按 event_date 分组以触发分区裁剪）
      const existingKeys = await this.findExistingEventKeys(conn, batchUnique)
      const trulyNew = batchUnique.filter(
        (ev) => !existingKeys.has(`${ev.event_date}:${ev.event_id}`),
      )

      if (trulyNew.length === 0) {
        return {
          received: rawEvents.length,
          insertedEvents: 0,
          dedupedEvents: rawEvents.length,
        }
      }

      await conn.beginTransaction()
      try {
        // 3. 批量写入原始事件明细表（INSERT IGNORE 兜底并发幂等）
        const insertedEvents = await this.insertEvents(conn, trulyNew)

        // 4. 写入轻量日活表 telemetry_user_daily_active（排序防死锁）
        await this.upsertDailyActive(conn, trulyNew)

        // 5. 微聚合会话 + 精准统计本次新建会话数 -> 写入 telemetry_sessions
        const newSessionsByUid = await this.upsertSessions(conn, trulyNew)

        // 6. 微聚合用户画像 -> 写入 telemetry_users（排序防死锁）
        await this.upsertUsers(conn, trulyNew, newSessionsByUid)

        await conn.commit()
        return {
          received: rawEvents.length,
          insertedEvents,
          dedupedEvents: rawEvents.length - trulyNew.length,
        }
      } catch (err) {
        await conn.rollback().catch(() => undefined)
        throw err
      }
    } finally {
      conn.release()
    }
  }

  private async findExistingEventKeys(
    conn: PoolConnection,
    events: NormalizedEvent[],
  ): Promise<Set<string>> {
    const byDate = new Map<string, string[]>()
    for (const ev of events) {
      let arr = byDate.get(ev.event_date)
      if (!arr) {
        arr = []
        byDate.set(ev.event_date, arr)
      }
      arr.push(ev.event_id)
    }

    const found = new Set<string>()
    for (const [eventDate, ids] of byDate.entries()) {
      const [rows] = await conn.query<ExistingEventRow[]>(
        'SELECT event_date, event_id FROM telemetry_events WHERE event_date = ? AND event_id IN (?)',
        [eventDate, ids],
      )
      for (const row of rows) {
        const d = String(row.event_date).slice(0, 10)
        found.add(`${d}:${row.event_id}`)
      }
    }
    return found
  }

  private async insertEvents(conn: PoolConnection, events: NormalizedEvent[]): Promise<number> {
    const rows = events.map((ev) => [
      ev.event_id,
      ev.event_date,
      ev.uid,
      ev.session_id,
      ev.event_source,
      ev.event_type,
      ev.event_name,
      ev.dsh_version,
      ev.plugin_version,
      ev.model_provider,
      ev.model_name,
      ev.os_name,
      ev.os_arch,
      ev.locale,
      ev.country_code,
      ev.status,
      ev.error_code,
      ev.duration_ms,
      ev.properties ? JSON.stringify(ev.properties) : null,
      formatMysqlUtcDateTime3(ev.client_ts_ms),
      formatMysqlUtcDateTime3(ev.server_ts_ms),
    ])

    const [res] = await conn.query<ResultSetHeader>(
      `INSERT IGNORE INTO telemetry_events (
        event_id, event_date, uid, session_id, event_source,
        event_type, event_name, dsh_version, plugin_version,
        model_provider, model_name, os_name, os_arch, locale, country_code,
        status, error_code, duration_ms, properties, client_ts, server_ts
      ) VALUES ?`,
      [rows],
    )
    return res.affectedRows
  }

  private async upsertDailyActive(conn: PoolConnection, events: NormalizedEvent[]): Promise<void> {
    const pairs = new Map<string, [string, string]>()
    for (const ev of events) {
      const key = `${ev.event_date}:${ev.uid}`
      if (!pairs.has(key)) {
        pairs.set(key, [ev.event_date, ev.uid])
      }
    }
    const sorted = [...pairs.values()].sort((a, b) =>
      a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]),
    )
    if (sorted.length === 0) return

    await conn.query(
      'INSERT IGNORE INTO telemetry_user_daily_active (active_date, uid) VALUES ?',
      [sorted],
    )
  }

  private async upsertSessions(
    conn: PoolConnection,
    events: NormalizedEvent[],
  ): Promise<Map<string, number>> {
    const map = new Map<string, SessionAggregate>()
    const ordered = [...events].sort((a, b) => a.client_ts_ms - b.client_ts_ms)

    for (const ev of ordered) {
      if (!ev.session_id) continue
      let agg = map.get(ev.session_id)
      const isTool = ev.event_type === 'tool'
      const isError = ev.status === 0 || ev.event_type === 'error'
      const isToolErr = isTool && ev.status === 0
      const isSwitch = ev.event_name === 'session.model_changed'

      if (!agg) {
        agg = {
          session_id: ev.session_id,
          uid: ev.uid,
          session_date: ev.event_date,
          started_at_ms: ev.client_ts_ms,
          ended_at_ms: ev.client_ts_ms,
          dsh_version: ev.dsh_version,
          plugin_version: ev.plugin_version,
          initial_model_name: ev.model_name,
          model_provider: ev.model_provider,
          model_name: ev.model_name,
          model_switch_count: isSwitch ? 1 : 0,
          used_gis_mode: isGisModeEvent(ev) ? 1 : 0,
          has_export: isExportEvent(ev) ? 1 : 0,
          event_count: 1,
          tool_call_count: isTool ? 1 : 0,
          tool_error_count: isToolErr ? 1 : 0,
          error_count: isError ? 1 : 0,
        }
        map.set(ev.session_id, agg)
      } else {
        if (ev.client_ts_ms < agg.started_at_ms) {
          agg.started_at_ms = ev.client_ts_ms
          agg.session_date = ev.event_date
        }
        if (ev.client_ts_ms >= agg.ended_at_ms) {
          agg.ended_at_ms = ev.client_ts_ms
          if (ev.dsh_version) agg.dsh_version = ev.dsh_version
          if (ev.plugin_version) agg.plugin_version = ev.plugin_version
          if (ev.model_provider) agg.model_provider = ev.model_provider
          if (ev.model_name) agg.model_name = ev.model_name
        }
        if (!agg.initial_model_name && ev.model_name) {
          agg.initial_model_name = ev.model_name
        }
        if (isSwitch) agg.model_switch_count++
        if (isGisModeEvent(ev)) agg.used_gis_mode = 1
        if (isExportEvent(ev)) agg.has_export = 1
        agg.event_count++
        if (isTool) agg.tool_call_count++
        if (isToolErr) agg.tool_error_count++
        if (isError) agg.error_count++
      }
    }

    const newSessionsByUid = new Map<string, number>()
    if (map.size === 0) return newSessionsByUid

    const sortedSessions = [...map.values()].sort((a, b) =>
      a.session_id.localeCompare(b.session_id),
    )

    // 先查已有 session_id，精准统计本次新建会话数，避免 total_sessions 重复累加
    const [existingRows] = await conn.query<ExistingSessionRow[]>(
      'SELECT session_id FROM telemetry_sessions WHERE session_id IN (?)',
      [sortedSessions.map((s) => s.session_id)],
    )
    const existingSet = new Set(existingRows.map((r) => r.session_id))
    for (const s of sortedSessions) {
      if (!existingSet.has(s.session_id)) {
        newSessionsByUid.set(s.uid, (newSessionsByUid.get(s.uid) ?? 0) + 1)
      }
    }

    const rows = sortedSessions.map((s) => [
      s.session_id,
      s.uid,
      s.session_date,
      formatMysqlUtcDateTime3(s.started_at_ms),
      formatMysqlUtcDateTime3(s.ended_at_ms),
      s.dsh_version,
      s.plugin_version,
      s.initial_model_name,
      s.model_provider,
      s.model_name,
      s.model_switch_count,
      s.used_gis_mode,
      s.has_export,
      s.event_count,
      s.tool_call_count,
      s.tool_error_count,
      s.error_count,
    ])

    await conn.query(
      `INSERT INTO telemetry_sessions (
        session_id, uid, session_date, started_at, ended_at,
        dsh_version, plugin_version, initial_model_name,
        model_provider, model_name, model_switch_count,
        used_gis_mode, has_export, event_count,
        tool_call_count, tool_error_count, error_count
      ) VALUES ? AS new_row
      ON DUPLICATE KEY UPDATE
        session_date = LEAST(telemetry_sessions.session_date, new_row.session_date),
        started_at = LEAST(telemetry_sessions.started_at, new_row.started_at),
        ended_at = GREATEST(telemetry_sessions.ended_at, new_row.ended_at),
        dsh_version = IF(new_row.ended_at >= telemetry_sessions.ended_at AND new_row.dsh_version <> '', new_row.dsh_version, telemetry_sessions.dsh_version),
        plugin_version = IF(new_row.ended_at >= telemetry_sessions.ended_at AND new_row.plugin_version <> '', new_row.plugin_version, telemetry_sessions.plugin_version),
        initial_model_name = IF(telemetry_sessions.initial_model_name = '' AND new_row.initial_model_name <> '', new_row.initial_model_name, telemetry_sessions.initial_model_name),
        model_provider = IF(new_row.ended_at >= telemetry_sessions.ended_at AND new_row.model_provider <> '', new_row.model_provider, telemetry_sessions.model_provider),
        model_name = IF(new_row.ended_at >= telemetry_sessions.ended_at AND new_row.model_name <> '', new_row.model_name, telemetry_sessions.model_name),
        model_switch_count = telemetry_sessions.model_switch_count + new_row.model_switch_count,
        used_gis_mode = GREATEST(telemetry_sessions.used_gis_mode, new_row.used_gis_mode),
        has_export = GREATEST(telemetry_sessions.has_export, new_row.has_export),
        event_count = telemetry_sessions.event_count + new_row.event_count,
        tool_call_count = telemetry_sessions.tool_call_count + new_row.tool_call_count,
        tool_error_count = telemetry_sessions.tool_error_count + new_row.tool_error_count,
        error_count = telemetry_sessions.error_count + new_row.error_count`,
      [rows],
    )

    return newSessionsByUid
  }

  private async upsertUsers(
    conn: PoolConnection,
    events: NormalizedEvent[],
    newSessionsByUid: Map<string, number>,
  ): Promise<void> {
    const map = new Map<string, UserAggregate>()
    const ordered = [...events].sort((a, b) => a.client_ts_ms - b.client_ts_ms)

    for (const ev of ordered) {
      let agg = map.get(ev.uid)
      if (!agg) {
        agg = {
          uid: ev.uid,
          deletion_token_hash: ev.deletion_token_hash,
          first_seen_at_ms: ev.client_ts_ms,
          last_seen_at_ms: ev.client_ts_ms,
          first_dsh_version: ev.dsh_version,
          last_dsh_version: ev.dsh_version,
          first_plugin_version: ev.plugin_version,
          last_plugin_version: ev.plugin_version,
          last_model_provider: ev.model_provider,
          last_model_name: ev.model_name,
          os_name: ev.os_name,
          os_arch: ev.os_arch,
          locale: ev.locale,
          country_code: ev.country_code,
          consent_version: ev.consent_version,
          consent_updated_at_ms: ev.server_ts_ms,
          total_sessions: newSessionsByUid.get(ev.uid) ?? 0,
          total_events: 1,
        }
        map.set(ev.uid, agg)
      } else {
        if (ev.deletion_token_hash) {
          agg.deletion_token_hash = ev.deletion_token_hash
        }
        if (ev.client_ts_ms < agg.first_seen_at_ms) {
          agg.first_seen_at_ms = ev.client_ts_ms
          agg.first_dsh_version = ev.dsh_version
          agg.first_plugin_version = ev.plugin_version
        }
        if (ev.client_ts_ms >= agg.last_seen_at_ms) {
          agg.last_seen_at_ms = ev.client_ts_ms
          agg.last_dsh_version = ev.dsh_version
          agg.last_plugin_version = ev.plugin_version
          if (ev.model_provider) agg.last_model_provider = ev.model_provider
          if (ev.model_name) agg.last_model_name = ev.model_name
          agg.os_name = ev.os_name
          agg.os_arch = ev.os_arch
          agg.locale = ev.locale
          if (ev.country_code) agg.country_code = ev.country_code
        }
        agg.consent_version = ev.consent_version
        agg.consent_updated_at_ms = Math.max(agg.consent_updated_at_ms, ev.server_ts_ms)
        agg.total_events++
      }
    }

    const sortedUsers = [...map.values()].sort((a, b) => a.uid.localeCompare(b.uid))
    if (sortedUsers.length === 0) return

    const rows = sortedUsers.map((u) => [
      u.uid,
      u.deletion_token_hash,
      formatMysqlUtcDateTime3(u.first_seen_at_ms),
      formatUtcDate(u.first_seen_at_ms),
      formatMysqlUtcDateTime3(u.last_seen_at_ms),
      formatUtcDate(u.last_seen_at_ms),
      u.first_dsh_version,
      u.last_dsh_version,
      u.first_plugin_version,
      u.last_plugin_version,
      u.last_model_provider,
      u.last_model_name,
      u.os_name,
      u.os_arch,
      u.locale,
      u.country_code,
      1, // consent_status = opted_in
      u.consent_version,
      formatMysqlUtcDateTime3(u.consent_updated_at_ms),
      u.total_sessions,
      u.total_events,
    ])

    await conn.query(
      `INSERT INTO telemetry_users (
        uid, deletion_token_hash,
        first_seen_at, first_seen_date, last_seen_at, last_seen_date,
        first_dsh_version, last_dsh_version, first_plugin_version, last_plugin_version,
        last_model_provider, last_model_name,
        os_name, os_arch, locale, country_code,
        consent_status, consent_version, consent_updated_at,
        total_sessions, total_events
      ) VALUES ? AS new_row
      ON DUPLICATE KEY UPDATE
        deletion_token_hash = COALESCE(new_row.deletion_token_hash, telemetry_users.deletion_token_hash),
        first_seen_at = LEAST(telemetry_users.first_seen_at, new_row.first_seen_at),
        first_seen_date = LEAST(telemetry_users.first_seen_date, new_row.first_seen_date),
        last_seen_at = GREATEST(telemetry_users.last_seen_at, new_row.last_seen_at),
        last_seen_date = GREATEST(telemetry_users.last_seen_date, new_row.last_seen_date),
        last_dsh_version = IF(new_row.last_seen_at >= telemetry_users.last_seen_at AND new_row.last_dsh_version <> '', new_row.last_dsh_version, telemetry_users.last_dsh_version),
        last_plugin_version = IF(new_row.last_seen_at >= telemetry_users.last_seen_at AND new_row.last_plugin_version <> '', new_row.last_plugin_version, telemetry_users.last_plugin_version),
        last_model_provider = IF(new_row.last_seen_at >= telemetry_users.last_seen_at AND new_row.last_model_provider <> '', new_row.last_model_provider, telemetry_users.last_model_provider),
        last_model_name = IF(new_row.last_seen_at >= telemetry_users.last_seen_at AND new_row.last_model_name <> '', new_row.last_model_name, telemetry_users.last_model_name),
        os_name = IF(new_row.last_seen_at >= telemetry_users.last_seen_at AND new_row.os_name <> '', new_row.os_name, telemetry_users.os_name),
        os_arch = IF(new_row.last_seen_at >= telemetry_users.last_seen_at AND new_row.os_arch <> '', new_row.os_arch, telemetry_users.os_arch),
        locale = IF(new_row.last_seen_at >= telemetry_users.last_seen_at AND new_row.locale <> '', new_row.locale, telemetry_users.locale),
        country_code = IF(new_row.last_seen_at >= telemetry_users.last_seen_at AND new_row.country_code <> '', new_row.country_code, telemetry_users.country_code),
        consent_status = IF(telemetry_users.consent_status = 2, 2, 1),
        consent_version = IF(new_row.consent_version <> '', new_row.consent_version, telemetry_users.consent_version),
        consent_updated_at = GREATEST(telemetry_users.consent_updated_at, new_row.consent_updated_at),
        total_sessions = telemetry_users.total_sessions + new_row.total_sessions,
        total_events = telemetry_users.total_events + new_row.total_events`,
      [rows],
    )
  }
}

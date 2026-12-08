import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { Logger } from 'pino'
import { formatMysqlUtcDateTime3 } from '../ingest/enricher.js'

interface LockRow extends RowDataPacket {
  got: number | null
}

interface DeletionJobRow extends RowDataPacket {
  id: number
  job_id: string
  uid: string
  attempts: number
}

interface EventDateRow extends RowDataPacket {
  event_date: string
}

const DELETE_BATCH_LIMIT = 1000
const MAX_JOB_ATTEMPTS = 5

/**
 * 温和低峰隐私删除 Worker：
 * - 按月分区/日期范围 + LIMIT 1000 逐批删除 telemetry_events，彻底避免全分区大事务锁表；
 * - 依次清理 telemetry_sessions / telemetry_user_daily_active / telemetry_feedback / telemetry_users；
 * - 完成后将 telemetry_deletion_jobs.status 置为 2 (completed)。
 */
export async function runDeletionWorkerOnce(
  pool: Pool,
  logger: Logger,
  nowMs: number = Date.now(),
): Promise<number> {
  const conn = await pool.getConnection()
  try {
    const [lockRows] = await conn.query<LockRow[]>(
      "SELECT GET_LOCK('telemetry_deletion_worker', 0) AS got",
    )
    if (lockRows[0]?.got !== 1) return 0

    try {
      const [jobs] = await conn.query<DeletionJobRow[]>(
        `SELECT id, job_id, uid, attempts
         FROM telemetry_deletion_jobs
         WHERE status IN (0, 3) AND attempts < ?
         ORDER BY requested_at ASC
         LIMIT 5`,
        [MAX_JOB_ATTEMPTS],
      )

      let processed = 0
      for (const job of jobs) {
        const startedStr = formatMysqlUtcDateTime3(nowMs)
        await conn.query(
          'UPDATE telemetry_deletion_jobs SET status = 1, attempts = attempts + 1, started_at = COALESCE(started_at, ?) WHERE id = ?',
          [startedStr, job.id],
        )

        try {
          await purgeUidData(conn, job.uid)
          const completedStr = formatMysqlUtcDateTime3(Date.now())
          await conn.query(
            "UPDATE telemetry_deletion_jobs SET status = 2, completed_at = ?, last_error = '' WHERE id = ?",
            [completedStr, job.id],
          )
          processed++
          logger.info({ jobId: job.job_id }, 'completed privacy data erasure job')
        } catch (err) {
          const msg = (err instanceof Error ? err.message : String(err)).slice(0, 250)
          await conn.query(
            'UPDATE telemetry_deletion_jobs SET status = 3, last_error = ? WHERE id = ?',
            [msg, job.id],
          )
          logger.error({ err, jobId: job.job_id }, 'privacy data erasure job failed; will retry')
        }
      }

      return processed
    } finally {
      await conn.query("SELECT RELEASE_LOCK('telemetry_deletion_worker')").catch(() => undefined)
    }
  } finally {
    conn.release()
  }
}

async function deleteInBatches(
  conn: PoolConnection,
  sql: string,
  params: unknown[],
): Promise<number> {
  let total = 0
  for (let round = 0; round < 500; round++) {
    const [res] = await conn.query<ResultSetHeader>(sql, params)
    total += res.affectedRows
    if (res.affectedRows < DELETE_BATCH_LIMIT) break
  }
  return total
}

async function purgeUidData(conn: PoolConnection, uid: string): Promise<void> {
  // 1. 先定位该 uid 出现过的活跃日期（命中 telemetry_user_daily_active 的 idx_uid_date），按日期分片温和删明细
  const [dates] = await conn.query<EventDateRow[]>(
    'SELECT active_date AS event_date FROM telemetry_user_daily_active WHERE uid = ? ORDER BY active_date ASC',
    [uid],
  )

  for (const row of dates) {
    const d = String(row.event_date).slice(0, 10)
    await deleteInBatches(
      conn,
      `DELETE FROM telemetry_events WHERE event_date = ? AND uid = ? LIMIT ${DELETE_BATCH_LIMIT}`,
      [d, uid],
    )
  }

  // 兜底扫一次未记入日活表的孤立明细（依然按 LIMIT 1000 温和删除）
  await deleteInBatches(
    conn,
    `DELETE FROM telemetry_events WHERE uid = ? LIMIT ${DELETE_BATCH_LIMIT}`,
    [uid],
  )

  // 2. 删除会话、日活、反馈与用户画像
  await deleteInBatches(
    conn,
    `DELETE FROM telemetry_sessions WHERE uid = ? LIMIT ${DELETE_BATCH_LIMIT}`,
    [uid],
  )
  await deleteInBatches(
    conn,
    `DELETE FROM telemetry_user_daily_active WHERE uid = ? LIMIT ${DELETE_BATCH_LIMIT}`,
    [uid],
  )
  await deleteInBatches(
    conn,
    `DELETE FROM telemetry_feedback WHERE uid = ? LIMIT ${DELETE_BATCH_LIMIT}`,
    [uid],
  )
  await conn.query('DELETE FROM telemetry_users WHERE uid = ?', [uid])
}

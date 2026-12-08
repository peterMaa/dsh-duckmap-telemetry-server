import crypto from 'node:crypto'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { formatMysqlUtcDateTime3, generateUuidV7 } from '../ingest/enricher.js'
import type { PrivacyDeleteResult, PrivacyRepository } from '../ingest/types.js'

interface UserTokenRow extends RowDataPacket {
  deletion_token_hash: string | null
}

interface ActiveJobRow extends RowDataPacket {
  job_id: string
  status: number
}

export function computeDeletionTokenHash(uid: string, deletionSecret: string): string {
  return crypto
    .createHash('sha256')
    .update(`${uid}:${deletionSecret}`, 'utf8')
    .digest('hex')
}

export function verifyDeletionTokenHash(
  uid: string,
  deletionSecret: string,
  storedHash: string | null,
): boolean {
  if (!storedHash || !/^[a-f0-9]{64}$/.test(storedHash)) return false
  const actual = computeDeletionTokenHash(uid, deletionSecret)
  const expectedBuf = Buffer.from(storedHash, 'hex')
  const actualBuf = Buffer.from(actual, 'hex')
  return expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf)
}

/**
 * 防滥用隐私数据删除仓库：
 * 1. 强校验 sha256(uid + ":" + deletion_secret) === telemetry_users.deletion_token_hash；
 * 2. 事务内立即置 telemetry_users.consent_status = 2（分析视图瞬时屏蔽）并入队 telemetry_deletion_jobs；
 * 3. 若已有待处理/运行中的删除任务，幂等复用原 job_id。
 */
export class MysqlPrivacyRepository implements PrivacyRepository {
  private readonly pool: Pool

  constructor(pool: Pool) {
    this.pool = pool
  }

  async requestDeletion(
    uid: string,
    deletionSecret: string,
    serverTsMs: number,
  ): Promise<PrivacyDeleteResult> {
    const conn = await this.pool.getConnection()
    try {
      await conn.beginTransaction()
      try {
        const [users] = await conn.query<UserTokenRow[]>(
          'SELECT deletion_token_hash FROM telemetry_users WHERE uid = ? FOR UPDATE',
          [uid],
        )
        const storedHash = users[0]?.deletion_token_hash ?? null
        if (!verifyDeletionTokenHash(uid, deletionSecret, storedHash)) {
          await conn.rollback()
          return { matched: false }
        }

        const tsStr = formatMysqlUtcDateTime3(serverTsMs)
        await conn.query(
          'UPDATE telemetry_users SET consent_status = 2, consent_updated_at = ? WHERE uid = ?',
          [tsStr, uid],
        )

        const [existingJobs] = await conn.query<ActiveJobRow[]>(
          'SELECT job_id, status FROM telemetry_deletion_jobs WHERE uid = ? AND status IN (0, 1) ORDER BY id DESC LIMIT 1',
          [uid],
        )
        if (existingJobs[0]) {
          await conn.commit()
          return {
            matched: true,
            jobId: existingJobs[0].job_id,
            status: existingJobs[0].status === 1 ? 'running' : 'pending',
          }
        }

        const jobId = generateUuidV7(serverTsMs)
        await conn.query(
          `INSERT INTO telemetry_deletion_jobs (job_id, uid, status, requested_at)
           VALUES (?, ?, 0, ?)`,
          [jobId, uid, tsStr],
        )

        await conn.commit()
        return { matched: true, jobId, status: 'pending' }
      } catch (err) {
        await conn.rollback().catch(() => undefined)
        throw err
      }
    } finally {
      conn.release()
    }
  }
}

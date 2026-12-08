import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { Logger } from 'pino'
import type { AppConfig } from '../config.js'

interface LockRow extends RowDataPacket {
  got: number | null
}

export interface PartitionMetaRow extends RowDataPacket {
  PARTITION_NAME: string | null
  PARTITION_DESCRIPTION: string | null
  TABLE_ROWS: number | null
}

export interface PartitionSpec {
  name: string
  lessThan: string
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const DAU_QUARTERS_AHEAD = 4
const DAU_RETAIN_QUARTERS = 8

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function formatMonthPartition(year: number, month1To12: number): PartitionSpec {
  const name = `p${year}${pad2(month1To12)}`
  const nextYear = month1To12 === 12 ? year + 1 : year
  const nextMonth = month1To12 === 12 ? 1 : month1To12 + 1
  return { name, lessThan: `${nextYear}-${pad2(nextMonth)}-01` }
}

export function formatQuarterPartition(year: number, quarter1To4: number): PartitionSpec {
  const name = `p${year}q${quarter1To4}`
  const nextYear = quarter1To4 === 4 ? year + 1 : year
  const nextMonth = quarter1To4 === 4 ? 1 : quarter1To4 * 3 + 1
  return { name, lessThan: `${nextYear}-${pad2(nextMonth)}-01` }
}

/**
 * 解析 information_schema.PARTITIONS.PARTITION_DESCRIPTION（如 "'2027-01-01'"）为标准 ISO 日期；
 * MAXVALUE 或非法值返回 null。
 */
export function parsePartitionUpperBound(desc: string | null | undefined): string | null {
  if (!desc) return null
  const cleaned = desc.replace(/^'+|'+$/g, '').trim()
  if (cleaned.toUpperCase() === 'MAXVALUE') return null
  return ISO_DATE_RE.test(cleaned) ? cleaned : null
}

export function computeMaxUpperBound(
  rows: ReadonlyArray<Pick<PartitionMetaRow, 'PARTITION_NAME' | 'PARTITION_DESCRIPTION'>>,
): string | null {
  let maxUpper: string | null = null
  for (const row of rows) {
    if (!row.PARTITION_NAME || row.PARTITION_NAME === 'p_max') continue
    const upper = parsePartitionUpperBound(row.PARTITION_DESCRIPTION)
    if (upper && (maxUpper === null || upper > maxUpper)) {
      maxUpper = upper
    }
  }
  return maxUpper
}

/**
 * 纯函数规划待创建的分区列表：严格保证 part.lessThan > maxExistingLessThan，
 * 防止异常乱序分区触发 MySQL Error 1493 (VALUES LESS THAN value must be strictly increasing)。
 */
export function selectMonotonicNewPartitions(
  candidates: readonly PartitionSpec[],
  existingNames: ReadonlySet<string>,
  initialMaxUpper: string | null,
): PartitionSpec[] {
  const toCreate: PartitionSpec[] = []
  let maxUpper = initialMaxUpper

  for (const part of candidates) {
    if (existingNames.has(part.name)) continue
    if (maxUpper !== null && part.lessThan <= maxUpper) continue
    toCreate.push(part)
    maxUpper = part.lessThan
  }

  return toCreate
}

/**
 * 纯函数筛选已过期的非 p_max 分区名（upperBound <= cutoffDate）。
 */
export function selectExpiredPartitions(
  rows: ReadonlyArray<Pick<PartitionMetaRow, 'PARTITION_NAME' | 'PARTITION_DESCRIPTION'>>,
  cutoffDateIso: string,
  namePattern: RegExp,
): string[] {
  const expired: string[] = []
  for (const row of rows) {
    const name = row.PARTITION_NAME
    if (!name || name === 'p_max' || !namePattern.test(name)) continue
    const upper = parsePartitionUpperBound(row.PARTITION_DESCRIPTION)
    if (upper !== null && upper <= cutoffDateIso) {
      expired.push(name)
    }
  }
  return expired
}

async function runWithMysqlLock(
  pool: Pool,
  lockName: string,
  fn: (conn: PoolConnection) => Promise<void>,
): Promise<boolean> {
  const conn = await pool.getConnection()
  try {
    const [rows] = await conn.query<LockRow[]>('SELECT GET_LOCK(?, 0) AS got', [lockName])
    if (rows[0]?.got !== 1) return false
    try {
      await fn(conn)
      return true
    } finally {
      await conn.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => undefined)
    }
  } finally {
    conn.release()
  }
}

export async function runPartitionMaintenance(
  pool: Pool,
  config: AppConfig,
  logger: Logger,
  nowDate: Date = new Date(),
): Promise<boolean> {
  return runWithMysqlLock(pool, 'telemetry_partition_job', async (conn) => {
    await maintainEventsPartitions(conn, config, logger, nowDate)
    await maintainDauPartitions(conn, logger, nowDate)
    await pruneExpiredFeedback(conn, config, logger, nowDate)
  })
}

async function maintainEventsPartitions(
  conn: PoolConnection,
  config: AppConfig,
  logger: Logger,
  now: Date,
): Promise<void> {
  const [rows] = await conn.query<PartitionMetaRow[]>(
    `SELECT PARTITION_NAME, PARTITION_DESCRIPTION, TABLE_ROWS
     FROM information_schema.PARTITIONS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetry_events'
     ORDER BY PARTITION_ORDINAL_POSITION ASC`,
  )
  const existing = new Set(
    rows.map((r) => r.PARTITION_NAME).filter((n): n is string => Boolean(n)),
  )

  const pMaxRow = rows.find((r) => r.PARTITION_NAME === 'p_max')
  if (pMaxRow && (pMaxRow.TABLE_ROWS ?? 0) > 0) {
    logger.warn(
      { pMaxRows: pMaxRow.TABLE_ROWS },
      'telemetry_events p_max partition is non-empty; check partition lookahead health',
    )
  }

  // 1. 预建未来 N 个月分区（拆分 p_max，严格校验 lessThan > maxExistingLessThan 防 Error 1493）
  const baseYear = now.getUTCFullYear()
  const baseMonth = now.getUTCMonth() + 1
  const candidates: PartitionSpec[] = []

  for (let offset = 0; offset <= config.partitionLookaheadMonths; offset++) {
    const totalMonths = baseYear * 12 + (baseMonth - 1) + offset
    const y = Math.floor(totalMonths / 12)
    const m = (totalMonths % 12) + 1
    candidates.push(formatMonthPartition(y, m))
  }

  if (existing.has('p_max')) {
    const maxUpper = computeMaxUpperBound(rows)
    const toCreate = selectMonotonicNewPartitions(candidates, existing, maxUpper)
    if (toCreate.length > 0) {
      const clauses = toCreate
        .map((p) => `PARTITION ${p.name} VALUES LESS THAN ('${p.lessThan}')`)
        .join(', ')
      await conn.query(
        `ALTER TABLE telemetry_events REORGANIZE PARTITION p_max INTO (${clauses}, PARTITION p_max VALUES LESS THAN (MAXVALUE))`,
      )
      logger.info(
        { created: toCreate.map((p) => p.name) },
        'created future telemetry_events partitions',
      )
    }
  }

  // 2. 秒级 DROP 超过保留期的历史月分区（与 sql/002_partition_maintenance.sql 一致）
  const retainMonths = Math.max(1, Math.ceil(config.retentionEventsDays / 30))
  const cutoffTotalMonths = baseYear * 12 + (baseMonth - 1) - retainMonths
  const cutoffYear = Math.floor(cutoffTotalMonths / 12)
  const cutoffMonth = (cutoffTotalMonths % 12) + 1
  const cutoffDateIso = `${cutoffYear}-${pad2(cutoffMonth)}-01`

  const expired = selectExpiredPartitions(rows, cutoffDateIso, /^p\d{6}$/)
  for (const name of expired) {
    await conn.query(`ALTER TABLE telemetry_events DROP PARTITION ${name}`)
    logger.info({ droppedPartition: name, cutoffDateIso }, 'dropped expired telemetry_events partition')
  }
}

async function maintainDauPartitions(
  conn: PoolConnection,
  logger: Logger,
  now: Date,
): Promise<void> {
  const [rows] = await conn.query<PartitionMetaRow[]>(
    `SELECT PARTITION_NAME, PARTITION_DESCRIPTION, TABLE_ROWS
     FROM information_schema.PARTITIONS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetry_user_daily_active'
     ORDER BY PARTITION_ORDINAL_POSITION ASC`,
  )
  const existing = new Set(
    rows.map((r) => r.PARTITION_NAME).filter((n): n is string => Boolean(n)),
  )

  const pMaxRow = rows.find((r) => r.PARTITION_NAME === 'p_max')
  if (pMaxRow && (pMaxRow.TABLE_ROWS ?? 0) > 0) {
    logger.warn(
      { pMaxRows: pMaxRow.TABLE_ROWS },
      'telemetry_user_daily_active p_max partition is non-empty; check partition lookahead health',
    )
  }

  const curYear = now.getUTCFullYear()
  const curQuarter = Math.floor(now.getUTCMonth() / 3) + 1

  // 1. 预建未来 4 个季度分区（严格递增保护防 Error 1493，与 sql/002_partition_maintenance.sql 一致）
  if (existing.has('p_max')) {
    const candidates: PartitionSpec[] = []
    for (let offset = 0; offset <= DAU_QUARTERS_AHEAD; offset++) {
      const totalQ = curYear * 4 + (curQuarter - 1) + offset
      const y = Math.floor(totalQ / 4)
      const q = (totalQ % 4) + 1
      candidates.push(formatQuarterPartition(y, q))
    }

    const maxUpper = computeMaxUpperBound(rows)
    const toCreate = selectMonotonicNewPartitions(candidates, existing, maxUpper)
    if (toCreate.length > 0) {
      const clauses = toCreate
        .map((p) => `PARTITION ${p.name} VALUES LESS THAN ('${p.lessThan}')`)
        .join(', ')
      await conn.query(
        `ALTER TABLE telemetry_user_daily_active REORGANIZE PARTITION p_max INTO (${clauses}, PARTITION p_max VALUES LESS THAN (MAXVALUE))`,
      )
      logger.info(
        { created: toCreate.map((p) => p.name) },
        'created future telemetry_user_daily_active partitions',
      )
    }
  }

  // 2. 清理超过 8 个季度（24 个月）的历史季分区（与 sql/002_partition_maintenance.sql 一致）
  const cutoffTotalQ = curYear * 4 + (curQuarter - 1) - DAU_RETAIN_QUARTERS
  const cutoffYear = Math.floor(cutoffTotalQ / 4)
  const cutoffQuarter = (cutoffTotalQ % 4) + 1
  const cutoffMonth = (cutoffQuarter - 1) * 3 + 1
  const cutoffDateIso = `${cutoffYear}-${pad2(cutoffMonth)}-01`

  const expired = selectExpiredPartitions(rows, cutoffDateIso, /^p\d{4}q[1-4]$/)
  for (const name of expired) {
    await conn.query(`ALTER TABLE telemetry_user_daily_active DROP PARTITION ${name}`)
    logger.info(
      { droppedPartition: name, cutoffDateIso },
      'dropped expired telemetry_user_daily_active partition',
    )
  }
}

async function pruneExpiredFeedback(
  conn: PoolConnection,
  config: AppConfig,
  logger: Logger,
  now: Date,
): Promise<void> {
  const cutoffIso = new Date(
    now.getTime() - config.retentionFeedbackDays * 24 * 60 * 60 * 1000,
  )
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ')

  let totalDeleted = 0
  for (let i = 0; i < 20; i++) {
    const [res] = await conn.query<ResultSetHeader>(
      'DELETE FROM telemetry_feedback WHERE server_ts < ? LIMIT 1000',
      [cutoffIso],
    )
    totalDeleted += res.affectedRows
    if (res.affectedRows < 1000) break
  }
  if (totalDeleted > 0) {
    logger.info({ totalDeleted, cutoffIso }, 'pruned expired telemetry_feedback rows')
  }
}

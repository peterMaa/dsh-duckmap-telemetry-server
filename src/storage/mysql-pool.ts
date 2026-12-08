import mysql, { type Pool } from 'mysql2/promise'
import type { AppConfig } from '../config.js'

export function createMysqlPool(cfg: AppConfig): Pool {
  return mysql.createPool({
    host: cfg.mysqlHost,
    port: cfg.mysqlPort,
    user: cfg.mysqlUser,
    password: cfg.mysqlPassword,
    database: cfg.mysqlDatabase,
    connectionLimit: cfg.mysqlPoolLimit,
    waitForConnections: true,
    queueLimit: 200,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10_000,
    connectTimeout: 10_000,
    timezone: '+00:00',
    charset: 'utf8mb4',
    dateStrings: true,
  })
}

export async function pingMysqlPool(pool: Pool): Promise<boolean> {
  try {
    await pool.query('SELECT 1')
    return true
  } catch {
    return false
  }
}

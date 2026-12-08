import type { Pool, ResultSetHeader } from 'mysql2/promise'
import { formatMysqlUtcDateTime3 } from '../ingest/enricher.js'
import type { FeedbackRepository, NormalizedFeedback } from '../ingest/types.js'

/**
 * 显式用户反馈同步直写仓库：
 * 严禁写入 telemetry_users（避免未开启自动遥测但提交单次反馈的用户污染授权用户数与留存分母）。
 */
export class MysqlFeedbackRepository implements FeedbackRepository {
  private readonly pool: Pool

  constructor(pool: Pool) {
    this.pool = pool
  }

  async insertFeedback(fb: NormalizedFeedback): Promise<{ inserted: boolean }> {
    const [res] = await this.pool.query<ResultSetHeader>(
      `INSERT IGNORE INTO telemetry_feedback (
        feedback_id, uid, session_id, category, rating, comment, context_tags,
        dsh_version, plugin_version, model_provider, model_name, os_name, locale,
        client_ts, server_ts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        fb.feedback_id,
        fb.uid,
        fb.session_id,
        fb.category,
        fb.rating,
        fb.comment,
        fb.context_tags ? JSON.stringify(fb.context_tags) : null,
        fb.dsh_version,
        fb.plugin_version,
        fb.model_provider,
        fb.model_name,
        fb.os_name,
        fb.locale,
        formatMysqlUtcDateTime3(fb.client_ts_ms),
        formatMysqlUtcDateTime3(fb.server_ts_ms),
      ],
    )

    return { inserted: res.affectedRows > 0 }
  }
}

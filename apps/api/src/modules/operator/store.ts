import type { Pool } from '@crm/db';
import { mergeSettings, type OperatorSettings } from './tools.js';
import type { Actor, ActionRow, ActionStatus, OperatorStore } from './engine.js';

/** The operator's rows in core's platform database (admin login; every query is filtered by tenant). */
export class PgOperatorStore implements OperatorStore {
  constructor(private db: Pool) {}

  async settings(tid: string): Promise<OperatorSettings> {
    const r = await this.db.query<{ settings: unknown }>('SELECT settings FROM ai_operator_settings WHERE tenant_id=$1', [tid]);
    return mergeSettings(r.rows[0]?.settings);
  }
  async save(tid: string, userId: string, s: OperatorSettings): Promise<void> {
    await this.db.query(`INSERT INTO ai_operator_settings (tenant_id, settings, updated_by) VALUES ($1,$2,$3)
      ON CONFLICT (tenant_id) DO UPDATE SET settings=$2, updated_by=$3, updated_at=now()`, [tid, JSON.stringify(s), userId]);
  }
  async bump(tid: string): Promise<number> {
    const r = await this.db.query<{ calls: number }>(`INSERT INTO ai_operator_usage (tenant_id, day, calls) VALUES ($1, current_date, 1)
      ON CONFLICT (tenant_id, day) DO UPDATE SET calls=ai_operator_usage.calls+1 RETURNING calls`, [tid]);
    return r.rows[0]!.calls;
  }
  async today(tid: string): Promise<number> {
    return (await this.db.query<{ calls: number }>('SELECT calls FROM ai_operator_usage WHERE tenant_id=$1 AND day=current_date', [tid])).rows[0]?.calls ?? 0;
  }
  async insert(r: Omit<ActionRow, 'created_at'>): Promise<void> {
    await this.db.query(`INSERT INTO ai_actions (id, tenant_id, user_id, source, client_id, tool, category, args, summary, details, status, result, error, expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [r.id, r.tenant_id, r.user_id, r.source, r.client_id, r.tool, r.category, JSON.stringify(r.args ?? {}), r.summary, JSON.stringify(r.details ?? []), r.status,
        r.result === null ? null : JSON.stringify(r.result), r.error, r.expires_at]);
  }
  async get(tid: string, id: string): Promise<ActionRow | null> {
    return (await this.db.query<ActionRow>('SELECT * FROM ai_actions WHERE tenant_id=$1 AND id=$2', [tid, id])).rows[0] ?? null;
  }
  async claim(tid: string, id: string, userId: string): Promise<ActionRow | null> {
    return (await this.db.query<ActionRow>(`UPDATE ai_actions SET status='running', decided_at=now()
      WHERE tenant_id=$1 AND id=$2 AND user_id=$3 AND status='pending' AND (expires_at IS NULL OR expires_at > now()) RETURNING *`, [tid, id, userId])).rows[0] ?? null;
  }
  async finish(tid: string, id: string, status: ActionStatus, result: unknown, error: string | null): Promise<void> {
    await this.db.query(`UPDATE ai_actions SET status=$3, result=$4, error=$5, decided_at=coalesce(decided_at, now()) WHERE tenant_id=$1 AND id=$2`,
      [tid, id, status, result === null || result === undefined ? null : JSON.stringify(result), error]);
  }
  async list(tid: string, userId: string | null, status?: ActionStatus, limit = 50): Promise<ActionRow[]> {
    await this.db.query(`UPDATE ai_actions SET status='expired' WHERE tenant_id=$1 AND status='pending' AND expires_at <= now()`, [tid]);
    const p: unknown[] = [tid]; let w = 'tenant_id=$1';
    if (userId) { p.push(userId); w += ` AND user_id=$${p.length}`; }
    if (status) { p.push(status); w += ` AND status=$${p.length}`; }
    p.push(Math.min(Math.max(limit, 1), 200));
    return (await this.db.query<ActionRow>(`SELECT a.*, c.client_name FROM ai_actions a LEFT JOIN oauth_clients c ON c.id=a.client_id WHERE ${w.replace(/(tenant_id|user_id|status)=/g, 'a.$1=')} ORDER BY a.created_at DESC LIMIT $${p.length}`, p)).rows;
  }
  async audit(a: Actor, action: string, entityId: string | null, data: unknown): Promise<void> {
    try {
      await this.db.query(`INSERT INTO audit_log (tenant_id, actor_user_id, actor_type, action, entity_type, entity_id, after_data) VALUES ($1,$2,'ai',$3,'ai_action',$4,$5)`,
        [a.tid, a.sub, action, entityId, JSON.stringify({ via: 'ai', source: a.source, ...(a.clientName ? { client: a.clientName } : {}), ...(data as object) })]);
    } catch { /* the log never breaks the action */ }
  }
  /** a person's own change around AI (settings, connect / revoke an AI app): actor type "user", tagged ai */
  async auditPerson(tid: string, userId: string, action: string, entityId: string | null, data: unknown): Promise<void> {
    try {
      await this.db.query(`INSERT INTO audit_log (tenant_id, actor_user_id, actor_type, action, entity_type, entity_id, after_data) VALUES ($1,$2,'user',$3,'ai_settings',$4,$5)`,
        [tid, userId, action, entityId, JSON.stringify({ via: 'ai', ...(data as object) })]);
    } catch { /* ignored */ }
  }
}

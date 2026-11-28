import { withTenant, type DataPool, type Pool } from '@crm/db';
import { SecretVault } from '@crm/shared';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import { PermanentSendError, TransientSendError, type WhatsAppSender } from './meta.js';

const MAX_ATTEMPTS = 5;

/** adminPool/control = platform DB (accounts, credentials); pool = where each tenant's messages live (their own DB or the platform DB). */
export interface OutboundDeps { adminPool: Pool; pool: DataPool; vault: SecretVault; sender?: WhatsAppSender; gate?: EntitlementGate }

interface Account { phone_number_id: string; connection_id: string; conn_status: string; secret_enc: Buffer | null; key_version: number }

/**
 * Sends queued outbound messages, tenant by tenant. Called right after a webhook commits (fast path, with that tenant's id) AND by the
 * worker on a timer (retry path, all tenants). Rows are claimed with FOR UPDATE SKIP LOCKED, so the two never send the same message twice.
 * Policy checks happen here, at send time: connection still connected, 24h service window, customer opt-out.
 * A tenant whose database is unreachable is skipped (its messages stay queued) and never blocks other tenants.
 * (Messages outside the 24h window need an approved template; template sending is not built yet, so those are refused, not faked.)
 */
export async function flushQueued(d: OutboundDeps, opts: { tenantIds?: string[]; limit?: number } = {}): Promise<number> {
  if (!d.sender) return 0;
  const tenants = opts.tenantIds ?? (await d.adminPool.query<{ tenant_id: string }>(
    `SELECT DISTINCT wa.tenant_id FROM wa_accounts wa JOIN connections cn ON cn.id = wa.connection_id WHERE cn.status = 'connected'`)).rows.map((r) => r.tenant_id);
  let sent = 0;
  for (const tid of tenants) {
    try {
      if (d.gate && !(await d.gate.has(tid, 'whatsapp'))) continue; sent += await flushTenant(d, d.sender, tid, opts.limit ?? 50); } catch { /* unreachable database: try again on the next tick */ }
  }
  return sent;
}

async function flushTenant(d: OutboundDeps, sender: WhatsAppSender, tenantId: string, limit: number): Promise<number> {
  const accounts = new Map((await d.adminPool.query<Account & { id: string }>(
    `SELECT wa.id, wa.phone_number_id, wa.connection_id, cn.status AS conn_status, cn.secret_enc, cn.key_version
       FROM wa_accounts wa JOIN connections cn ON cn.id = wa.connection_id WHERE wa.tenant_id = $1`, [tenantId])).rows.map((r) => [r.id, r]));
  if (!accounts.size) return 0;

  return withTenant(d.pool, tenantId, async (c) => {
    const rows = (await c.query<{
      id: string; tenant_id: string; body: string; attempts: number; payload: { force?: boolean } | null;
      contact_address: string; window_expires_at: Date | null; customer_id: string | null; wa_account_id: string;
    }>(
      `SELECT m.id, m.tenant_id, m.body, m.attempts, m.payload, cv.contact_address, cv.window_expires_at, cv.customer_id, cv.wa_account_id
         FROM messages m
         JOIN conversations cv ON cv.id = m.conversation_id
        WHERE m.direction='out' AND m.status='queued'
        ORDER BY m.created_at LIMIT $1 FOR UPDATE OF m SKIP LOCKED`, [limit])).rows;

    let sent = 0;
    for (const m of rows) {
      const fail = (reason: string) => c.query(`UPDATE messages SET status='failed', error=$2 WHERE id=$1`, [m.id, reason]);
      const acc = accounts.get(m.wa_account_id);

      if (!acc || acc.conn_status !== 'connected' || !acc.secret_enc) { await fail('connection_disconnected'); continue; }
      if (!m.window_expires_at || m.window_expires_at.getTime() < Date.now()) { await fail('outside_24h_window_template_required'); continue; }
      if (m.customer_id && !m.payload?.force) {
        const consent = (await c.query<{ status: string }>(
          `SELECT status FROM consents WHERE tenant_id=$1 AND customer_id=$2 AND channel='whatsapp' ORDER BY recorded_at DESC, id DESC LIMIT 1`, [m.tenant_id, m.customer_id])).rows[0];
        if (consent?.status === 'opted_out') { await fail('customer_opted_out'); continue; }
      }

      try {
        const token = (JSON.parse(d.vault.decrypt(acc.secret_enc, acc.key_version, `${m.tenant_id}:${acc.connection_id}`)) as { accessToken: string }).accessToken;
        const r = await sender.sendText({ accessToken: token, phoneNumberId: acc.phone_number_id, to: m.contact_address.replace(/^\+/, ''), body: m.body });
        await c.query(`UPDATE messages SET status='sent', provider_message_id=$2, error=NULL, attempts=attempts+1 WHERE id=$1`, [m.id, r.messageId]);
        sent++;
      } catch (e) {
        if (e instanceof TransientSendError && m.attempts + 1 < MAX_ATTEMPTS) {
          await c.query(`UPDATE messages SET attempts=attempts+1, error=$2 WHERE id=$1`, [m.id, (e as Error).message]); // stays queued: retried by the worker
        } else {
          await c.query(`UPDATE messages SET status='failed', attempts=attempts+1, error=$2 WHERE id=$1`,
            [m.id, e instanceof PermanentSendError || e instanceof TransientSendError ? (e as Error).message : 'send_error']);
        }
      }
    }
    return sent;
  });
}

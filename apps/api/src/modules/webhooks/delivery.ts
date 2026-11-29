import { createHmac, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { withTenant, withTx, type Pool } from '@crm/db';
import type { SecretVault } from '@crm/shared';
import { httpsSend, type Send } from './safety.js';

export const EVENT_TYPES = ['order.created', 'order.status_changed', 'invoice.created', 'payment.received', 'whatsapp.unknown_contact', 'customer.created', 'customer.updated', 'customer.deleted', 'product.created', 'product.updated', 'product.deleted'] as const;
export const BACKOFF_SECONDS = [60, 300, 1800, 7200, 43200]; // after attempt 1..5; a 6th failure gives up
export const MAX_ATTEMPTS = BACKOFF_SECONDS.length + 1;
export const AUTO_DISABLE_AFTER = 30; // consecutive failed deliveries

export const newSecret = () => `whsec_${randomBytes(24).toString('hex')}`;

/** Header value: t=<unix seconds>,v1=<hex hmac-sha256 of "<t>.<raw body>">. Receivers should reject old timestamps. */
export function sign(secret: string, body: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

/** Called (inside withTenant) for each domain event: one pending delivery per matching active endpoint. */
export async function enqueueEvent(c: PoolClient, tenantId: string, ev: { id: string; type: string; entityId: string | null; payload: unknown; createdAt?: string }): Promise<number> {
  const eps = (await c.query<{ id: string }>(`SELECT id FROM webhook_endpoints WHERE active AND ('*' = ANY(events) OR $1 = ANY(events))`, [ev.type])).rows;
  for (const e of eps) {
    const envelope = { id: ev.id, type: ev.type, created_at: ev.createdAt ?? new Date().toISOString(), data: { entity_id: ev.entityId, ...(ev.payload as object) } };
    await c.query(
      `INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event_id, event_type, payload) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [tenantId, e.id, ev.id, ev.type, JSON.stringify(envelope)]);
  }
  return eps.length;
}

/**
 * Events from apps in their own containers (e.g. the Inventory app's order.created) reach the workspace's webhook endpoints
 * the same way core's own events do. Only the public event types, only with the Webhooks app on. Idempotent per event id.
 */
export function webhookRelay(pool: Pool, has: (tenantId: string, slug: string) => Promise<boolean>) {
  return async (_source: string, e: { eventId: string; tenantId: string; type: string; payload: unknown }) => {
    if (!(EVENT_TYPES as readonly string[]).includes(e.type) || !(await has(e.tenantId, 'webhooks'))) return;
    const p = (e.payload && typeof e.payload === 'object' ? e.payload : {}) as Record<string, unknown>;
    const entityId = (p.orderId ?? p.invoiceId ?? p.paymentId ?? p.entityId ?? null) as string | null;
    await withTenant(pool, e.tenantId, (c) => enqueueEvent(c, e.tenantId, { id: e.eventId, type: e.type, entityId, payload: p }));
  };
}

export interface DeliverDeps { adminPool: Pool; vault: SecretVault; send?: Send; limit?: number; timeoutMs?: number; endpointId?: string /* tests: only this endpoint */ }

/**
 * Worker tick (cross-tenant, admin pool). Rows are leased (attempts+1, next_attempt pushed out) in a short transaction, then sent
 * outside of it, so a slow receiver never holds a DB lock and a crash just means a retry after the lease.
 */
export async function deliverDue(d: DeliverDeps): Promise<{ delivered: number; failed: number }> {
  const send = d.send ?? httpsSend;
  const leased = await withTx(d.adminPool, async (c) => (await c.query<{
    id: string; tenant_id: string; endpoint_id: string; payload: unknown; event_type: string; attempts: number;
    url: string | null; active: boolean | null; secret_enc: Buffer | null; key_version: number | null;
  }>(
    `WITH due AS (
       SELECT id FROM webhook_deliveries WHERE status='pending' AND next_attempt_at <= now() AND ($2::uuid IS NULL OR endpoint_id = $2)
        ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     UPDATE webhook_deliveries w SET attempts = w.attempts + 1, next_attempt_at = now() + interval '2 minutes'
       FROM due WHERE w.id = due.id
     RETURNING w.id, w.tenant_id, w.endpoint_id, w.payload, w.event_type, w.attempts,
       (SELECT url FROM webhook_endpoints e WHERE e.id=w.endpoint_id) AS url,
       (SELECT active FROM webhook_endpoints e WHERE e.id=w.endpoint_id) AS active,
       (SELECT secret_enc FROM webhook_endpoints e WHERE e.id=w.endpoint_id) AS secret_enc,
       (SELECT key_version FROM webhook_endpoints e WHERE e.id=w.endpoint_id) AS key_version`, [d.limit ?? 20, d.endpointId ?? null])).rows);

  let delivered = 0, failed = 0;
  await Promise.all(leased.map(async (r) => {
    let status: number | null = null, error: string | null = null;
    if (!r.url || !r.active || !r.secret_enc || r.key_version === null) error = 'endpoint disabled or removed';
    else {
      try {
        const secret = d.vault.decrypt(r.secret_enc, r.key_version, `${r.tenant_id}:${r.endpoint_id}`);
        const body = JSON.stringify(r.payload);
        status = (await send(r.url, {
          'content-type': 'application/json', 'user-agent': 'One-Webhooks/1 (The Colloidal)',
          'x-crm-event': r.event_type, 'x-crm-delivery': r.id, 'x-crm-signature': sign(secret, body)
        }, body, d.timeoutMs ?? 8000)).status;
        if (status < 200 || status >= 300) error = `HTTP ${status}`;
      } catch (e) {
        error = (e as Error).message === 'timeout' ? 'timeout' : /blocked address/.test((e as Error).message) ? 'blocked address' : 'connection failed'; // never echo raw errors
      }
    }
    const ok = error === null;
    const terminal = ok || !r.url || !r.active || r.attempts >= MAX_ATTEMPTS;
    await withTx(d.adminPool, async (c) => {
      await c.query(
        `UPDATE webhook_deliveries SET response_status=$2, error=$3,
                status = CASE WHEN $4 THEN 'delivered' WHEN $5 THEN 'failed' ELSE 'pending' END,
                delivered_at = CASE WHEN $4 THEN now() END,
                next_attempt_at = now() + make_interval(secs => $6) WHERE id=$1`,
        [r.id, status, error, ok, terminal, BACKOFF_SECONDS[Math.min(r.attempts, BACKOFF_SECONDS.length) - 1] ?? 43200]);
      if (r.url) await c.query(
        ok ? `UPDATE webhook_endpoints SET consecutive_failures=0, last_success_at=now() WHERE id=$1`
           : `UPDATE webhook_endpoints SET consecutive_failures=consecutive_failures+1, last_failure_at=now(),
                     active = active AND consecutive_failures+1 < ${AUTO_DISABLE_AFTER} WHERE id=$1`, [r.endpoint_id]);
    });
    if (ok) delivered++; else failed++;
  }));
  return { delivered, failed };
}

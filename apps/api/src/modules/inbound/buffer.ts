import { randomUUID } from 'node:crypto';
import type { Pool } from '@crm/db';
import { AppError, type SecretVault } from '@crm/shared';
import { callAppOp, type AppOpDeps } from '../apps-clients/app-op.js';
import { notify } from '../notifications/routes.js';

/**
 * P28: handing an event from outside (WhatsApp, a payment gateway) to a workspace's app, without losing it when the app
 * or that workspace's database is briefly down.
 *  - `deliver` calls the app. A temporary failure (5xx, timeout, app restarting, database down, 429) puts the event in
 *    `inbound_buffer` (encrypted) and reports `buffered`: the caller answers the sender 200. A definite answer (e.g. a
 *    bad signature, 4xx) is passed on as before.
 *  - While a workspace has events waiting for that app, new ones wait behind them (order kept).
 *  - `drain` (worker): per workspace and app, the oldest first; the first failure stops that workspace's queue until
 *    its next try (first after 30 s, then 60 s, doubling, at most 10 min). Others are not held up.
 *  - After 72 hours an event is given up: its payload removed, the workspace told once a day (bell).
 *  - If the app was switched off meanwhile, the waiting events are dropped (as the webhook does for an app that is off).
 */
export type InboundDeps = AppOpDeps & { adminPool: Pool; vault: SecretVault };
export const MAX_PENDING_PER_WORKSPACE = 5000;
const TRANSIENT_CODES = new Set(['app_unavailable', 'app_timeout', 'gateway_not_configured', 'datastore_moving', 'datastore_unavailable', 'too_many_requests']);

export function isTransient(e: unknown): boolean {
  if (!(e instanceof AppError)) return true;                       // network trouble, a bug in between: try again later
  return e.status >= 500 || e.status === 429 || TRANSIENT_CODES.has(e.code);
}

async function pendingCount(d: InboundDeps, tid: string, slug: string): Promise<number> {
  return Number((await d.adminPool.query<{ n: string }>(`SELECT count(*) AS n FROM inbound_buffer WHERE tenant_id=$1 AND app_slug=$2 AND status='pending'`, [tid, slug])).rows[0]!.n);
}

/** Keep one event. `delayMs` undefined: it waits behind the queue (tried when the queue is tried next). */
export async function enqueue(d: InboundDeps, tid: string, slug: string, op: string, body: unknown, error: string, delayMs?: number): Promise<string> {
  if (await pendingCount(d, tid, slug) >= MAX_PENDING_PER_WORKSPACE)
    throw new AppError(503, 'inbound_buffer_full', 'Too many events are waiting for this workspace; try again later.');   // the sender retries
  const id = randomUUID();
  const { data, keyVersion } = d.vault.encrypt(JSON.stringify(body), `${tid}:${id}`);
  await d.adminPool.query(
    `INSERT INTO inbound_buffer (id, tenant_id, app_slug, op, payload_enc, key_version, last_error, next_attempt_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, COALESCE(now() + make_interval(secs => $8::float8),
       (SELECT min(next_attempt_at) FROM inbound_buffer WHERE tenant_id=$2 AND app_slug=$3 AND status='pending'), now()))`,
    [id, tid, slug, op, data, keyVersion, error.slice(0, 100), delayMs === undefined ? null : delayMs / 1000]);
  return id;
}

/** Hand `body` to the app's operation now, or keep it for later. */
export async function deliver<T>(d: InboundDeps, tid: string, slug: string, op: string, body: unknown): Promise<{ buffered: false; out: T } | { buffered: true; id: string }> {
  // events already waiting: this one goes behind them, and the worker is nudged to try now
  if (await pendingCount(d, tid, slug)) {
    const id = await enqueue(d, tid, slug, op, body, 'waiting_behind');
    return { buffered: true, id };
  }
  try {
    return { buffered: false, out: await callAppOp<T>(d, slug, op, tid, body) };
  } catch (e) {
    if (!isTransient(e)) throw e;
    return { buffered: true, id: await enqueue(d, tid, slug, op, body, e instanceof AppError ? e.code : 'unreachable', 30_000) };
  }
}

const backoff = (attempts: number) => Math.min(30 * 2 ** attempts, 600);   // seconds after the 1st, 2nd … failed try: 60, 120, 240, 480, 600

/** One round (worker): expire what is too old, then hand over what is due, workspace by workspace, in order. */
export async function drain(d: InboundDeps, o: { limit?: number } = {}): Promise<{ delivered: number; failed: number; expired: number; dropped: number }> {
  const res = { delivered: 0, failed: 0, expired: 0, dropped: 0 };
  // too old: give up, remove the payload, tell the workspace (once per day per app)
  const gone = (await d.adminPool.query<{ tenant_id: string; app_slug: string; n: string }>(
    `WITH x AS (UPDATE inbound_buffer SET status='expired', payload_enc=NULL, finished_at=now() WHERE status='pending' AND expires_at <= now() RETURNING tenant_id, app_slug)
     SELECT tenant_id, app_slug, count(*) AS n FROM x GROUP BY 1, 2`)).rows;
  for (const g of gone) {
    res.expired += Number(g.n);
    const what = g.app_slug === 'whatsapp' ? 'WhatsApp messages' : g.app_slug === 'payments' ? 'payment updates' : 'events';
    await notify(d.adminPool, g.tenant_id, 'core', { kind: 'core.inbound_lost', title: `${g.n} ${what} could not be processed`,
      body: `The app could not take them for 72 hours (its database may be unreachable). Check the app's Database panel.`, perm: 'integration.manage', groupKey: `inbound-lost:${g.app_slug}` }).catch(() => {});
  }
  // finished rows are kept a week for support, then removed
  await d.adminPool.query(`DELETE FROM inbound_buffer WHERE status <> 'pending' AND finished_at < now() - interval '7 days'`);

  const queues = (await d.adminPool.query<{ tenant_id: string; app_slug: string }>(
    `SELECT tenant_id, app_slug FROM inbound_buffer WHERE status='pending' GROUP BY 1, 2 HAVING min(next_attempt_at) <= now() LIMIT $1`, [o.limit ?? 50])).rows;
  for (const q of queues) {
    if (!(await d.gate.has(q.tenant_id, q.app_slug))) {
      const r = await d.adminPool.query(`UPDATE inbound_buffer SET status='dropped', payload_enc=NULL, last_error='app_off', finished_at=now() WHERE tenant_id=$1 AND app_slug=$2 AND status='pending'`, [q.tenant_id, q.app_slug]);
      res.dropped += r.rowCount ?? 0;
      continue;
    }
    // oldest first; stop at the first failure (order matters: a message before its reply, a payment before its refund)
    for (;;) {
      const e = (await d.adminPool.query<{ id: string; op: string; payload_enc: Buffer; key_version: number; attempts: number }>(
        `SELECT id, op, payload_enc, key_version, attempts FROM inbound_buffer WHERE tenant_id=$1 AND app_slug=$2 AND status='pending' ORDER BY created_at, id LIMIT 1`, [q.tenant_id, q.app_slug])).rows[0];
      if (!e) break;
      const body = JSON.parse(d.vault.decrypt(e.payload_enc, e.key_version, `${q.tenant_id}:${e.id}`));
      try {
        await callAppOp(d, q.app_slug, e.op, q.tenant_id, body);
        await d.adminPool.query(`UPDATE inbound_buffer SET status='done', payload_enc=NULL, attempts=attempts+1, finished_at=now() WHERE id=$1`, [e.id]);
        res.delivered++;
      } catch (err) {
        if (!isTransient(err)) {
          // the app answered definitely (e.g. the connection was removed): nothing later will change that
          await d.adminPool.query(`UPDATE inbound_buffer SET status='dropped', payload_enc=NULL, attempts=attempts+1, last_error=$2, finished_at=now() WHERE id=$1`, [e.id, (err as AppError).code.slice(0, 100)]);
          res.dropped++;
          continue;
        }
        const code = err instanceof AppError ? err.code : 'unreachable';
        await d.adminPool.query(
          `UPDATE inbound_buffer SET attempts=attempts + (id=$1)::int, last_error=CASE WHEN id=$1 THEN $2 ELSE last_error END, next_attempt_at=now() + make_interval(secs => $3::float8)
            WHERE tenant_id=$4 AND app_slug=$5 AND status='pending'`,
          [e.id, code.slice(0, 100), backoff(e.attempts + 1), q.tenant_id, q.app_slug]);
        res.failed++;
        break;
      }
    }
  }
  return res;
}

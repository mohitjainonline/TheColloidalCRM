import type { KeyObject } from 'node:crypto';
import { INTERNAL_HEADER, signToken } from '@crm/app-sdk';
import { withTx, type Pool } from '@crm/db';
import { callApp, type AppTarget } from '../gateway/gateway.js';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import { APPS, isOffered } from '../marketplace/registry.js';

export interface BusEvent { eventId: string; tenantId: string; type: string; payload: unknown }
export interface BusDeps extends AppTarget {
  adminPool: Pool; gate: EntitlementGate; signingKey?: KeyObject; devApps: readonly string[];
  /** Events from container apps also go here (core's own consumers, e.g. the workspace's webhooks). Must be idempotent per eventId. */
  relay?: (source: string, e: BusEvent) => Promise<void>;
}

const MAX_AGE_MS = 24 * 3_600_000;                     // after a day of failures a delivery is parked (shown to admins, never lost silently)
const backoffMs = (attempts: number) => Math.min(3_600_000, 10_000 * 2 ** Math.min(attempts, 10));
type Due = { event_id: string; target_app: string; tenant_id: string; attempts: number; source: string; event_type: string; payload: unknown; created_at: Date };

/**
 * Core's event bus between apps. Publishers: app containers (their outbox, via POST /internal/events) and the modules still
 * inside core (bridged by the worker). Each event fans out to every container app that consumes it; delivery is a signed
 * POST to the app's /_events, retried with backoff, at least once (consumers dedupe on eventId with the SDK).
 */
export class EventBus {
  constructor(private d: BusDeps) {}

  consumersOf(type: string, source: string): string[] {
    return APPS.filter((a) => a.runtime === 'container' && a.slug !== source && isOffered(a.slug, this.d.devApps) && a.consumes?.includes(type)).map((a) => a.slug);
  }

  /** Stores the events and their deliveries. Publishing the same event id again changes nothing. */
  async publish(source: string, events: BusEvent[]): Promise<{ accepted: number }> {
    let accepted = 0;
    await withTx(this.d.adminPool, async (c) => {
      for (const e of events) {
        const targets = this.consumersOf(e.type, source);
        // nobody consumes it: keep the record (for idempotency), not the payload
        const ins = await c.query(`INSERT INTO app_events (event_id, tenant_id, source, event_type, payload) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
          [e.eventId, e.tenantId, source, e.type, targets.length ? JSON.stringify(e.payload ?? null) : null]);
        if (!ins.rowCount) continue;
        accepted++;
        for (const target of targets)
          await c.query('INSERT INTO app_event_deliveries (event_id, target_app, tenant_id) VALUES ($1,$2,$3)', [e.eventId, target, e.tenantId]);
      }
    });
    // every time, not only for new events: if the relay failed before, the app's retry of the same batch completes it
    if (source !== 'core' && this.d.relay) for (const e of events) await this.d.relay(source, e);
    return { accepted };
  }

  /** One pass over due deliveries (worker). A failing app or workspace only delays its own deliveries. */
  async deliverDue(limit = 50): Promise<number> {
    if (!this.d.signingKey) return 0;
    // claim: push next_attempt_at forward as a lease, so a parallel pass does not send the same delivery
    const due = (await this.d.adminPool.query<Due>(
      `WITH c AS (
         SELECT event_id, target_app FROM app_event_deliveries WHERE status='pending' AND next_attempt_at <= now()
          ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       UPDATE app_event_deliveries d SET next_attempt_at = now() + interval '2 minutes' FROM c, app_events e
        WHERE d.event_id = c.event_id AND d.target_app = c.target_app AND e.event_id = d.event_id
       RETURNING d.event_id, d.target_app, d.tenant_id, d.attempts, e.source, e.event_type, e.payload, e.created_at`, [limit])).rows;
    const touched = new Set<string>();
    for (const r of due) {
      touched.add(r.event_id);
      const set = (sql: string, params: unknown[]) => this.d.adminPool.query(`UPDATE app_event_deliveries SET ${sql} WHERE event_id=$1 AND target_app=$2`, [r.event_id, r.target_app, ...params]);
      if (!(await this.d.gate.has(r.tenant_id, r.target_app))) { await set(`status='skipped', last_error='app not subscribed'`, []); continue; }
      let error: string | null = null;
      try {
        const res = await callApp(this.d, r.target_app, '/_events', {
          method: 'POST',
          headers: { 'content-type': 'application/json', [INTERNAL_HEADER]: signToken(this.d.signingKey, { iss: 'core', aud: r.target_app, sub: 'core', tid: r.tenant_id, mode: 'full' }, 60) },
          body: new TextEncoder().encode(JSON.stringify({ eventId: r.event_id, tenantId: r.tenant_id, type: r.event_type, source: r.source, payload: r.payload }))
        });
        if (!res.ok) error = `HTTP ${res.status}`;
        await res.body?.cancel().catch(() => {});
      } catch (e) { error = (e as { code?: string }).code ?? 'failed'; }
      if (!error) { await set(`status='delivered', delivered_at=now(), attempts=attempts+1, last_error=NULL`, []); continue; }
      const parked = Date.now() - new Date(r.created_at).getTime() > MAX_AGE_MS;
      await set(`attempts=attempts+1, last_error=$3, status=$4, next_attempt_at=now() + make_interval(secs => $5)`, [error, parked ? 'parked' : 'pending', backoffMs(r.attempts + 1) / 1000]);
    }
    // payloads are kept only while a delivery may still need them
    if (touched.size) await this.d.adminPool.query(
      `UPDATE app_events e SET payload = NULL WHERE e.event_id = ANY($1) AND e.payload IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM app_event_deliveries d WHERE d.event_id = e.event_id AND d.status IN ('pending','parked'))`, [[...touched]]);
    return due.length;
  }
}

/** The modules still inside core publish through the legacy outbox; the worker hands each event to the bus with this. */
export function bridgeLegacyEvent(bus: EventBus, e: { eventId: string; tenantId: string; eventType: string; entityId: string | null; payload: unknown }) {
  return bus.publish('core', [{ eventId: e.eventId, tenantId: e.tenantId, type: e.eventType,
    payload: { entityId: e.entityId, ...(e.payload && typeof e.payload === 'object' ? e.payload : { value: e.payload }) } }]);
}

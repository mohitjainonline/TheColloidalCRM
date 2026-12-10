import { HttpError } from '../errors.js';
import { uuidv7 } from '../ids.js';
import type { Db } from '../store/types.js';
import type { StoreManager, TenantStore } from '../store/manager.js';

export interface OutgoingEvent { eventId: string; tenantId: string; type: string; payload: unknown; createdAt: string }

export async function writeOutbox(db: Db, prefix: string, tenantId: string, type: string, payload: unknown, emits: ReadonlySet<string>): Promise<string> {
  if (!emits.has(type)) throw new Error(`Event "${type}" is not listed in the manifest's events.emits`);
  const id = uuidv7();
  await db.execute(`INSERT INTO ${prefix}outbox (id, tenant_id, event_type, payload) VALUES ($1, $2, $3, $4)`, [id, tenantId, type, JSON.stringify(payload ?? null)]);
  return id;
}

type Row = { id: string; tenant_id: string; event_type: string; payload: unknown; created_at: Date | string };

/**
 * Sends up to `limit` unpublished events (oldest first) and marks them published, in one transaction: if `send` fails
 * nothing is marked and the batch is sent again next time (at-least-once; consumers dedupe on eventId).
 */
export async function drainOutbox(store: TenantStore, send: (events: OutgoingEvent[]) => Promise<void>, limit = 50): Promise<number> {
  const outbox = store.table('outbox'), n = Math.max(1, Math.min(500, Math.floor(limit)));
  if (store.usesRecords) return store.records(async ({ rec }) => {
    const rows = await rec.claim('outbox', { published_at: null }, { orderBy: [['id', 'asc']], limit: n });
    if (!rows.length) return 0;
    await send(rows.map((r) => ({ eventId: String(r.id), tenantId: String(r.tenant_id), type: String(r.event_type), payload: r.payload ?? null, createdAt: new Date(r.created_at as Date).toISOString() })));
    await rec.update('outbox', { id: { in: rows.map((r) => r.id!) } }, { published_at: new Date() });
    return rows.length;
  });
  return store.tx(async ({ db }) => {
    const rows = await db.query<Row>(`SELECT id, tenant_id, event_type, payload, created_at FROM ${outbox} WHERE published_at IS NULL ORDER BY id LIMIT ${n} ${store.adapter.skipLocked}`);
    if (!rows.length) return 0;
    await send(rows.map((r) => ({
      eventId: r.id, tenantId: r.tenant_id, type: r.event_type,
      payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload,
      createdAt: new Date(r.created_at).toISOString()
    })));
    await db.execute(`UPDATE ${outbox} SET published_at = CURRENT_TIMESTAMP WHERE id IN (${rows.map((_, i) => `$${i + 1}`).join(', ')})`, rows.map((r) => r.id));
    return rows.length;
  });
}

export interface OutboxPollerOptions {
  stores: StoreManager;
  send: (events: OutgoingEvent[]) => Promise<void>;
  /** Tenants to poll; defaults to the ones this process has opened (core will provide the full list in P8). */
  tenants?: () => Promise<string[]>;
  intervalMs?: number;
  onError?: (tenantId: string, e: unknown) => void;
}

/** Background loop inside each app container. One tenant failing (store down) never blocks the others. */
export class OutboxPoller {
  private timer?: NodeJS.Timeout;
  private running = false;
  constructor(private readonly o: OutboxPollerOptions) {}

  async runOnce(): Promise<number> {
    let total = 0;
    const tenants = this.o.tenants ? await this.o.tenants() : this.o.stores.tenants();
    for (const tid of tenants) {
      try {
        const store = await this.o.stores.forTenant(tid);
        let n: number;
        do { n = await drainOutbox(store, this.o.send); total += n; } while (n > 0);
      } catch (e) {
        // core says the workspace does not have this app any more (removed, or the workspace deleted): stop polling it.
        // Anything else (database down, core restarting) is retried on the next tick as before.
        if (e instanceof HttpError && e.status === 403 && e.code === 'app_not_subscribed') { await this.o.stores.forget(tid); continue; }
        this.o.onError?.(tid, e);
      }
    }
    return total;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const tick = async () => {
      if (!this.running) return;
      await this.runOnce().catch(() => {});
      if (this.running) this.timer = setTimeout(tick, this.o.intervalMs ?? 1000);
    };
    this.timer = setTimeout(tick, 0);
  }

  stop(): void { this.running = false; if (this.timer) clearTimeout(this.timer); }
}

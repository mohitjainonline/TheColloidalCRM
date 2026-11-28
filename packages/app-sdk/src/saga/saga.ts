import { HttpError } from '../errors.js';
import type { StoreManager, TenantStore, Tx } from '../store/manager.js';

/**
 * Sagas: a business operation that spans apps (and so databases), done as steps with compensations instead of one
 * transaction. Example (Orders + Inventory): the order is saved as pending inside the business transaction together with
 * the saga row (startSaga); the step "reserve" calls Inventory; done -> confirm the order; a permanent failure -> reject it;
 * Inventory unreachable -> retried; still failing -> compensate (release, which must be idempotent) and reject.
 * State is persisted after every step, so a crash at any point resumes where it stopped.
 */
export interface SagaContext<D> { tenantId: string; sagaId: string; data: D; results: Record<string, unknown>; store: TenantStore }
export interface SagaStep<D> {
  name: string;
  /** Do the step (usually an idempotent call to another app keyed by the saga id). Throw SagaFail for a permanent no. */
  run(ctx: SagaContext<D>): Promise<unknown>;
  /** Undo it. Must be idempotent and safe when the step never happened. */
  compensate?(ctx: SagaContext<D>): Promise<void>;
}
export interface SagaDefinition<D = any> {
  type: string;
  steps: SagaStep<D>[];
  /** In one transaction with marking the saga done / failed (e.g. confirm or reject the order). */
  onDone?(t: Tx, ctx: SagaContext<D>): Promise<void>;
  onFailed?(t: Tx, ctx: SagaContext<D>, reason: string): Promise<void>;
}

/** A permanent "no" (e.g. not enough stock): no retries, compensate what was done before this step. */
export class SagaFail extends Error { constructor(public readonly reason: string) { super(reason); this.name = 'SagaFail'; } }

/** Default classification: a 4xx answer from another app is permanent (except timeouts, rate limits); anything else is retried. */
export const isPermanent = (e: unknown) => e instanceof SagaFail || (e instanceof HttpError && e.status >= 400 && e.status < 500 && ![408, 425, 429].includes(e.status));

export type SagaStatus = 'running' | 'compensating' | 'done' | 'failed';
interface Row { id: string; type: string; data: unknown; status: SagaStatus; step: number; comp_from: number | null; results: unknown; attempts: number; error: string | null }
const json = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T;

/** Records a new saga inside the caller's business transaction; it runs only if that transaction commits. */
export async function startSaga<D>(t: Tx, type: string, id: string, data: D): Promise<void> {
  await t.db.execute(`INSERT INTO ${t.table('sagas')} (id, type, data, status) VALUES ($1, $2, $3, 'running')`, [id, type, JSON.stringify(data)]);
}

export interface SagaRunnerOptions {
  stores: StoreManager;
  sagas: SagaDefinition[];
  /** Attempts per step before giving up and compensating (default 8). */
  maxAttempts?: number;
  backoffMs?: (attempts: number) => number;
  tenants?: () => Promise<string[]>;
  onError?: (tenantId: string, sagaId: string, e: unknown) => void;
}

type Patch = Partial<{ status: SagaStatus; step: number; comp_from: number | null; results: unknown; attempts: number; error: string | null; delayMs: number }>;

export class SagaRunner {
  private defs: Map<string, SagaDefinition>;
  private timer?: NodeJS.Timeout;
  private running = false;
  constructor(private o: SagaRunnerOptions) { this.defs = new Map(o.sagas.map((s) => [s.type, s])); }

  private backoff(a: number) { return this.o.backoffMs ? this.o.backoffMs(a) : Math.min(600_000, 2_000 * 2 ** a); }

  /** Drive one saga as far as it can go now (call right after the business transaction commits, for a quick answer). */
  async run(store: TenantStore, id: string): Promise<SagaStatus> {
    for (let guard = 0; guard < 100; guard++) {
      const row = await this.claim(store, id);
      if (!row) return (await this.status(store, id)) ?? 'failed';
      const next = await this.advance(store, row);
      if (next !== 'continue') return next;
    }
    return 'running';
  }

  async status(store: TenantStore, id: string): Promise<SagaStatus | undefined> {
    return store.tx(async ({ db, table }) => (await db.query<{ status: SagaStatus }>(`SELECT status FROM ${table('sagas')} WHERE id = $1`, [id]))[0]?.status);
  }

  /** One pass over every tenant's due sagas (retries, and sagas resumed after a restart). */
  async runOnce(): Promise<number> {
    let n = 0;
    for (const tid of this.o.tenants ? await this.o.tenants() : this.o.stores.tenants()) {
      try {
        const store = await this.o.stores.forTenant(tid);
        const ids = await store.tx(async ({ db, table }) => (await db.query<{ id: string }>(
          `SELECT id FROM ${table('sagas')} WHERE status IN ('running','compensating') AND next_at <= CURRENT_TIMESTAMP ORDER BY next_at LIMIT 50`)).map((r) => r.id));
        for (const id of ids) { try { await this.run(store, id); n++; } catch (e) { this.o.onError?.(tid, id, e); } }
      } catch (e) { this.o.onError?.(tid, '', e); }
    }
    return n;
  }

  start(intervalMs = 2_000): void {
    if (this.running) return;
    this.running = true;
    const tick = async () => { if (!this.running) return; await this.runOnce().catch(() => {}); if (this.running) this.timer = setTimeout(tick, intervalMs); };
    this.timer = setTimeout(tick, 0);
  }
  stop(): void { this.running = false; if (this.timer) clearTimeout(this.timer); }

  /** Takes a due saga with a short lease, so another runner skips it meanwhile. */
  private claim(store: TenantStore, id: string): Promise<Row | undefined> {
    return store.tx(async ({ db, table }) => {
      const r = (await db.query<Row>(`SELECT id, type, data, status, step, comp_from, results, attempts, error FROM ${table('sagas')}
        WHERE id = $1 AND status IN ('running','compensating') AND next_at <= CURRENT_TIMESTAMP ${store.adapter.skipLocked}`, [id]))[0];
      if (r) await db.execute(`UPDATE ${table('sagas')} SET next_at = CURRENT_TIMESTAMP + interval '60 seconds' WHERE id = $1`, [id]);
      return r;
    });
  }

  private save(store: TenantStore, id: string, f: Patch, inTx?: (t: Tx) => Promise<void>) {
    return store.tx(async (t) => {
      const sets: string[] = ['updated_at = CURRENT_TIMESTAMP']; const vals: unknown[] = [id];
      for (const k of ['status', 'step', 'comp_from', 'attempts', 'error'] as const) if (f[k] !== undefined) { vals.push(f[k]); sets.push(`${k} = $${vals.length}`); }
      if (f.results !== undefined) { vals.push(JSON.stringify(f.results)); sets.push(`results = $${vals.length}`); }
      vals.push(Math.max(0, Math.round((f.delayMs ?? 0) / 1000))); sets.push(`next_at = CURRENT_TIMESTAMP + make_interval(secs => $${vals.length})`);
      await t.db.execute(`UPDATE ${t.table('sagas')} SET ${sets.join(', ')} WHERE id = $1`, vals);
      if (inTx) await inTx(t);
    });
  }

  private async advance(store: TenantStore, row: Row): Promise<SagaStatus | 'continue' | 'running'> {
    const def = this.defs.get(row.type);
    if (!def) throw new Error(`Unknown saga type "${row.type}"`);
    const ctx: SagaContext<unknown> = { tenantId: store.tenantId, sagaId: row.id, data: json(row.data), results: json<Record<string, unknown>>(row.results) ?? {}, store };

    if (row.status === 'running') {
      if (row.step >= def.steps.length) { await this.save(store, row.id, { status: 'done', error: null }, (t) => def.onDone?.(t, ctx) ?? Promise.resolve()); return 'done'; }
      const step = def.steps[row.step]!;
      try {
        ctx.results[step.name] = (await step.run(ctx)) ?? null;
        await this.save(store, row.id, { step: row.step + 1, attempts: 0, results: ctx.results, error: null });
        return 'continue';
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const attempts = row.attempts + 1;
        // a permanent "no": this step did nothing, undo the ones before it
        if (isPermanent(e)) { await this.save(store, row.id, { status: 'compensating', comp_from: row.step - 1, attempts: 0, error: msg }); return 'continue'; }
        // gave up retrying: this step may have happened, so undo it too
        if (attempts >= (this.o.maxAttempts ?? 8)) { await this.save(store, row.id, { status: 'compensating', comp_from: row.step, attempts: 0, error: msg }); return 'continue'; }
        await this.save(store, row.id, { attempts, error: msg, delayMs: this.backoff(attempts) });
        return 'running';
      }
    }

    // compensating: undo completed steps, newest first; an undo that fails is retried until it works
    const at = row.comp_from ?? -1;
    if (at < 0) {
      const reason = row.error ?? 'failed';
      await this.save(store, row.id, { status: 'failed' }, (t) => def.onFailed?.(t, ctx, reason) ?? Promise.resolve());
      return 'failed';
    }
    try {
      await def.steps[at]!.compensate?.(ctx);
      await this.save(store, row.id, { comp_from: at - 1, attempts: 0 });
      return 'continue';
    } catch {
      await this.save(store, row.id, { attempts: row.attempts + 1, delayMs: this.backoff(row.attempts + 1) });
      return 'running';
    }
  }
}

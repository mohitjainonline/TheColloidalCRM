import { randomUUID } from 'node:crypto';
import { withTenant, type Pool } from '@crm/db';
import { AppError, SecretVault } from '@crm/shared';
import { audit } from '../common/helpers.js';
import { callAppStore, type AppOpDeps } from '../apps-clients/app-op.js';
import { APPS, appBySlug } from '../marketplace/registry.js';
import type { HostedStores } from './hosted.js';
import type { GoogleSheets } from './google.js';
import { latestSchemaVersion, type DataRouter } from './router.js';
import type { StoreInput } from './postgres.js';
import type { MasterDataMove } from './master-move.js';

/**
 * D-Any phase 3: "Move everything". One job per workspace moves every app's data into the database the subscriber just
 * chose, then makes that database the workspace's one place:
 *   0. (follow-up 2026-12-30) an old workspace whose customers / products are still in core first runs the N2 step-4
 *      move (core -> the Customers and Products apps, every table verified, `MasterDataMove`); if anything later fails it
 *      is undone (both flags back to core; core's rows were never changed), so a failed job leaves everything as it was;
 *   1. for every app that has data (tables in the hosted store, or a store of its own) a normal per-app move (R9) is
 *      started, tied to this job: the app copies its tables, checks rows and a checksum of every value per table, and
 *      keeps this workspace's requests waiting (503) until the job ends, so nothing is written to the old place meanwhile;
 *   2. when EVERY app has verified, one transaction: the new database becomes the workspace row, apps' own stores of the
 *      moved apps are let go (they now use the workspace row); the old copies are never deleted;
 *   3. on any failure nothing switches; the job says which app (and its message) failed; apps are let go and keep working
 *      on the old place. A retry needs an empty database again (the apps refuse a database that already has their data).
 * Targets: the subscriber's MySQL 8 / SQL Server / MongoDB / PostgreSQL, or back to One's hosted database (`kind:
 * 'hosted'`: a fresh hosted database `ws_<id>_<job>` is made for the job, becomes the workspace's hosted store at the
 * switch, and is dropped again when the job fails; the old hosted database and the subscriber's database are kept).
 * The job runs in this process; if the server restarts while it runs, the next status read marks it failed (nothing was
 * switched, a master-data step is undone), so it is always safe to start again.
 */
export const STORE_PREFIX: Record<string, string> = {
  customers: 'cus_', products: 'prd_', inventory: 'inv_', payments: 'pay_', whatsapp: 'wa_', ai: 'ai_', email: 'em_',
  leads: 'ld_', helpdesk: 'hd_', workflow: 'wf_', fieldsales: 'fs_', accounts: 'acc_', marketing: 'mk_', webhooks: 'wh_', hello: 'hel_'
};

export interface AppPart { slug: string; name: string; moveId: string; from: string; status: 'waiting' | 'copying' | 'done' | 'failed'; rows?: number; tables?: { table: string; rows: number; checksum: string }[]; error?: string }
/** The core master-data step of a job (old workspaces only). */
export interface MasterPart { status: 'waiting' | 'copying' | 'done' | 'failed' | 'undone'; moveId?: string; rows?: number; error?: string }
// a hosted target's address is ours (internal network): never shown
export const WS_MOVE_PUBLIC = `id, engine, CASE WHEN to_hosted THEN NULL ELSE host END AS host, CASE WHEN to_hosted THEN NULL ELSE port END AS port,
  CASE WHEN to_hosted THEN NULL ELSE database_name END AS database_name, to_hosted, from_store, status, apps, master, error, created_at, finished_at`;
const MASTER_NAME = 'Customers and products (from core)';

export type TargetEngine = 'mysql' | 'mssql' | 'mongodb' | 'postgres';
export type MoveTarget = (StoreInput & { kind?: 'byodb'; engine: TargetEngine }) | { kind: 'hosted' };

export interface WorkspaceMoveDeps {
  pool: Pool; vault: SecretVault; apps: AppOpDeps; router: DataRouter; hosted?: HostedStores; google?: GoogleSheets; pollMs?: number; maxWaitMs?: number;
  master?: MasterDataMove; masterOpts?: { settleMs?: number; afterSwitchPauseMs?: number }; outboxWaitMs?: number;
}

export class WorkspaceMoves {
  private live = new Set<string>();
  constructor(private d: WorkspaceMoveDeps) {}

  /**
   * Apps whose data must travel: subscribed container apps that can run on the target engine and have data somewhere
   * (a store of their own, the workspace's current place, or tables in the hosted store). With `masterFirst` the
   * Customers and Products apps always travel: the job's first step puts core's customers and products into them.
   */
  async appsToMove(tid: string, engine: TargetEngine, o: { masterFirst?: boolean } = {}): Promise<{ slug: string; from: string }[]> {
    const own = await withTenant(this.d.pool, tid, async (c) => (await c.query<{ app_slug: string; engine: string }>(
      `SELECT app_slug, engine FROM data_stores WHERE app_slug IS NOT NULL AND status <> 'disconnected'`)).rows);
    const ws = await this.current(tid);
    const hostedTables = await this.d.hosted?.tableNames(tid).catch(() => [] as string[]) ?? [];
    const out: { slug: string; from: string }[] = [];
    for (const a of APPS) {
      if (a.runtime !== 'container' || !(a.engines ?? ['postgres']).includes(engine)) continue;
      if (!(await this.d.apps.gate.access(tid, a.slug))) continue;
      const mine = own.find((r) => r.app_slug === a.slug);
      if (mine) { out.push({ slug: a.slug, from: mine.engine }); continue; }
      // on the workspace's current place (PostgreSQL / MySQL / SQL Server / MongoDB / Sheets): every app may have data there
      if (ws && (appBySlug(a.slug)?.engines ?? ['postgres']).includes(ws.engine as 'mysql')) { out.push({ slug: a.slug, from: 'workspace' }); continue; }
      // hosted: no workspace place, or an app that cannot run on it (it fell back to hosted)
      const p = STORE_PREFIX[a.slug];
      if (p && hostedTables.includes(`${p}schema_version`)) { out.push({ slug: a.slug, from: 'hosted' }); continue; }
      if (o.masterFirst && (a.slug === 'customers' || a.slug === 'products')) out.push({ slug: a.slug, from: 'hosted' });
    }
    return out;
  }

  /** The workspace's own place now (no row = hosted). */
  current(tid: string) {
    return withTenant(this.d.pool, tid, async (c) => (await c.query<{ id: string; engine: string; host: string; port: number; database_name: string }>(
      `SELECT id, engine, host, port, database_name FROM data_stores WHERE app_slug IS NULL AND kind = 'byodb' AND status <> 'disconnected'`)).rows[0]);
  }

  async start(tid: string, uid: string, target: MoveTarget, serverVersion: string | undefined, o: { masterFirst?: boolean } = {}): Promise<Record<string, unknown>> {
    const masterFirst = !!o.masterFirst;
    if (masterFirst && !this.d.master) throw new AppError(503, 'gateway_not_configured', 'Moving customers and products is not available on this server yet.');
    const cur = await this.current(tid);
    const from = cur ? cur.engine : 'hosted';
    const toHosted = target.kind === 'hosted';
    const engine: TargetEngine = target.kind === 'hosted' ? 'postgres' : target.engine;
    const apps = await this.appsToMove(tid, engine, { masterFirst });
    const id = randomUUID();
    // back to One: a fresh, empty hosted database for this job (dropped again when the job fails)
    let b: StoreInput;
    if (target.kind === 'hosted') {
      if (!this.d.hosted?.enabled) throw new AppError(409, 'hosted_not_available', 'One\'s hosted database is not available on this server.');
      const f = await this.d.hosted.createFresh(tid, id);
      b = { host: f.host, port: f.port, database: f.database, user: f.user, password: f.password, tlsMode: 'require' };
    } else b = target;
    const parts: AppPart[] = apps.map((a) => ({ slug: a.slug, name: appBySlug(a.slug)?.name ?? a.slug, moveId: randomUUID(), from: a.from, status: 'waiting' }));
    const master: MasterPart | null = masterFirst ? { status: 'waiting' } : null;
    let row: Record<string, unknown>;
    try {
      row = await withTenant(this.d.pool, tid, async (c) => {
        if ((await c.query(`SELECT 1 FROM workspace_moves WHERE status='running'`)).rowCount) throw new AppError(409, 'move_running', 'Your data is already moving. Wait for it to finish.');
        if ((await c.query(`SELECT 1 FROM data_store_moves WHERE status='running'`)).rowCount) throw new AppError(409, 'move_running', 'An app is moving its data right now. Wait for it to finish.');
        const { data, keyVersion } = this.d.vault.encrypt(JSON.stringify({ user: b.user, password: b.password }), `${tid}:${id}`);
        const r = (await c.query(
          `INSERT INTO workspace_moves (id, tenant_id, engine, host, port, database_name, tls_mode, secret_enc, key_version, server_version, from_store, status, apps, created_by, to_hosted, master)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'running',$12,$13,$14,$15) RETURNING ${WS_MOVE_PUBLIC}`,
          [id, tid, engine, b.host, b.port, b.database, b.tlsMode, data, keyVersion, serverVersion ?? null, from, JSON.stringify(parts), uid, toHosted, master ? JSON.stringify(master) : null])).rows[0];
        for (const p of parts) {   // each app's part: an ordinary per-app move row (credentials sealed for its own id)
          const s = this.d.vault.encrypt(JSON.stringify({ user: b.user, password: b.password }), `${tid}:${p.moveId}`);
          await c.query(
            `INSERT INTO data_store_moves (id, tenant_id, app_slug, engine, host, port, database_name, tls_mode, secret_enc, key_version, server_version, from_store, status, created_by, workspace_move_id, to_hosted)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'running',$13,$14,$15)`,
            [p.moveId, tid, p.slug, engine, b.host, b.port, b.database, b.tlsMode, s.data, s.keyVersion, serverVersion ?? null, p.from, uid, id, toHosted]);
        }
        await audit(c, tid, uid, 'datastore.workspace_move_start', 'data_store', id, toHosted
          ? { from, to: 'hosted', apps: parts.map((p) => p.slug), masterFirst }
          : { from, engine, host: b.host, port: b.port, database: b.database, apps: parts.map((p) => p.slug), masterFirst });
        return r;
      });
    } catch (e) {
      if (toHosted) await this.d.hosted!.dropFresh(tid, id).catch(() => {});
      throw e;
    }
    this.live.add(id);
    void this.run(tid, uid, id, parts, master, { toHosted, sourcePg: cur?.engine === 'postgres' }).finally(() => this.live.delete(id));
    return row;
  }

  /** The last job, as the page shows it. A job left running by a restarted server is closed as failed (nothing switched). */
  async status(tid: string): Promise<Record<string, unknown> | null> {
    const last = async () => withTenant(this.d.pool, tid, async (c) => (await c.query(`SELECT ${WS_MOVE_PUBLIC} FROM workspace_moves ORDER BY created_at DESC LIMIT 1`)).rows[0] ?? null);
    const m = await last();
    if (m && m.status === 'running' && !this.live.has(m.id)) {
      const parts = m.apps as AppPart[];
      const master = m.master as MasterPart | null;
      if (master?.status === 'done' && master.moveId && this.d.master) {
        await this.d.master.undo(tid, master.moveId, this.d.masterOpts).then(() => { master.status = 'undone'; }, () => {});
      }
      await this.fail(tid, m.id, parts, master, 'The server restarted during the move. Nothing was switched; your apps keep using the old place. Empty the new database and start again.');
      await this.release(tid, parts);
      if (m.to_hosted) await this.d.hosted?.dropFresh(tid, m.id).catch(() => {});
      return last();
    }
    return m;
  }

  private save(tid: string, id: string, parts: AppPart[], master: MasterPart | null) {
    return withTenant(this.d.pool, tid, (c) => c.query(`UPDATE workspace_moves SET apps=$2, master=$3 WHERE id=$1 AND status='running'`, [id, JSON.stringify(parts), master ? JSON.stringify(master) : null]));
  }
  private fail(tid: string, id: string, parts: AppPart[], master: MasterPart | null, error: string) {
    return withTenant(this.d.pool, tid, async (c) => {
      await c.query(`UPDATE data_store_moves SET status='failed', error=COALESCE(error, $2), secret_enc=NULL, finished_at=now() WHERE workspace_move_id=$1 AND status='running'`, [id, 'The move of all your data stopped; nothing was switched.']);
      await c.query(`UPDATE workspace_moves SET status='failed', apps=$2, master=$4, error=$3, secret_enc=NULL, finished_at=now() WHERE id=$1 AND status='running'`, [id, JSON.stringify(parts), error, master ? JSON.stringify(master) : null]);
      await audit(c, tid, null, 'datastore.workspace_move_failed', 'data_store', id, { apps: parts.filter((p) => p.status === 'failed').map((p) => p.slug), master: master?.status ?? null });
    });
  }
  /** Every app that was asked to move lets this workspace's requests through again (on whatever its store is now). */
  private async release(tid: string, parts: AppPart[]) {
    for (const p of parts) if (p.status !== 'waiting') await callAppStore(this.d.apps, p.slug, 'POST', 'switched', tid).catch(() => {});
    this.d.router.evict(tid);
  }
  /**
   * Leaving a workspace PostgreSQL: core's own outbox lives there; events not yet sent would stay behind. Wait (a short
   * while) until it is empty; otherwise the job fails and can be started again in a minute.
   */
  private async outboxDrained(tid: string) {
    const until = Date.now() + (this.d.outboxWaitMs ?? 30_000);
    for (;;) {
      const n = await withTenant(this.d.router, tid, async (c) => (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM outbox_events WHERE processed_at IS NULL`)).rows[0]!.n);
      if (!n) return;
      if (Date.now() > until) throw new AppError(409, 'outbox_pending', 'Some changes in your PostgreSQL database were still being sent to your apps.');
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  private async run(tid: string, uid: string, id: string, parts: AppPart[], master: MasterPart | null, o: { toHosted: boolean; sourcePg: boolean }): Promise<void> {
    const pollMs = this.d.pollMs ?? 1000;
    const until = Date.now() + (this.d.maxWaitMs ?? 6 * 60 * 60_000);
    let switched = false;
    try {
      // 0. an old workspace: core's customers and products into the Customers and Products apps first (verified)
      if (master) {
        master.status = 'copying'; await this.save(tid, id, parts, master);
        try {
          const r = await this.d.master!.move(tid, this.d.masterOpts);
          Object.assign(master, { status: 'done', moveId: r.moveId, rows: r.tables.reduce((n, t) => n + t.app_.rows, 0) });
        } catch (e) { master.status = 'failed'; master.error = e instanceof AppError ? e.message : 'The copy of your customers and products failed.'; throw e; }
        await this.save(tid, id, parts, master);
      }
      for (const p of parts) {
        try { await callAppStore(this.d.apps, p.slug, 'POST', 'move', tid, { moveId: p.moveId }); p.status = 'copying'; }
        catch (e) { p.status = 'failed'; p.error = e instanceof AppError ? e.message : 'The app could not start its part of the move.'; throw e; }
      }
      await this.save(tid, id, parts, master);
      while (parts.some((p) => p.status === 'copying')) {
        if (Date.now() > until) { for (const p of parts) if (p.status === 'copying') { p.status = 'failed'; p.error = 'Took too long.'; } throw new Error('timeout'); }
        await new Promise((r) => setTimeout(r, pollMs));
        for (const p of parts.filter((x) => x.status === 'copying')) {
          let st: { state: string; report?: { rows: number; tables: { table: string; rows: number; checksum: string }[] }; error?: { message: string } };
          try { st = await callAppStore(this.d.apps, p.slug, 'GET', `move/${p.moveId}`, tid); } catch { continue; }   // did not answer this time
          if (st.state === 'running') continue;
          if (st.state === 'done') { p.status = 'done'; p.rows = st.report?.rows ?? 0; p.tables = st.report?.tables ?? []; }
          else { p.status = 'failed'; p.error = st.state === 'failed' ? st.error?.message ?? 'The copy failed.' : `${p.name} restarted during the move.`; }
        }
        await this.save(tid, id, parts, master);
        if (parts.some((p) => p.status === 'failed')) throw new Error('app failed');
      }
      if (o.sourcePg) await this.outboxDrained(tid);
      // a workspace PostgreSQL also holds core's own tables (provisioned when the job started): the row says which version
      const schemaVersion = !o.toHosted && (await this.engineOf(tid, id)) === 'postgres' ? await latestSchemaVersion() : 0;
      // every app copied and verified: switch the workspace in one transaction
      const old = await withTenant(this.d.pool, tid, async (c) => {
        const m = (await c.query<{ engine: string; host: string; port: number; database_name: string; tls_mode: string; secret_enc: Buffer; key_version: number; server_version: string | null }>(
          `SELECT engine, host, port, database_name, tls_mode, secret_enc, key_version, server_version FROM workspace_moves WHERE id=$1 AND status='running' FOR UPDATE`, [id])).rows[0];
        if (!m) throw new Error('job closed');
        // the workspace's own database and the moved apps' own databases are let go; back to One: the old hosted store too
        // (its database is kept as it was, with its login, so nothing is lost; the new one takes its place)
        const gone = (await c.query<{ id: string; kind: string; engine: string; secret_enc: Buffer | null; key_version: number | null }>(
          `UPDATE data_stores SET status='disconnected', disconnected_at=now() WHERE status <> 'disconnected'
             AND ((kind = 'byodb' AND (app_slug IS NULL OR app_slug = ANY($1))) OR ($2 AND kind = 'hosted' AND app_slug IS NULL))
           RETURNING id, kind, engine, secret_enc, key_version`, [parts.map((p) => p.slug), o.toHosted])).rows;
        await c.query(`UPDATE data_stores SET secret_enc=NULL WHERE id = ANY($1)`, [gone.filter((g) => g.kind === 'byodb').map((g) => g.id)]);
        await c.query(
          `INSERT INTO data_stores (id, tenant_id, kind, engine, host, port, database_name, tls_mode, secret_enc, key_version, server_version, schema_version, last_checked_at, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now(),$13)`,
          [id, tid, o.toHosted ? 'hosted' : 'byodb', m.engine, m.host, m.port, m.database_name, m.tls_mode, m.secret_enc, m.key_version, m.server_version, schemaVersion, uid]);
        for (const p of parts) await c.query(`UPDATE data_store_moves SET status='done', report=$2, secret_enc=NULL, finished_at=now() WHERE id=$1`, [p.moveId, JSON.stringify({ rows: p.rows, tables: p.tables })]);
        await c.query(`UPDATE workspace_moves SET status='done', apps=$2, master=$3, secret_enc=NULL, finished_at=now() WHERE id=$1`, [id, JSON.stringify(parts), master ? JSON.stringify(master) : null]);
        await audit(c, tid, uid, 'datastore.workspace_move_done', 'data_store', id, { apps: parts.map((p) => p.slug), rows: parts.reduce((n, p) => n + (p.rows ?? 0), 0), to: o.toHosted ? 'hosted' : m.engine, masterMoved: !!master });
        return gone;
      });
      switched = true;
      if (o.toHosted) await this.d.hosted?.settleFresh(tid, id).catch(() => {});
      for (const g of old) if (g.engine === 'sheets' && this.d.google) await this.d.google.revoke(tid, g).catch(() => {});
    } catch (e) {
      // the master-data step is undone first, while the apps still hold this workspace's requests
      if (master?.status === 'done' && master.moveId) {
        try { await this.d.master!.undo(tid, master.moveId, this.d.masterOpts); master.status = 'undone'; }
        catch { master.error = 'Could not switch customers and products back to core; ask support.'; }
      }
      const bad = parts.find((p) => p.status === 'failed');
      const tail = 'Nothing was switched; your apps keep using the old place.';
      const msg = master?.status === 'failed' ? `${MASTER_NAME}: ${master.error ?? 'failed'} ${tail}`
        : bad ? `${bad.error?.startsWith(bad.name) ? '' : `${bad.name}: `}${bad.error ?? 'failed'} ${tail}`
        : e instanceof AppError ? `${e.message} ${tail}` : `The move failed. ${tail}`;
      // back to One: the apps let go of the fresh database, which is dropped before the job reads as failed
      // (apps still copying finish or fail first: their connections to it must not be cut mid-statement)
      if (o.toHosted) { await this.settle(tid, parts); await this.release(tid, parts); await this.d.hosted?.dropFresh(tid, id).catch(() => {}); }
      await this.fail(tid, id, parts, master, msg).catch(() => {});
    } finally {
      await this.release(tid, parts);
      if (o.toHosted && !switched) await this.d.hosted?.dropFresh(tid, id).catch(() => {});
    }
  }

  /** Waits (up to a minute) until no app is still copying its part (after a failure elsewhere). */
  private async settle(tid: string, parts: AppPart[]) {
    const until = Date.now() + 60_000;
    let busy = parts.filter((p) => p.status === 'copying');
    while (busy.length && Date.now() < until) {
      const left: AppPart[] = [];
      for (const p of busy) {
        const st = await callAppStore<{ state: string }>(this.d.apps, p.slug, 'GET', `move/${p.moveId}`, tid).catch(() => ({ state: 'unknown' }));
        if (st.state === 'running') left.push(p);
      }
      busy = left;
      if (busy.length) await new Promise((r) => setTimeout(r, this.d.pollMs ?? 1000));
    }
  }

  private engineOf(tid: string, id: string) {
    return withTenant(this.d.pool, tid, async (c) => (await c.query<{ engine: string }>(`SELECT engine FROM workspace_moves WHERE id=$1`, [id])).rows[0]?.engine);
  }
}

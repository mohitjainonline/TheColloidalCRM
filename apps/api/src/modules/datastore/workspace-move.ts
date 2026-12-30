import { randomUUID } from 'node:crypto';
import { withTenant, type Pool } from '@crm/db';
import { AppError, SecretVault } from '@crm/shared';
import { audit } from '../common/helpers.js';
import { callAppStore, type AppOpDeps } from '../apps-clients/app-op.js';
import { APPS, appBySlug } from '../marketplace/registry.js';
import type { HostedStores } from './hosted.js';
import type { GoogleSheets } from './google.js';
import type { DataRouter } from './router.js';
import type { StoreInput } from './postgres.js';

/**
 * D-Any phase 3: "Move everything". One job per workspace moves every app's data into the database the subscriber just
 * chose, then makes that database the workspace's one place:
 *   1. for every app that has data (tables in the hosted store, or a store of its own) a normal per-app move (R9) is
 *      started, tied to this job: the app copies its tables, checks rows and a checksum of every value per table, and
 *      keeps this workspace's requests waiting (503) until the job ends, so nothing is written to the old place meanwhile;
 *   2. when EVERY app has verified, one transaction: the new database becomes the workspace row, apps' own stores of the
 *      moved apps are let go (they now use the workspace row); the old copies are never deleted;
 *   3. on any failure nothing switches; the job says which app (and its message) failed; apps are let go and keep working
 *      on the old place. A retry needs an empty database again (the apps refuse a database that already has their data).
 * The job runs in this process; if the server restarts while it runs, the next status read marks it failed (nothing was
 * switched), so it is always safe to start again.
 */
export const STORE_PREFIX: Record<string, string> = {
  customers: 'cus_', products: 'prd_', inventory: 'inv_', payments: 'pay_', whatsapp: 'wa_', ai: 'ai_', email: 'em_',
  leads: 'ld_', helpdesk: 'hd_', workflow: 'wf_', fieldsales: 'fs_', marketing: 'mk_', webhooks: 'wh_', hello: 'hel_'
};

export interface AppPart { slug: string; name: string; moveId: string; from: string; status: 'waiting' | 'copying' | 'done' | 'failed'; rows?: number; tables?: { table: string; rows: number; checksum: string }[]; error?: string }
export const WS_MOVE_PUBLIC = 'id, engine, host, port, database_name, from_store, status, apps, error, created_at, finished_at';

export interface WorkspaceMoveDeps { pool: Pool; vault: SecretVault; apps: AppOpDeps; router: DataRouter; hosted?: HostedStores; google?: GoogleSheets; pollMs?: number; maxWaitMs?: number }

export class WorkspaceMoves {
  private live = new Set<string>();
  constructor(private d: WorkspaceMoveDeps) {}

  /** Apps whose data must travel: subscribed container apps that can run on the target engine and have data somewhere. */
  async appsToMove(tid: string, engine: 'mysql' | 'mssql' | 'mongodb' | 'postgres'): Promise<{ slug: string; from: string }[]> {
    const own = await withTenant(this.d.pool, tid, async (c) => (await c.query<{ app_slug: string; engine: string }>(
      `SELECT app_slug, engine FROM data_stores WHERE app_slug IS NOT NULL AND status <> 'disconnected'`)).rows);
    const ws = await this.current(tid);
    const hostedTables = ws ? [] : await this.d.hosted?.tableNames(tid).catch(() => [] as string[]) ?? [];
    const out: { slug: string; from: string }[] = [];
    for (const a of APPS) {
      if (a.runtime !== 'container' || !(a.engines ?? ['postgres']).includes(engine)) continue;
      if (!(await this.d.apps.gate.access(tid, a.slug))) continue;
      const mine = own.find((r) => r.app_slug === a.slug);
      if (mine) { out.push({ slug: a.slug, from: mine.engine }); continue; }
      // on the workspace's current place (MySQL / SQL Server / MongoDB / Sheets): every app may have data there
      if (ws && (appBySlug(a.slug)?.engines ?? ['postgres']).includes(ws.engine as 'mysql')) { out.push({ slug: a.slug, from: 'workspace' }); continue; }
      const p = STORE_PREFIX[a.slug];
      if (p && hostedTables.includes(`${p}schema_version`)) out.push({ slug: a.slug, from: 'hosted' });
    }
    return out;
  }

  /** The workspace's own place now (no row = hosted). */
  current(tid: string) {
    return withTenant(this.d.pool, tid, async (c) => (await c.query<{ id: string; engine: string; host: string; port: number; database_name: string }>(
      `SELECT id, engine, host, port, database_name FROM data_stores WHERE app_slug IS NULL AND kind = 'byodb' AND status <> 'disconnected'`)).rows[0]);
  }

  async start(tid: string, uid: string, b: StoreInput & { engine: 'mysql' | 'mssql' | 'mongodb' | 'postgres' }, serverVersion: string | undefined): Promise<Record<string, unknown>> {
    const cur = await this.current(tid);
    const from = cur ? cur.engine : 'hosted';
    const apps = await this.appsToMove(tid, b.engine);
    const id = randomUUID();
    const parts: AppPart[] = apps.map((a) => ({ slug: a.slug, name: appBySlug(a.slug)?.name ?? a.slug, moveId: randomUUID(), from: a.from, status: 'waiting' }));
    const row = await withTenant(this.d.pool, tid, async (c) => {
      if ((await c.query(`SELECT 1 FROM workspace_moves WHERE status='running'`)).rowCount) throw new AppError(409, 'move_running', 'Your data is already moving. Wait for it to finish.');
      if ((await c.query(`SELECT 1 FROM data_store_moves WHERE status='running'`)).rowCount) throw new AppError(409, 'move_running', 'An app is moving its data right now. Wait for it to finish.');
      const { data, keyVersion } = this.d.vault.encrypt(JSON.stringify({ user: b.user, password: b.password }), `${tid}:${id}`);
      const r = (await c.query(
        `INSERT INTO workspace_moves (id, tenant_id, engine, host, port, database_name, tls_mode, secret_enc, key_version, server_version, from_store, status, apps, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'running',$12,$13) RETURNING ${WS_MOVE_PUBLIC}`,
        [id, tid, b.engine, b.host, b.port, b.database, b.tlsMode, data, keyVersion, serverVersion ?? null, from, JSON.stringify(parts), uid])).rows[0];
      for (const p of parts) {   // each app's part: an ordinary per-app move row (credentials sealed for its own id)
        const s = this.d.vault.encrypt(JSON.stringify({ user: b.user, password: b.password }), `${tid}:${p.moveId}`);
        await c.query(
          `INSERT INTO data_store_moves (id, tenant_id, app_slug, engine, host, port, database_name, tls_mode, secret_enc, key_version, server_version, from_store, status, created_by, workspace_move_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'running',$13,$14)`,
          [p.moveId, tid, p.slug, b.engine, b.host, b.port, b.database, b.tlsMode, s.data, s.keyVersion, serverVersion ?? null, p.from, uid, id]);
      }
      await audit(c, tid, uid, 'datastore.workspace_move_start', 'data_store', id, { from, engine: b.engine, host: b.host, port: b.port, database: b.database, apps: parts.map((p) => p.slug) });
      return r;
    });
    this.live.add(id);
    void this.run(tid, uid, id, parts).finally(() => this.live.delete(id));
    return row;
  }

  /** The last job, as the page shows it. A job left running by a restarted server is closed as failed (nothing switched). */
  async status(tid: string): Promise<Record<string, unknown> | null> {
    const last = async () => withTenant(this.d.pool, tid, async (c) => (await c.query(`SELECT ${WS_MOVE_PUBLIC} FROM workspace_moves ORDER BY created_at DESC LIMIT 1`)).rows[0] ?? null);
    const m = await last();
    if (m && m.status === 'running' && !this.live.has(m.id)) {
      const parts = m.apps as AppPart[];
      await this.fail(tid, m.id, parts, 'The server restarted during the move. Nothing was switched; your apps keep using the old place. Empty the new database and start again.');
      await this.release(tid, parts);
      return last();
    }
    return m;
  }

  private save(tid: string, id: string, parts: AppPart[]) {
    return withTenant(this.d.pool, tid, (c) => c.query(`UPDATE workspace_moves SET apps=$2 WHERE id=$1 AND status='running'`, [id, JSON.stringify(parts)]));
  }
  private fail(tid: string, id: string, parts: AppPart[], error: string) {
    return withTenant(this.d.pool, tid, async (c) => {
      await c.query(`UPDATE data_store_moves SET status='failed', error=COALESCE(error, $2), secret_enc=NULL, finished_at=now() WHERE workspace_move_id=$1 AND status='running'`, [id, 'The move of all your data stopped; nothing was switched.']);
      await c.query(`UPDATE workspace_moves SET status='failed', apps=$2, error=$3, secret_enc=NULL, finished_at=now() WHERE id=$1 AND status='running'`, [id, JSON.stringify(parts), error]);
      await audit(c, tid, null, 'datastore.workspace_move_failed', 'data_store', id, { apps: parts.filter((p) => p.status === 'failed').map((p) => p.slug) });
    });
  }
  /** Every app that was asked to move lets this workspace's requests through again (on whatever its store is now). */
  private async release(tid: string, parts: AppPart[]) {
    for (const p of parts) if (p.status !== 'waiting') await callAppStore(this.d.apps, p.slug, 'POST', 'switched', tid).catch(() => {});
    this.d.router.evict(tid);
  }

  private async run(tid: string, uid: string, id: string, parts: AppPart[]): Promise<void> {
    const pollMs = this.d.pollMs ?? 1000;
    const until = Date.now() + (this.d.maxWaitMs ?? 6 * 60 * 60_000);
    try {
      for (const p of parts) {
        try { await callAppStore(this.d.apps, p.slug, 'POST', 'move', tid, { moveId: p.moveId }); p.status = 'copying'; }
        catch (e) { p.status = 'failed'; p.error = e instanceof AppError ? e.message : 'The app could not start its part of the move.'; throw e; }
      }
      await this.save(tid, id, parts);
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
        await this.save(tid, id, parts);
        if (parts.some((p) => p.status === 'failed')) throw new Error('app failed');
      }
      // every app copied and verified: switch the workspace in one transaction
      const old = await withTenant(this.d.pool, tid, async (c) => {
        const m = (await c.query<{ engine: string; host: string; port: number; database_name: string; tls_mode: string; secret_enc: Buffer; key_version: number; server_version: string | null }>(
          `SELECT engine, host, port, database_name, tls_mode, secret_enc, key_version, server_version FROM workspace_moves WHERE id=$1 AND status='running' FOR UPDATE`, [id])).rows[0];
        if (!m) throw new Error('job closed');
        const gone = (await c.query<{ id: string; engine: string; secret_enc: Buffer | null; key_version: number | null }>(
          `UPDATE data_stores SET status='disconnected', disconnected_at=now() WHERE status <> 'disconnected' AND kind = 'byodb'
             AND (app_slug IS NULL OR app_slug = ANY($1)) RETURNING id, engine, secret_enc, key_version`, [parts.map((p) => p.slug)])).rows;
        await c.query(`UPDATE data_stores SET secret_enc=NULL WHERE id = ANY($1)`, [gone.map((g) => g.id)]);
        await c.query(
          `INSERT INTO data_stores (id, tenant_id, engine, host, port, database_name, tls_mode, secret_enc, key_version, server_version, schema_version, last_checked_at, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,now(),$11)`,
          [id, tid, m.engine, m.host, m.port, m.database_name, m.tls_mode, m.secret_enc, m.key_version, m.server_version, uid]);
        for (const p of parts) await c.query(`UPDATE data_store_moves SET status='done', report=$2, secret_enc=NULL, finished_at=now() WHERE id=$1`, [p.moveId, JSON.stringify({ rows: p.rows, tables: p.tables })]);
        await c.query(`UPDATE workspace_moves SET status='done', apps=$2, secret_enc=NULL, finished_at=now() WHERE id=$1`, [id, JSON.stringify(parts)]);
        await audit(c, tid, uid, 'datastore.workspace_move_done', 'data_store', id, { apps: parts.map((p) => p.slug), rows: parts.reduce((n, p) => n + (p.rows ?? 0), 0) });
        return gone;
      });
      for (const g of old) if (g.engine === 'sheets' && this.d.google) await this.d.google.revoke(tid, g).catch(() => {});
    } catch (e) {
      const bad = parts.find((p) => p.status === 'failed');
      const msg = bad ? `${bad.error?.startsWith(bad.name) ? '' : `${bad.name}: `}${bad.error ?? 'failed'} Nothing was switched; your apps keep using the old place.` : 'The move failed. Nothing was switched; your apps keep using the old place.';
      await this.fail(tid, id, parts, msg).catch(() => {});
      void e;
    } finally {
      await this.release(tid, parts);
    }
  }
}

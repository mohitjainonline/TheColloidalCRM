import { randomUUID } from 'node:crypto';
import { withTenant, type DataPool, type Pool, type PoolClient } from '@crm/db';
import { rowsChecksum, type Row, type Table } from '@crm/app-sdk';
import { AppError } from '@crm/shared';
import { callAppOp, type AppOpDeps } from '../apps-clients/app-op.js';
import type { EntitlementGate } from '../marketplace/entitlements.js';

/**
 * N2 step 4 (2026-12-15): a workspace's customers and products move from core into the Customers and Products apps.
 *
 * For one workspace, in this order:
 *  1. checks: both apps are on for it (not read-only) and its data is still in core (`productsIn` / `customersIn` not 'app');
 *  2. people's writes to customers / products pause for this workspace (503 `moving`; reading goes on), then a short wait
 *     so a write already under way lands before we read;
 *  3. core's rows are read in one transaction and shaped as the apps' tables (same ids, codes, times; deleted rows too,
 *     so a deleted product keeps its SKU), sent in batches to each app's `move_import` (the app's tables are emptied
 *     first: running it again never duplicates; no events are sent: an import is not a change people made);
 *  4. both sides are compared, table by table: rows and a checksum of every value (normalised per column type, the same
 *     function on both sides). Any difference: nothing is switched, the pause ends, the run is recorded as failed;
 *  5. all equal: both flags turn 'app' in one statement; the pause stays a few seconds more (core's "where is it" caches
 *     forget in 10 s), then ends by itself.
 * Core's own rows are never changed: they stay as they are (30 days at least) so `rollback` can switch back.
 * Every run is a row in `master_data_moves` (counts and checksums of both sides, times, error).
 */
export interface MoveDeps extends AppOpDeps { adminPool: Pool; data: DataPool; gate: EntitlementGate }
export interface MoveOptions { dryRun?: boolean; skipLocalPhotos?: boolean; settleMs?: number; afterSwitchPauseMs?: number; batch?: number; afterPause?: () => Promise<void> }
export interface TableCheck { app: 'customers' | 'products'; table: string; core: { rows: number; checksum: string }; app_: { rows: number; checksum: string }; ok: boolean }
export interface MoveReport { tenantId: string; moveId: string; dryRun: boolean; tables: TableCheck[]; skippedPhotos: number; ms: number; switched: boolean }

export const KEEP_CORE_ROWS_DAYS = 30;
const MOVING_MESSAGE = 'Your customers and products are being moved to their new place. Try again in a minute. (Data move ho raha hai, 1 minute me dobara koshish karein.)';
// (consents left core for the WhatsApp app in P17, migration 016: nothing to move)
const CUSTOMER_TABLES = ['customers', 'groups', 'contacts', 'addresses', 'notes', 'vendors', 'sequences'] as const;
const PRODUCT_TABLES = ['products', 'photos', 'price_lists', 'price_list_items', 'customer_prices'] as const;

/** True while a workspace's customers / products may not be changed (a move or rollback is running). Read fresh, never cached. */
export async function masterDataPaused(adminPool: Pool, tenantId: string): Promise<boolean> {
  const r = (await adminPool.query<{ until: string | null }>(`SELECT settings->>'masterDataMoving' AS until FROM tenants WHERE id=$1`, [tenantId])).rows[0];
  return !!r?.until && new Date(r.until).getTime() > Date.now();
}
export const movingError = () => new AppError(503, 'moving', MOVING_MESSAGE);

/** Core's routes that change customers or products (people's /v1 and apps' /internal/core): paused during a move. */
export function isMasterDataWrite(method: string, url: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  const path = url.split('?')[0]!;
  if (/^\/v1\/products\/photo-storage(\/|$)/.test(path)) return false;            // the Google Drive connection, not product data
  return /^\/v1\/(customers|customer-groups|customer-prices|price-lists|products)(\/|$)/.test(path)
    || /^\/internal\/core\/(customers|products)(\/[^/]+)?$/.test(path) && path !== '/internal/core/products/match';
}

type Shaped = { customers: Record<string, Row[]>; products: Record<string, Row[]>; skippedPhotos: number; localPhotos: number };

/** Core's rows of one workspace, shaped as the apps' tables (one transaction: one consistent picture). */
async function readCore(c: PoolClient, movedAt: Date): Promise<Shaped> {
  const q = async (sql: string) => (await c.query(sql)).rows as Row[];
  const customers = {
    customers: await q(`SELECT id, code, business_name, group_id, price_list_id, assigned_user_id, whatsapp_number, email::text AS email, gstin, tax_details,
                               credit_limit::text AS credit_limit, credit_policy, payment_terms_days, opening_balance::text AS opening_balance, is_sample, status, custom_fields,
                               created_at, updated_at, deleted_at FROM customers ORDER BY id`),
    groups: await q(`SELECT id, name, lower(name) AS name_key, price_list_id FROM customer_groups ORDER BY id`),
    contacts: await q(`SELECT id, customer_id, name, phone, email::text AS email, designation, is_primary FROM customer_contacts ORDER BY id`),
    addresses: await q(`SELECT id, customer_id, type, line1, line2, city, state, state_code, pincode, country::text AS country, is_default FROM customer_addresses ORDER BY id`),
    notes: await q(`SELECT id, customer_id, type, body, due_at, done_at, assigned_user_id, created_by, created_at FROM customer_notes ORDER BY id`),
    vendors: await q(`SELECT id, code, name, email::text AS email, phone, gstin, address, payment_terms_days, notes, deleted_at, created_at FROM vendors ORDER BY id`),
    sequences: await q(`SELECT code, prefix, next_value::int AS next_value, padding FROM number_sequences WHERE code='customer' AND fiscal_year=''`)
  };
  const photoRows = await q(`SELECT f.id, pf.product_id, f.storage_key, COALESCE(f.mime_type, 'image/jpeg') AS mime, COALESCE(f.size_bytes, 0)::int AS size_bytes,
                                    COALESCE(f.sha256, '') AS sha256, pf.sort_order, f.created_by::text AS created_by, f.created_at
                               FROM product_files pf JOIN files f ON f.id = pf.file_id ORDER BY f.id`);
  const drive = photoRows.filter((r) => String(r.storage_key).startsWith('gdrive:'));
  const products = {
    products: await q(`SELECT id, sku, lower(sku) AS sku_key, name, description, category, brand, barcode, uom, hsn_sac, tax_rate::text AS tax_rate, mrp::text AS mrp,
                              base_price::text AS base_price, price_includes_tax, min_order_qty::text AS min_order_qty, qty_multiple::text AS qty_multiple, track_stock, is_active,
                              created_at, updated_at, deleted_at FROM products ORDER BY id`),
    photos: drive.map(({ storage_key, ...r }) => ({ ...r, drive_id: String(storage_key).slice('gdrive:'.length) })),
    // core kept no creation time for lists and list items: the move's time
    price_lists: (await q(`SELECT id, name, lower(name) AS name_key, type, currency::text AS currency, valid_from::text AS valid_from, valid_to::text AS valid_to, is_active FROM price_lists ORDER BY id`))
      .map((r) => ({ ...r, created_at: movedAt })),
    price_list_items: (await q(`SELECT id, price_list_id, product_id, min_qty::text AS min_qty, price::text AS price, discount_pct::text AS discount_pct, discount_amt::text AS discount_amt,
                                       valid_from::text AS valid_from, valid_to::text AS valid_to FROM price_list_items ORDER BY id`)).map((r) => ({ ...r, created_at: movedAt })),
    customer_prices: await q(`SELECT id, customer_id, product_id, price::text AS price, min_qty::text AS min_qty, valid_from::text AS valid_from, valid_to::text AS valid_to,
                                     is_excluded, created_by::text AS created_by, created_at FROM customer_product_prices ORDER BY id`)
  };
  return { customers, products, skippedPhotos: photoRows.length - drive.length, localPhotos: photoRows.length - drive.length };
}

interface Fingerprint { table: string; rows: number; checksum: string; def: Table }

export class MasterDataMove {
  constructor(private d: MoveDeps) {}

  private fingerprint(tid: string, app: 'customers' | 'products', tables: readonly string[]) {
    return callAppOp<{ tables: Fingerprint[] }>(this.d, app, 'move_fingerprint', tid, { tables }).then((r) => r.tables);
  }
  private async settings(tid: string) {
    const r = (await this.d.adminPool.query<{ p: string | null; c: string | null }>(`SELECT settings->>'productsIn' AS p, settings->>'customersIn' AS c FROM tenants WHERE id=$1`, [tid])).rows[0];
    if (!r) throw new AppError(404, 'not_found', `No workspace ${tid}`);
    return r;
  }
  private pause(tid: string, ms: number) {
    return this.d.adminPool.query(`UPDATE tenants SET settings = settings || jsonb_build_object('masterDataMoving', $2::text) WHERE id=$1`, [tid, new Date(Date.now() + ms).toISOString()]);
  }
  private unpause(tid: string) { return this.d.adminPool.query(`UPDATE tenants SET settings = settings - 'masterDataMoving' WHERE id=$1`, [tid]); }
  private async record(id: string, tid: string, kind: 'move' | 'rollback', status: string, report: unknown, error?: string, keepUntil?: Date) {
    await this.d.adminPool.query(
      `INSERT INTO master_data_moves (id, tenant_id, kind, status, report, error, finished_at, core_rows_kept_until) VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $4='running' THEN NULL ELSE now() END, $7)
       ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, report=EXCLUDED.report, error=EXCLUDED.error, finished_at=EXCLUDED.finished_at, core_rows_kept_until=EXCLUDED.core_rows_kept_until`,
      [id, tid, kind, status, JSON.stringify(report ?? {}), error ?? null, keepUntil ?? null]);
  }

  /** The workspaces whose customers and products are still in core (for "move all, one by one"). */
  async pending(): Promise<string[]> {
    return (await this.d.adminPool.query<{ id: string }>(`SELECT id FROM tenants WHERE COALESCE(settings->>'productsIn','core') <> 'app' AND COALESCE(settings->>'customersIn','core') <> 'app' ORDER BY created_at`)).rows.map((r) => r.id);
  }

  async move(tid: string, o: MoveOptions = {}): Promise<MoveReport> {
    const t0 = Date.now(); const moveId = randomUUID(); const movedAt = new Date();
    const s = await this.settings(tid);
    if (s.p === 'app' && s.c === 'app') throw new AppError(409, 'already_moved', 'This workspace\'s customers and products are in the apps already.');
    if (s.p === 'app' || s.c === 'app') throw new AppError(409, 'partly_moved', 'Only part of this workspace is in the apps (products without customers). Move it by hand.');
    for (const app of ['customers', 'products'] as const) {
      const a = await this.d.gate.access(tid, app);
      if (!a) throw new AppError(409, 'app_missing', `This workspace does not have the ${app} app: add it first.`);
      if (a === 'read_only' && !o.dryRun) throw new AppError(409, 'app_read_only', `The ${app} app is read-only for this workspace (subscription lapsed): renew it first.`);
    }
    // the apps answer (and give their tables' definitions) before anything is paused
    const before = { customers: await this.fingerprint(tid, 'customers', CUSTOMER_TABLES), products: await this.fingerprint(tid, 'products', PRODUCT_TABLES) };
    await this.record(moveId, tid, 'move', o.dryRun ? 'dry_run' : 'running', {});
    let paused = false;
    try {
      if (!o.dryRun) {
        await this.pause(tid, 10 * 60_000); paused = true;    // ends by itself after 10 minutes should this process die
        await o.afterPause?.();
        await new Promise((r) => setTimeout(r, o.settleMs ?? 2000));
      }
      const core = await withTenant(this.d.data, tid, (c) => readCore(c, movedAt));
      if (core.localPhotos && !o.skipLocalPhotos)
        throw new AppError(409, 'local_photos', `${core.localPhotos} product photo(s) are on our server, not in Google Drive; the Products app keeps Drive photos only. Run again with --skip-local-photos to leave them out (they stay in core).`);
      const want = (app: 'customers' | 'products') => {
        const rows = core[app];
        return before[app].map((f) => ({ app, table: f.table, rows: (rows[f.table] ?? []).length, checksum: rowsChecksum(f.def, rows[f.table] ?? []) }));
      };
      const expected = [...want('products'), ...want('customers')];
      if (o.dryRun) {
        const tables = expected.map((e) => { const a = before[e.app].find((f) => f.table === e.table)!; return { app: e.app, table: e.table, core: { rows: e.rows, checksum: e.checksum }, app_: { rows: a.rows, checksum: a.checksum }, ok: true }; });
        const report: MoveReport = { tenantId: tid, moveId, dryRun: true, tables, skippedPhotos: core.skippedPhotos, ms: Date.now() - t0, switched: false };
        await this.record(moveId, tid, 'move', 'dry_run', report);
        return report;
      }
      // write: each app's tables emptied first, then core's rows in batches
      const batch = Math.max(1, o.batch ?? 200);
      for (const app of ['products', 'customers'] as const) {
        const tables = app === 'products' ? PRODUCT_TABLES : CUSTOMER_TABLES;
        await callAppOp(this.d, app, 'move_import', tid, { clear: [...tables] });
        for (const t of tables) {
          const rows = core[app][t] ?? [];
          for (let i = 0; i < rows.length; i += batch) await callAppOp(this.d, app, 'move_import', tid, { rows: { [t]: rows.slice(i, i + batch) } });
        }
      }
      // compare, table by table
      const after = { customers: await this.fingerprint(tid, 'customers', CUSTOMER_TABLES), products: await this.fingerprint(tid, 'products', PRODUCT_TABLES) };
      const tables: TableCheck[] = expected.map((e) => {
        const a = after[e.app].find((f) => f.table === e.table);
        return { app: e.app, table: e.table, core: { rows: e.rows, checksum: e.checksum }, app_: { rows: a?.rows ?? 0, checksum: a?.checksum ?? '' }, ok: !!a && a.rows === e.rows && a.checksum === e.checksum };
      });
      const bad = tables.filter((t) => !t.ok);
      const report: MoveReport = { tenantId: tid, moveId, dryRun: false, tables, skippedPhotos: core.skippedPhotos, ms: Date.now() - t0, switched: false };
      if (bad.length) {
        await this.record(moveId, tid, 'move', 'failed', report, `Not equal after the copy: ${bad.map((t) => `${t.app}.${t.table} (core ${t.core.rows}, app ${t.app_.rows})`).join(', ')}`);
        throw new AppError(500, 'move_mismatch', `The copy does not match core for ${bad.map((t) => `${t.app}.${t.table}`).join(', ')}. Nothing was switched; the workspace stays on core.`);
      }
      // switch both at once; the pause stays a little longer while core's caches (10 s) learn the new place
      await this.d.adminPool.query(
        `UPDATE tenants SET settings = settings || jsonb_build_object('productsIn','app','customersIn','app','masterDataMoving',$2::text) WHERE id=$1`,
        [tid, new Date(Date.now() + (o.afterSwitchPauseMs ?? 15_000)).toISOString()]);
      paused = false;
      report.switched = true; report.ms = Date.now() - t0;
      await this.record(moveId, tid, 'move', 'done', report, undefined, new Date(Date.now() + KEEP_CORE_ROWS_DAYS * 86_400_000));
      return report;
    } catch (e) {
      if (paused) await this.unpause(tid).catch(() => {});
      const failedAlready = e instanceof AppError && e.code === 'move_mismatch';
      if (!failedAlready) await this.record(moveId, tid, 'move', o.dryRun ? 'dry_run' : 'failed', {}, (e as Error).message?.slice(0, 1000)).catch(() => {});
      throw e;
    }
  }

  /**
   * D-Any "Move everything" failed after its first step (this move): straight back to core, without asking the apps
   * (they hold the workspace's requests while the job runs, so nothing changed there; core's rows were never changed).
   * The move's row is marked so the retention clock no longer applies.
   */
  async undo(tid: string, moveId: string, o: { settleMs?: number; afterSwitchPauseMs?: number } = {}) {
    const s = await this.settings(tid);
    if (s.p !== 'app' || s.c !== 'app') return;
    await this.pause(tid, 10 * 60_000);
    await new Promise((r) => setTimeout(r, o.settleMs ?? 2000));
    await this.d.adminPool.query(
      `UPDATE tenants SET settings = settings || jsonb_build_object('productsIn','core','customersIn','core','masterDataMoving',$2::text) WHERE id=$1`,
      [tid, new Date(Date.now() + (o.afterSwitchPauseMs ?? 15_000)).toISOString()]);
    await this.record(randomUUID(), tid, 'rollback', 'done', { undoOf: moveId, reason: 'workspace move failed' });
  }

  /**
   * Back to core: both flags 'core'. Refused (without `force`) when the apps' data changed after the move, because those
   * changes are not in core and would be left behind (they stay in the apps, unused).
   */
  async rollback(tid: string, o: { force?: boolean; settleMs?: number; afterSwitchPauseMs?: number } = {}) {
    const s = await this.settings(tid);
    if (s.p !== 'app' || s.c !== 'app') throw new AppError(409, 'not_moved', 'This workspace\'s customers and products are not in the apps.');
    const last = (await this.d.adminPool.query<{ report: MoveReport; core_rows_kept_until: Date | null }>(
      `SELECT report, core_rows_kept_until FROM master_data_moves WHERE tenant_id=$1 AND kind='move' AND status='done' ORDER BY started_at DESC LIMIT 1`, [tid])).rows[0];
    if (!last) throw new AppError(409, 'no_move', 'No finished move for this workspace: nothing to go back to.');
    const now = { customers: await this.fingerprint(tid, 'customers', CUSTOMER_TABLES), products: await this.fingerprint(tid, 'products', PRODUCT_TABLES) };
    const changed = last.report.tables.map((t) => {
      const n = now[t.app].find((f) => f.table === t.table);
      return { app: t.app, table: t.table, rowsAtMove: t.app_.rows, rowsNow: n?.rows ?? 0, same: !!n && n.checksum === t.app_.checksum };
    }).filter((t) => !t.same && t.table !== 'sequences');
    const id = randomUUID();
    if (changed.length && !o.force) {
      await this.record(id, tid, 'rollback', 'failed', { changed }, 'Changed in the apps after the move');
      throw new AppError(409, 'app_changed', `Changed in the apps after the move: ${changed.map((c) => `${c.app}.${c.table} (${c.rowsAtMove} → ${c.rowsNow} rows)`).join(', ')}. Going back to core leaves these changes behind; run with --force to do it anyway.`);
    }
    await this.pause(tid, 10 * 60_000);
    await new Promise((r) => setTimeout(r, o.settleMs ?? 2000));
    await this.d.adminPool.query(
      `UPDATE tenants SET settings = settings || jsonb_build_object('productsIn','core','customersIn','core','masterDataMoving',$2::text) WHERE id=$1`,
      [tid, new Date(Date.now() + (o.afterSwitchPauseMs ?? 15_000)).toISOString()]);
    await this.record(id, tid, 'rollback', 'done', { changed, forced: !!o.force });
    return { tenantId: tid, changed, forced: !!o.force };
  }
}

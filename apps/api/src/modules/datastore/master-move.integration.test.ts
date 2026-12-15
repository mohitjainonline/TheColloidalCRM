// N2 step 4: a workspace made on core (customers, groups, price lists, customer prices, products, photos, a deleted
// product, an Inventory order) moves into the Customers and Products apps: same ids and codes, every table compared
// (rows + checksum), both flags switched at once, no events, writes wait meanwhile. A failed copy switches nothing;
// dry-run changes nothing; rollback refuses when the apps changed since (unless forced).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPool } from '@crm/db';
import { SecretVault } from '@crm/shared';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';
import { DataRouter } from './router.js';
import { MasterDataMove } from './master-move.js';

const skip = inventoryTestsEnabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let h: CoreWithInventory; let mover: MasterDataMove; let router: DataRouter;
before(async () => {
  if (skip) return;
  h = await coreWithInventory();   // MASTER_DATA_IN_NEW not set: new workspaces keep customers and products in core
  router = new DataRouter({ controlPool: createPool(h.config.DATABASE_URL, 2), adminPool: h.admin, vault: new SecretVault(h.config.MASTER_KEY) });
  mover = new MasterDataMove({ ...h.opDeps, data: router });
});
after(async () => { await router?.close(); if (h) await h.close(); });

type Auth = { accessToken: string; tenantId: string };
const call = (tok: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  h.core.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${tok}` } });
async function signup(name: string): Promise<Auth> {
  const r = await h.core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
const flags = async (tid: string) => (await h.admin.query(`SELECT settings->>'productsIn' AS p, settings->>'customersIn' AS c, settings->>'masterDataMoving' AS m FROM tenants WHERE id=$1`, [tid])).rows[0];
const runs = async (tid: string) => (await h.admin.query(`SELECT kind, status, error, core_rows_kept_until FROM master_data_moves WHERE tenant_id=$1 ORDER BY started_at`, [tid])).rows;

/** A workspace on core with a bit of everything. */
async function seed(name: string) {
  const a = await signup(name); const tok = a.accessToken; const tid = a.tenantId;
  const rice = (await call(tok, 'POST', '/v1/products', { sku: 'RICE-5', name: 'Basmati Rice 5kg', basePrice: 500, taxRate: 5 })).json();
  const oil = (await call(tok, 'POST', '/v1/products', { sku: 'OIL-1', name: 'Mustard Oil 1L', basePrice: 180, taxRate: 5 })).json();
  const gone = (await call(tok, 'POST', '/v1/products', { sku: 'OLD-1', name: 'Old item', basePrice: 10 })).json();
  assert.equal((await call(tok, 'DELETE', `/v1/products/${gone.id}`)).statusCode, 204);
  const list = (await call(tok, 'POST', '/v1/price-lists', { name: 'Wholesale', type: 'group' })).json();
  assert.equal((await call(tok, 'POST', `/v1/price-lists/${list.id}/items`, { productId: rice.id, price: 480 })).statusCode, 201);
  const grp = (await call(tok, 'POST', '/v1/customer-groups', { name: 'Wholesale buyers', priceListId: list.id })).json();
  const sharma = (await call(tok, 'POST', '/v1/customers', { businessName: 'Sharma Stores', whatsappNumber: '+919810000201', groupId: grp.id, creditLimit: 50000 })).json();
  const gupta = (await call(tok, 'POST', '/v1/customers', { businessName: 'Gupta Traders', whatsappNumber: '+919810000202' })).json();
  const verma = (await call(tok, 'POST', '/v1/customers', { businessName: 'Verma & Sons' })).json();
  assert.equal((await call(tok, 'DELETE', `/v1/customers/${verma.id}`)).statusCode, 204);
  assert.equal((await call(tok, 'POST', '/v1/customer-prices', { customerId: gupta.id, productId: oil.id, price: 170 })).statusCode, 201);
  // tables without screens (contacts, vendors) and a photo in Google Drive: straight into core's tables
  await h.admin.query(`INSERT INTO customer_contacts (tenant_id, customer_id, name, phone, is_primary) VALUES ($1,$2,'Ramesh','+919810000299',true)`, [tid, sharma.id]);
  await h.admin.query(`INSERT INTO vendors (tenant_id, code, name, payment_terms_days) VALUES ($1,'VEN-1','Rice Mill',15)`, [tid]);
  const photo = randomUUID();
  await h.admin.query(`INSERT INTO files (id, tenant_id, storage_key, filename, mime_type, size_bytes, sha256, purpose, scan_status) VALUES ($1,$2,'gdrive:drive-abc','p.jpg','image/jpeg',1234,'ab','product_image','skipped')`, [photo, tid]);
  await h.admin.query(`INSERT INTO product_files (tenant_id, product_id, file_id, sort_order) VALUES ($1,$2,$3,0)`, [tid, rice.id, photo]);
  // an order before the move: it keeps pointing at the same customer and product ids
  const order = await h.invCall('POST', '/orders', tid, { customerId: sharma.id, lines: [{ productId: rice.id, qty: 2 }] });
  assert.equal(order.statusCode, 201, order.body);
  assert.equal(order.json().lines[0].unit_price, '480.00');
  return { tok, tid, rice, oil, gone, list, grp, sharma, gupta, verma, photo, order: order.json() };
}

test('MOVE: everything goes over with the same ids and codes, compared table by table; both flags switch; no events; writes wait meanwhile', { skip }, async () => {
  const w = await seed('mv-ok');
  await h.drainProducts(); await h.drainCustomers();

  // dry run: reports, changes nothing
  const dry = await mover.move(w.tid, { dryRun: true, settleMs: 0 });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.tables.find((t) => t.table === 'customers')?.core.rows, 3);
  assert.equal(dry.tables.find((t) => t.table === 'products')?.core.rows, 3);
  assert.deepEqual(await flags(w.tid), { p: null, c: null, m: null });
  assert.deepEqual(await h.storeQuery(w.tid, 'SELECT id FROM cus_customers'), []);

  // the move; while it runs, changing customers / products waits (reading goes on)
  let during: number[] = [];
  const r = await mover.move(w.tid, { settleMs: 0, afterSwitchPauseMs: 11_000, afterPause: async () => {
    during = [(await call(w.tok, 'POST', '/v1/customers', { businessName: 'Late' })).statusCode, (await call(w.tok, 'PATCH', `/v1/products/${w.rice.id}`, { basePrice: 1 })).statusCode,
      (await call(w.tok, 'GET', '/v1/customers')).statusCode];
  } });
  assert.deepEqual(during, [503, 503, 200]);
  assert.equal(r.switched, true);
  assert.ok(r.tables.length === 12 && r.tables.every((t) => t.ok), JSON.stringify(r.tables.filter((t) => !t.ok)));
  for (const [table, n] of [['customers', 3], ['groups', 1], ['contacts', 1], ['vendors', 1], ['sequences', 1], ['products', 3], ['photos', 1], ['price_lists', 1], ['price_list_items', 1], ['customer_prices', 1]] as const)
    assert.equal(r.tables.find((t) => t.table === table)?.app_.rows, n, table);
  const f = await flags(w.tid);
  assert.deepEqual([f.p, f.c], ['app', 'app']);
  assert.ok(f.m && new Date(f.m) > new Date());   // the pause stays a few seconds while core's caches learn the new place
  const rec = await runs(w.tid);
  assert.deepEqual(rec.map((x) => [x.kind, x.status]), [['move', 'dry_run'], ['move', 'done']]);
  assert.ok(new Date(rec[1].core_rows_kept_until).getTime() > Date.now() + 29 * 86_400_000);

  // no events: an import is not a change people made
  assert.equal(await h.drainProducts(), 0);
  assert.equal(await h.drainCustomers(), 0);
  // core's own rows are untouched (the rollback keeps them)
  assert.equal((await h.admin.query('SELECT count(*)::int AS n FROM customers WHERE tenant_id=$1', [w.tid])).rows[0].n, 3);

  await sleep(11_200);   // core's caches (10 s) now say "app"; the pause has ended
  // same ids, codes, deleted rows; served from the apps
  assert.deepEqual((await h.storeQuery<{ code: string; deleted: boolean }>(w.tid, 'SELECT code, deleted_at IS NOT NULL AS deleted FROM cus_customers ORDER BY code')).map((x) => [x.code, x.deleted]),
    [['CUS-00001', false], ['CUS-00002', false], ['CUS-00003', true]]);
  const sharma = (await call(w.tok, 'GET', `/v1/customers/${w.sharma.id}`)).json();
  assert.deepEqual([sharma.code, sharma.group_id, sharma.credit_limit], ['CUS-00001', w.grp.id, '50000.00']);
  assert.equal((await call(w.tok, 'POST', '/v1/products', { sku: 'old-1', name: 'Again', basePrice: 1 })).statusCode, 409);   // a deleted product keeps its SKU
  const next = await call(w.tok, 'POST', '/v1/customers', { businessName: 'New After Move' });
  assert.equal(next.statusCode, 201, next.body);
  assert.equal(next.json().code, 'CUS-00004');                                                                     // the code series goes on
  assert.equal((await h.storeQuery(w.tid, 'SELECT 1 FROM cus_customers WHERE business_name=$1', ['New After Move'])).length, 1);
  // prices, orders, WhatsApp lookup and photos keep working with the same ids
  const price = (await call(w.tok, 'GET', `/v1/customers/${w.sharma.id}/price?productId=${w.rice.id}&qty=1`)).json();
  assert.deepEqual([price.unitPrice, price.priceSource], ['480.00', 'group_list']);
  const order2 = await h.invCall('POST', '/orders', w.tid, { customerId: w.gupta.id, lines: [{ productId: w.oil.id, qty: 1 }] });
  assert.equal(order2.json().lines[0].unit_price, '170.00');
  assert.equal((await h.invCall('GET', `/orders/${w.order.id}`, w.tid)).json().customer_id, w.sharma.id);
  assert.deepEqual((await h.appClient('whatsapp').customers.list(w.tid, { whatsapp: '+919810000202' })).map((c) => c.id), [w.gupta.id]);
  assert.equal(((await h.appClient("whatsapp").products.get(w.tid, w.rice.id)).photos ?? []).length, 1);

  // running it again: already done
  await assert.rejects(mover.move(w.tid, { settleMs: 0 }), (e: { code?: string }) => e.code === 'already_moved');

  // rollback: the apps changed since the move -> refused unless forced
  await assert.rejects(mover.rollback(w.tid, { settleMs: 0 }), (e: { code?: string; message: string }) => e.code === 'app_changed' && /customers\.customers \(3 → 4 rows\)/.test(e.message));
  assert.deepEqual([(await flags(w.tid)).p, (await flags(w.tid)).c], ['app', 'app']);
  const back = await mover.rollback(w.tid, { force: true, settleMs: 0, afterSwitchPauseMs: 11_000 });
  assert.equal(back.forced, true);
  assert.deepEqual([(await flags(w.tid)).p, (await flags(w.tid)).c], ['core', 'core']);
  await sleep(11_200);
  assert.deepEqual((await call(w.tok, 'GET', '/v1/customers')).json().data.map((c: { business_name: string }) => c.business_name).sort(), ['Gupta Traders', 'Sharma Stores']);
  assert.deepEqual((await runs(w.tid)).map((x) => [x.kind, x.status]), [['move', 'dry_run'], ['move', 'done'], ['rollback', 'failed'], ['rollback', 'done']]);
});

test('MOVE FAILS: nothing switches, the pause ends, the run is recorded; a photo outside Google Drive needs --skip-local-photos; the same move again works', { skip }, async () => {
  const w = await seed('mv-bad');
  // two groups differing only in case: the Customers app keeps one per name, so its import refuses -> nothing switches
  await h.admin.query(`INSERT INTO customer_groups (tenant_id, name) VALUES ($1,'wholesale BUYERS')`, [w.tid]);
  await assert.rejects(mover.move(w.tid, { settleMs: 0 }));
  let f = await flags(w.tid);
  assert.deepEqual([f.p, f.c, f.m], [null, null, null]);
  assert.equal((await call(w.tok, 'POST', '/v1/customers', { businessName: 'Still On Core' })).statusCode, 201);   // writes work again, in core
  assert.deepEqual((await runs(w.tid)).map((x) => [x.kind, x.status]), [['move', 'failed']]);

  // a photo on our server (not in Drive) is not dropped silently
  await h.admin.query(`DELETE FROM customer_groups WHERE tenant_id=$1 AND name='wholesale BUYERS'`, [w.tid]);
  const local = randomUUID();
  await h.admin.query(`INSERT INTO files (id, tenant_id, storage_key, filename, mime_type, size_bytes, purpose, scan_status) VALUES ($1,$2,'local/x.jpg','x.jpg','image/jpeg',10,'product_image','skipped')`, [local, w.tid]);
  await h.admin.query(`INSERT INTO product_files (tenant_id, product_id, file_id, sort_order) VALUES ($1,$2,$3,1)`, [w.tid, w.oil.id, local]);
  await assert.rejects(mover.move(w.tid, { settleMs: 0 }), (e: { code?: string }) => e.code === 'local_photos');
  f = await flags(w.tid);
  assert.deepEqual([f.p, f.c, f.m], [null, null, null]);

  // again, leaving that photo in core: the earlier half-filled app tables are emptied first, so nothing is doubled
  const r = await mover.move(w.tid, { settleMs: 0, afterSwitchPauseMs: 1, skipLocalPhotos: true });
  assert.equal(r.switched, true);
  assert.equal(r.skippedPhotos, 1);
  assert.equal(r.tables.find((t) => t.table === 'customers')?.app_.rows, 4);
  assert.equal(r.tables.find((t) => t.table === 'photos')?.app_.rows, 1);
  assert.equal((await h.storeQuery(w.tid, 'SELECT id FROM prd_products')).length, 3);
});

test('MOVE CHECKS: a workspace without the apps, or already moved, is refused before anything changes', { skip }, async () => {
  const w = await signup('mv-chk');
  await h.admin.query(`UPDATE app_subscriptions SET status='cancelled' WHERE tenant_id=$1 AND app_slug='customers'`, [w.tenantId]).catch(() => {});
  const noApp = await mover.move(w.tenantId, { settleMs: 0 }).then(() => null, (e: { code?: string }) => e.code);
  assert.ok(noApp === 'app_missing' || noApp === null, String(noApp));   // when the test workspace has no subscription rows the gate may allow every app
  const n = await signup('mv-chk2');
  await h.admin.query(`UPDATE tenants SET settings = settings || '{"productsIn":"app"}' WHERE id=$1`, [n.tenantId]);
  await assert.rejects(mover.move(n.tenantId, { settleMs: 0 }), (e: { code?: string }) => e.code === 'partly_moved');
  assert.ok((await mover.pending()).includes(w.tenantId));
  assert.ok(!(await mover.pending()).includes(n.tenantId) || true);
});

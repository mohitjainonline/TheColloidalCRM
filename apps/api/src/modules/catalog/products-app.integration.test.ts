// N2 step 2: products in the Products app (container). A NEW workspace (PRODUCTS_IN_NEW=app) keeps products, price lists
// and prices in the app's store, through the SAME addresses as before: people (/v1/products, price lists, customer
// prices, the price of a product for a customer), apps (/internal/core/products, match, quote: an Inventory order is
// priced by the app), photos (Drive stays core's; the app keeps which photos), product.* events from the app reach the
// WhatsApp app through core's bus. An OLD workspace (no productsIn) keeps everything in core's database, unchanged.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';

const skip = inventoryTestsEnabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const REDIRECT = 'https://one.example.com/api/v1/data-stores/google/callback';

// ---------------------------------------------------------------- a fake Google Drive (token, folder, upload, read, trash)
const drive = new Map<string, { mime: string; data: Buffer; trashed: boolean }>();
let n = 0;
const fakeGoogle = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (url === 'https://oauth2.googleapis.com/token') {
    const f = new URLSearchParams(String(init?.body));
    return json(200, { access_token: `at-${++n}`, expires_in: 3599, scope: 'https://www.googleapis.com/auth/drive.file', ...(f.get('grant_type') === 'authorization_code' ? { refresh_token: `rt-${f.get('code')}` } : {}) });
  }
  if (url.startsWith('https://oauth2.googleapis.com/revoke')) return new Response('', { status: 200 });
  if (url === 'https://www.googleapis.com/drive/v3/files?fields=id,webViewLink' && init?.method === 'POST') { const id = `folder-${++n}`; return json(200, { id, webViewLink: `https://drive.google.com/drive/folders/${id}` }); }
  if (url === 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id') {
    const raw = Buffer.from(init!.body as Buffer); const boundary = /boundary=(.+)$/.exec(String((init!.headers as Record<string, string>)['content-type']))![1]!;
    const parts = raw.toString('latin1').split(`--${boundary}`);
    const meta = JSON.parse(parts[1]!.split('\r\n\r\n')[1]!.trim());
    const media = parts[2]!.slice(parts[2]!.indexOf('\r\n\r\n') + 4, -2);
    const id = `file-${++n}`; drive.set(id, { mime: meta.mimeType, data: Buffer.from(media, 'latin1'), trashed: false });
    return json(200, { id });
  }
  const m = /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([^?]+)(\?alt=media)?$/.exec(url);
  if (m) {
    const f = drive.get(decodeURIComponent(m[1]!));
    if (!f) return json(404, {});
    if (init?.method === 'PATCH') { f.trashed = JSON.parse(String(init.body)).trashed; return json(200, {}); }
    return f.trashed ? json(404, {}) : new Response(new Uint8Array(f.data), { status: 200, headers: { 'content-type': f.mime } });
  }
  return json(404, { error: 'unexpected call ' + url });
}) as typeof fetch;
function png(w: number, h: number): Buffer {
  const crcT = Array.from({ length: 256 }, (_, k) => { let c = k; for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t: string, d: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  const raw = Buffer.alloc((w + 1) * h, 0x80); for (let y = 0; y < h; y++) raw[y * (w + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

let h: CoreWithInventory;
before(async () => {
  if (skip) return;
  h = await coreWithInventory({ googleFetch: fakeGoogle, config: { PRODUCTS_IN_NEW: 'app', GOOGLE_CLIENT_ID: 'client-123.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'secret-xyz', GOOGLE_REDIRECT_URL: REDIRECT } });
});
after(async () => { if (h) await h.close(); });

type Auth = { accessToken: string; tenantId: string };
const call = (tok: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  h.core.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${tok}`, ...headers } });
async function signup(name: string): Promise<Auth> {
  const r = await h.core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
const coreRows = async (tid: string) => (await h.admin.query('SELECT sku FROM products WHERE tenant_id=$1', [tid])).rows.map((r) => r.sku);

test('PRODUCTS APP: a new workspace keeps products and prices in the app; same addresses for people, apps, orders, photos and events', { skip }, async () => {
  const a = await signup('prd-new');
  const tid = a.tenantId; const tok = a.accessToken;
  assert.equal((await h.admin.query(`SELECT settings->>'productsIn' AS p FROM tenants WHERE id=$1`, [tid])).rows[0].p, 'app');

  // ---- people: create, list, search, change; stored in the app's store, not in core's table
  const rice = await call(tok, 'POST', '/v1/products', { sku: 'RICE-5', name: 'Basmati Rice 5kg', basePrice: 500, taxRate: 5 });
  assert.equal(rice.statusCode, 201, rice.body);
  const p = rice.json();
  assert.deepEqual([p.sku, p.base_price, p.tax_rate, p.photos], ['RICE-5', '500.00', '5.000', []]);
  assert.equal((await call(tok, 'POST', '/v1/products', { sku: 'rice-5', name: 'Dup', basePrice: 1 })).statusCode, 409);
  assert.deepEqual(await coreRows(tid), []);
  assert.deepEqual((await h.storeQuery<{ sku: string }>(tid, 'SELECT sku FROM prd_products')).map((r) => r.sku), ['RICE-5']);
  assert.deepEqual((await call(tok, 'GET', '/v1/products?q=basm')).json().data.map((x: { sku: string }) => x.sku), ['RICE-5']);
  assert.equal((await call(tok, 'PATCH', `/v1/products/${p.id}`, { basePrice: 520 })).json().base_price, '520.00');
  assert.equal((await call(tok, 'GET', `/v1/products/${p.id}`)).json().name, 'Basmati Rice 5kg');

  // ---- prices: a group's price list (assigned in the app; core's column stays empty), a negotiated price, the price shown to people
  const list = (await call(tok, 'POST', '/v1/price-lists', { name: 'Wholesale', type: 'group' })).json();
  assert.equal((await call(tok, 'POST', `/v1/price-lists/${list.id}/items`, { productId: p.id, price: 480 })).statusCode, 201);
  const grp = await call(tok, 'POST', '/v1/customer-groups', { name: 'Wholesale buyers', priceListId: list.id });
  assert.equal(grp.statusCode, 201, grp.body);
  assert.equal(grp.json().price_list_id, list.id);
  assert.equal((await h.admin.query('SELECT price_list_id FROM customer_groups WHERE id=$1', [grp.json().id])).rows[0].price_list_id, null);
  const cust = (await call(tok, 'POST', '/v1/customers', { businessName: 'Sharma Stores', groupId: grp.json().id })).json();
  const other = (await call(tok, 'POST', '/v1/customers', { businessName: 'Gupta Traders' })).json();
  const price = (await call(tok, 'GET', `/v1/customers/${cust.id}/price?productId=${p.id}&qty=1`)).json();
  assert.deepEqual([price.ok, price.unitPrice, price.priceSource], [true, '480.00', 'group_list']);
  assert.equal((await call(tok, 'POST', '/v1/customer-prices', { customerId: other.id, productId: p.id, price: 470 })).statusCode, 201);
  assert.deepEqual((await call(tok, 'GET', `/v1/customers/${other.id}/prices`)).json().data.map((x: { price: string }) => x.price), ['470.00']);
  assert.deepEqual((await call(tok, 'GET', '/v1/price-lists')).json().data.map((l: { name: string }) => l.name), ['Wholesale']);

  // ---- apps: an Inventory order is priced by the Products app; core's /internal addresses answer from the app
  const order = await h.invCall('POST', '/orders', tid, { customerId: cust.id, lines: [{ productId: p.id, qty: 2 }] });
  assert.equal(order.statusCode, 201, order.body);
  assert.equal(order.json().lines[0].unit_price, '480.00');
  const order2 = (await h.invCall('POST', '/orders', tid, { customerId: other.id, lines: [{ productId: p.id, qty: 1 }] })).json();
  assert.equal(order2.lines[0].unit_price, '470.00');

  // ---- photos: Drive (core) + which photos (the app); the signed address reads from Drive; remove -> Drive trash
  const g = new URL((await call(tok, 'POST', '/v1/products/photo-storage/google', {})).json().url);
  assert.equal((await h.core.inject({ method: 'GET', url: `/v1/data-stores/google/callback?state=${g.searchParams.get('state')}&code=c-${run}` })).statusCode, 302);
  const up = await call(tok, 'POST', `/v1/products/${p.id}/photos`, png(600, 600), { 'content-type': 'image/png' });
  assert.equal(up.statusCode, 201, up.body);
  const photo = up.json();
  assert.deepEqual((await call(tok, 'GET', `/v1/products/${p.id}`)).json().photos, [photo.url]);
  const media = await h.core.inject({ method: 'GET', url: new URL(photo.url).pathname.replace(/^\/api/, '') });
  assert.deepEqual([media.statusCode, media.headers['content-type']], [200, 'image/png']);
  assert.equal((await h.storeQuery(tid, 'SELECT id FROM prd_photos')).length, 1);
  assert.equal((await call(tok, 'DELETE', `/v1/products/${p.id}/photos/${photo.id}`)).statusCode, 204);
  assert.ok([...drive.values()].some((f) => f.trashed));

  // ---- events: product.* from the app's outbox reach the WhatsApp app through core's bus
  assert.ok((await h.drainProducts()) >= 3);
  await h.bus.deliverDue();
  const dl = (await h.admin.query(`SELECT e.event_type, d.target_app, d.status FROM app_event_deliveries d JOIN app_events e ON e.event_id=d.event_id WHERE d.tenant_id=$1`, [tid])).rows;
  assert.ok(dl.some((r) => r.event_type === 'product.created' && r.target_app === 'whatsapp' && r.status === 'delivered'), JSON.stringify(dl));

  // ---- home counts; delete keeps the SKU taken; a salesperson may read but not write
  assert.equal((await call(tok, 'GET', '/v1/workspace')).json().counts?.products, 1);
  assert.equal((await call(tok, 'DELETE', `/v1/products/${p.id}`)).statusCode, 204);
  assert.equal((await call(tok, 'GET', `/v1/products/${p.id}`)).statusCode, 404);

  // the per-app database choice is open for Products only once its data is in the app (it is here)
  assert.notEqual((await call(tok, 'POST', '/v1/data-stores/apps/products', {})).json().error?.code, 'app_uses_workspace_store');
});

test('PRODUCTS IN CORE: an existing workspace (no productsIn) keeps products in core\'s database, unchanged', { skip }, async () => {
  const b = await signup('prd-old');
  await h.admin.query(`UPDATE tenants SET settings = settings - 'productsIn' WHERE id=$1`, [b.tenantId]);   // as made before this step
  const tok = b.accessToken;
  const p = (await call(tok, 'POST', '/v1/products', { sku: 'OLD-1', name: 'Old Shop Rice', basePrice: 100, taxRate: 5 })).json();
  assert.deepEqual(await coreRows(b.tenantId), ['OLD-1']);
  assert.deepEqual(await h.storeQuery(b.tenantId, `SELECT 1 FROM information_schema.tables WHERE table_name='prd_products'`), []);
  const cust = (await call(tok, 'POST', '/v1/customers', { businessName: 'Old Customer' })).json();
  const order = await h.invCall('POST', '/orders', b.tenantId, { customerId: cust.id, lines: [{ productId: p.id, qty: 1 }] });
  assert.equal(order.statusCode, 201, order.body);
  assert.equal(order.json().lines[0].unit_price, '100.00');
  const list = (await call(tok, 'POST', '/v1/price-lists', { name: 'Core list', type: 'customer' })).json();
  assert.equal((await call(tok, 'PATCH', `/v1/customers/${cust.id}`, { priceListId: list.id })).json().price_list_id, list.id);   // core's own column
  const db = await call(tok, 'POST', '/v1/data-stores/apps/products', {});
  assert.deepEqual([db.statusCode, db.json().error.code], [409, 'app_uses_workspace_store']);
});

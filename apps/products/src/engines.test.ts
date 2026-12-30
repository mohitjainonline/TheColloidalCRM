// The Products app on every engine (N2 step 2): the same operations on Postgres, MySQL and a Google Sheet (in-memory
// Google). Products (unique SKU, search, update, delete), name matching, price lists, customer prices and a group's list,
// the quote (precedence, dates, exclusion), photos (order, limit, main, remove), events in the outbox, and the scope of
// each operation. Core is a stand-in (customers and the business's time zone); core's own tests cover the real wiring.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HttpError, generateKeyPair, rowsChecksum, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines } from '@crm/app-sdk/testing';
import { buildProductsApp, buildStores, todayIn } from './app.js';
import { similarity } from './service.js';
import { OPS } from './manifest.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);
const GROUP = randomUUID(), SHARMA = randomUUID(), GUPTA = randomUUID(), AGARWAL = randomUUID();
let agarwalGroupList: string | null = null;   // a customer of the Customers app: its group's price list comes with it

test('similarity is pg_trgm\'s (same words -> 1, unrelated -> 0, typos in between)', () => {
  assert.equal(similarity('Blue Widget', 'blue widget'), 1);
  assert.equal(similarity('Blue Widget', 'xyz'), 0);
  const s = similarity('Basmati Rice 5kg', 'basmati rice');
  assert.ok(s > 0.4 && s < 1, String(s));
  assert.ok(similarity('Toor Dal', 'tor daal') > 0.2);
  assert.match(todayIn('Asia/Kolkata', new Date('2026-12-13T20:00:00Z')), /^2026-12-14$/);   // after 18:30 UTC it is tomorrow in India
});

for (const eng of engines) {
  test(`products on ${eng.name}: catalogue, matching, prices and quote, photos, events, scopes`, { skip: eng.skip }, async () => {
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const core = {
      customers: { get: async (_t: string, id: string) => {
        if (id === SHARMA) return { id, code: 'CUS-1', business_name: 'Sharma Stores', group_id: GROUP };
        if (id === GUPTA) return { id, code: 'CUS-2', business_name: 'Gupta Traders', group_id: null };
        if (id === AGARWAL) return { id, code: 'CUS-3', business_name: 'Agarwal & Sons', group_id: randomUUID(), price_list_id: null, group_price_list_id: agarwalGroupList };
        throw new HttpError(404, 'not_found', 'Customer not found');
      } },
      workspace: { get: async () => ({ timezone: 'Asia/Kolkata', currency: 'INR' }) }
    } as unknown as CoreClient;
    const app = await buildProductsApp({ corePublicKey: keys.publicKey, stores, core });
    cleanup.push(() => app.close());
    const T = `T-${randomUUID()}`;
    const scopeOf = (name: string) => OPS.find((o) => o.name === name)!.scope;
    const op = (name: string, payload: object = {}, o: { scope?: string; uid?: string; tid?: string } = {}) => app.inject({ method: 'POST', url: `/_api/${name}`, payload,
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'products', sub: 'core', tid: o.tid ?? T, uid: o.uid, scopes: [o.scope ?? scopeOf(name)], mode: 'full' }) } });
    const ok = async (name: string, payload: object = {}) => { const r = await op(name, payload, { uid: 'user-1' }); assert.ok(r.statusCode < 300, `${name}: ${r.statusCode} ${r.body}`); return r.json(); };

    // ---- catalogue
    const rice = await ok('create', { input: { sku: 'RICE-5', name: 'Basmati Rice 5kg', basePrice: 500, taxRate: 5, hsnSac: '1006' } });
    assert.deepEqual([rice.sku, rice.base_price, rice.tax_rate, rice.min_order_qty, rice.uom, rice.is_active, rice.track_stock, rice.photo_files], ['RICE-5', '500.00', '5.000', '1.000', 'pcs', true, true, []]);
    const dal = await ok('create', { input: { sku: 'DAL-1', name: 'Toor Dal', basePrice: '120.5', minOrderQty: 2, qtyMultiple: 2 } });
    const oil = await ok('create', { input: { sku: 'OIL-1', name: 'Mustard Oil', basePrice: 200, isActive: false } });
    const dup = await op('create', { input: { sku: 'rice-5', name: 'Other', basePrice: 1 } });
    assert.deepEqual([dup.statusCode, dup.json().error.code], [409, 'conflict']);        // SKUs are unique in any case
    assert.equal((await op('create', { input: { sku: 'X', name: 'Bad', basePrice: 1, hsnSac: '12' } })).statusCode, 400);

    const names = async (q: object) => (await ok('list', q)).data.map((p: { sku: string }) => p.sku);
    assert.deepEqual(await names({}), ['RICE-5', 'OIL-1', 'DAL-1']);                       // by name
    assert.deepEqual(await names({ q: 'dal' }), ['DAL-1']);
    assert.deepEqual(await names({ q: 'ric' }), ['RICE-5']);                              // SKU starts with (any case)
    assert.deepEqual(await names({ q: '%' }), []);                                        // literal, no wildcards
    assert.deepEqual(await names({ q: 'MUSTARD' }), ['OIL-1']);                           // name contains (any case), pushed down to the store
    assert.deepEqual(await names({ q: 'il-' }), []);                                      // SKU: starts with only
    assert.deepEqual(await names({ q: 'oil', active: true }), []);                          // filters combine with the search
    assert.deepEqual(await names({ q: 'dal', skus: ['rice-5'] }), []);
    assert.deepEqual(await names({ active: true }), ['RICE-5', 'DAL-1']);
    assert.deepEqual(await names({ skus: ['dal-1', 'OIL-1'] }), ['OIL-1', 'DAL-1']);
    assert.deepEqual(await names({ ids: [dal.id] }), ['DAL-1']);
    assert.deepEqual(await names({ limit: 1, offset: 1 }), ['OIL-1']);

    const up = await ok('update', { id: dal.id, patch: { basePrice: 130, isActive: true } });
    assert.deepEqual([up.base_price, up.qty_multiple], ['130.00', '2.000']);
    assert.equal((await op('update', { id: randomUUID(), patch: { name: 'x' } })).statusCode, 404);
    assert.equal((await op('update', { id: dal.id, patch: { sku: 'NEW' } })).statusCode, 400);   // the SKU never changes

    // ---- matching names as customers write them
    const m = (await ok('match', { q: 'basmati rice', limit: 3 })).data;
    assert.equal(m[0].id, rice.id);
    assert.ok(m[0].sim > 0.4 && m[0].exact === false);
    assert.deepEqual((await ok('match', { q: 'dal-1' })).data.map((x: { exact: boolean }) => x.exact), [true]);
    assert.deepEqual((await ok('match', { q: 'mustard oil' })).data, []);                 // inactive products are not offered

    // ---- prices: base, group list, customer list (assigned here; customers and groups are core's), negotiated, exclusion
    const quote = async (customerId: string, lines: { productId: string; qty: number }[]) => (await ok('quote', { customerId, lines })).lines;
    let q = await quote(SHARMA, [{ productId: rice.id, qty: 1 }]);
    assert.deepEqual([q[0].ok, q[0].unitPrice, q[0].priceSource], [true, '500.00', 'base']);
    const wholesale = await ok('price_list_create', { name: 'Wholesale', type: 'group' });
    assert.equal((await op('price_list_create', { name: 'wholesale', type: 'group' })).statusCode, 409);
    await ok('price_list_item_add', { id: wholesale.id, item: { productId: rice.id, price: 470 } });
    await ok('price_list_item_add', { id: wholesale.id, item: { productId: rice.id, minQty: 10, price: 450 } });
    assert.equal((await op('price_list_item_add', { id: wholesale.id, item: { productId: rice.id, price: 1, discountPct: 2 } })).statusCode, 400);
    await ok('assign_list', { subjectType: 'group', subjectId: GROUP, priceListId: wholesale.id });
    q = await quote(SHARMA, [{ productId: rice.id, qty: 1 }, { productId: rice.id, qty: 10 }]);
    assert.deepEqual(q.map((l: { unitPrice: string; priceSource: string }) => [l.unitPrice, l.priceSource]), [['470.00', 'group_list'], ['450.00', 'group_list']]);
    assert.equal((await quote(GUPTA, [{ productId: rice.id, qty: 1 }]))[0].priceSource, 'base');   // not in the group
    // N2 step 3: customers in the Customers app bring their own and their group's price list (no assignment here)
    agarwalGroupList = wholesale.id;
    assert.deepEqual((await quote(AGARWAL, [{ productId: rice.id, qty: 1 }])).map((l: { unitPrice: string; priceSource: string }) => [l.unitPrice, l.priceSource]), [['470.00', 'group_list']]);
    agarwalGroupList = null;
    assert.equal((await quote(AGARWAL, [{ productId: rice.id, qty: 1 }]))[0].priceSource, 'base');
    const later = await ok('price_list_create', { name: 'Next year', type: 'customer', validFrom: '2099-01-01' });
    await ok('price_list_item_add', { id: later.id, item: { productId: rice.id, price: 1 } });
    await ok('assign_list', { subjectType: 'customer', subjectId: SHARMA, priceListId: later.id });
    assert.equal((await quote(SHARMA, [{ productId: rice.id, qty: 1 }]))[0].priceSource, 'group_list');   // not valid yet
    await ok('customer_price_add', { customerId: SHARMA, productId: rice.id, price: 455 });
    q = await quote(SHARMA, [{ productId: rice.id, qty: 1 }]);
    assert.deepEqual([q[0].unitPrice, q[0].priceSource], ['455.00', 'customer_product']);
    await ok('customer_price_add', { customerId: GUPTA, productId: dal.id, isExcluded: true });
    q = await quote(GUPTA, [{ productId: dal.id, qty: 2 }, { productId: dal.id, qty: 3 }]);
    assert.equal(q[0].ok, false);                                                          // excluded for this customer
    assert.equal((await quote(SHARMA, [{ productId: dal.id, qty: 3 }]))[0].ok, false);    // qty multiple of 2
    assert.equal((await op('quote', { customerId: randomUUID(), lines: [{ productId: rice.id, qty: 1 }] })).statusCode, 404);
    assert.deepEqual((await ok('price_lists')).data.map((l: { name: string }) => l.name), ['Next year', 'Wholesale']);
    assert.deepEqual((await ok('price_list_items', { id: wholesale.id })).data.map((i: { sku: string; min_qty: string; price: string }) => [i.sku, i.min_qty, i.price]), [['RICE-5', '1.000', '470.00'], ['RICE-5', '10.000', '450.00']]);
    assert.deepEqual((await ok('customer_prices', { customerId: SHARMA })).data.map((p: { sku: string; price: string }) => [p.sku, p.price]), [['RICE-5', '455.00']]);
    await ok('assign_list', { subjectType: 'group', subjectId: GROUP, priceListId: null });
    assert.equal((await op('assign_list', { subjectType: 'group', subjectId: GROUP, priceListId: randomUUID() })).statusCode, 404);

    // ---- photos: which Drive files a product has, in order; at most 10; main first; removed -> the Drive file to trash
    const sha = 'a'.repeat(64);
    const f1 = randomUUID(), f2 = randomUUID();
    await ok('photo_add', { productId: rice.id, fileId: f1, driveId: 'drive-1', mime: 'image/jpeg', size: 1000, sha256: sha });
    await ok('photo_add', { productId: rice.id, fileId: f2, driveId: 'drive-2', mime: 'image/png', size: 2000, sha256: sha });
    assert.deepEqual((await ok('get', { id: rice.id })).photo_files, [{ id: f1, mime: 'image/jpeg' }, { id: f2, mime: 'image/png' }]);
    assert.deepEqual((await ok('photo_main', { productId: rice.id, fileId: f2 })).data.map((p: { id: string }) => p.id), [f2, f1]);
    assert.deepEqual(await ok('photo_check', { productId: rice.id }), { sku: 'RICE-5', name: 'Basmati Rice 5kg', count: 2, max: 10 });
    assert.deepEqual(await ok('photo_file', { fileId: f2 }), { driveId: 'drive-2', mime: 'image/png', productId: rice.id });
    for (let i = 0; i < 8; i++) await ok('photo_add', { productId: rice.id, fileId: randomUUID(), driveId: `d${i}`, mime: 'image/jpeg', size: 1, sha256: sha });
    const full = await op('photo_add', { productId: rice.id, fileId: randomUUID(), driveId: 'x', mime: 'image/jpeg', size: 1, sha256: sha });
    assert.deepEqual([full.statusCode, full.json().error.code], [409, 'too_many_photos']);
    assert.deepEqual(await ok('photo_remove', { productId: rice.id, fileId: f1 }), { driveId: 'drive-1' });
    assert.equal((await op('photo_remove', { productId: dal.id, fileId: f2 })).statusCode, 404);   // not that product's

    // ---- delete keeps the SKU taken; counts; events in the outbox (same names and payloads as core's)
    await ok('delete', { id: oil.id });
    assert.equal((await op('get', { id: oil.id })).statusCode, 404);
    assert.equal((await op('create', { input: { sku: 'OIL-1', name: 'Again', basePrice: 1 } })).statusCode, 409);
    assert.deepEqual(await ok('count'), { products: 2 });
    const events = await (await stores.forTenant(T)).records(({ rec }) => rec.find('outbox', {}, { orderBy: [['id', 'asc']] }));
    const types = events.map((e) => e.event_type);
    assert.deepEqual(types.filter((x) => x === 'product.created').length, 3);
    assert.ok(types.includes('product.deleted') && types.filter((x) => x === 'product.updated').length >= 2);
    const created = events.find((e) => e.event_type === 'product.created')!.payload as Record<string, unknown>;
    assert.deepEqual(created, { productId: rice.id, sku: 'RICE-5', name: 'Basmati Rice 5kg', basePrice: '500.00', taxRate: '5.000', isActive: true });
    const audit = await (await stores.forTenant(T)).records(({ rec }) => rec.find('audit', { action: 'product.update' }));
    assert.equal(audit[0]!.actor, 'user-1');

    // ---- scopes: each operation needs its own scope; people never call operations directly
    assert.equal((await op('create', { input: { sku: 'Z', name: 'Z', basePrice: 1 } }, { scope: 'products:read' })).statusCode, 403);
    assert.equal((await op('quote', { customerId: SHARMA, lines: [{ productId: rice.id, qty: 1 }] }, { scope: 'products:read' })).statusCode, 403);
    const person = await app.inject({ method: 'POST', url: '/_api/list', payload: {}, headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'products', sub: 'user:u1', tid: T, uid: 'u1', scopes: ['products:read'], mode: 'full' }) } });
    assert.equal(person.statusCode, 403);
    // another workspace never reads this store (the SDK refuses a store that belongs to another workspace)
    const other = await op('list', {}, { tid: `T-${randomUUID()}` });
    assert.ok(other.statusCode >= 400 && !other.body.includes('RICE-5'), other.body);
  });
}

for (const eng of engines) {
  test(`move from core on ${eng.name} (N2 step 4): products, photos, lists, items, customer prices as they are; checksum equal; again = same; no events`, { skip: eng.skip }, async () => {
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const app = await buildProductsApp({ corePublicKey: keys.publicKey, stores, core: { workspace: { get: async () => ({ timezone: 'Asia/Kolkata', currency: 'INR' }) } } as unknown as CoreClient });
    cleanup.push(() => app.close());
    const T = `T-${randomUUID()}`;
    const op = (name: string, payload: object, scope = 'products:move') => app.inject({ method: 'POST', url: `/_api/${name}`, payload,
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'products', sub: 'core', tid: T, scopes: [scope], mode: 'full' }) } });
    const P = randomUUID(), OLD = randomUUID(), L = randomUUID(), C = randomUUID();
    const t0 = '2026-11-30T10:00:00.000Z';
    const product = (id: string, sku: string, deleted: string | null) => ({ id, sku, sku_key: sku.toLowerCase(), name: sku, description: null, category: null, brand: null, barcode: null, uom: 'pcs',
      hsn_sac: '1006', tax_rate: '5.000', mrp: null, base_price: '500.00', price_includes_tax: false, min_order_qty: '1.000', qty_multiple: null, track_stock: true, is_active: true,
      created_at: t0, updated_at: t0, deleted_at: deleted });
    const rows = {
      products: [product(P, 'RICE-5', null), product(OLD, 'OLD-1', '2026-12-01T10:00:00.000Z')],
      photos: [{ id: randomUUID(), product_id: P, drive_id: 'drive-abc', mime: 'image/jpeg', size_bytes: 1234, sha256: 'ab', sort_order: 0, created_by: null, created_at: t0 }],
      price_lists: [{ id: L, name: 'Wholesale', name_key: 'wholesale', type: 'group', currency: 'INR', valid_from: '2026-12-01', valid_to: null, is_active: true, created_at: t0 }],
      price_list_items: [{ id: randomUUID(), price_list_id: L, product_id: P, min_qty: '1.000', price: '480.00', discount_pct: null, discount_amt: null, valid_from: null, valid_to: null, created_at: t0 }],
      customer_prices: [{ id: randomUUID(), customer_id: C, product_id: P, price: '470.00', min_qty: '1.000', valid_from: null, valid_to: '2027-03-31', is_excluded: false, created_by: null, created_at: t0 }]
    };
    const tables = Object.keys(rows);
    const fill = async () => {
      assert.equal((await op('move_import', { clear: tables })).statusCode, 200);
      for (const [t, list] of Object.entries(rows)) { const r = await op('move_import', { rows: { [t]: list } }); assert.equal(r.statusCode, 200, r.body); }
    };
    await fill();
    const fp = (await op('move_fingerprint', { tables })).json().tables as { table: string; rows: number; checksum: string; def: never }[];
    for (const f of fp) assert.equal(f.checksum, rowsChecksum(f.def, rows[f.table as keyof typeof rows] as never), `${f.table} checksum on ${eng.name}`);
    assert.deepEqual(fp.map((f) => f.rows), [2, 1, 1, 1, 1]);
    await fill();
    assert.deepEqual((await op('move_fingerprint', { tables })).json().tables.map((f: { checksum: string }) => f.checksum), fp.map((f) => f.checksum));
    // a deleted product keeps its SKU; no events for the import
    const again = await app.inject({ method: 'POST', url: '/_api/create', payload: { input: { sku: 'old-1', name: 'Again', basePrice: 1 } },
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'products', sub: 'core', tid: T, scopes: ['products:write'], mode: 'full' }) } });
    assert.equal(again.statusCode, 409);
    assert.deepEqual(await (await stores.forTenant(T)).records(({ rec }) => rec.find('outbox', {})), []);
    assert.equal((await op('move_import', { clear: ['list_assignments'] })).statusCode, 400);
    assert.equal((await op('move_import', { clear: ['products'] }, 'products:write')).statusCode, 403);
  });
}

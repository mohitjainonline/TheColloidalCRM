// The WhatsApp catalog and orders from it, on every engine (Postgres, MySQL, Google Sheet): items as Meta's batch API wants
// them (price with GST, photos, a chat link), products without a photo not sent, unchanged ones not resent, changes and
// deletions sent, Meta's refusals shown, a product event resending one product; a cart order from the catalog placed in the
// Inventory app once (the customer's own prices), unknown items left out; a UTR written in the chat handed to the payments
// app. Core, Inventory, Payments and Meta are stand-ins; core's integration test covers the real path.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HttpError, generateKeyPair, signToken, staticResolver, type CoreClient, type CoreProduct } from '@crm/app-sdk';
import { testEngines, userToken } from '@crm/app-sdk/testing';
import { buildStores, buildWhatsAppApp } from './app.js';
import { catalogItem, catalogPrice, type CatalogApi } from './catalog.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);
const WA = randomUUID(), CUST = randomUUID(), CONN = randomUUID();
const KNOWN = '919810000001';

const product = (o: Partial<CoreProduct> = {}): CoreProduct => ({ id: randomUUID(), sku: 'RICE-1', name: 'Basmati Rice', description: null, category: null, brand: null, barcode: null, uom: 'kg',
  hsn_sac: null, tax_rate: '5', mrp: null, base_price: '100.00', price_includes_tax: false, min_order_qty: '1', qty_multiple: null, track_stock: false, is_active: true,
  photos: ['https://one.example/api/v1/media/a.jpg', 'https://one.example/api/v1/media/b.png'], ...o });

test('catalog item: price with GST, chat link, photos; inactive = out of stock', () => {
  assert.equal(catalogPrice({ base_price: '100.00', tax_rate: '18', price_includes_tax: false }), '118.00');
  assert.equal(catalogPrice({ base_price: '236.00', tax_rate: '18', price_includes_tax: true }), '236.00');
  const p = product({ is_active: false, brand: 'Shree' });
  assert.deepEqual(catalogItem(p, { brand: 'Sharma Traders', chatNumber: '919810012345' }), {
    id: p.id, title: 'Basmati Rice', description: 'Basmati Rice', availability: 'out of stock', condition: 'new', brand: 'Shree', price: '105.00 INR',
    link: 'https://wa.me/919810012345?text=price%20RICE-1', image_link: p.photos![0], additional_image_link: [p.photos![1]] });
});

for (const eng of engines) {
  test(`catalog and catalog orders on ${eng.name}: sync, skip, unchanged, change, delete, refusals, events, cart order once, UTR in chat`, { skip: eng.skip }, async () => {
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const rice = product(), dal = product({ sku: 'DAL-1', name: 'Toor Dal', photos: [] }), oil = product({ sku: 'OIL-1', name: 'Mustard Oil', base_price: '200.00', tax_rate: '5' });
    let products = [rice, dal, oil];
    const orders: Record<string, unknown>[] = []; const utrs: Record<string, unknown>[] = [];
    let utrAnswer: Record<string, unknown> = { status: 'utr_submitted', invoiceNo: 'INV-00007', amount: '236.00' };
    const core = {
      customers: { list: async (_t: string, o: { whatsapp?: string }) => (o.whatsapp === `+${KNOWN}` ? [{ id: CUST, business_name: 'Sharma Stores', assigned_user_id: null }] : []), get: async () => ({ id: CUST }) },
      connections: { list: async () => [{ id: CONN, provider: 'meta_whatsapp', secrets: { accessToken: 'EAAB-ws-token' }, config: { waAccountId: WA, phoneNumberId: '111', displayPhone: '+91 98100 12345' } }] },
      workspace: { get: async () => ({ currency: 'INR', name: 'Sharma Traders' }) },
      notifications: { notify: async () => ({ id: randomUUID() }) },
      products: { list: async (_t: string, o: { offset?: number }) => ((o.offset ?? 0) === 0 ? products : []), get: async (_t: string, id: string) => { const p = products.find((x) => x.id === id); if (!p) throw new HttpError(404, 'not_found', 'gone'); return p; } },
      call: async (app: string, path: string, o: { body: Record<string, unknown> }) => {
        if (app === 'inventory' && path === '/create_order') {
          const dup = orders.find((x) => x.externalRef === o.body.externalRef);
          if (!dup) orders.push(o.body);
          return { order: { id: 'o1', order_no: 'ORD-00009', status: 'confirmed', total: '315.00' } };
        }
        if (app === 'payments' && path === '/chat_utr') { utrs.push(o.body); return utrAnswer; }
        throw new Error(`${app}${path}`);
      }
    } as unknown as CoreClient;
    const batches: { accessToken: string; catalogId: string; requests: { method: string; data: Record<string, unknown> }[] }[] = [];
    let refuse: string | null = null;
    const catalogApi: CatalogApi = { itemsBatch: async (a) => { batches.push(a as never); return { handle: 'h1', problems: refuse ? [{ retailerId: refuse, message: 'image_link: image too small' }] : [] }; } };
    const sent: { to: string; body: string }[] = [];
    const app = await buildWhatsAppApp({ corePublicKey: keys.publicKey, stores, core, catalogApi, sender: { sendText: async (a) => { sent.push({ to: a.to, body: a.body }); return { messageId: `wamid.out.${randomUUID()}` }; } } });
    cleanup.push(() => app.close());
    const T = 'T1';
    const user = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url, payload, headers: { 'x-crm-internal': userToken(keys.privateKey, { app: 'whatsapp', tenantId: T }) } });
    const coreTok = (scope: string) => signToken(keys.privateKey, { iss: 'core', aud: 'whatsapp', sub: 'core', tid: T, mode: 'full', scopes: [scope] });
    const inbound = async (m: object) => { const r = await app.inject({ method: 'POST', url: '/_api/inbound', payload: { messages: [m] }, headers: { 'x-crm-internal': coreTok('whatsapp:inbound') } }); assert.equal(r.statusCode, 200, r.body); return r.json().results[0] as string; };

    // not set up: a clear refusal
    assert.equal((await user('POST', '/catalog/sync')).json().error.code, 'catalog_not_set_up');
    assert.equal((await user('PUT', '/catalog', { catalogId: 'abc' })).statusCode, 400);
    assert.equal((await user('PUT', '/catalog', { catalogId: '1234567890123' })).statusCode, 200);

    // first sync: rice and oil sent (with the token, to the catalog); dal has no photo
    let r = (await user('POST', '/catalog/sync')).json();
    assert.deepEqual([r.sent, r.unchanged, r.removed, r.skipped.map((x: { productId: string }) => x.productId)], [2, 0, 0, [dal.id]]);
    assert.deepEqual([batches[0]!.accessToken, batches[0]!.catalogId], ['EAAB-ws-token', '1234567890123']);
    assert.deepEqual(batches[0]!.requests.map((x) => [x.method, x.data.id, x.data.price]), [['UPDATE', rice.id, '105.00 INR'], ['UPDATE', oil.id, '210.00 INR']]);
    assert.equal(batches[0]!.requests[0]!.data.link, 'https://wa.me/919810012345?text=price%20RICE-1');
    // again: nothing changed, nothing sent
    r = (await user('POST', '/catalog/sync')).json();
    assert.deepEqual([r.sent, r.unchanged], [0, 2]);
    assert.equal(batches.length, 1);
    // a price change and a deleted product; Meta refuses one
    rice.base_price = '120.00'; products = [rice, dal];
    refuse = rice.id;
    r = (await user('POST', '/catalog/sync')).json();
    assert.deepEqual(batches.at(-1)!.requests.map((x) => [x.method, x.data.id]), [['UPDATE', rice.id], ['DELETE', oil.id]]);
    assert.deepEqual([r.sent, r.removed, r.problems.length], [0, 1, 1]);
    let st = (await user('GET', '/catalog')).json();
    assert.deepEqual([st.catalogId, st.synced, st.skipped, st.errors.length], ['1234567890123', 0, 1, 1]);
    assert.match(st.errors[0].message, /too small/);
    refuse = null;
    // a product event resends that one product (after the event is recorded)
    rice.name = 'Basmati Rice Premium';
    const ev = await app.inject({ method: 'POST', url: '/_events', payload: { eventId: randomUUID(), tenantId: T, type: 'product.updated', source: 'core', payload: { productId: rice.id } },
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'whatsapp', sub: 'core', tid: T, mode: 'full' }) } });
    assert.equal(ev.json().status, 'processed');
    for (let i = 0; i < 50 && batches.at(-1)!.requests[0]!.data.title !== 'Basmati Rice Premium'; i++) await new Promise((res) => setTimeout(res, 20));
    assert.deepEqual(batches.at(-1)!.requests.map((x) => [x.method, x.data.id, x.data.title]), [['UPDATE', rice.id, 'Basmati Rice Premium']]);
    // the result is written right after Meta answers: wait for it (not only for the request)
    for (let i = 0; i < 50 && (st = (await user('GET', '/catalog')).json()).synced !== 1; i++) await new Promise((res) => setTimeout(res, 20));
    assert.equal(st.synced, 1);

    // a cart from the catalog: an order in the Inventory app, once per message; unknown items left out
    const cart = (id: string, items: object[]) => ({ id, from: KNOWN, waAccountId: WA, type: 'order', order: { catalogId: '1234567890123', items } });
    assert.equal(await inbound(cart('wamid.cart.1', [{ retailerId: rice.id, quantity: 2 }, { retailerId: 'someone-elses-sku', quantity: 1 }, { retailerId: oil.id, quantity: 0 }])), 'order_created');
    assert.deepEqual(orders, [{ customerId: CUST, lines: [{ productId: rice.id, qty: 2 }], source: 'whatsapp', externalRef: 'wamid.cart.1' }]);
    assert.match(sent.at(-1)!.body, /Order ORD-00009 received ✅[\s\S]*Total: ₹315\.00[\s\S]*could not be found/);
    assert.equal(await inbound(cart('wamid.cart.1', [{ retailerId: rice.id, quantity: 2 }])), 'duplicate');
    assert.equal(orders.length, 1);
    assert.equal(await inbound(cart('wamid.cart.2', [{ retailerId: 'x', quantity: 1 }])), 'order_unreadable');
    // a stranger's cart: not placed
    assert.equal(await inbound({ ...cart('wamid.cart.3', [{ retailerId: rice.id, quantity: 1 }]), from: '919899999999' }), 'unknown_contact');
    assert.equal(orders.length, 1);

    // a UTR in the chat: to the payments app (not a confirmation); the bot says so
    const say = (text: string) => inbound({ id: `wamid.in.${randomUUID()}`, from: KNOWN, waAccountId: WA, type: 'text', text });
    await say('UTR: 412345678901');
    assert.deepEqual(utrs.at(-1), { customerId: CUST, utr: '412345678901' });
    assert.match(sent.at(-1)!.body, /received your UPI transaction ID for INV-00007[\s\S]*confirm the payment after checking/);
    utrAnswer = { status: 'choose_invoice', open: ['INV-00007', 'INV-00008'] };
    await say('412345678902');
    assert.match(sent.at(-1)!.body, /more than one payment request open \(INV-00007, INV-00008\)/);
    utrAnswer = { status: 'utr_submitted', invoiceNo: 'INV-00008', amount: '50.00' };
    await say('412345678902 inv-00008');
    assert.deepEqual(utrs.at(-1), { customerId: CUST, utr: '412345678902', invoiceNo: 'INV-00008' });
    // not a UTR: the bot carries on as before
    await say('12345');
    assert.match(sent.at(-1)!.body, /didn't understand/);
  });
}

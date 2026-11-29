// Integration tests: the Inventory app (stock + orders + invoices + payments + ledger) against a scratch database, with a
// small fake core that answers the internal API the app uses (customers, products, prices, workspace, store, events).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CoreClient, INTERNAL_HEADER, OutboxPoller, StoreManager, generateKeyPair, signToken, uuidv7, type OutgoingEvent } from '@crm/app-sdk';
import { coreToken, hasDatabase, scratchDatabase, userToken } from '@crm/app-sdk/testing';
import type { FastifyInstance } from 'fastify';
import { buildInventoryApp, buildStores } from './app.js';

const coreKeys = generateKeyPair(), appKeys = generateKeyPair();
const T = '00000000-0000-4000-8000-0000000000aa';        // the workspace
const SALES = 'user-sales', BOSS = 'user-boss';
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });

// ---------------------------------------------------------------- fake core
const customers = new Map<string, Record<string, unknown>>();
const products = new Map<string, Record<string, unknown>>();
const workspace: { gstin: string | null; stateCode: string | null; [k: string]: unknown } & { settings: { creditPolicy: string; orderApprovalThreshold: string | null; allowBackorder: boolean } } = { legalName: 'The Colloidal', displayName: null, gstin: '27ABCDE1234F1Z5', state: 'Maharashtra', stateCode: '27', address: { city: 'Pune' }, timezone: 'Asia/Kolkata', currency: 'INR',
  settings: { creditPolicy: 'flag', orderApprovalThreshold: null as string | null, allowBackorder: false } };
const published: OutgoingEvent[] = [];
let storeUrl = '';
const cust = (o: Partial<Record<string, unknown>>) => { const c = { id: uuidv7(), code: `CUS-${customers.size + 1}`, business_name: 'Buyer', group_id: null, price_list_id: null, assigned_user_id: null,
  whatsapp_number: null, email: null, gstin: null, credit_limit: null, credit_policy: null, payment_terms_days: 15, opening_balance: '0.00', status: 'active', created_at: '', updated_at: '', ...o }; customers.set(c.id as string, c); return c; };
const prod = (o: Partial<Record<string, unknown>>) => { const p = { id: uuidv7(), sku: `SKU-${products.size + 1}`, name: 'Item', description: null, category: null, brand: null, barcode: null, uom: 'pcs', hsn_sac: '3208',
  tax_rate: '18.000', mrp: null, base_price: '100.00', price_includes_tax: false, min_order_qty: '1.000', qty_multiple: null, track_stock: true, is_active: true, ...o }; products.set(p.id as string, p); return p; };
/** prices like core's engine for a plain base price (tax exclusive), enough to test the app's own rules */
function quote(productId: string, qty: number) {
  const p = products.get(productId)!;
  if (!p.is_active) return { productId, qty, ok: false, code: 'product_inactive', message: 'Product is not active' };
  const unit = Math.round(Number(p.base_price) * 100), rate = Number(p.tax_rate);
  const taxable = unit * qty, tax = Math.round((taxable * rate) / 100);
  const f = (paise: number) => (paise / 100).toFixed(2);
  return { productId, qty: qty.toFixed(3), ok: true, sku: p.sku, name: p.name, listPrice: f(unit), unitPrice: f(unit), discountAmt: '0.00', taxableValue: f(taxable), taxRate: rate.toFixed(3),
    taxAmt: f(tax), lineTotal: f(taxable + tax), priceIncludesTax: false, priceSource: 'base', priceRuleId: null, calcDetails: { rule: 'base' } };
}
const read = (req: IncomingMessage) => new Promise<string>((ok) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => ok(b)); });
let fakeCore: Server;

let app: FastifyInstance; let core: CoreClient; let stores: StoreManager;
/** What core forwards for an internal call from another app (here: the payments app) to one of Inventory's operations. */
const fromApp = (scope: string) => signToken(coreKeys.privateKey, { iss: 'core', aud: 'inventory', sub: 'app:payments', tid: T, scopes: [scope], mode: 'full' });
before(async () => {
  if (!hasDatabase) return;
  const db = await scratchDatabase('inv'); cleanup.push(db.drop); storeUrl = db.url;
  fakeCore = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://x'); const body = await read(req);
    const send = (status: number, data: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (u.pathname === '/internal/datastores/inventory') return send(200, { id: 'store-1', engine: 'postgres', connection: storeUrl, scope: 'hosted' });
    if (u.pathname === '/internal/core/workspace') return send(200, workspace);
    if (u.pathname === '/internal/events') { published.push(...JSON.parse(body).events); return send(200, { accepted: 1 }); }
    if (u.pathname === '/internal/core/pricing/quote') { const b = JSON.parse(body); if (!customers.has(b.customerId)) return send(404, { error: { code: 'not_found', message: 'Customer not found' } }); return send(200, { lines: b.lines.map((l: { productId: string; qty: number }) => quote(l.productId, l.qty)) }); }
    const m = /^\/internal\/core\/customers\/(.+)$/.exec(u.pathname);
    if (m) return customers.has(m[1]!) ? send(200, customers.get(m[1]!)) : send(404, { error: { code: 'not_found', message: 'Customer not found' } });
    const q = (u.searchParams.get('q') ?? '').toLowerCase(); const matches = (s: unknown) => !q || String(s).toLowerCase().includes(q);
    if (u.pathname === '/internal/core/customers') { const a = u.searchParams.get('assignedTo'); return send(200, { data: [...customers.values()].filter((c) => (!a || c.assigned_user_id === a) && matches(c.business_name)) }); }
    if (u.pathname === '/internal/core/products') { const ids = u.searchParams.get('ids')?.split(','); return send(200, { data: [...products.values()].filter((p) => (!ids || ids.includes(p.id as string)) && matches(p.name)) }); }
    const pm = /^\/internal\/core\/products\/(.+)$/.exec(u.pathname);
    if (pm) return products.has(pm[1]!) ? send(200, products.get(pm[1]!)) : send(404, { error: { code: 'not_found', message: 'Product not found' } });
    send(404, { error: { code: 'not_found', message: u.pathname } });
  });
  await new Promise<void>((ok) => fakeCore.listen(0, '127.0.0.1', ok));
  cleanup.push(() => new Promise<void>((ok) => fakeCore.close(() => ok())));
  core = new CoreClient({ coreUrl: `http://127.0.0.1:${(fakeCore.address() as AddressInfo).port}`, appSlug: 'inventory', privateKey: appKeys.privateKey });
  stores = buildStores({ resolve: (tid) => core.storeConfig(tid) });
  app = await buildInventoryApp({ corePublicKey: coreKeys.publicKey, stores, core });
  cleanup.push(() => stores.close(), () => app.close());
});

const SALES_PERMS = ['customer.read', 'product.read', 'order.read', 'order.create', 'order.update', 'inventory.read', 'invoice.read'];
const as = (who: 'boss' | 'sales') => ({ [INTERNAL_HEADER]: userToken(coreKeys.privateKey, { app: 'inventory', tenantId: T, userId: who === 'boss' ? BOSS : SALES, perms: who === 'boss' ? ['*'] : SALES_PERMS }) });
const call = (method: 'GET' | 'POST' | 'PUT', url: string, who: 'boss' | 'sales', payload?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, payload: payload as object, headers: { ...as(who), ...extra } });
const order = (customerId: string, lines: { productId: string; qty: number }[], who: 'boss' | 'sales' = 'boss', key = uuidv7()) =>
  call('POST', '/orders', who, { customerId, lines }, { 'idempotency-key': key });

test('ORDERS: priced by core, numbered, idempotent; the same key with another body is refused', { skip: !hasDatabase }, async () => {
  const c = cust({ business_name: 'Sharma Traders' }); const p = prod({ base_price: '100.00' });
  const key = uuidv7();
  const r = await order(c.id as string, [{ productId: p.id as string, qty: 3 }], 'boss', key);
  assert.equal(r.statusCode, 201, r.body);
  const o = r.json();
  assert.deepEqual([o.order_no, o.status, o.total, o.customer_name, o.lines[0].unit_price, o.lines[0].tax_amt, o.lines[0].track_stock], ['ORD-00001', 'confirmed', '354.00', 'Sharma Traders', '100.00', '54.00', true]);
  const again = await order(c.id as string, [{ productId: p.id as string, qty: 3 }], 'boss', key);
  assert.deepEqual([again.statusCode, again.headers['idempotent-replay'], again.json().id], [200, 'true', o.id]);
  const other = await order(c.id as string, [{ productId: p.id as string, qty: 4 }], 'boss', key);
  assert.deepEqual([other.statusCode, other.json().error.code], [422, 'idempotency_key_reused']);
  assert.equal((await call('POST', '/orders', 'boss', { customerId: c.id, lines: [{ productId: p.id, qty: 1 }] })).json().error.code, 'idempotency_key_required');
  const off = prod({ is_active: false });
  assert.match((await order(c.id as string, [{ productId: off.id as string, qty: 1 }])).json().error.message, /not active/);
  assert.equal((await order(uuidv7(), [{ productId: p.id as string, qty: 1 }])).statusCode, 404);
});

test('STOCK: off by default; when on, orders reserve, cancel releases, dispatch consumes; no overselling', { skip: !hasDatabase }, async () => {
  const c = cust({}); const p = prod({});
  assert.equal((await order(c.id as string, [{ productId: p.id as string, qty: 50 }])).statusCode, 201);   // stock tracking off: no stock needed
  assert.deepEqual((await call('PUT', '/settings', 'sales', { stockTracking: true })).statusCode, 403);
  assert.deepEqual((await call('PUT', '/settings', 'boss', { stockTracking: true })).json(), { stockTracking: true });
  assert.equal((await call('POST', '/stock/adjust', 'boss', { productId: p.id, qty: 10, type: 'opening', reason: 'opening stock' })).json().onHand, '10.000');
  assert.equal((await order(c.id as string, [{ productId: p.id as string, qty: 50 }])).json().error.code, 'insufficient_stock');
  const o = (await order(c.id as string, [{ productId: p.id as string, qty: 4 }])).json();
  assert.deepEqual((await call('GET', `/stock/${p.id}`, 'sales')).json(), { productId: p.id, onHand: '10.000', reserved: '4.000', available: '6.000' });
  assert.equal((await call('POST', '/stock/adjust', 'boss', { productId: p.id, qty: -8, reason: 'damaged goods' })).json().error.code, 'would_break_reservations');
  const o2 = (await order(c.id as string, [{ productId: p.id as string, qty: 2 }])).json();
  assert.equal((await call('POST', `/orders/${o2.id}/cancel`, 'boss', { reason: 'customer changed mind' })).json().status, 'cancelled');
  assert.equal((await call('GET', `/stock/${p.id}`, 'boss')).json().reserved, '4.000');
  for (const to of ['processing', 'dispatched']) assert.equal((await call('POST', `/orders/${o.id}/status`, 'boss', { to })).json().status, to);
  assert.deepEqual((await call('GET', `/stock/${p.id}`, 'boss')).json(), { productId: p.id, onHand: '6.000', reserved: '0.000', available: '6.000' });
  assert.equal((await call('POST', `/orders/${o.id}/cancel`, 'boss', { reason: 'too late now' })).json().error.code, 'invalid_transition');
  assert.ok((await call('GET', `/stock/${p.id}/movements`, 'boss')).json().data.some((m: { movement_type: string }) => m.movement_type === 'sale'));
  await call('PUT', '/settings', 'boss', { stockTracking: false });
});

test('CREDIT AND APPROVAL: block refuses, approval waits for someone else, flag records it', { skip: !hasDatabase }, async () => {
  const p = prod({ base_price: '1000.00' });
  const blocked = cust({ credit_limit: '500.00', credit_policy: 'block' });
  assert.equal((await order(blocked.id as string, [{ productId: p.id as string, qty: 1 }])).json().error.code, 'credit_limit_exceeded');
  const careful = cust({ credit_limit: '500.00', credit_policy: 'approval', assigned_user_id: SALES });
  const pending = (await order(careful.id as string, [{ productId: p.id as string, qty: 1 }], 'sales')).json();
  assert.deepEqual([pending.status, pending.credit_check.approvalReason], ['pending_approval', 'credit limit exceeded']);
  assert.equal((await call('POST', `/orders/${pending.id}/approve`, 'sales', {})).statusCode, 403);          // no order.approve
  assert.equal((await call('POST', `/orders/${pending.id}/approve`, 'boss', {})).json().status, 'confirmed');
  const loose = cust({ credit_limit: '500.00' });                                                              // workspace default: flag
  const flagged = (await order(loose.id as string, [{ productId: p.id as string, qty: 1 }])).json();
  assert.deepEqual([flagged.status, flagged.credit_check.flagged], ['confirmed', true]);
});

test('RECORD-LEVEL ACCESS: without customer.all a salesperson works only with customers assigned to them', { skip: !hasDatabase }, async () => {
  const p = prod({}); const mine = cust({ assigned_user_id: SALES }); const theirs = cust({ assigned_user_id: 'someone-else' });
  assert.equal((await order(theirs.id as string, [{ productId: p.id as string, qty: 1 }], 'sales')).statusCode, 404);
  const o = (await order(mine.id as string, [{ productId: p.id as string, qty: 1 }], 'sales')).json();
  const other = (await order(theirs.id as string, [{ productId: p.id as string, qty: 1 }], 'boss')).json();
  assert.equal((await call('GET', `/orders/${other.id}`, 'sales')).statusCode, 404);
  const list = (await call('GET', '/orders?limit=100', 'sales')).json().data.map((r: { id: string }) => r.id);
  assert.ok(list.includes(o.id) && !list.includes(other.id));
  assert.equal((await call('POST', `/orders/${o.id}/invoice`, 'sales', {})).statusCode, 403);                 // no invoice.write
});

test('INVOICES AND PAYMENTS: GST split from the snapshot, ledger, partial and full payment, advance, gateway dedupe, void', { skip: !hasDatabase }, async () => {
  const p = prod({ base_price: '100.00' });
  const local = cust({ gstin: '27AAAAA0000A1Z5', payment_terms_days: 30 }); const far = cust({ gstin: '29AAAAA0000A1Z5' });
  const o = (await order(local.id as string, [{ productId: p.id as string, qty: 10 }])).json();    // 1000 + 180 GST = 1180
  const inv = (await call('POST', `/orders/${o.id}/invoice`, 'boss', {})).json();
  assert.deepEqual([inv.invoice_no, inv.total, inv.cgst, inv.sgst, inv.igst, inv.status, inv.seller_snapshot.gstin], ['INV-00001', '1180.00', '90.00', '90.00', '0.00', 'issued', '27ABCDE1234F1Z5']);
  assert.equal((await call('POST', `/orders/${o.id}/invoice`, 'boss', {})).json().error.code, 'already_invoiced');
  const inv2 = (await call('POST', `/orders/${(await order(far.id as string, [{ productId: p.id as string, qty: 1 }])).json().id}/invoice`, 'boss', {})).json();
  assert.deepEqual([inv2.cgst, inv2.igst], ['0.00', '18.00']);

  const pay = (amount: string) => call('POST', '/payments', 'boss', { customerId: local.id, amount });
  assert.deepEqual((await pay('500')).json().allocations.map((a: { amount: string }) => a.amount), ['500.00']);
  assert.equal((await call('GET', `/invoices/${inv.id}`, 'boss')).json().status, 'partially_paid');
  const rest = (await pay('700')).json();
  assert.deepEqual([rest.allocations[0].amount, rest.unallocated], ['680.00', '20.00']);                        // 20 stays as an advance
  const paid = (await call('GET', `/invoices/${inv.id}`, 'boss')).json();
  assert.deepEqual([paid.status, paid.amount_paid, paid.payments.length], ['paid', '1180.00', 2]);
  assert.equal((await call('GET', `/orders/${o.id}`, 'boss')).json().payment_status, 'paid');
  assert.equal((await call('GET', `/customers/${local.id}/outstanding`, 'boss')).json().outstanding, '-20.00');
  const led = (await call('GET', `/customers/${local.id}/ledger`, 'boss')).json();
  assert.deepEqual(led.entries.map((e: { entry_type: string }) => e.entry_type), ['invoice', 'payment', 'payment']);

  // a gateway payment (internal op) is recorded once, however often it is delivered
  const gw = () => app.inject({ method: 'POST', url: '/_api/record_payment', headers: { [INTERNAL_HEADER]: fromApp('inventory:record_payment') },
    payload: { customerId: far.id, invoiceId: inv2.id, amount: '118.00', provider: 'conn-1', providerRef: 'pay_123' } });
  assert.equal((await gw()).json().duplicate, false);
  assert.equal((await gw()).json().duplicate, true);
  assert.equal((await call('GET', `/invoices/${inv2.id}`, 'boss')).json().status, 'paid');

  assert.equal((await call('POST', `/invoices/${inv.id}/void`, 'boss', { reason: 'wrong customer' })).json().error.code, 'has_payments');
  const fresh = (await call('POST', `/orders/${(await order(local.id as string, [{ productId: p.id as string, qty: 1 }])).json().id}/invoice`, 'boss', {})).json();
  assert.equal((await call('POST', `/invoices/${fresh.id}/void`, 'boss', { reason: 'issued by mistake' })).json().status, 'void');
  const pdf = await call('GET', `/invoices/${inv.id}/pdf`, 'boss');
  assert.deepEqual([pdf.statusCode, pdf.headers['content-type'], pdf.body.slice(0, 5)], [200, 'application/pdf', '%PDF-']);

  workspace.gstin = null; workspace.stateCode = null;
  const noState = await call('POST', `/orders/${(await order(local.id as string, [{ productId: p.id as string, qty: 1 }])).json().id}/invoice`, 'boss', {});
  assert.equal(noState.json().error.code, 'seller_state_missing');
  workspace.gstin = '27ABCDE1234F1Z5'; workspace.stateCode = '27';
});

test('CHANNELS AND EVENTS: a WhatsApp order is placed once per message; events go out through the outbox', { skip: !hasDatabase }, async () => {
  const c = cust({}); const p = prod({});
  const wa = () => app.inject({ method: 'POST', url: '/_api/create_order', headers: { [INTERNAL_HEADER]: fromApp('inventory:create_order') },
    payload: { customerId: c.id, lines: [{ productId: p.id, qty: 2 }], source: 'whatsapp', externalRef: 'wamid.ABC' } });
  const first = (await wa()).json(); const second = (await wa()).json();
  assert.deepEqual([first.replayed, second.replayed, second.order.id], [false, true, first.order.id]);
  assert.equal(first.order.source, 'whatsapp');
  const owed = await app.inject({ method: 'POST', url: '/_api/outstanding', headers: { [INTERNAL_HEADER]: fromApp('inventory:read') }, payload: { customerId: c.id } });
  assert.equal(owed.json().outstanding, '0.00');

  // product.created from core creates the stock row
  const np = prod({});
  const ev = await app.inject({ method: 'POST', url: '/_events', headers: { [INTERNAL_HEADER]: coreToken(coreKeys.privateKey, { app: 'inventory', tenantId: T }) },
    payload: { eventId: uuidv7(), tenantId: T, type: 'product.created', source: 'core', payload: { entityId: np.id, sku: np.sku } } });   // as core's bridge sends it
  assert.equal(ev.json().status, 'processed');
  assert.equal((await call('GET', `/stock/${np.id}`, 'boss')).json().onHand, '0.000');

  const poller = new OutboxPoller({ stores, send: (e) => core.publishEvents(e), tenants: async () => [T] });
  await poller.runOnce();
  const types = new Set(published.map((e) => e.type));
  for (const t of ['order.created', 'order.status_changed', 'invoice.created', 'payment.received']) assert.ok(types.has(t), `${t} published`);
});

test('OPERATIONS FOR CORE AND APPS: summary, overdue invoices, one invoice, counts, status change, order lookup; never for a person directly', { skip: !hasDatabase }, async () => {
  const fromCore = (scope: string, uid?: string) => signToken(coreKeys.privateKey, { iss: 'core', aud: 'inventory', sub: 'core', tid: T, uid, scopes: [scope], mode: 'full' });
  const op = (name: string, scope: string, payload: unknown, uid?: string) => app.inject({ method: 'POST', url: `/_api/${name}`, headers: { [INTERNAL_HEADER]: fromCore(scope, uid) }, payload: payload as object });
  const c = cust({ payment_terms_days: 0, opening_balance: '100.00' }); const p = prod({ name: 'Paint 1L', base_price: '200.00' });
  const o = (await order(c.id as string, [{ productId: p.id as string, qty: 5 }])).json();                          // 1000 + 180 = 1180
  const inv = (await call('POST', `/orders/${o.id}/invoice`, 'boss', {})).json();
  const s = (await op('customer_summary', 'inventory:read', { customerId: c.id })).json();
  assert.deepEqual([s.outstanding, s.overdue, s.recentOrders.length, s.topProducts90d[0].product, s.topProducts90d[0].qty], ['1280.00', '0.00', 1, 'Paint 1L', '5.000']);
  const one = (await op('get_invoice', 'inventory:read', { invoiceId: inv.id })).json();
  assert.deepEqual([one.invoiceNo, one.due, one.customerId], [inv.invoice_no, '1180.00', c.id]);
  const unpaid = (await op('list_invoices', 'inventory:read', { customerId: c.id, status: 'unpaid' })).json().data;
  assert.deepEqual(unpaid.map((x: { id: string; due: string }) => [x.id, x.due]), [[inv.id, '1180.00']]);
  assert.deepEqual((await op('list_invoices', 'inventory:read', { customerId: c.id, status: 'overdue' })).json().data, []);   // due today, not yet overdue
  const found = (await op('recent_orders', 'inventory:read', { orderNo: o.order_no.toLowerCase() })).json().data;
  assert.deepEqual(found.map((x: { id: string }) => x.id), [o.id]);
  const counts = (await op('counts', 'inventory:read', {})).json();
  assert.ok(counts.orders >= 1 && counts.invoices >= 1);
  const moved = (await op('change_order_status', 'inventory:update_order', { orderId: o.id, to: 'processing' }, BOSS)).json();
  assert.equal(moved.status, 'processing');
  // the scope must match the operation, and a person cannot call operations at all
  assert.equal((await op('change_order_status', 'inventory:read', { orderId: o.id, to: 'dispatched' })).json().error.code, 'forbidden_scope');
  const person = await app.inject({ method: 'POST', url: '/_api/counts', headers: as('boss'), payload: {} });
  assert.equal(person.statusCode, 403);
});

test('SCREENS: lookups through the app (record-level access), order key in the body, invoice list with names and balance', { skip: !hasDatabase }, async () => {
  const tag = uuidv7().slice(-6);
  const mine = cust({ business_name: `Lookup Mine ${tag}`, assigned_user_id: SALES }); const theirs = cust({ business_name: `Lookup Theirs ${tag}`, assigned_user_id: 'x' });
  const p = prod({ name: `Lookup Paint ${tag}`, base_price: '50.00' });
  const names = async (who: 'boss' | 'sales') => (await call('GET', `/lookup/customers?q=${tag}`, who)).json().data.map((c: { business_name: string }) => c.business_name).sort();
  assert.deepEqual(await names('boss'), [mine.business_name, theirs.business_name].sort());
  assert.deepEqual(await names('sales'), [mine.business_name]);

  await call('POST', '/stock/adjust', 'boss', { productId: p.id, qty: 7, type: 'opening', reason: 'opening count' });
  const lp = (await call('GET', `/lookup/products?q=${tag}`, 'sales')).json();
  assert.deepEqual(lp.data.map((x: { name: string; onHand: string; available: string }) => [x.name, x.onHand, x.available]), [[p.name, '7.000', '7.000']]);
  assert.equal(typeof lp.stockTracking, 'boolean');

  // the screen sends its idempotency key in the body (the shell's bridge sends no headers): a retry gives the same order
  const key = uuidv7();
  const a = await call('POST', '/orders', 'boss', { customerId: mine.id, lines: [{ productId: p.id, qty: 2 }], idempotencyKey: key });
  const b = await call('POST', '/orders', 'boss', { customerId: mine.id, lines: [{ productId: p.id, qty: 2 }], idempotencyKey: key });
  assert.deepEqual([a.statusCode, b.statusCode, b.json().id], [201, 200, a.json().id]);
  assert.equal((await call('POST', '/orders', 'boss', { customerId: mine.id, lines: [{ productId: p.id, qty: 2 }] })).statusCode, 400);

  const inv = (await call('POST', `/orders/${a.json().id}/invoice`, 'boss', {})).json();
  await call('POST', '/payments', 'boss', { customerId: mine.id, invoiceId: inv.id, amount: '18.00', method: 'cash' });
  const row = (await call('GET', '/invoices?limit=100', 'boss')).json().data.find((r: { id: string }) => r.id === inv.id);
  assert.deepEqual([row.customer_name, row.total, row.balance, row.buyer_snapshot], [mine.business_name, '118.00', '100.00', undefined]);   // 50 x 2 + 18% GST
});

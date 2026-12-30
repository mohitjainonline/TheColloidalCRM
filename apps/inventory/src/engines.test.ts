// The Inventory app on every engine (R8): the same business flow on Postgres, MySQL and a Google Sheet (in-memory
// Google). Stock (reserve, no oversell, adjust, release, dispatch), orders (numbers, idempotency, external ref, credit
// approval), GST invoices (dates, one live invoice per order, void), payments (allocation, ledger, gateway dedupe),
// reports. Core is a stand-in; core's own integration tests cover the real one on hosted Postgres.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HttpError, generateKeyPair, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines, userToken } from '@crm/app-sdk/testing';
import { buildInventoryApp, buildStores } from './app.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);
const CUST = randomUUID(), RICE = randomUUID(), DAL = randomUUID();

for (const eng of engines) {
  test(`inventory on ${eng.name}: stock, orders, GST invoice, payments, ledger, reports`, { skip: eng.skip }, async () => {
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const products = [{ id: RICE, sku: 'RICE-1', name: 'Basmati Rice', uom: 'bag', hsn_sac: '1006', track_stock: true, is_active: true },
      { id: DAL, sku: 'DAL-1', name: 'Toor Dal', uom: 'bag', hsn_sac: '0713', track_stock: true, is_active: true }];
    const price = { [RICE]: '1000.00', [DAL]: '500.00' } as Record<string, string>;
    const core = {
      customers: { get: async (_t: string, id: string) => { if (id !== CUST) throw new HttpError(404, 'not_found', 'no'); return { id: CUST, code: 'CUS-1', business_name: 'Sharma Stores', gstin: '09AAACS1234A1Z1', assigned_user_id: 'user-1', credit_limit: '20000.00', credit_policy: 'approval', opening_balance: '0.00', payment_terms_days: 15, whatsapp_number: null, email: null }; } },
      workspace: { get: async () => ({ legalName: 'Check Traders', gstin: '07ABCDE1234F1Z5', stateCode: '07', address: null, timezone: 'Asia/Kolkata', currency: 'INR',
        settings: { creditPolicy: 'flag', orderApprovalThreshold: null, allowBackorder: false } }) },
      products: { list: async (_t: string, o: { ids?: string[] }) => products.filter((p) => !o.ids || o.ids.includes(p.id)),
        get: async (_t: string, id: string) => { const p = products.find((x) => x.id === id); if (!p) throw new HttpError(404, 'not_found', 'no'); return p; } },
      pricing: { quote: async (_t: string, _c: string, lines: { productId: string; qty: number }[]) => lines.map((l) => {
        const p = products.find((x) => x.id === l.productId)!; const unit = Number(price[l.productId]); const taxable = unit * l.qty; const tax = taxable * 0.05;
        return { ok: true, productId: l.productId, qty: l.qty, sku: p.sku, name: p.name, listPrice: unit.toFixed(2), unitPrice: unit.toFixed(2), discountAmt: '0.00',
          taxableValue: taxable.toFixed(2), taxRate: '5.000', taxAmt: tax.toFixed(2), lineTotal: (taxable + tax).toFixed(2), priceIncludesTax: false, priceSource: 'base', priceRuleId: null };
      }) }
    } as unknown as CoreClient;
    const app = await buildInventoryApp({ corePublicKey: keys.publicKey, stores, core });
    cleanup.push(() => app.close());
    const T = 'T1';
    const as = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object, headers: Record<string, string> = {}) =>
      app.inject({ method, url, payload, headers: { 'x-crm-internal': userToken(keys.privateKey, { app: 'inventory', tenantId: T, userId: 'user-1' }), ...headers } });
    const op = (name: string, body: object) => app.inject({ method: 'POST', url: `/_api/${name}`, payload: body,
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'inventory', sub: 'app:payments', tid: T, mode: 'full', scopes: [`inventory:${name}`] }) } });
    const order = (lines: object[], key = randomUUID()) => as('POST', '/orders', { customerId: CUST, lines }, { 'idempotency-key': key });

    // stock: on, opening stock, can't adjust below reservations later
    assert.equal((await as('PUT', '/settings', { stockTracking: true })).statusCode, 200);
    assert.deepEqual((await as('POST', '/stock/adjust', { productId: RICE, qty: 10, type: 'opening', reason: 'opening' })).json(), { productId: RICE, onHand: '10.000', reserved: '0.000', available: '10.000' });
    await as('POST', '/stock/adjust', { productId: DAL, qty: 4, type: 'opening', reason: 'opening' });

    // an order: numbers start at ORD-00001, stock is reserved, the same key replays the same order
    const key = randomUUID();
    const o1 = await order([{ productId: RICE, qty: 2 }, { productId: DAL, qty: 1 }], key);
    assert.equal(o1.statusCode, 201, o1.body);
    assert.deepEqual([o1.json().order_no, o1.json().status, o1.json().total, o1.json().lines.length], ['ORD-00001', 'confirmed', '2625.00', 2]);
    const again = await order([{ productId: RICE, qty: 2 }, { productId: DAL, qty: 1 }], key);
    assert.equal(again.json().id, o1.json().id);
    assert.equal((await as('GET', `/stock/${RICE}`)).json().reserved, '2.000');
    // no oversell
    const big = await order([{ productId: DAL, qty: 5 }]);
    assert.deepEqual([big.statusCode, big.json().error.code], [409, 'insufficient_stock']);
    assert.equal((await as('GET', `/stock/${DAL}`)).json().reserved, '1.000');          // the refused order left nothing behind
    const adj = await as('POST', '/stock/adjust', { productId: RICE, qty: -9, type: 'adjustment', reason: 'damaged' });
    assert.deepEqual([adj.statusCode, adj.json().error.code], [409, 'would_break_reservations']);

    // GST invoice: interstate (09 vs 07) = IGST, dated today (a calendar day), due after the payment terms; one live invoice per order
    const inv = await as('POST', `/orders/${o1.json().id}/invoice`, {});
    assert.equal(inv.statusCode, 201, inv.body);
    const I = inv.json();
    assert.deepEqual([I.invoice_no, I.total, I.igst, I.cgst, I.amount_paid, I.status], ['INV-00001', '2625.00', '125.00', '0.00', '0.00', 'issued']);
    assert.match(I.issue_date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(new Date(`${I.due_date}T00:00:00Z`).getTime() - new Date(`${I.issue_date}T00:00:00Z`).getTime(), 15 * 86_400_000);
    assert.deepEqual([(await as('POST', `/orders/${o1.json().id}/invoice`, {})).statusCode], [409]);

    // payments: a partial cash payment, then the rest by the gateway (once, even if Razorpay repeats it)
    const p1 = await as('POST', '/payments', { customerId: CUST, invoiceId: I.id, amount: '1000.00', method: 'upi' });   // UPI: the most common way to pay in India
    assert.equal(p1.statusCode, 201, p1.body);
    assert.equal((await as('GET', `/invoices/${I.id}`)).json().status, 'partially_paid');
    const g = { customerId: CUST, invoiceId: I.id, amount: '1625.00', currency: 'INR', provider: 'conn:x', providerRef: 'pay_123' };
    assert.equal((await op('record_payment', g)).json().duplicate, false);
    assert.equal((await op('record_payment', g)).json().duplicate, true);
    const paid = (await as('GET', `/invoices/${I.id}`)).json();
    assert.deepEqual([paid.status, paid.amount_paid, paid.payments.length], ['paid', '2625.00', 2]);
    assert.equal((await as('GET', `/customers/${CUST}/outstanding`)).json().outstanding, '0.00');
    const led = (await as('GET', `/customers/${CUST}/ledger`)).json().entries as { entry_type: string; debit: string; credit: string; entry_date: string }[];
    assert.deepEqual(led.map((e) => [e.entry_type, e.debit, e.credit]), [['invoice', '2625.00', '0.00'], ['payment', '0.00', '1000.00'], ['payment', '0.00', '1625.00']]);
    assert.equal((await as('POST', `/invoices/${I.id}/void`, { reason: 'entered by mistake' })).statusCode, 409);   // has payments

    // dispatch turns the reservation into a stock-out; cancelling another order releases its reservation
    for (const to of ['processing', 'dispatched']) assert.equal((await as('POST', `/orders/${o1.json().id}/status`, { to })).statusCode, 200);
    assert.deepEqual((await as('GET', `/stock/${RICE}`)).json(), { productId: RICE, onHand: '8.000', reserved: '0.000', available: '8.000' });
    const o2 = (await order([{ productId: RICE, qty: 3 }])).json();
    assert.equal(o2.order_no, 'ORD-00002');
    assert.equal((await as('GET', `/stock/${RICE}`)).json().reserved, '3.000');
    assert.equal((await as('POST', `/orders/${o2.id}/cancel`, { reason: 'customer changed mind' })).statusCode, 200);
    assert.equal((await as('GET', `/stock/${RICE}`)).json().reserved, '0.000');

    // credit: above the limit (20,000) the order waits for approval
    await as('POST', '/stock/adjust', { productId: RICE, qty: 30, type: 'adjustment', reason: 'restock' });
    const o3 = (await order([{ productId: RICE, qty: 20 }])).json();
    assert.deepEqual([o3.status, o3.approval_status, o3.credit_check.exceeded], ['pending_approval', 'pending', true]);

    // void an unpaid invoice and invoice the order again; lists and reports
    const ok = await as('POST', `/orders/${o3.id}/approve`);                               // the owner may approve (others not their own orders)
    assert.deepEqual([ok.statusCode, ok.json().status, ok.json().approval_status], [200, 'confirmed', 'approved']);
    assert.deepEqual((await as('GET', '/orders?limit=10')).json().data.map((o: { order_no: string }) => o.order_no), ['ORD-00003', 'ORD-00002', 'ORD-00001']);
    const byNo = await app.inject({ method: 'POST', url: '/_api/recent_orders', payload: { orderNo: 'ord-00002' },
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'inventory', sub: 'app:ai', tid: T, mode: 'full', scopes: ['inventory:read'] }) } });
    assert.deepEqual(byNo.json().data.map((o: { order_no: string }) => o.order_no), ['ORD-00002']);
    const summary = (await app.inject({ method: 'POST', url: '/_api/customer_summary', payload: { customerId: CUST },
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'inventory', sub: 'app:ai', tid: T, mode: 'full', scopes: ['inventory:read'] }) } })).json();
    assert.equal(summary.outstanding, '0.00');
    assert.deepEqual(summary.topProducts90d, [{ product: 'Basmati Rice', qty: '22.000' }, { product: 'Toor Dal', qty: '1.000' }]);
    const counts = (await app.inject({ method: 'POST', url: '/_api/counts', payload: {},
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'inventory', sub: 'core', tid: T, mode: 'full', scopes: ['inventory:read'] }) } })).json();
    assert.deepEqual(counts, { orders: 3, invoices: 1 });
    const mv = (await as('GET', `/stock/${RICE}/movements`)).json().data as { movement_type: string; qty: string }[];
    assert.ok(mv.some((m) => m.movement_type === 'sale' && m.qty === '-2.000'));

    // N18 Field sales: an order taken at a shop visit (the salesman named, once per visit even when the phone retries)
    // and cash collected at the visit into the ledger (once per visit), recorded by the salesman
    const SALES = randomUUID();
    const fs = (name: string, body: object) => app.inject({ method: 'POST', url: `/_api/${name}`, payload: body,
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'inventory', sub: 'app:fieldsales', tid: T, uid: SALES, mode: 'full', scopes: [name === 'create_order' ? 'inventory:create_order' : 'inventory:record_payment'] }) } });
    const fo = { customerId: CUST, lines: [{ productId: RICE, qty: 1 }], source: 'fieldsales', externalRef: 'visit:abc' };
    const f1 = (await fs('create_order', fo)).json(), f2 = (await fs('create_order', fo)).json();
    assert.deepEqual([f1.order.source, f1.order.created_by, f2.replayed, f2.order.id], ['fieldsales', SALES, true, f1.order.id]);
    const cash = { customerId: CUST, amount: '50.00', method: 'cash', provider: 'fieldsales', providerRef: 'visit:abc' };
    assert.equal((await fs('record_payment', cash)).json().duplicate, false);
    assert.equal((await fs('record_payment', cash)).json().duplicate, true);
    assert.equal((await fs('record_payment', { ...cash, method: 'cheque', providerRef: 'visit:def' })).statusCode, 200);
    assert.equal((await fs('record_payment', { ...cash, method: 'card', providerRef: 'visit:x' })).statusCode, 400);
  });
}

import { createHash } from 'node:crypto';
import { HttpError, type CoreClient, type QuoteLine, type Records, type RecordsTx, type TenantStore } from '@crm/app-sdk';
import { type Actor, badRequest, can, id, nextNumber, notFound, now, pick, seesCustomer, stockTrackingOn } from './common.js';
import { formatScaled, parseScaled } from './money.js';
import { consumeOrderStock, releaseOrderStock, reserveStock } from './stock.js';

export interface CreateOrderInput {
  customerId: string;
  lines: { productId: string; qty: number | string }[];
  source: 'crm_sales' | 'crm_admin' | 'whatsapp' | 'api' | 'fieldsales';
  externalRef?: string;          // channel message id: one order per (source, externalRef)
  shippingCharge?: number;
  notes?: string;
}
type Quote = Extract<QuoteLine, { ok: true }>;

const LINE_COLS = ['id', 'line_no', 'product_id', 'sku_snapshot', 'name_snapshot', 'hsn_sac', 'qty', 'uom', 'list_price', 'unit_price', 'discount_amt', 'tax_rate',
  'tax_amt', 'line_total', 'price_source', 'price_rule_id', 'calc_details', 'track_stock', 'shipped_qty'] as const;

export async function loadOrder(rec: Records, orderId: string) {
  const o = await rec.get('orders', orderId) as Record<string, unknown> | undefined;
  if (!o) return undefined;
  o.lines = (await rec.find('order_lines', { order_id: orderId }, { orderBy: [['line_no', 'asc']] })).map((l) => pick(l, LINE_COLS));
  return o;
}

export async function listOrders(rec: Records, q: { customerId?: string; status?: string; orderNo?: string; limit: number; offset: number }) {
  // order numbers are stored in capitals (ORD-00001): a search in any case finds them
  const where = { ...(q.orderNo ? { order_no: q.orderNo.toUpperCase() } : {}), ...(q.customerId ? { customer_id: q.customerId } : {}), ...(q.status ? { status: q.status } : {}) };
  return (await rec.find('orders', where, { orderBy: [['created_at', 'desc'], ['id', 'desc']], limit: q.limit, offset: q.offset }))
    .map((o) => pick(o, ['id', 'order_no', 'customer_id', 'customer_name', 'source', 'status', 'approval_status', 'payment_status', 'fulfilment_status', 'total', 'created_at']));
}

/** Customer ledger balance: opening balance (core) + invoices - payments (this app). */
export async function outstanding(rec: Records, customerId: string, openingBalance: string): Promise<bigint> {
  const [debit, credit] = await Promise.all([rec.sum('ledger_entries', 'debit', { customer_id: customerId }), rec.sum('ledger_entries', 'credit', { customer_id: customerId })]);
  return parseScaled(openingBalance ?? '0', 2) + parseScaled(debit, 2) - parseScaled(credit, 2);
}

/**
 * Create an order. Everything that matters is decided on the server, as before in core:
 *  - prices and tax come from core's pricing engine (never from the client) and are frozen on the lines
 *  - stock is reserved in the same transaction (when stock tracking is on), the credit / approval policy is applied and recorded
 *  - an Idempotency-Key makes retries safe: same key + same body = same order; same key + other body = 422
 * Core is asked BEFORE the transaction opens, so no lock is held during an HTTP call.
 */
export async function createOrder(core: CoreClient, store: TenantStore, a: Actor, input: CreateOrderInput, idemKey: string): Promise<{ order: unknown; replayed: boolean }> {
  const canonical = JSON.stringify({ ...input, lines: [...input.lines].map((l) => ({ p: l.productId, q: String(l.qty) })).sort((x, y) => x.p.localeCompare(y.p)) });
  const hash = createHash('sha256').update(canonical).digest('hex');
  const ids = input.lines.map((l) => l.productId);
  if (!ids.length) throw badRequest('An order needs at least one line');
  if (new Set(ids).size !== ids.length) throw badRequest('Each product may appear only once per order');

  // ---- from core: customer (with record-level access), workspace rules, products, prices
  const cust = await core.customers.get(a.tenantId, input.customerId).catch((e) => { if ((e as HttpError).status === 404) throw notFound('Customer'); throw e; });
  if (!seesCustomer(a, cust.assigned_user_id)) throw notFound('Customer');
  const ws = await core.workspace.get(a.tenantId);
  const prods = new Map((await core.products.list(a.tenantId, { ids, limit: 100 })).map((p) => [p.id, p]));
  const missing = ids.filter((x) => !prods.has(x));
  if (missing.length) throw badRequest(missing.map((m) => `Unknown product ${m}`).join('; '));
  const priced = await core.pricing.quote(a.tenantId, input.customerId, input.lines.map((l) => ({ productId: l.productId, qty: Number(l.qty) })));
  const errors = priced.filter((q) => !q.ok).map((q) => `${q.productId}: ${(q as { message: string }).message}`);
  if (errors.length) throw badRequest(errors.join('; '));
  const quotes = priced as Quote[];

  const sum = (f: (q: Quote) => string) => quotes.reduce((t, q) => t + parseScaled(f(q), 2), 0n);
  const taxable = sum((q) => q.taxableValue), tax = sum((q) => q.taxAmt), linesTotal = sum((q) => q.lineTotal), disc = sum((q) => q.discountAmt);
  const shipping = parseScaled(input.shippingCharge ?? 0, 2);
  const total = linesTotal + shipping;

  let ran = false;   // false after once(): the stored result of an earlier request with this key
  const result = await store.onceRecords(`order.create:${idemKey}`, async (t: RecordsTx) => {
    ran = true;
    const db = t.rec;
    // ---- credit check + approval policy (the rule applied is recorded on the order)
    const policy = (cust.credit_policy ?? ws.settings.creditPolicy) as 'block' | 'approval' | 'flag';
    const limit = cust.credit_limit === null ? null : parseScaled(cust.credit_limit, 2);
    const owed = await outstanding(db, cust.id, cust.opening_balance);
    const exceeded = limit !== null && owed + total > limit;
    let needsApproval = false; let reason: string | null = null;
    if (exceeded && policy === 'block') throw new HttpError(422, 'credit_limit_exceeded', 'Order blocked: customer credit limit would be exceeded');
    if (exceeded && policy === 'approval') { needsApproval = true; reason = 'credit limit exceeded'; }
    const threshold = ws.settings.orderApprovalThreshold === null ? null : parseScaled(ws.settings.orderApprovalThreshold, 2);
    if (threshold !== null && total > threshold) { needsApproval = true; reason = reason ? `${reason}; order value above approval threshold` : 'order value above approval threshold'; }
    const creditCheck = { policy, limit: limit === null ? null : formatScaled(limit, 2), outstanding: formatScaled(owed, 2), orderTotal: formatScaled(total, 2), exceeded, flagged: exceeded && policy === 'flag', approvalReason: reason };

    if (input.externalRef && (await db.count('orders', { source: input.source, external_ref: input.externalRef })))
      throw new HttpError(409, 'duplicate_external_ref', 'An order for this message already exists');

    const status = needsApproval ? 'pending_approval' : 'confirmed';
    const orderId = id(); const orderNo = await nextNumber(db, 'order'); const at = now();
    await db.insert('orders', {
      id: orderId, order_no: orderNo, customer_id: cust.id, customer_name: cust.business_name, source: input.source, external_ref: input.externalRef ?? null,
      created_by: a.userId, salesperson_id: cust.assigned_user_id ?? a.userId, status, approval_status: needsApproval ? 'pending' : 'not_required',
      payment_status: 'unpaid', fulfilment_status: 'none', subtotal: formatScaled(taxable, 2), discount_total: formatScaled(disc, 2), tax_total: formatScaled(tax, 2),
      shipping_charge: formatScaled(shipping, 2), total: formatScaled(total, 2), payment_terms_days: cust.payment_terms_days ?? null, credit_check: creditCheck,
      notes: input.notes ?? null, cancel_reason: null, created_at: at, updated_at: at });
    let n = 1;
    for (const q of quotes) {
      const p = prods.get(q.productId)!;
      await db.insert('order_lines', {
        id: id(), order_id: orderId, line_no: n++, product_id: q.productId, sku_snapshot: q.sku, name_snapshot: q.name, hsn_sac: p.hsn_sac ?? null,
        qty: formatScaled(parseScaled(String(q.qty), 3), 3), uom: p.uom, list_price: String(q.listPrice), unit_price: String(q.unitPrice), discount_amt: String(q.discountAmt),
        tax_rate: String(q.taxRate), tax_amt: String(q.taxAmt), line_total: String(q.lineTotal), price_source: q.priceSource, price_rule_id: q.priceRuleId ?? null,
        calc_details: (q.calcDetails ?? null) as Record<string, unknown> | null, track_stock: !!p.track_stock, shipped_qty: '0.000' });
    }
    // ---- stock (sorted: the same lock order for every order, so concurrent orders cannot deadlock)
    if (await stockTrackingOn(db)) for (const q of [...quotes].sort((x, y) => x.productId.localeCompare(y.productId)))
      if (prods.get(q.productId)!.track_stock) await reserveStock(db, q.productId, String(q.qty), ws.settings.allowBackorder, { type: 'order', id: orderId }, q.sku);

    await history(db, a, orderId, null, status, reason);
    await t.publish('order.created', { orderId, orderNo, customerId: cust.id, total: formatScaled(total, 2), status, source: input.source });
    return { hash, order: await loadOrder(db, orderId) };
  });
  if (result.hash !== hash) throw new HttpError(422, 'idempotency_key_reused', 'This Idempotency-Key was already used with a different request');
  return { order: result.order, replayed: !ran };
}

async function history(rec: Records, a: Actor, orderId: string, from: string | null, to: string, reason: string | null) {
  await rec.insert('order_status_history', { id: id(), order_id: orderId, from_status: from, to_status: to, changed_by: a.userId, reason, created_at: now() });
}

// ------------------------------------------------------------------ lifecycle
const TRANSITIONS: Record<string, string[]> = {
  pending_approval: ['confirmed', 'cancelled'],
  confirmed: ['processing', 'cancelled'],
  processing: ['dispatched', 'cancelled'],
  dispatched: ['delivered'],
  delivered: ['completed']
};

/** Move an order on. The caller has checked the person may see this customer (assigned) where needed. */
export async function changeStatus(t: RecordsTx, a: Actor, orderId: string, to: string, opts: { reason?: string } = {}) {
  const db = t.rec;
  const o = await db.get('orders', orderId, { forUpdate: true }) as { id: string; status: string; created_by: string | null; approval_status: string; customer_id?: string; order_no?: string } | undefined;
  if (!o) throw notFound('Order');
  if (!TRANSITIONS[o.status]?.includes(to)) throw new HttpError(409, 'invalid_transition', `Cannot move order from ${o.status} to ${to}`);
  if (o.status === 'pending_approval' && to === 'confirmed') {
    if (o.created_by && o.created_by === a.userId && !a.perms.includes('*')) throw new HttpError(403, 'forbidden', 'You cannot approve your own order');
    await db.update('orders', { id: orderId }, { approval_status: 'approved' });
  }
  if (to === 'cancelled') {
    if (!opts.reason) throw badRequest('A cancellation reason is required');
    await releaseOrderStock(db, orderId);
    await db.update('orders', { id: orderId }, { cancel_reason: opts.reason, ...(o.approval_status === 'pending' ? { approval_status: 'rejected' } : {}) });
  }
  if (to === 'dispatched') {
    await consumeOrderStock(db, orderId);
    for (const l of await db.find('order_lines', { order_id: orderId })) await db.update('order_lines', { id: l.id as string }, { shipped_qty: l.qty as string });
    await db.update('orders', { id: orderId }, { fulfilment_status: 'full' });
  }
  await db.update('orders', { id: orderId }, { status: to, updated_at: now() });
  await history(db, a, orderId, o.status, to, opts.reason ?? null);
  await t.publish('order.status_changed', { orderId, from: o.status, to, customerId: o.customer_id ?? null, orderNo: o.order_no ?? null });   // customer + number: the Helpdesk asks for feedback after delivery (N10)
  return loadOrder(db, orderId);
}

export { can };

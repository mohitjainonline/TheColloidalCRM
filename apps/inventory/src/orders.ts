import { createHash } from 'node:crypto';
import { HttpError, type CoreClient, type Db, type QuoteLine, type TenantStore, type Tx } from '@crm/app-sdk';
import { type Actor, badRequest, can, id, nextNumber, notFound, now, seesCustomer, stockTrackingOn } from './common.js';
import { formatScaled, parseScaled } from './money.js';
import { consumeOrderStock, releaseOrderStock, reserveStock } from './stock.js';

export interface CreateOrderInput {
  customerId: string;
  lines: { productId: string; qty: number | string }[];
  source: 'crm_sales' | 'crm_admin' | 'whatsapp' | 'api';
  externalRef?: string;          // channel message id: one order per (source, externalRef)
  shippingCharge?: number;
  notes?: string;
}
type Quote = Extract<QuoteLine, { ok: true }>;

export async function loadOrder(db: Db, orderId: string) {
  const o = (await db.query<Record<string, unknown>>('SELECT * FROM inv_orders WHERE id = $1', [orderId]))[0];
  if (!o) return undefined;
  o.lines = await db.query(
    `SELECT id, line_no, product_id, sku_snapshot, name_snapshot, hsn_sac, qty, uom, list_price, unit_price, discount_amt, tax_rate,
            tax_amt, line_total, price_source, price_rule_id, calc_details, track_stock, shipped_qty
       FROM inv_order_lines WHERE order_id = $1 ORDER BY line_no`, [orderId]);
  return o;
}

export async function listOrders(db: Db, q: { customerId?: string; status?: string; orderNo?: string; limit: number; offset: number }) {
  const vals: unknown[] = []; const where: string[] = [];
  if (q.orderNo) { vals.push(q.orderNo.toUpperCase()); where.push(`upper(order_no) = $${vals.length}`); }
  if (q.customerId) { vals.push(q.customerId); where.push(`customer_id = $${vals.length}`); }
  if (q.status) { vals.push(q.status); where.push(`status = $${vals.length}`); }
  return db.query(`SELECT id, order_no, customer_id, customer_name, source, status, approval_status, payment_status, fulfilment_status, total, created_at
     FROM inv_orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ${q.limit} OFFSET ${q.offset}`, vals);
}

/** Customer ledger balance: opening balance (core) + invoices - payments (this app). */
export async function outstanding(db: Db, customerId: string, openingBalance: string): Promise<bigint> {
  const r = (await db.query<{ bal: string | null }>('SELECT SUM(debit - credit)::text AS bal FROM inv_ledger_entries WHERE customer_id = $1', [customerId]))[0];
  return parseScaled(openingBalance ?? '0', 2) + parseScaled(r?.bal ?? '0', 2);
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
  const result = await store.once(`order.create:${idemKey}`, async (t: Tx) => {
    ran = true;
    const db = t.db;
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

    if (input.externalRef && (await db.query('SELECT 1 AS x FROM inv_orders WHERE source = $1 AND external_ref = $2', [input.source, input.externalRef])).length)
      throw new HttpError(409, 'duplicate_external_ref', 'An order for this message already exists');

    const status = needsApproval ? 'pending_approval' : 'confirmed';
    const orderId = id(); const orderNo = await nextNumber(db, 'order'); const at = now();
    await db.execute(
      `INSERT INTO inv_orders (id, order_no, customer_id, customer_name, source, external_ref, created_by, salesperson_id, status, approval_status,
                               subtotal, discount_total, tax_total, shipping_charge, total, payment_terms_days, credit_check, notes, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$19)`,
      [orderId, orderNo, cust.id, cust.business_name, input.source, input.externalRef ?? null, a.userId, cust.assigned_user_id ?? a.userId, status,
       needsApproval ? 'pending' : 'not_required', formatScaled(taxable, 2), formatScaled(disc, 2), formatScaled(tax, 2), formatScaled(shipping, 2),
       formatScaled(total, 2), cust.payment_terms_days, JSON.stringify(creditCheck), input.notes ?? null, at]);
    let n = 1;
    for (const q of quotes) {
      const p = prods.get(q.productId)!;
      await db.execute(
        `INSERT INTO inv_order_lines (id, order_id, line_no, product_id, sku_snapshot, name_snapshot, hsn_sac, qty, uom, list_price, unit_price,
                                      discount_amt, tax_rate, tax_amt, line_total, price_source, price_rule_id, calc_details, track_stock)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
        [id(), orderId, n++, q.productId, q.sku, q.name, p.hsn_sac, q.qty, p.uom, q.listPrice, q.unitPrice, q.discountAmt, q.taxRate, q.taxAmt,
         q.lineTotal, q.priceSource, q.priceRuleId, JSON.stringify(q.calcDetails ?? null), p.track_stock]);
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

async function history(db: Db, a: Actor, orderId: string, from: string | null, to: string, reason: string | null) {
  await db.execute('INSERT INTO inv_order_status_history (id, order_id, from_status, to_status, changed_by, reason, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [id(), orderId, from, to, a.userId, reason, now()]);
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
export async function changeStatus(t: Tx, a: Actor, orderId: string, to: string, opts: { reason?: string } = {}) {
  const db = t.db;
  const o = (await db.query<{ id: string; status: string; created_by: string | null }>('SELECT id, status, created_by FROM inv_orders WHERE id = $1 FOR UPDATE', [orderId]))[0];
  if (!o) throw notFound('Order');
  if (!TRANSITIONS[o.status]?.includes(to)) throw new HttpError(409, 'invalid_transition', `Cannot move order from ${o.status} to ${to}`);
  if (o.status === 'pending_approval' && to === 'confirmed') {
    if (o.created_by && o.created_by === a.userId && !a.perms.includes('*')) throw new HttpError(403, 'forbidden', 'You cannot approve your own order');
    await db.execute(`UPDATE inv_orders SET approval_status = 'approved' WHERE id = $1`, [orderId]);
  }
  if (to === 'cancelled') {
    if (!opts.reason) throw badRequest('A cancellation reason is required');
    await releaseOrderStock(db, orderId);
    await db.execute(`UPDATE inv_orders SET cancel_reason = $2, approval_status = CASE WHEN approval_status = 'pending' THEN 'rejected' ELSE approval_status END WHERE id = $1`, [orderId, opts.reason]);
  }
  if (to === 'dispatched') {
    await consumeOrderStock(db, orderId);
    await db.execute('UPDATE inv_order_lines SET shipped_qty = qty WHERE order_id = $1', [orderId]);
    await db.execute(`UPDATE inv_orders SET fulfilment_status = 'full' WHERE id = $1`, [orderId]);
  }
  await db.execute('UPDATE inv_orders SET status = $2, updated_at = $3 WHERE id = $1', [orderId, to, now()]);
  await history(db, a, orderId, o.status, to, opts.reason ?? null);
  await t.publish('order.status_changed', { orderId, from: o.status, to });
  return loadOrder(db, orderId);
}

export { can };

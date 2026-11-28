import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AppError, badRequest, forbidden, hasPermission, notFound } from '@crm/shared';
import { quoteLine } from '../pricing/service.js';
import type { PriceQuote } from '../pricing/engine.js';
import { formatScaled, parseScaled } from '../pricing/money.js';
import { audit, nextNumber } from '../common/helpers.js';
import { consumeOrderStock, releaseOrderStock, reserveStock } from '../inventory/service.js';
import { pluginOn } from '../plugins/catalog.js';

export interface Actor { tenantId: string; userId: string | null; perms: string[] } // userId null = the customer/system acting through a channel
export interface CreateOrderInput {
  customerId: string;
  lines: { productId: string; qty: number | string }[];
  source: 'crm_sales' | 'crm_admin' | 'whatsapp';
  externalRef?: string;         // channel message id: DB-level dedupe (unique per tenant+source)
  shippingCharge?: number;
  notes?: string;
}

const customerScope = (a: Actor, alias: string, p: number) =>
  hasPermission(a.perms, 'customer.all') ? { sql: '', values: [] as unknown[] } : { sql: ` AND ${alias}.assigned_user_id=$${p}`, values: [a.userId] };

export async function loadOrder(c: PoolClient, orderId: string) {
  const o = (await c.query('SELECT * FROM orders WHERE id=$1', [orderId])).rows[0];
  if (!o) return undefined;
  o.lines = (await c.query(
    `SELECT id, line_no, product_id, sku_snapshot, name_snapshot, hsn_sac, qty, uom, list_price, unit_price, discount_amt, tax_rate,
            tax_amt, line_total, price_source, price_rule_id, calc_details, shipped_qty
       FROM order_lines WHERE order_id=$1 ORDER BY line_no`, [orderId])).rows;
  return o;
}

/**
 * Create an order. EVERYTHING that matters is decided here, on the server:
 *  - prices/tax come from quoteLine() (never from the client), and are frozen on the lines
 *  - stock is reserved atomically, credit/approval policy is applied and recorded
 *  - Idempotency-Key makes retries safe (same key + same body => same order, nothing duplicated)
 * Runs inside withTenant(): any thrown error rolls back the order, reservation and idempotency row together.
 */
export async function createOrder(c: PoolClient, a: Actor, input: CreateOrderInput, idemKey: string): Promise<{ order: any; replayed: boolean }> {
  // ---- idempotency
  const canonical = JSON.stringify({ ...input, lines: [...input.lines].map((l) => ({ p: l.productId, q: String(l.qty) })).sort((x, y) => x.p.localeCompare(y.p)) });
  const hash = createHash('sha256').update(canonical).digest('hex');
  const ins = await c.query(
    `INSERT INTO idempotency_keys (tenant_id, scope, key, request_hash) VALUES ($1,'order.create',$2,$3) ON CONFLICT DO NOTHING RETURNING key`,
    [a.tenantId, idemKey, hash]);
  if (!ins.rowCount) {
    const ex = (await c.query<{ request_hash: string; response: any }>(
      `SELECT request_hash, response FROM idempotency_keys WHERE tenant_id=$1 AND scope='order.create' AND key=$2`, [a.tenantId, idemKey])).rows[0]!;
    if (ex.request_hash !== hash) throw new AppError(422, 'idempotency_key_reused', 'This Idempotency-Key was already used with a different request');
    if (!ex.response) throw new AppError(409, 'request_in_progress', 'A request with this Idempotency-Key is still being processed');
    return { order: ex.response, replayed: true };
  }

  // ---- customer (record-level access applies)
  const sc = customerScope(a, 'cu', 2);
  const cust = (await c.query(
    `SELECT cu.id, cu.assigned_user_id, cu.credit_limit::text, cu.credit_policy, cu.payment_terms_days,
            cu.opening_balance + COALESCE((SELECT SUM(debit - credit) FROM ledger_entries l WHERE l.customer_id = cu.id), 0) AS outstanding
       FROM customers cu WHERE cu.id=$1 AND cu.deleted_at IS NULL${sc.sql}`, [input.customerId, ...sc.values])).rows[0];
  if (!cust) throw notFound('Customer not found');

  const settings = (await c.query<{ settings: Record<string, unknown> }>('SELECT settings FROM tenants WHERE id=$1', [a.tenantId])).rows[0]!.settings ?? {};

  // ---- price every line on the server
  const ids = input.lines.map((l) => l.productId);
  if (new Set(ids).size !== ids.length) throw badRequest('Each product may appear only once per order');
  const prods = new Map((await c.query<{ id: string; hsn_sac: string | null; uom: string; track_stock: boolean }>(
    'SELECT id, hsn_sac, uom, track_stock FROM products WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL', [ids])).rows.map((p) => [p.id, p]));

  const quotes: PriceQuote[] = [];
  const errors: string[] = [];
  for (const l of input.lines) {
    if (!prods.has(l.productId)) { errors.push(`Unknown product ${l.productId}`); continue; }
    const q = await quoteLine(c, input.customerId, l.productId, l.qty);
    if (!q.ok) errors.push(`${l.productId}: ${q.message}`); else quotes.push(q);
  }
  if (errors.length) throw badRequest(errors.join('; '));

  // ---- totals (exact)
  const sum = (f: (q: PriceQuote) => string, s: number) => quotes.reduce((t, q) => t + parseScaled(f(q), s), 0n);
  const taxable = sum((q) => q.taxableValue, 2), tax = sum((q) => q.taxAmt, 2), lines = sum((q) => q.lineTotal, 2), disc = sum((q) => q.discountAmt, 2);
  const shipping = parseScaled(input.shippingCharge ?? 0, 2);
  const total = lines + shipping;

  // ---- credit check + approval policy (rule applied is recorded on the order)
  const policy = (cust.credit_policy ?? (settings.creditPolicy as string) ?? 'flag') as 'block' | 'approval' | 'flag';
  const limit = cust.credit_limit === null ? null : parseScaled(cust.credit_limit, 2);
  const outstanding = parseScaled(cust.outstanding, 2);
  const exceeded = limit !== null && outstanding + total > limit;
  let needsApproval = false;
  let reason: string | null = null;
  if (exceeded && policy === 'block') throw new AppError(422, 'credit_limit_exceeded', 'Order blocked: customer credit limit would be exceeded');
  if (exceeded && policy === 'approval') { needsApproval = true; reason = 'credit limit exceeded'; }
  const threshold = settings.orderApprovalThreshold == null ? null : parseScaled(String(settings.orderApprovalThreshold), 2);
  if (threshold !== null && total > threshold) { needsApproval = true; reason = reason ? `${reason}; order value above approval threshold` : 'order value above approval threshold'; }
  const creditCheck = {
    policy, limit: limit === null ? null : formatScaled(limit, 2), outstanding: formatScaled(outstanding, 2), orderTotal: formatScaled(total, 2),
    exceeded, flagged: exceeded && policy === 'flag', approvalReason: reason
  };

  const status = needsApproval ? 'pending_approval' : 'confirmed';
  const orderNo = await nextNumber(c, a.tenantId, 'order');
  const o = (await c.query<{ id: string }>(
    `INSERT INTO orders (tenant_id, order_no, customer_id, source, created_by, salesperson_id, status, approval_status,
                         subtotal, discount_total, tax_total, shipping_charge, total, payment_terms_days, credit_check, notes, external_ref)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
    [a.tenantId, orderNo, input.customerId, input.source, a.userId, cust.assigned_user_id ?? a.userId, status, needsApproval ? 'pending' : 'not_required',
     formatScaled(taxable, 2), formatScaled(disc, 2), formatScaled(tax, 2), formatScaled(shipping, 2), formatScaled(total, 2),
     cust.payment_terms_days, JSON.stringify(creditCheck), input.notes ?? null, input.externalRef ?? null])).rows[0]!;

  let n = 1;
  for (const q of quotes) {
    const p = prods.get(q.productId)!;
    await c.query(
      `INSERT INTO order_lines (tenant_id, order_id, line_no, product_id, sku_snapshot, name_snapshot, hsn_sac, qty, uom, list_price, unit_price,
                                discount_amt, tax_rate, tax_amt, line_total, price_source, price_rule_id, calc_details)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [a.tenantId, o.id, n++, q.productId, q.sku, q.name, p.hsn_sac, q.qty, p.uom, q.listPrice, q.unitPrice, q.discountAmt, q.taxRate, q.taxAmt,
       q.lineTotal, q.priceSource, q.priceRuleId, JSON.stringify(q.calcDetails)]);
  }

  // ---- reserve stock (sorted => consistent lock order => no deadlocks between concurrent orders)
  const allowBackorder = settings.allowBackorder === true;
  const stockOn = await pluginOn(c, a.tenantId, 'inventory'); // without the Inventory app, orders never touch stock
  if (stockOn) for (const q of [...quotes].sort((x, y) => x.productId.localeCompare(y.productId))) {
    if (prods.get(q.productId)!.track_stock) await reserveStock(c, a.tenantId, q.productId, q.qty, allowBackorder, { type: 'order', id: o.id }, q.sku);
  }

  await history(c, a, o.id, null, status, reason);
  await audit(c, a.tenantId, a.userId, 'order.create', 'order', o.id, { orderNo, total: formatScaled(total, 2), status });
  await c.query(`INSERT INTO outbox_events (tenant_id, event_type, entity_id, payload) VALUES ($1,'order.created',$2,$3)`,
    [a.tenantId, o.id, JSON.stringify({ orderNo, customerId: input.customerId, total: formatScaled(total, 2), status, source: input.source })]);

  const order = await loadOrder(c, o.id);
  await c.query(`UPDATE idempotency_keys SET response=$4 WHERE tenant_id=$1 AND scope='order.create' AND key=$2 AND request_hash=$3`,
    [a.tenantId, idemKey, hash, JSON.stringify(order)]);
  return { order, replayed: false };
}

async function history(c: PoolClient, a: Actor, orderId: string, from: string | null, to: string, reason: string | null) {
  await c.query('INSERT INTO order_status_history (tenant_id, order_id, from_status, to_status, changed_by, reason) VALUES ($1,$2,$3,$4,$5,$6)',
    [a.tenantId, orderId, from, to, a.userId, reason]);
}

// ------------------------------------------------------------------ lifecycle
const TRANSITIONS: Record<string, string[]> = {
  pending_approval: ['confirmed', 'cancelled'],
  confirmed: ['processing', 'cancelled'],
  processing: ['dispatched', 'cancelled'],
  dispatched: ['delivered'],
  delivered: ['completed']
};

async function lockOrder(c: PoolClient, a: Actor, id: string) {
  const sc = customerScope(a, 'cu', 2);
  const o = (await c.query<{ id: string; status: string; created_by: string | null }>(
    `SELECT o.id, o.status, o.created_by FROM orders o JOIN customers cu ON cu.id=o.customer_id
      WHERE o.id=$1${sc.sql} FOR UPDATE OF o`, [id, ...sc.values])).rows[0];
  if (!o) throw notFound('Order not found');
  return o;
}

export async function changeStatus(c: PoolClient, a: Actor, id: string, to: string, opts: { reason?: string } = {}) {
  const o = await lockOrder(c, a, id);
  if (!TRANSITIONS[o.status]?.includes(to)) throw new AppError(409, 'invalid_transition', `Cannot move order from ${o.status} to ${to}`);

  if (o.status === 'pending_approval' && to === 'confirmed') {
    if (o.created_by === a.userId && !a.perms.includes('*')) throw forbidden('You cannot approve your own order');
    await c.query(`UPDATE orders SET approval_status='approved', version=version+1 WHERE id=$1`, [id]);
  }
  if (to === 'cancelled') {
    if (!opts.reason) throw badRequest('A cancellation reason is required');
    if (await pluginOn(c, a.tenantId, 'inventory')) await releaseOrderStock(c, a.tenantId, id);
    await c.query(`UPDATE orders SET cancel_reason=$2, approval_status=CASE WHEN approval_status='pending' THEN 'rejected' ELSE approval_status END WHERE id=$1`, [id, opts.reason]);
  }
  if (to === 'dispatched') {
    if (await pluginOn(c, a.tenantId, 'inventory')) await consumeOrderStock(c, a.tenantId, id);
    await c.query(`UPDATE order_lines SET shipped_qty=qty WHERE order_id=$1`, [id]);
    await c.query(`UPDATE orders SET fulfilment_status='full' WHERE id=$1`, [id]);
  }
  await c.query('UPDATE orders SET status=$2, updated_at=now() WHERE id=$1', [id, to]);
  await history(c, a, id, o.status, to, opts.reason ?? null);
  await audit(c, a.tenantId, a.userId, `order.${to}`, 'order', id, { from: o.status, reason: opts.reason });
  await c.query(`INSERT INTO outbox_events (tenant_id, event_type, entity_id, payload) VALUES ($1,'order.status_changed',$2,$3)`,
    [a.tenantId, id, JSON.stringify({ from: o.status, to })]);
  return loadOrder(c, id);
}

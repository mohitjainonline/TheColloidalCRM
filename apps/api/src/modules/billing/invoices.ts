import type { PoolClient } from 'pg';
import { AppError, badRequest, hasPermission, notFound } from '@crm/shared';
import { audit, nextNumber } from '../common/helpers.js';
import { formatScaled, parseScaled } from '../pricing/money.js';
import { splitTax, stateCodeFromGstin } from './gst.js';
import type { Actor } from '../orders/service.js';

const INVOICEABLE = ['confirmed', 'processing', 'dispatched', 'delivered', 'completed'];

export async function loadInvoice(c: PoolClient, id: string) {
  const inv = (await c.query('SELECT * FROM invoices WHERE id=$1', [id])).rows[0];
  if (!inv) return undefined;
  inv.lines = (await c.query(
    `SELECT line_no, description, hsn_sac, qty, unit_price, discount_amt, taxable_value, tax_rate, cgst, sgst, igst, line_total
       FROM invoice_lines WHERE invoice_id=$1 ORDER BY line_no`, [id])).rows;
  inv.payments = (await c.query(
    `SELECT pa.payment_id, pa.amount, p.method, p.provider_ref, p.paid_at FROM payment_allocations pa JOIN payments p ON p.id=pa.payment_id
      WHERE pa.invoice_id=$1 ORDER BY pa.created_at`, [id])).rows;
  return inv;
}

/** Issue a GST invoice from an order. Amounts are taken from the order-line snapshots (never recomputed from today's prices). */
export async function createInvoiceForOrder(c: PoolClient, a: Actor, orderId: string, opts: { placeOfSupply?: string } = {}) {
  const sc = hasPermission(a.perms, 'customer.all') ? '' : ' AND cu.assigned_user_id=$2';
  const o = (await c.query(
    `SELECT o.id, o.order_no, o.status, o.customer_id, o.shipping_charge::text, o.total::text, o.payment_terms_days
       FROM orders o JOIN customers cu ON cu.id=o.customer_id WHERE o.id=$1${sc} FOR UPDATE OF o`,
    hasPermission(a.perms, 'customer.all') ? [orderId] : [orderId, a.userId])).rows[0];
  if (!o) throw notFound('Order not found');
  if (!INVOICEABLE.includes(o.status)) throw new AppError(409, 'order_not_invoiceable', `An order in status '${o.status}' cannot be invoiced`);

  const live = await c.query(`SELECT invoice_no FROM invoices WHERE order_id=$1 AND type='invoice' AND status<>'void'`, [orderId]);
  if (live.rowCount) throw new AppError(409, 'already_invoiced', `Order already has invoice ${live.rows[0].invoice_no}`);

  const t = (await c.query(
    `SELECT legal_name, gstin, address, state, settings, (now() AT TIME ZONE timezone)::date::text AS today FROM tenants WHERE id=$1`, [a.tenantId])).rows[0];
  const sellerState = stateCodeFromGstin(t.gstin) ?? (typeof t.settings?.stateCode === 'string' ? t.settings.stateCode : null);
  if (!sellerState) throw new AppError(422, 'seller_state_missing', 'Set your GSTIN (or settings.stateCode) before issuing invoices');

  const cust = (await c.query('SELECT business_name, code, gstin, whatsapp_number, email FROM customers WHERE id=$1', [o.customer_id])).rows[0];
  const pos = opts.placeOfSupply ?? stateCodeFromGstin(cust.gstin) ?? sellerState;
  if (!/^\d{2}$/.test(pos)) throw badRequest('placeOfSupply must be a 2-digit GST state code');
  const intra = pos === sellerState;

  const lines = (await c.query(
    `SELECT id, line_no, name_snapshot, hsn_sac, qty::text, unit_price::text, discount_amt::text, tax_rate::text, tax_amt::text, line_total::text
       FROM order_lines WHERE order_id=$1 ORDER BY line_no`, [orderId])).rows;

  let taxable = 0n, cgst = 0n, sgst = 0n, igst = 0n, linesTotal = 0n;
  const prepared = lines.map((l) => {
    const lt = parseScaled(l.line_total, 2), tax = parseScaled(l.tax_amt, 2);
    const split = splitTax(tax, intra);
    taxable += lt - tax; cgst += split.cgst; sgst += split.sgst; igst += split.igst; linesTotal += lt;
    return { l, taxableValue: lt - tax, split };
  });
  const shipping = parseScaled(o.shipping_charge, 2);
  const total = linesTotal + shipping;
  if (total !== parseScaled(o.total, 2)) throw new AppError(500, 'total_mismatch', 'Order lines and total disagree');

  const invoiceNo = await nextNumber(c, a.tenantId, 'invoice');
  const inv = (await c.query<{ id: string }>(
    `INSERT INTO invoices (tenant_id, invoice_no, order_id, customer_id, type, status, issue_date, due_date, place_of_supply,
                           taxable_value, cgst, sgst, igst, shipping_charge, total, seller_snapshot, buyer_snapshot)
     VALUES ($1,$2,$3,$4,'invoice','issued',$5::date,$5::date + $6::int,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
    [a.tenantId, invoiceNo, orderId, o.customer_id, t.today, o.payment_terms_days ?? 0, pos,
     formatScaled(taxable, 2), formatScaled(cgst, 2), formatScaled(sgst, 2), formatScaled(igst, 2), formatScaled(shipping, 2), formatScaled(total, 2),
     JSON.stringify({ name: t.legal_name, gstin: t.gstin, state: sellerState, address: t.address }),
     JSON.stringify({ name: cust.business_name, code: cust.code, gstin: cust.gstin, state: pos, phone: cust.whatsapp_number, email: cust.email })])).rows[0]!;

  for (const p of prepared) {
    await c.query(
      `INSERT INTO invoice_lines (tenant_id, invoice_id, line_no, order_line_id, description, hsn_sac, qty, unit_price, discount_amt,
                                  taxable_value, tax_rate, cgst, sgst, igst, line_total)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [a.tenantId, inv.id, p.l.line_no, p.l.id, p.l.name_snapshot, p.l.hsn_sac, p.l.qty, p.l.unit_price, p.l.discount_amt,
       formatScaled(p.taxableValue, 2), p.l.tax_rate, formatScaled(p.split.cgst, 2), formatScaled(p.split.sgst, 2), formatScaled(p.split.igst, 2), p.l.line_total]);
  }

  // customer ledger: invoice is a debit (idempotent via unique (tenant, ref_type, ref_id, entry_type))
  await c.query(
    `INSERT INTO ledger_entries (tenant_id, customer_id, entry_type, debit, ref_type, ref_id, entry_date, narration)
     VALUES ($1,$2,'invoice',$3,'invoice',$4,$5::date,$6)`,
    [a.tenantId, o.customer_id, formatScaled(total, 2), inv.id, t.today, `Invoice ${invoiceNo}`]);
  await c.query(`UPDATE orders SET payment_status='pending' WHERE id=$1 AND payment_status='unpaid'`, [orderId]);
  await audit(c, a.tenantId, a.userId, 'invoice.create', 'invoice', inv.id, { invoiceNo, orderNo: o.order_no, total: formatScaled(total, 2), intraState: intra });
  await c.query(`INSERT INTO outbox_events (tenant_id, event_type, entity_id, payload) VALUES ($1,'invoice.created',$2,$3)`,
    [a.tenantId, inv.id, JSON.stringify({ invoiceNo, orderId, customerId: o.customer_id, total: formatScaled(total, 2) })]);
  return loadInvoice(c, inv.id);
}

/** Void an unpaid invoice: the ledger debit is reversed, the order becomes invoiceable again. */
export async function voidInvoice(c: PoolClient, a: Actor, id: string, reason: string) {
  const inv = (await c.query(
    'SELECT id, invoice_no, status, order_id, customer_id, total::text, amount_paid::text, (now() AT TIME ZONE (SELECT timezone FROM tenants WHERE id=$2))::date::text AS today FROM invoices WHERE id=$1 FOR UPDATE',
    [id, a.tenantId])).rows[0];
  if (!inv) throw notFound('Invoice not found');
  if (inv.status === 'void') throw new AppError(409, 'already_void', 'Invoice is already void');
  if (parseScaled(inv.amount_paid, 2) > 0n) throw new AppError(409, 'has_payments', 'Invoice has payments allocated; issue a credit note instead');
  await c.query(`UPDATE invoices SET status='void' WHERE id=$1`, [id]);
  await c.query(
    `INSERT INTO ledger_entries (tenant_id, customer_id, entry_type, credit, ref_type, ref_id, entry_date, narration)
     VALUES ($1,$2,'adjustment',$3,'invoice',$4,$5::date,$6)`,
    [a.tenantId, inv.customer_id, inv.total, id, inv.today, `Void ${inv.invoice_no}: ${reason}`]);
  if (inv.order_id) await c.query(`UPDATE orders SET payment_status='unpaid' WHERE id=$1 AND payment_status='pending'`, [inv.order_id]);
  await audit(c, a.tenantId, a.userId, 'invoice.void', 'invoice', id, { reason });
  return loadInvoice(c, id);
}

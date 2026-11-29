import { HttpError, type CoreClient, type Db, type Tx } from '@crm/app-sdk';
import { type Actor, addDays, badRequest, businessDay, id, nextNumber, notFound, now, seesCustomer } from './common.js';
import { splitTax, stateCodeFromGstin } from './gst.js';
import { formatScaled, parseScaled } from './money.js';

const INVOICEABLE = ['confirmed', 'processing', 'dispatched', 'delivered', 'completed'];

export async function loadInvoice(db: Db, invoiceId: string) {
  const inv = (await db.query<Record<string, unknown>>('SELECT * FROM inv_invoices WHERE id = $1', [invoiceId]))[0];
  if (!inv) return undefined;
  inv.lines = await db.query(
    `SELECT line_no, description, hsn_sac, qty, unit_price, discount_amt, taxable_value, tax_rate, cgst, sgst, igst, line_total
       FROM inv_invoice_lines WHERE invoice_id = $1 ORDER BY line_no`, [invoiceId]);
  inv.payments = await db.query(
    `SELECT pa.payment_id, pa.amount, p.method, p.provider_ref, p.paid_at FROM inv_payment_allocations pa JOIN inv_payments p ON p.id = pa.payment_id
      WHERE pa.invoice_id = $1 ORDER BY pa.created_at`, [invoiceId]);
  return inv;
}

export async function listInvoices(db: Db, q: { customerId?: string; status?: string; limit: number; offset: number }) {
  const vals: unknown[] = []; const where: string[] = [];
  if (q.customerId) { vals.push(q.customerId); where.push(`customer_id = $${vals.length}`); }
  if (q.status) { vals.push(q.status); where.push(`status = $${vals.length}`); }
  const rows = await db.query<Record<string, unknown> & { customer_id: string; buyer_snapshot: unknown; total: string; amount_paid: string }>(`SELECT id, invoice_no, order_id, customer_id, status, issue_date, due_date, total, amount_paid, buyer_snapshot FROM inv_invoices
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY issue_date DESC, invoice_no DESC LIMIT ${q.limit} OFFSET ${q.offset}`, vals);
  // the buyer's name as printed on the invoice, and what is still to be paid
  return rows.map(({ buyer_snapshot, ...r }) => {
    const b = (typeof buyer_snapshot === 'string' ? JSON.parse(buyer_snapshot) : buyer_snapshot) as { name?: string } | null;
    return { ...r, customer_name: b?.name ?? '', balance: formatScaled(parseScaled(String(r.total), 2) - parseScaled(String(r.amount_paid), 2), 2) };
  });
}

/** What an invoice needs from core, fetched before the transaction (no lock held during HTTP calls). */
export async function invoiceContext(core: CoreClient, tenantId: string, customerId: string) {
  const [ws, cust] = await Promise.all([core.workspace.get(tenantId), core.customers.get(tenantId, customerId)]);
  return { ws, cust };
}

/** Issue a GST invoice from an order. Amounts come from the order-line snapshots, never from today's prices. */
export async function createInvoiceForOrder(t: Tx, a: Actor, orderId: string, ctx: Awaited<ReturnType<typeof invoiceContext>>, opts: { placeOfSupply?: string } = {}) {
  const db = t.db;
  const o = (await db.query<{ id: string; order_no: string; status: string; customer_id: string; shipping_charge: string; total: string; payment_terms_days: number | null }>(
    'SELECT id, order_no, status, customer_id, shipping_charge::text, total::text, payment_terms_days FROM inv_orders WHERE id = $1 FOR UPDATE', [orderId]))[0];
  if (!o || o.customer_id !== ctx.cust.id || !seesCustomer(a, ctx.cust.assigned_user_id)) throw notFound('Order');
  if (!INVOICEABLE.includes(o.status)) throw new HttpError(409, 'order_not_invoiceable', `An order in status '${o.status}' cannot be invoiced`);
  const live = (await db.query<{ invoice_no: string }>(`SELECT invoice_no FROM inv_invoices WHERE order_id = $1 AND type = 'invoice' AND status <> 'void'`, [orderId]))[0];
  if (live) throw new HttpError(409, 'already_invoiced', `Order already has invoice ${live.invoice_no}`);

  const { ws, cust } = ctx;
  const sellerState = ws.stateCode;
  if (!sellerState) throw new HttpError(422, 'seller_state_missing', 'Set your GSTIN (or state code) in the business profile before issuing invoices');
  const pos = opts.placeOfSupply ?? stateCodeFromGstin(cust.gstin) ?? sellerState;
  if (!/^\d{2}$/.test(pos)) throw badRequest('placeOfSupply must be a 2-digit GST state code');
  const intra = pos === sellerState;
  const today = businessDay(ws.timezone);

  const lines = await db.query<{ id: string; line_no: number; name_snapshot: string; hsn_sac: string | null; qty: string; unit_price: string; discount_amt: string; tax_rate: string; tax_amt: string; line_total: string }>(
    `SELECT id, line_no, name_snapshot, hsn_sac, qty::text, unit_price::text, discount_amt::text, tax_rate::text, tax_amt::text, line_total::text
       FROM inv_order_lines WHERE order_id = $1 ORDER BY line_no`, [orderId]);
  let taxable = 0n, cgst = 0n, sgst = 0n, igst = 0n, linesTotal = 0n;
  const prepared = lines.map((l) => {
    const lt = parseScaled(l.line_total, 2), tax = parseScaled(l.tax_amt, 2);
    const split = splitTax(tax, intra);
    taxable += lt - tax; cgst += split.cgst; sgst += split.sgst; igst += split.igst; linesTotal += lt;
    return { l, taxableValue: lt - tax, split };
  });
  const shipping = parseScaled(o.shipping_charge, 2);
  const total = linesTotal + shipping;
  if (total !== parseScaled(o.total, 2)) throw new HttpError(500, 'total_mismatch', 'Order lines and total disagree');

  const invoiceId = id(); const invoiceNo = await nextNumber(db, 'invoice');
  await db.execute(
    `INSERT INTO inv_invoices (id, invoice_no, order_id, customer_id, type, status, issue_date, due_date, place_of_supply,
                               taxable_value, cgst, sgst, igst, shipping_charge, total, seller_snapshot, buyer_snapshot, created_at)
     VALUES ($1,$2,$3,$4,'invoice','issued',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [invoiceId, invoiceNo, orderId, o.customer_id, today, addDays(today, o.payment_terms_days ?? 0), pos,
     formatScaled(taxable, 2), formatScaled(cgst, 2), formatScaled(sgst, 2), formatScaled(igst, 2), formatScaled(shipping, 2), formatScaled(total, 2),
     JSON.stringify({ name: ws.legalName, gstin: ws.gstin, state: sellerState, address: ws.address }),
     JSON.stringify({ name: cust.business_name, code: cust.code, gstin: cust.gstin, state: pos, phone: cust.whatsapp_number, email: cust.email }), now()]);
  for (const p of prepared) {
    await db.execute(
      `INSERT INTO inv_invoice_lines (id, invoice_id, line_no, order_line_id, description, hsn_sac, qty, unit_price, discount_amt,
                                      taxable_value, tax_rate, cgst, sgst, igst, line_total)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [id(), invoiceId, p.l.line_no, p.l.id, p.l.name_snapshot, p.l.hsn_sac, p.l.qty, p.l.unit_price, p.l.discount_amt,
       formatScaled(p.taxableValue, 2), p.l.tax_rate, formatScaled(p.split.cgst, 2), formatScaled(p.split.sgst, 2), formatScaled(p.split.igst, 2), p.l.line_total]);
  }
  // ledger: an invoice is a debit (once per invoice: unique (ref_type, ref_id, entry_type))
  await db.execute(
    `INSERT INTO inv_ledger_entries (id, customer_id, entry_type, debit, credit, ref_type, ref_id, entry_date, narration, created_at)
     VALUES ($1,$2,'invoice',$3,0,'invoice',$4,$5,$6,$7)`, [id(), o.customer_id, formatScaled(total, 2), invoiceId, today, `Invoice ${invoiceNo}`, now()]);
  await db.execute(`UPDATE inv_orders SET payment_status = 'pending' WHERE id = $1 AND payment_status = 'unpaid'`, [orderId]);
  await t.publish('invoice.created', { invoiceId, invoiceNo, orderId, customerId: o.customer_id, total: formatScaled(total, 2) });
  return loadInvoice(db, invoiceId);
}

/** Void an unpaid invoice: the ledger debit is reversed and the order can be invoiced again. */
export async function voidInvoice(t: Tx, invoiceId: string, reason: string, timezone: string) {
  const db = t.db;
  const inv = (await db.query<{ id: string; invoice_no: string; status: string; order_id: string | null; customer_id: string; total: string; amount_paid: string }>(
    'SELECT id, invoice_no, status, order_id, customer_id, total::text, amount_paid::text FROM inv_invoices WHERE id = $1 FOR UPDATE', [invoiceId]))[0];
  if (!inv) throw notFound('Invoice');
  if (inv.status === 'void') throw new HttpError(409, 'already_void', 'Invoice is already void');
  if (parseScaled(inv.amount_paid, 2) > 0n) throw new HttpError(409, 'has_payments', 'Invoice has payments allocated; issue a credit note instead');
  await db.execute(`UPDATE inv_invoices SET status = 'void' WHERE id = $1`, [invoiceId]);
  await db.execute(
    `INSERT INTO inv_ledger_entries (id, customer_id, entry_type, debit, credit, ref_type, ref_id, entry_date, narration, created_at)
     VALUES ($1,$2,'adjustment',0,$3,'invoice',$4,$5,$6,$7)`, [id(), inv.customer_id, inv.total, invoiceId, businessDay(timezone), `Void ${inv.invoice_no}: ${reason}`, now()]);
  if (inv.order_id) await db.execute(`UPDATE inv_orders SET payment_status = 'unpaid' WHERE id = $1 AND payment_status = 'pending'`, [inv.order_id]);
  return loadInvoice(db, invoiceId);
}

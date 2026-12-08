import { HttpError, type CoreClient, type Records, type RecordsTx } from '@crm/app-sdk';
import { type Actor, addDays, badRequest, businessDay, id, nextNumber, notFound, now, pick, seesCustomer } from './common.js';
import { splitTax, stateCodeFromGstin } from './gst.js';
import { formatScaled, parseScaled } from './money.js';

const INVOICEABLE = ['confirmed', 'processing', 'dispatched', 'delivered', 'completed'];

export async function loadInvoice(rec: Records, invoiceId: string) {
  const inv = await rec.get('invoices', invoiceId) as Record<string, unknown> | undefined;
  if (!inv) return undefined;
  inv.lines = (await rec.find('invoice_lines', { invoice_id: invoiceId }, { orderBy: [['line_no', 'asc']] }))
    .map((l) => pick(l, ['line_no', 'description', 'hsn_sac', 'qty', 'unit_price', 'discount_amt', 'taxable_value', 'tax_rate', 'cgst', 'sgst', 'igst', 'line_total']));
  const allocs = await rec.find('payment_allocations', { invoice_id: invoiceId }, { orderBy: [['created_at', 'asc'], ['id', 'asc']] });
  const pays = new Map((allocs.length ? await rec.find('payments', { id: { in: allocs.map((x) => x.payment_id) } }) : []).map((p) => [p.id as string, p]));
  inv.payments = allocs.map((x) => { const p = pays.get(x.payment_id as string); return { payment_id: x.payment_id, amount: x.amount, method: p?.method ?? null, provider_ref: p?.provider_ref ?? null, paid_at: p?.paid_at ?? null }; });
  return inv;
}

export async function listInvoices(rec: Records, q: { customerId?: string; status?: string; limit: number; offset: number }) {
  const rows = (await rec.find('invoices', { ...(q.customerId ? { customer_id: q.customerId } : {}), ...(q.status ? { status: q.status } : {}) },
    { orderBy: [['issue_date', 'desc'], ['invoice_no', 'desc']], limit: q.limit, offset: q.offset }))
    .map((r) => pick(r, ['id', 'invoice_no', 'order_id', 'customer_id', 'status', 'issue_date', 'due_date', 'total', 'amount_paid', 'buyer_snapshot']) as Record<string, unknown> & { customer_id: string; buyer_snapshot: unknown; total: string; amount_paid: string });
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
export async function createInvoiceForOrder(t: RecordsTx, a: Actor, orderId: string, ctx: Awaited<ReturnType<typeof invoiceContext>>, opts: { placeOfSupply?: string } = {}) {
  const db = t.rec;
  // one live invoice per order: the order is locked first, then checked (two requests at once wait here; the second sees the first)
  await db.lock(`inv-order:${orderId}`);
  const o = await db.get('orders', orderId, { forUpdate: true }) as { id: string; order_no: string; status: string; customer_id: string; shipping_charge: string; total: string; payment_terms_days: number | null } | undefined;
  if (!o || o.customer_id !== ctx.cust.id || !seesCustomer(a, ctx.cust.assigned_user_id)) throw notFound('Order');
  if (!INVOICEABLE.includes(o.status)) throw new HttpError(409, 'order_not_invoiceable', `An order in status '${o.status}' cannot be invoiced`);
  const live = (await db.find('invoices', { order_id: orderId, type: 'invoice', status: { ne: 'void' } }, { limit: 1 }))[0] as { invoice_no: string } | undefined;
  if (live) throw new HttpError(409, 'already_invoiced', `Order already has invoice ${live.invoice_no}`);

  const { ws, cust } = ctx;
  const sellerState = ws.stateCode;
  if (!sellerState) throw new HttpError(422, 'seller_state_missing', 'Set your GSTIN (or state code) in the business profile before issuing invoices');
  const pos = opts.placeOfSupply ?? stateCodeFromGstin(cust.gstin) ?? sellerState;
  if (!/^\d{2}$/.test(pos)) throw badRequest('placeOfSupply must be a 2-digit GST state code');
  const intra = pos === sellerState;
  const today = businessDay(ws.timezone);

  const lines = await db.find('order_lines', { order_id: orderId }, { orderBy: [['line_no', 'asc']] }) as unknown as { id: string; line_no: number; name_snapshot: string; hsn_sac: string | null; qty: string; unit_price: string; discount_amt: string; tax_rate: string; tax_amt: string; line_total: string }[];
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
  await db.insert('invoices', {
    id: invoiceId, invoice_no: invoiceNo, order_id: orderId, customer_id: o.customer_id, type: 'invoice', status: 'issued', issue_date: today,
    due_date: addDays(today, o.payment_terms_days ?? 0), place_of_supply: pos, taxable_value: formatScaled(taxable, 2), cgst: formatScaled(cgst, 2),
    sgst: formatScaled(sgst, 2), igst: formatScaled(igst, 2), shipping_charge: formatScaled(shipping, 2), total: formatScaled(total, 2), amount_paid: '0.00',
    seller_snapshot: { name: ws.legalName, gstin: ws.gstin, state: sellerState, address: ws.address },
    buyer_snapshot: { name: cust.business_name, code: cust.code, gstin: cust.gstin, state: pos, phone: cust.whatsapp_number, email: cust.email }, created_at: now() });
  for (const p of prepared) {
    await db.insert('invoice_lines', {
      id: id(), invoice_id: invoiceId, line_no: p.l.line_no, order_line_id: p.l.id, description: p.l.name_snapshot, hsn_sac: p.l.hsn_sac, qty: p.l.qty,
      unit_price: p.l.unit_price, discount_amt: p.l.discount_amt, taxable_value: formatScaled(p.taxableValue, 2), tax_rate: p.l.tax_rate,
      cgst: formatScaled(p.split.cgst, 2), sgst: formatScaled(p.split.sgst, 2), igst: formatScaled(p.split.igst, 2), line_total: p.l.line_total });
  }
  // ledger: an invoice is a debit (once per invoice: unique (ref_type, ref_id, entry_type))
  await db.insert('ledger_entries', { id: id(), customer_id: o.customer_id, entry_type: 'invoice', debit: formatScaled(total, 2), credit: '0.00', ref_type: 'invoice',
    ref_id: invoiceId, entry_date: today, narration: `Invoice ${invoiceNo}`, created_at: now() });
  await db.update('orders', { id: orderId, payment_status: 'unpaid' }, { payment_status: 'pending' });
  await t.publish('invoice.created', { invoiceId, invoiceNo, orderId, customerId: o.customer_id, total: formatScaled(total, 2) });
  return loadInvoice(db, invoiceId);
}

/** Void an unpaid invoice: the ledger debit is reversed and the order can be invoiced again. */
export async function voidInvoice(t: RecordsTx, invoiceId: string, reason: string, timezone: string) {
  const db = t.rec;
  const inv = await db.get('invoices', invoiceId, { forUpdate: true }) as { id: string; invoice_no: string; status: string; order_id: string | null; customer_id: string; total: string; amount_paid: string } | undefined;
  if (!inv) throw notFound('Invoice');
  if (inv.status === 'void') throw new HttpError(409, 'already_void', 'Invoice is already void');
  if (parseScaled(inv.amount_paid, 2) > 0n) throw new HttpError(409, 'has_payments', 'Invoice has payments allocated; issue a credit note instead');
  await db.update('invoices', { id: invoiceId }, { status: 'void' });
  await db.insert('ledger_entries', { id: id(), customer_id: inv.customer_id, entry_type: 'adjustment', debit: '0.00', credit: inv.total, ref_type: 'invoice',
    ref_id: invoiceId, entry_date: businessDay(timezone), narration: `Void ${inv.invoice_no}: ${reason}`, created_at: now() });
  if (inv.order_id) await db.update('orders', { id: inv.order_id, payment_status: 'pending' }, { payment_status: 'unpaid' });
  return loadInvoice(db, invoiceId);
}

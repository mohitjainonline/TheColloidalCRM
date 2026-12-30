import { HttpError, type CoreClient, type Records, type RecordsTx } from '@crm/app-sdk';
import { type Actor, addDays, badRequest, businessDay, id, nextNumber, notFound, now, pick, seesCustomer } from './common.js';
import { splitTax, stateCodeFromGstin } from './gst.js';
import { divRound, formatScaled, parseScaled } from './money.js';
import { customerAddresses, einvoiceSettings, hsnMinDigits, hsnProblem, looksLikeService, productGst, sellerAddress, unitMap, uqcFor, type Address } from './einvoice.js';

const INVOICEABLE = ['confirmed', 'processing', 'dispatched', 'delivered', 'completed'];

export async function loadInvoice(rec: Records, invoiceId: string) {
  const inv = await rec.get('invoices', invoiceId) as Record<string, unknown> | undefined;
  if (!inv) return undefined;
  inv.lines = (await rec.find('invoice_lines', { invoice_id: invoiceId }, { orderBy: [['line_no', 'asc']] }))
    .map((l) => pick(l, ['line_no', 'description', 'hsn_sac', 'qty', 'uom', 'uqc', 'is_service', 'unit_price', 'discount_amt', 'taxable_value', 'tax_rate', 'cgst', 'sgst', 'igst', 'cess_rate', 'cess_amt', 'line_total', 'credit_of_line']));
  for (const k of ['cess', 'round_off', 'credited']) if (inv[k] === null || inv[k] === undefined) inv[k] = '0.00';
  inv.irn_locked = inv.irn_status === 'active';
  const allocs = await rec.find('payment_allocations', { invoice_id: invoiceId }, { orderBy: [['created_at', 'asc'], ['id', 'asc']] });
  const pays = new Map((allocs.length ? await rec.find('payments', { id: { in: allocs.map((x) => x.payment_id) } }) : []).map((p) => [p.id as string, p]));
  inv.payments = allocs.map((x) => { const p = pays.get(x.payment_id as string); return { payment_id: x.payment_id, amount: x.amount, method: p?.method ?? null, provider_ref: p?.provider_ref ?? null, paid_at: p?.paid_at ?? null }; });
  return inv;
}

export async function listInvoices(rec: Records, q: { customerId?: string; status?: string; limit: number; offset: number }) {
  const rows = (await rec.find('invoices', { ...(q.customerId ? { customer_id: q.customerId } : {}), ...(q.status ? { status: q.status } : {}) },
    { orderBy: [['issue_date', 'desc'], ['invoice_no', 'desc']], limit: q.limit, offset: q.offset }))
    .map((r) => pick(r, ['id', 'invoice_no', 'order_id', 'customer_id', 'status', 'issue_date', 'due_date', 'total', 'amount_paid', 'credited', 'type', 'irn_status', 'buyer_snapshot']) as Record<string, unknown> & { customer_id: string; buyer_snapshot: unknown; total: string; amount_paid: string; credited: string | null });
  // the buyer's name as printed on the invoice, and what is still to be paid
  return rows.map(({ buyer_snapshot, ...r }) => {
    const b = (typeof buyer_snapshot === 'string' ? JSON.parse(buyer_snapshot) : buyer_snapshot) as { name?: string } | null;
    return { ...r, customer_name: b?.name ?? '', balance: r.type === 'credit_note' ? '0.00' : formatScaled(parseScaled(String(r.total), 2) - parseScaled(String(r.credited ?? '0'), 2) - parseScaled(String(r.amount_paid), 2), 2) };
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

  const lines = await db.find('order_lines', { order_id: orderId }, { orderBy: [['line_no', 'asc']] }) as unknown as { id: string; line_no: number; product_id: string; name_snapshot: string; hsn_sac: string | null; qty: string; uom: string; unit_price: string; discount_amt: string; tax_rate: string; tax_amt: string; line_total: string }[];
  // N16: GST details per product (goods / service, UQC, cess), the unit mapping and the e-invoice settings of this workspace
  const [gst, units, es, addr] = await Promise.all([productGst(db, lines.map((l) => l.product_id)), unitMap(db), einvoiceSettings(db), customerAddresses(db, cust.id)]);
  let taxable = 0n, cgst = 0n, sgst = 0n, igst = 0n, cess = 0n, linesTotal = 0n;
  const warnings: string[] = [];
  const prepared = lines.map((l) => {
    const lt = parseScaled(l.line_total, 2), tax = parseScaled(l.tax_amt, 2);
    const split = splitTax(tax, intra);
    const g = gst.get(l.product_id);
    const cessRate = g?.cess_rate ? parseScaled(String(g.cess_rate), 3) : 0n;
    const cessAmt = divRound((lt - tax) * cessRate, 100_000n);
    taxable += lt - tax; cgst += split.cgst; sgst += split.sgst; igst += split.igst; cess += cessAmt; linesTotal += lt;
    const isService = g?.is_service === null || g?.is_service === undefined ? looksLikeService(l.hsn_sac) : g.is_service === true || g.is_service === 'true';
    const uqc = (g?.uqc as string | null) || uqcFor(l.uom, units);
    const p = hsnProblem(l.hsn_sac, hsnMinDigits(es.aatoBand));
    if (p) warnings.push(`Line ${l.line_no} (${l.name_snapshot}): ${p}`);
    if (!uqc && !isService) warnings.push(`Line ${l.line_no} (${l.name_snapshot}): unit "${l.uom}" has no GST unit code (UQC)`);
    return { l, taxableValue: lt - tax, split, cessRate, cessAmt, isService, uqc };
  });
  const shipping = parseScaled(o.shipping_charge, 2);
  if (linesTotal + shipping !== parseScaled(o.total, 2)) throw new HttpError(500, 'total_mismatch', 'Order lines and total disagree');
  // e-invoice on + a B2B sale: a wrong HSN would be refused by the portal, so the invoice is not issued
  const b2b = !!stateCodeFromGstin(cust.gstin);
  if (es.enabled && b2b && warnings.some((w) => w.includes('HSN')))
    throw new HttpError(422, 'hsn_invalid', `E-invoice is on: fix the HSN codes first. ${warnings.filter((w) => w.includes('HSN')).join('; ')}`);
  const exact = linesTotal + shipping + cess;
  const total = es.roundOff ? divRound(exact, 100n) * 100n : exact;   // round to the rupee (half up) when the workspace wants it
  const roundOff = total - exact;
  const sa = sellerAddress(ws.address);
  const bill: Address = addr.billing ?? {};

  const invoiceId = id(); const invoiceNo = await nextNumber(db, 'invoice');
  await db.insert('invoices', {
    id: invoiceId, invoice_no: invoiceNo, order_id: orderId, customer_id: o.customer_id, type: 'invoice', status: 'issued', issue_date: today,
    due_date: addDays(today, o.payment_terms_days ?? 0), place_of_supply: pos, taxable_value: formatScaled(taxable, 2), cgst: formatScaled(cgst, 2),
    sgst: formatScaled(sgst, 2), igst: formatScaled(igst, 2), shipping_charge: formatScaled(shipping, 2), total: formatScaled(total, 2), amount_paid: '0.00',
    cess: formatScaled(cess, 2), round_off: formatScaled(roundOff, 2), credited: '0.00', supply_type: b2b ? 'B2B' : 'B2C',
    seller_snapshot: { name: ws.legalName, trade_name: ws.displayName ?? null, gstin: ws.gstin, state: sellerState, address: ws.address, line1: sa.line1 ?? null, line2: sa.line2 ?? null, city: sa.city ?? null, pincode: sa.pincode ?? null },
    buyer_snapshot: { name: cust.business_name, code: cust.code, gstin: cust.gstin, state: pos, phone: cust.whatsapp_number, email: cust.email,
      legal_name: bill.legal_name ?? null, line1: bill.line1 ?? null, line2: bill.line2 ?? null, city: bill.city ?? null, pincode: bill.pincode ?? null, state_code: bill.state_code ?? stateCodeFromGstin(cust.gstin) },
    ship_snapshot: (addr.shipping ?? null) as Record<string, unknown> | null, created_at: now() });
  for (const p of prepared) {
    await db.insert('invoice_lines', {
      id: id(), invoice_id: invoiceId, line_no: p.l.line_no, order_line_id: p.l.id, description: p.l.name_snapshot, hsn_sac: p.l.hsn_sac, qty: p.l.qty,
      unit_price: p.l.unit_price, discount_amt: p.l.discount_amt, taxable_value: formatScaled(p.taxableValue, 2), tax_rate: p.l.tax_rate,
      cgst: formatScaled(p.split.cgst, 2), sgst: formatScaled(p.split.sgst, 2), igst: formatScaled(p.split.igst, 2), line_total: p.l.line_total,
      uom: p.l.uom, uqc: p.uqc, is_service: p.isService, cess_rate: formatScaled(p.cessRate, 3), cess_amt: formatScaled(p.cessAmt, 2), product_id: p.l.product_id });
  }
  // ledger: an invoice is a debit (once per invoice: unique (ref_type, ref_id, entry_type))
  await db.insert('ledger_entries', { id: id(), customer_id: o.customer_id, entry_type: 'invoice', debit: formatScaled(total, 2), credit: '0.00', ref_type: 'invoice',
    ref_id: invoiceId, entry_date: today, narration: `Invoice ${invoiceNo}`, created_at: now() });
  await db.update('orders', { id: orderId, payment_status: 'unpaid' }, { payment_status: 'pending' });
  await t.publish('invoice.created', { invoiceId, invoiceNo, orderId, customerId: o.customer_id, total: formatScaled(total, 2) });
  const out = await loadInvoice(db, invoiceId);
  return out ? { ...out, warnings } : out;
}

/** Void an unpaid invoice: the ledger debit is reversed and the order can be invoiced again. A credit note voided gives its amount back. */
export async function voidInvoice(t: RecordsTx, invoiceId: string, reason: string, timezone: string) {
  const db = t.rec;
  const inv = await db.get('invoices', invoiceId, { forUpdate: true }) as { id: string; invoice_no: string; type: string; status: string; order_id: string | null; customer_id: string; total: string; amount_paid: string; credited: string | null; credit_of: string | null; irn_status: string | null } | undefined;
  if (!inv) throw notFound('Invoice');
  if (inv.status === 'void') throw new HttpError(409, 'already_void', 'Invoice is already void');
  if (inv.irn_status === 'active') throw new HttpError(409, 'irn_active', 'This invoice has an IRN: cancel the IRN on the e-invoice portal (within 24 hours) and record it here first, or issue a credit note');
  if (parseScaled(inv.amount_paid, 2) > 0n) throw new HttpError(409, 'has_payments', 'Invoice has payments allocated; issue a credit note instead');
  if (parseScaled(inv.credited ?? '0', 2) > 0n) throw new HttpError(409, 'has_credit_notes', 'Invoice has credit notes; void them first');
  await db.update('invoices', { id: invoiceId }, { status: 'void' });
  const note = inv.type === 'credit_note';
  await db.insert('ledger_entries', { id: id(), customer_id: inv.customer_id, entry_type: 'adjustment', debit: note ? inv.total : '0.00', credit: note ? '0.00' : inv.total, ref_type: 'invoice',
    ref_id: invoiceId, entry_date: businessDay(timezone), narration: `Void ${inv.invoice_no}: ${reason}`, created_at: now() });
  if (note && inv.credit_of) await applyCredit(db, inv.credit_of, -parseScaled(inv.total, 2));
  if (!note && inv.order_id) await db.update('orders', { id: inv.order_id, payment_status: 'pending' }, { payment_status: 'unpaid' });
  return loadInvoice(db, invoiceId);
}

/** Adds (or with a negative amount takes back) credit on an invoice and sets its status from what is paid and credited. */
async function applyCredit(db: RecordsTx['rec'], invoiceId: string, delta: bigint) {
  const inv = await db.get('invoices', invoiceId, { forUpdate: true }) as { total: string; amount_paid: string; credited: string | null; status: string; order_id: string | null };
  const credited = parseScaled(inv.credited ?? '0', 2) + delta, paid = parseScaled(inv.amount_paid, 2), total = parseScaled(inv.total, 2);
  const status = paid + credited >= total ? (paid === 0n ? 'credited' : 'paid') : paid > 0n ? 'partially_paid' : 'issued';
  await db.update('invoices', { id: invoiceId }, { credited: formatScaled(credited, 2), status });
  if (inv.order_id) await db.update('orders', { id: inv.order_id }, { payment_status: status === 'issued' ? 'pending' : status === 'partially_paid' ? 'partial' : 'paid' });
}

/**
 * A credit note against an invoice (goods returned, rate difference, cancelled after 24 hours): its own number series (CRN-00001),
 * GST reversed line by line in proportion to the quantity credited, the customer's ledger credited. Without lines = the whole rest.
 */
export async function createCreditNote(t: RecordsTx, invoiceId: string, b: { reason: string; lines?: { lineNo: number; qty: number }[]; includeShipping?: boolean }, timezone: string) {
  const db = t.rec;
  await db.lock(`inv-credit:${invoiceId}`);
  const inv = await db.get('invoices', invoiceId, { forUpdate: true }) as Record<string, any> | undefined; // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!inv || inv.type !== 'invoice') throw notFound('Invoice');
  if (inv.status === 'void') throw new HttpError(409, 'invoice_void', 'A void invoice cannot get a credit note');
  const lines = await db.find('invoice_lines', { invoice_id: invoiceId }, { orderBy: [['line_no', 'asc']] });
  const notes = (await db.find('invoices', { credit_of: invoiceId, status: { ne: 'void' } })).map((n) => n.id as string);
  const prior = notes.length ? await db.find('invoice_lines', { invoice_id: { in: notes } }) : [];
  const done = (lineNo: number) => prior.filter((p) => Number(p.credit_of_line) === lineNo).reduce((a, p) => a + parseScaled(String(p.qty), 3), 0n);
  const want = b.lines?.length ? b.lines : lines.map((l) => ({ lineNo: Number(l.line_no), qty: Number(formatScaled(parseScaled(String(l.qty), 3) - done(Number(l.line_no)), 3)) })).filter((x) => x.qty > 0);
  if (!want.length) throw new HttpError(409, 'fully_credited', 'Everything on this invoice is credited already');
  const sc = (v: unknown, s = 2) => parseScaled(String(v ?? '0'), s);
  let taxable = 0n, cgst = 0n, sgst = 0n, igst = 0n, cess = 0n, linesTotal = 0n;
  const out = want.map((w, i) => {
    const l = lines.find((x) => Number(x.line_no) === w.lineNo);
    if (!l) throw badRequest(`Invoice has no line ${w.lineNo}`);
    const oq = sc(l.qty, 3), q = parseScaled(String(w.qty), 3), left = oq - done(w.lineNo);
    if (q <= 0n || q > left) throw badRequest(`Line ${w.lineNo}: at most ${formatScaled(left, 3)} can still be credited`);
    const part = (v: unknown) => (q === oq ? sc(v) : divRound(sc(v) * q, oq));
    const r = { taxable: part(l.taxable_value), cgst: part(l.cgst), sgst: part(l.sgst), igst: part(l.igst), cess: part(l.cess_amt), disc: part(l.discount_amt) };
    const lt = r.taxable + r.cgst + r.sgst + r.igst;
    taxable += r.taxable; cgst += r.cgst; sgst += r.sgst; igst += r.igst; cess += r.cess; linesTotal += lt;
    return { id: id(), line_no: i + 1, order_line_id: l.order_line_id ?? null, description: l.description ?? "", hsn_sac: l.hsn_sac ?? null, qty: formatScaled(q, 3), unit_price: l.unit_price,
      discount_amt: formatScaled(r.disc, 2), taxable_value: formatScaled(r.taxable, 2), tax_rate: l.tax_rate, cgst: formatScaled(r.cgst, 2), sgst: formatScaled(r.sgst, 2), igst: formatScaled(r.igst, 2),
      line_total: formatScaled(lt, 2), uom: l.uom ?? null, uqc: l.uqc ?? null, is_service: l.is_service ?? null, cess_rate: l.cess_rate ?? '0.000', cess_amt: formatScaled(r.cess, 2),
      product_id: l.product_id ?? null, credit_of_line: w.lineNo };
  });
  const shipping = (b.includeShipping ?? !b.lines?.length) && !notes.length ? sc(inv.shipping_charge) : 0n;
  const total = linesTotal + cess + shipping;
  const room = sc(inv.total) - sc(inv.credited);
  if (total > room) throw new HttpError(409, 'over_credit', `At most Rs ${formatScaled(room, 2)} can still be credited on this invoice`);
  const noteId = id(); const noteNo = await nextNumber(db, 'credit_note'); const today = businessDay(timezone);
  await db.insert('invoices', { id: noteId, invoice_no: noteNo, order_id: null, customer_id: inv.customer_id, type: 'credit_note', status: 'issued', issue_date: today, due_date: null,
    place_of_supply: inv.place_of_supply, taxable_value: formatScaled(taxable, 2), cgst: formatScaled(cgst, 2), sgst: formatScaled(sgst, 2), igst: formatScaled(igst, 2),
    shipping_charge: formatScaled(shipping, 2), total: formatScaled(total, 2), amount_paid: '0.00', cess: formatScaled(cess, 2), round_off: '0.00', credited: '0.00',
    credit_of: invoiceId, note_reason: b.reason, supply_type: inv.supply_type ?? null, seller_snapshot: inv.seller_snapshot, buyer_snapshot: inv.buyer_snapshot,
    ship_snapshot: inv.ship_snapshot ?? null, created_at: now() });
  for (const l of out) await db.insert("invoice_lines", { ...l, invoice_id: noteId } as Record<string, any>); // eslint-disable-line @typescript-eslint/no-explicit-any
  await db.insert('ledger_entries', { id: id(), customer_id: inv.customer_id, entry_type: 'credit_note', debit: '0.00', credit: formatScaled(total, 2), ref_type: 'invoice', ref_id: noteId,
    entry_date: today, narration: `Credit note ${noteNo} against ${String(inv.invoice_no)}: ${b.reason}`, created_at: now() });
  await applyCredit(db, invoiceId, total);
  await t.publish('invoice.credit_note_created', { invoiceId: noteId, invoiceNo: noteNo, creditOf: invoiceId, customerId: inv.customer_id, total: formatScaled(total, 2) });
  return loadInvoice(db, noteId);
}

/**
 * Corrections an e-invoice needs before upload: the buyer's billing / ship-to address, supply type, and the e-way bill
 * Part B (transport). Addresses are locked once the invoice has an IRN; transport details stay editable.
 */
export async function updateEinvoiceDetails(db: RecordsTx['rec'], invoiceId: string, b: { buyer?: Address; ship?: Address | null; supplyType?: string; transport?: Record<string, unknown> }) {
  const inv = await db.get('invoices', invoiceId, { forUpdate: true }) as Record<string, any> | undefined; // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!inv) throw notFound('Invoice');
  if (inv.status === 'void') throw new HttpError(409, 'invoice_void', 'Invoice is void');
  if (inv.irn_status === 'active' && (b.buyer || b.ship !== undefined || b.supplyType)) throw new HttpError(409, 'irn_locked', 'This invoice has an IRN: its details can no longer change');
  const set: Record<string, any> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  if (b.buyer) { const cur = (typeof inv.buyer_snapshot === 'string' ? JSON.parse(inv.buyer_snapshot) : inv.buyer_snapshot) as Record<string, unknown>; set.buyer_snapshot = { ...cur, ...b.buyer }; }
  if (b.ship !== undefined) set.ship_snapshot = b.ship;
  if (b.supplyType) set.supply_type = b.supplyType;
  if (b.transport) Object.assign(set, b.transport);
  if (Object.keys(set).length) await db.update('invoices', { id: invoiceId }, set);
  return loadInvoice(db, invoiceId);
}

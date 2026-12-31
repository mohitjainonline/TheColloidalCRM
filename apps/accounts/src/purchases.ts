import { z } from 'zod';
import { HttpError, uuidv7, type Records, type Row } from '@crm/app-sdk';
import { DAY, addDays, bad, freeName, notFound, paise, postVoucher, reverseVoucher, rs, taxOn, type Ctx, type EntryIn } from './books.js';

/**
 * Purchase side (plan §4): vendors (a separate list, optionally linked to a customer), bills and expenses with GST input
 * credit per line — eligible (to the Input GST ledgers), blocked under section 17(5) (added to the cost), and reverse
 * charge on the whole bill (we pay the GST: credited to "GST Payable (Reverse Charge)", ITC taken when eligible) — and
 * vendor payments against bills (oldest first by default), with advances and ageing. No TDS in v1 (owner 2026-12-31).
 */
const day = z.string().regex(DAY);
const amount = z.union([z.string().regex(/^\d+(\.\d{1,2})?$/), z.number().nonnegative()]).transform((v) => paise(v));
const gstin = z.string().trim().toUpperCase().regex(/^\d{2}[A-Z0-9]{13}$/, 'GSTIN looks wrong');

export const vendorBody = z.object({
  name: z.string().trim().min(1).max(200), gstin: gstin.nullable().optional(), stateCode: z.string().regex(/^\d{2}$/).nullable().optional(),
  pan: z.string().trim().toUpperCase().regex(/^[A-Z]{5}\d{4}[A-Z]$/, 'PAN looks wrong').nullable().optional(), phone: z.string().max(30).nullable().optional(), email: z.string().email().nullable().optional(),
  bank: z.object({ name: z.string().max(100).optional(), accountNo: z.string().max(40).optional(), ifsc: z.string().max(20).optional() }).nullable().optional(),
  termsDays: z.number().int().min(0).max(365).nullable().optional(), customerId: z.string().uuid().nullable().optional()
}).strict();

export async function saveVendor(rec: Records, b: z.infer<typeof vendorBody>, id?: string) {
  const state = b.stateCode ?? (b.gstin ? b.gstin.slice(0, 2) : null);
  const cols = { name: b.name, gstin: b.gstin ?? null, state_code: state, pan: b.pan ?? (b.gstin ? b.gstin.slice(2, 12) : null), phone: b.phone ?? null, email: b.email ?? null,
    bank: (b.bank ?? null) as Row[string], terms_days: b.termsDays ?? null, customer_id: b.customerId ?? null };
  if (id) {
    const cur = await rec.get('vendors', id);
    if (!cur || cur.deleted_at) throw notFound('Vendor');
    await rec.update('vendors', { id }, cols);
    await rec.update('ledgers', { id: cur.ledger_id as string }, { name: await freeName(rec, b.name, cur.ledger_id as string), gstin: cols.gstin, state_code: state });
    return { id, ...cur, ...cols };
  }
  const vid = uuidv7(), lid = uuidv7();
  await rec.insert('ledgers', { id: lid, name: await freeName(rec, b.name), group_id: 'sundry_creditors', party_type: 'vendor', party_id: vid, gstin: cols.gstin, state_code: state, opening: '0.00', opening_bills: null, seeded: false, active: true, created_at: new Date() });
  await rec.insert('vendors', { id: vid, ...cols, ledger_id: lid, created_at: new Date(), deleted_at: null });
  return { id: vid, ...cols, ledger_id: lid };
}

export const billBody = z.object({
  kind: z.enum(['bill', 'expense']).default('bill'),
  vendorId: z.string().uuid().nullable().optional(),
  paidFrom: z.string().max(60).nullable().optional(),          // expense: the cash / bank ledger it was paid from
  billNo: z.string().trim().max(60).nullable().optional(), billDate: day, dueDate: day.nullable().optional(),
  supplierState: z.string().regex(/^\d{2}$/).nullable().optional(),   // place of supply decides CGST+SGST or IGST; default the vendor's state
  reverseCharge: z.boolean().default(false),
  roundOff: z.union([z.string().regex(/^-?\d+(\.\d{1,2})?$/), z.number()]).default('0'),
  notes: z.string().max(1000).nullable().optional(),
  lines: z.array(z.object({ ledgerId: z.string().min(1).max(60), description: z.string().max(300).nullable().optional(), hsn: z.string().max(10).nullable().optional(),
    taxable: amount, rate: z.coerce.number().min(0).max(100).default(0), cessRate: z.coerce.number().min(0).max(400).default(0), itc: z.enum(['eligible', 'blocked']).default('eligible') }).strict()).min(1).max(100)
}).strict();
export type BillIn = z.infer<typeof billBody>;

/** Works out the GST per line and the voucher entries of a bill (no writes). */
export function billEntries(b: BillIn, o: { ourState: string | null; vendorLedger: string | null; vendorState: string | null }) {
  const supplier = b.supplierState ?? o.vendorState ?? o.ourState;
  const intra = !supplier || !o.ourState || supplier === o.ourState;
  const lines = b.lines.map((l) => {
    const tax = taxOn(l.taxable, l.rate), cess = taxOn(l.taxable, l.cessRate);
    const cgst = intra ? tax / 2n : 0n, sgst = intra ? tax - tax / 2n : 0n, igst = intra ? 0n : tax;
    return { ...l, cgst, sgst, igst, cess };
  });
  const e: EntryIn[] = [];
  let taxable = 0n, cg = 0n, sg = 0n, ig = 0n, ce = 0n, itc = 0n, blocked = 0n;
  for (const l of lines) {
    const tax = l.cgst + l.sgst + l.igst + l.cess;
    taxable += l.taxable; cg += l.cgst; sg += l.sgst; ig += l.igst; ce += l.cess;
    if (l.itc === 'blocked') { e.push({ ledgerId: l.ledgerId, amount: l.taxable + tax }); blocked += tax; }
    else {
      e.push({ ledgerId: l.ledgerId, amount: l.taxable });
      for (const [led, v] of [['input_cgst', l.cgst], ['input_sgst', l.sgst], ['input_igst', l.igst], ['input_cess', l.cess]] as const) if (v) e.push({ ledgerId: led, amount: v });
      itc += tax;
    }
  }
  const gst = cg + sg + ig + ce;
  const round = paise(b.roundOff);
  if (round) e.push({ ledgerId: 'round_off', amount: round });
  // reverse charge: the vendor gets the taxable value only; the GST is ours to pay
  const payable = (b.reverseCharge ? taxable : taxable + gst) + round;
  if (b.reverseCharge && gst) e.push({ ledgerId: 'rcm_payable', amount: -gst });
  const creditTo = b.kind === 'expense' && b.paidFrom ? b.paidFrom : o.vendorLedger;
  if (!creditTo) throw bad('Choose the vendor, or for an expense the cash / bank it was paid from');
  if (payable <= 0n) throw bad('The bill total must be more than zero');
  e.push({ ledgerId: creditTo, amount: -payable, billRef: b.kind === 'bill' ? (b.billNo ?? null) : null });
  return { entries: e, lines, totals: { taxable, cgst: cg, sgst: sg, igst: ig, cess: ce, itc, blocked, roundOff: round, total: payable }, intra };
}

const billKey = (vendorId: string | null | undefined, no: string | null | undefined) => (vendorId && no ? `${vendorId}:${no.replace(/\s+/g, '').toUpperCase()}` : null);

export async function createBill(rec: Records, b: BillIn, c: Ctx, ourState: string | null) {
  const vendor = b.vendorId ? await rec.get('vendors', b.vendorId) : null;
  if (b.vendorId && (!vendor || vendor.deleted_at)) throw notFound('Vendor');
  if (b.kind === 'bill' && !vendor) throw bad('A bill needs its vendor');
  if (b.kind === 'bill' && !b.billNo) throw bad('Give the bill number');
  if (b.kind === 'expense' && b.paidFrom) {
    const l = await rec.get('ledgers', b.paidFrom);
    if (!l || (l.group_id !== 'cash_in_hand' && l.group_id !== 'bank_accounts')) throw bad('Paid from must be a cash or bank ledger');
  }
  for (const l of b.lines) {
    const led = await rec.get('ledgers', l.ledgerId);
    if (!led) throw bad(`Ledger ${l.ledgerId} does not exist`, 'no_ledger');
    if (led.party_type || ['duties_taxes', 'cash_in_hand', 'bank_accounts', 'sundry_debtors', 'sundry_creditors'].includes(led.group_id as string)) throw bad(`"${led.name}" cannot be a bill line (choose Purchases or an expense / asset ledger)`);
  }
  const key = billKey(b.vendorId, b.billNo);
  if (key) {
    await rec.lock(`acc-bill:${key}`);
    if ((await rec.find('bills', { bill_key: key, status: 'posted' }, { limit: 1 })).length) throw new HttpError(409, 'duplicate_bill', `Bill ${b.billNo} from this vendor is entered already`);
  }
  const w = billEntries(b, { ourState, vendorLedger: (vendor?.ledger_id as string) ?? null, vendorState: (vendor?.state_code as string) ?? null });
  const id = uuidv7();
  const due = b.kind === 'bill' ? (b.dueDate ?? (vendor?.terms_days != null ? addDays(b.billDate, Number(vendor.terms_days)) : b.billDate)) : null;
  const v = await postVoucher(rec, { type: b.kind === 'expense' ? 'expense' : 'purchase', date: b.billDate, entries: w.entries, source: 'bill', sourceRef: `bill:${id}`, createdBy: c.userId,
    narration: `${b.kind === 'expense' ? 'Expense' : 'Bill'}${b.billNo ? ` ${b.billNo}` : ''}${vendor ? ` — ${vendor.name}` : ''}${b.reverseCharge ? ' (reverse charge)' : ''}${b.notes ? `: ${b.notes}` : ''}` });
  const t = w.totals;
  await rec.insert('bills', { id, kind: b.kind, vendor_id: b.vendorId ?? null, vendor_name: (vendor?.name as string) ?? null, bill_no: b.billNo ?? null, bill_key: key, bill_date: b.billDate, due_date: due,
    supplier_state: b.supplierState ?? (vendor?.state_code as string) ?? null, reverse_charge: b.reverseCharge, taxable: rs(t.taxable), cgst: rs(t.cgst), sgst: rs(t.sgst), igst: rs(t.igst), cess: rs(t.cess),
    itc: rs(t.itc), blocked: rs(t.blocked), round_off: rs(t.roundOff), total: rs(t.total), paid: b.kind === 'expense' && b.paidFrom ? rs(t.total) : '0.00', paid_from: b.paidFrom ?? null,
    status: 'posted', voucher_id: v.id, reversal_id: null, photo_drive_id: null, notes: b.notes ?? null, created_by: c.userId, created_at: new Date() });
  for (const [i, l] of w.lines.entries()) await rec.insert('bill_lines', { id: uuidv7(), bill_id: id, line_no: i + 1, ledger_id: l.ledgerId, description: l.description ?? null, hsn: l.hsn ?? null, rate: String(l.rate),
    taxable: rs(l.taxable), cgst: rs(l.cgst), sgst: rs(l.sgst), igst: rs(l.igst), cess: rs(l.cess), itc: l.itc });
  return { id, voucherId: v.id, number: v.number, taxable: rs(t.taxable), cgst: rs(t.cgst), sgst: rs(t.sgst), igst: rs(t.igst), cess: rs(t.cess), itc: rs(t.itc), blocked: rs(t.blocked), roundOff: rs(t.roundOff), total: rs(t.total) };
}

export async function reverseBill(rec: Records, id: string, reason: string, c: Ctx) {
  const b = await rec.get('bills', id, { forUpdate: true });
  if (!b) throw notFound('Bill');
  if (b.status !== 'posted') throw new HttpError(409, 'already_reversed', 'This bill is reversed already');
  if (b.kind === 'bill' && paise(b.paid) > 0n) throw new HttpError(409, 'has_payments', 'Payments are made against this bill; reverse those payments first');
  const r = await reverseVoucher(rec, b.voucher_id as string, { reason, by: c.userId });
  await rec.update('bills', { id }, { status: 'reversed', reversal_id: r.id });
  return r;
}

export const paymentBody = z.object({
  vendorId: z.string().uuid(), date: day, amount, fromLedgerId: z.string().min(1).max(60), reference: z.string().max(100).nullable().optional(),
  allocations: z.array(z.object({ billId: z.string().uuid(), amount })).max(100).optional()      // none = oldest open bills first
}).strict();

/** A vendor payment: Dr the vendor (per bill it settles, the rest an advance), Cr cash / bank. */
export async function payVendor(rec: Records, b: z.infer<typeof paymentBody>, c: Ctx) {
  if (b.amount <= 0n) throw bad('Amount must be more than zero');
  const vendor = await rec.get('vendors', b.vendorId);
  if (!vendor || vendor.deleted_at) throw notFound('Vendor');
  const from = await rec.get('ledgers', b.fromLedgerId);
  if (!from || (from.group_id !== 'cash_in_hand' && from.group_id !== 'bank_accounts')) throw bad('Pay from a cash or bank ledger');
  await rec.lock(`acc-vendor:${b.vendorId}`);
  const open = (await rec.find('bills', { vendor_id: b.vendorId, kind: 'bill', status: 'posted' }, { orderBy: [['due_date', 'asc'], ['bill_date', 'asc'], ['created_at', 'asc']] }))
    .filter((x) => paise(x.total) > paise(x.paid));
  const alloc: { billId: string; billNo: string; amount: bigint }[] = [];
  let left = b.amount;
  if (b.allocations?.length) {
    for (const a of b.allocations) {
      const bill = open.find((x) => x.id === a.billId);
      if (!bill) throw bad('A bill in the allocation is not an open bill of this vendor');
      const due = paise(bill.total) - paise(bill.paid);
      if (a.amount > due) throw bad(`Bill ${bill.bill_no}: only Rs ${rs(due)} is due`);
      if (a.amount > left) throw bad('More is allocated than paid');
      alloc.push({ billId: a.billId, billNo: String(bill.bill_no ?? ''), amount: a.amount }); left -= a.amount;
    }
  } else {
    for (const bill of open) { if (left <= 0n) break; const due = paise(bill.total) - paise(bill.paid); const take = left < due ? left : due; alloc.push({ billId: bill.id as string, billNo: String(bill.bill_no ?? ''), amount: take }); left -= take; }
  }
  const entries: EntryIn[] = alloc.filter((a) => a.amount > 0n).map((a) => ({ ledgerId: vendor.ledger_id as string, amount: a.amount, billRef: a.billNo || null }));
  if (left > 0n) entries.push({ ledgerId: vendor.ledger_id as string, amount: left, billRef: null });
  entries.push({ ledgerId: b.fromLedgerId, amount: -b.amount });
  const id = uuidv7();
  const v = await postVoucher(rec, { type: 'payment', date: b.date, entries, source: 'vendor_payment', sourceRef: `vpay:${id}`, createdBy: c.userId,
    narration: `Payment to ${vendor.name}${b.reference ? ` — ${b.reference}` : ''}${alloc.length ? ` against ${alloc.map((a) => a.billNo).join(', ')}` : ' (advance)'}` });
  for (const a of alloc) await rec.update('bills', { id: a.billId }, { paid: { inc: rs(a.amount) } });
  await rec.insert('bill_payments', { id, vendor_id: b.vendorId, date: b.date, amount: rs(b.amount), from_ledger_id: b.fromLedgerId, reference: b.reference ?? null,
    allocations: alloc.map((a) => ({ billId: a.billId, billNo: a.billNo, amount: rs(a.amount) })) as unknown as Row[string], voucher_id: v.id, status: 'posted', created_by: c.userId, created_at: new Date() });
  return { id, voucherId: v.id, number: v.number, allocated: alloc.map((a) => ({ billId: a.billId, billNo: a.billNo, amount: rs(a.amount) })), advance: rs(left) };
}

export async function reversePayment(rec: Records, id: string, reason: string, c: Ctx) {
  const p = await rec.get('bill_payments', id, { forUpdate: true });
  if (!p) throw notFound('Payment');
  if (p.status !== 'posted') throw new HttpError(409, 'already_reversed', 'This payment is reversed already');
  const r = await reverseVoucher(rec, p.voucher_id as string, { reason, by: c.userId });
  for (const a of (Array.isArray(p.allocations) ? p.allocations : JSON.parse(String(p.allocations ?? '[]'))) as { billId: string; amount: string }[]) await rec.update('bills', { id: a.billId }, { paid: { inc: rs(-paise(a.amount)) } });
  await rec.update('bill_payments', { id }, { status: 'reversed' });
  return r;
}

/** Open bills of vendors by age (from the due date): 0-30, 31-60, 61-90, 90+ days. */
export async function creditorAgeing(rec: Records, asOf: string) {
  const bills = (await rec.find('bills', { kind: 'bill', status: 'posted' })).filter((b) => paise(b.total) > paise(b.paid) && String(b.bill_date) <= asOf);
  const age = (d: string) => Math.floor((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`)) / 86400_000);
  const by = new Map<string, { vendorId: string; vendor: string; b0: bigint; b30: bigint; b60: bigint; b90: bigint; total: bigint; bills: unknown[] }>();
  for (const b of bills) {
    const due = paise(b.total) - paise(b.paid), a = age(String(b.due_date ?? b.bill_date));
    const r = by.get(b.vendor_id as string) ?? { vendorId: b.vendor_id as string, vendor: String(b.vendor_name ?? ''), b0: 0n, b30: 0n, b60: 0n, b90: 0n, total: 0n, bills: [] };
    if (a <= 30) r.b0 += due; else if (a <= 60) r.b30 += due; else if (a <= 90) r.b60 += due; else r.b90 += due;
    r.total += due; r.bills.push({ id: b.id, billNo: b.bill_no, date: b.bill_date, dueDate: b.due_date, due: rs(due), days: a });
    by.set(b.vendor_id as string, r);
  }
  return [...by.values()].map((r) => ({ ...r, b0: rs(r.b0), b30: rs(r.b30), b60: rs(r.b60), b90: rs(r.b90), total: rs(r.total) }));
}

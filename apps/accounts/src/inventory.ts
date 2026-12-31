import { HttpError, uuidv7, type Records, type Row } from '@crm/app-sdk';
import { customerLedger, paise, postVoucher, reverseVoucher, rs, settings, voucherProblems, type EntryIn, type Settings } from './books.js';

/**
 * Posting from Inventory (plan §3). Accounts never writes to Inventory: it reads the full document (Inventory's
 * `accounts_docs` read operation) and posts once per document, keyed by `source_posts.source_ref` ('inv:<id>', 'pay:<id>').
 * The same document again (a replayed event, a rebuild) is skipped; an invoice whose IRN was cancelled, or that was voided,
 * gets a reversal voucher once.
 */
export interface InvLine { lineNo: number; description: string; hsn: string | null; uqc: string | null; uom: string | null; qty: string; isService: boolean; rate: string; taxable: string; cgst: string; sgst: string; igst: string; cess: string }
export interface InvDoc {
  id: string; number: string; type: 'invoice' | 'credit_note'; status: string; date: string; creditOf: string | null; creditOfNo: string | null; creditOfDate?: string | null; reason?: string | null;
  customerId: string; party: { name: string; code: string | null; gstin: string | null; stateCode: string | null };
  pos: string; sellerState: string | null; sellerGstin?: string | null; supplyType?: string | null;
  taxable: string; cgst: string; sgst: string; igst: string; cess: string; shipping: string; roundOff: string; total: string; irnStatus: string | null; lines: InvLine[];
}
export interface PayDoc { id: string; date: string; customerId: string; party: { name: string; code: string | null }; method: string; amount: string; reference: string | null; status?: string; allocations: { invoiceId: string; invoiceNo: string; amount: string }[] }

export const refOf = (kind: 'invoice' | 'payment', id: string) => `${kind === 'payment' ? 'pay' : 'inv'}:${id}`;
const dead = (d: InvDoc) => d.status === 'void' || d.irnStatus === 'cancelled';

/** The entries of a sales invoice (Dr customer, Cr Sales / Output GST / Freight / Round Off) or a credit note (mirrored). */
export function salesEntries(d: InvDoc, party: string): EntryIn[] {
  const sg = d.type === 'credit_note' ? -1n : 1n;
  const e: EntryIn[] = [{ ledgerId: party, amount: sg * paise(d.total), billRef: d.type === 'credit_note' ? (d.creditOfNo ?? d.number) : d.number }];
  const cr = (ledgerId: string, v: string) => { const p = paise(v); if (p !== 0n) e.push({ ledgerId, amount: -sg * p }); };
  cr('sales', d.taxable); cr('output_cgst', d.cgst); cr('output_sgst', d.sgst); cr('output_igst', d.igst); cr('output_cess', d.cess); cr('freight', d.shipping); cr('round_off', d.roundOff);
  return e;
}
/** A receipt: Dr cash / bank, Cr the customer — one line per invoice it settles, the rest on account (an advance). */
export function receiptEntries(p: PayDoc, party: string, s: Settings): EntryIn[] {
  const amt = paise(p.amount);
  const bank = s.receiptLedgers[p.method] ?? (p.method === 'cash' ? 'cash' : 'bank');
  const e: EntryIn[] = [{ ledgerId: bank, amount: amt }];
  let left = amt;
  for (const a of p.allocations) { const x = paise(a.amount); if (x <= 0n) continue; e.push({ ledgerId: party, amount: -x, billRef: a.invoiceNo || null }); left -= x; }
  if (left > 0n) e.push({ ledgerId: party, amount: -left, billRef: null });
  if (left < 0n) throw new HttpError(422, 'over_allocated', 'More is allocated to invoices than was received');
  return e;
}

export type Outcome = { status: 'posted' | 'duplicate' | 'skipped' | 'reversed' | 'waiting'; voucherId?: string | null; reason?: string };

async function track(rec: Records, ref: string, row: Row) {
  if (await rec.get('source_posts', ref)) await rec.update('source_posts', { source_ref: ref }, { ...row, updated_at: new Date() });
  else await rec.insert('source_posts', { source_ref: ref, ...row, updated_at: new Date() });
}

/** One invoice / credit note: post it once, reverse it once when it became void / IRN-cancelled. */
export async function applyInvoice(rec: Records, d: InvDoc, by: string | null = null): Promise<Outcome> {
  const ref = refOf('invoice', d.id);
  await rec.lock(`acc-src:${ref}`);
  const s = await settings(rec);
  if (!s.booksStart) return { status: 'waiting', reason: 'Accounts is not set up yet (books start date)' };
  const cur = await rec.get('source_posts', ref, { forUpdate: true });
  if (cur) {
    if (cur.status === 'posted' && dead(d)) {
      const r = await reverseVoucher(rec, cur.voucher_id as string, { reason: d.irnStatus === 'cancelled' ? 'IRN cancelled on the e-invoice portal' : 'invoice voided in Inventory', by, auto: true });
      await track(rec, ref, { status: 'reversed', reversal_id: r.id, doc: d as unknown as Row[string], reason: d.irnStatus === 'cancelled' ? 'irn_cancelled' : 'void' });
      return { status: 'reversed', voucherId: r.id };
    }
    return { status: 'duplicate', voucherId: (cur.voucher_id as string) ?? null };
  }
  const base = { kind: d.type, doc_date: d.date, doc_no: d.number, amount: rs(paise(d.total)), doc: d as unknown as Row[string], voucher_id: null, reversal_id: null };
  if (d.date < s.booksStart) { await track(rec, ref, { ...base, status: 'skipped', reason: 'before_books_start' }); return { status: 'skipped', reason: 'before the books start' }; }
  if (dead(d)) { await track(rec, ref, { ...base, status: 'skipped', reason: d.irnStatus === 'cancelled' ? 'irn_cancelled' : 'void' }); return { status: 'skipped', reason: 'void / IRN cancelled' }; }
  const party = await customerLedger(rec, d.customerId, d.party);
  const entries = salesEntries(d, party);
  const problems = voucherProblems({ entries });
  if (problems.length) throw new HttpError(422, 'unbalanced', `${d.number}: ${problems.join('; ')} (total is not taxable + GST + shipping + round-off)`);
  const v = await postVoucher(rec, { type: d.type === 'credit_note' ? 'credit_note' : 'sales', date: d.date, auto: true, source: 'inventory', sourceRef: ref, createdBy: by, entries,
    narration: d.type === 'credit_note' ? `Credit note ${d.number} against ${d.creditOfNo ?? '?'} — ${d.party.name}${d.reason ? `: ${d.reason}` : ''}` : `Invoice ${d.number} — ${d.party.name}` });
  await track(rec, ref, { ...base, status: 'posted', voucher_id: v.id, reason: v.note });
  return { status: 'posted', voucherId: v.id };
}

export async function applyPayment(rec: Records, p: PayDoc, by: string | null = null): Promise<Outcome> {
  const ref = refOf('payment', p.id);
  await rec.lock(`acc-src:${ref}`);
  const s = await settings(rec);
  if (!s.booksStart) return { status: 'waiting', reason: 'Accounts is not set up yet (books start date)' };
  const cur = await rec.get('source_posts', ref, { forUpdate: true });
  if (cur) return { status: 'duplicate', voucherId: (cur.voucher_id as string) ?? null };
  const base = { kind: 'payment', doc_date: p.date, doc_no: p.reference, amount: rs(paise(p.amount)), doc: p as unknown as Row[string], voucher_id: null, reversal_id: null };
  if (p.date < s.booksStart) { await track(rec, ref, { ...base, status: 'skipped', reason: 'before_books_start' }); return { status: 'skipped', reason: 'before the books start' }; }
  const party = await customerLedger(rec, p.customerId, p.party);
  const v = await postVoucher(rec, { type: 'receipt', date: p.date, auto: true, source: 'inventory', sourceRef: ref, createdBy: by, entries: receiptEntries(p, party, s),
    narration: `Receipt (${p.method}) from ${p.party.name}${p.reference ? ` — ${p.reference}` : ''}${p.allocations.length ? ` against ${p.allocations.map((a) => a.invoiceNo).join(', ')}` : ' on account'}` });
  await track(rec, ref, { ...base, status: 'posted', voucher_id: v.id, reason: v.note });
  return { status: 'posted', voucherId: v.id };
}

/** The event log row for one delivered event (failed ones keep what is needed to retry). */
export async function logEvent(rec: Records, e: { eventId: string; type: string; sourceRef: string | null; payload: unknown }, o: Outcome | { status: 'failed'; error: string }) {
  const now = new Date();
  const row = { type: e.type, source_ref: e.sourceRef, status: o.status, voucher_id: 'voucherId' in o ? o.voucherId ?? null : null, error: 'error' in o ? o.error.slice(0, 500) : ('reason' in o ? o.reason ?? null : null), payload: (e.payload ?? null) as Row[string], updated_at: now };
  const cur = await rec.get('event_log', e.eventId);
  if (cur) await rec.update('event_log', { event_id: e.eventId }, { ...row, attempts: Number(cur.attempts ?? 0) + 1 });
  else await rec.insert('event_log', { event_id: e.eventId, ...row, attempts: 1, created_at: now });
}

/** What an event names: the document to fetch. */
export function docOfEvent(type: string, payload: Record<string, unknown>): { kind: 'invoice' | 'payment'; id: string } | null {
  if ((type === 'invoice.created' || type === 'invoice.credit_note_created' || type === 'invoice.irn_cancelled') && typeof payload.invoiceId === 'string') return { kind: 'invoice', id: payload.invoiceId };
  if (type === 'payment.received' && typeof payload.paymentId === 'string') return { kind: 'payment', id: payload.paymentId };
  return null;
}
export const newEventId = () => `manual:${uuidv7()}`;

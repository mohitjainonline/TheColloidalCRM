import type { Records } from '@crm/app-sdk';
import { formatScaled, parseScaled } from './money.js';

/**
 * N3: what the Accounts app reads from Inventory (read only; Accounts never writes here). Event payloads are thin, so
 * Accounts fetches the full documents by id (an event) or by date range ("Rebuild from Inventory", back-fill), and the
 * totals for its Checks screen. Amounts are strings with 2 decimals, dates YYYY-MM-DD (the business day Inventory used).
 */
export const dayOf = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const json = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : typeof v === 'string' && v ? JSON.parse(v) as Record<string, unknown> : {});
const m = (v: unknown) => formatScaled(parseScaled(String(v ?? '0') || '0', 2), 2);
const s = (v: unknown) => (v === null || v === undefined ? null : String(v));

export async function invoiceDocs(rec: Records, where: { ids?: string[]; from?: string; to?: string; offset?: number; limit: number }) {
  const w: Record<string, unknown> = {};
  if (where.ids) w.id = { in: where.ids.length ? where.ids : ['00000000-0000-0000-0000-000000000000'] };
  const rows = (await rec.find('invoices', w as never, { orderBy: [['issue_date', 'asc'], ['created_at', 'asc'], ['id', 'asc']] }))
    .filter((r) => (!where.from || dayOf(r.issue_date)! >= where.from) && (!where.to || dayOf(r.issue_date)! <= where.to));
  const pageRows = rows.slice(where.offset ?? 0, (where.offset ?? 0) + where.limit);
  const ids = pageRows.map((r) => r.id as string);
  const lines = ids.length ? await rec.find('invoice_lines', { invoice_id: { in: ids } }, { orderBy: [['line_no', 'asc']] }) : [];
  const origIds = [...new Set(pageRows.map((r) => r.credit_of as string | null).filter((x): x is string => !!x))];
  const orig = new Map((origIds.length ? await rec.find('invoices', { id: { in: origIds } }) : []).map((r) => [r.id as string, r]));
  const data = pageRows.map((r) => {
    const b = json(r.buyer_snapshot), sel = json(r.seller_snapshot);
    const o = r.credit_of ? orig.get(r.credit_of as string) : undefined;
    return {
      id: r.id as string, number: r.invoice_no as string, type: r.type as 'invoice' | 'credit_note', status: r.status as string, date: dayOf(r.issue_date)!,
      creditOf: s(r.credit_of), creditOfNo: o ? String(o.invoice_no) : null, creditOfDate: o ? dayOf(o.issue_date) : null, reason: s(r.note_reason),
      customerId: r.customer_id as string, party: { name: String(b.name ?? ''), code: s(b.code), gstin: s(b.gstin), stateCode: s(b.state_code) ?? s(r.place_of_supply) },
      pos: String(r.place_of_supply ?? ''), sellerState: s(sel.state), sellerGstin: s(sel.gstin), supplyType: s(r.supply_type),
      taxable: m(r.taxable_value), cgst: m(r.cgst), sgst: m(r.sgst), igst: m(r.igst), cess: m(r.cess), shipping: m(r.shipping_charge), roundOff: m(r.round_off), total: m(r.total),
      irnStatus: s(r.irn_status), createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : s(r.created_at),
      lines: lines.filter((l) => l.invoice_id === r.id).map((l) => ({ lineNo: Number(l.line_no), description: String(l.description ?? ''), hsn: s(l.hsn_sac), uqc: s(l.uqc), uom: s(l.uom), qty: String(l.qty ?? '0'),
        isService: l.is_service === true || l.is_service === 'true', rate: String(l.tax_rate ?? '0'), taxable: m(l.taxable_value), cgst: m(l.cgst), sgst: m(l.sgst), igst: m(l.igst), cess: m(l.cess_amt) }))
    };
  });
  return { data, total: rows.length };
}

export async function paymentDocs(rec: Records, where: { ids?: string[]; from?: string; to?: string; offset?: number; limit: number }, partyName: (customerId: string) => Promise<{ name: string; code: string | null }>) {
  // the payment's business day is the one its ledger row has (Inventory dated it in the workspace's time zone)
  const lw: Record<string, unknown> = { ref_type: 'payment', entry_type: 'payment' };
  if (where.ids) lw.ref_id = { in: where.ids.length ? where.ids : ['00000000-0000-0000-0000-000000000000'] };
  const led = (await rec.find('ledger_entries', lw as never, { orderBy: [['entry_date', 'asc'], ['created_at', 'asc'], ['id', 'asc']] }))
    .filter((r) => (!where.from || dayOf(r.entry_date)! >= where.from) && (!where.to || dayOf(r.entry_date)! <= where.to));
  const pageRows = led.slice(where.offset ?? 0, (where.offset ?? 0) + where.limit);
  const ids = pageRows.map((r) => r.ref_id as string);
  const pays = new Map((ids.length ? await rec.find('payments', { id: { in: ids } }) : []).map((p) => [p.id as string, p]));
  const allocs = ids.length ? await rec.find('payment_allocations', { payment_id: { in: ids } }, { orderBy: [['created_at', 'asc'], ['id', 'asc']] }) : [];
  const invIds = [...new Set(allocs.map((a) => a.invoice_id as string))];
  const invs = new Map((invIds.length ? await rec.find('invoices', { id: { in: invIds } }) : []).map((i) => [i.id as string, i]));
  const data = [];
  for (const l of pageRows) {
    const p = pays.get(l.ref_id as string);
    if (!p) continue;
    data.push({ id: p.id as string, date: dayOf(l.entry_date)!, customerId: p.customer_id as string, party: await partyName(p.customer_id as string), method: String(p.method), amount: m(p.amount),
      reference: s(p.provider_ref), status: String(p.status ?? 'captured'),
      allocations: allocs.filter((a) => a.payment_id === p.id).map((a) => ({ invoiceId: a.invoice_id as string, invoiceNo: String(invs.get(a.invoice_id as string)?.invoice_no ?? ''), amount: m(a.amount) })) });
  }
  return { data, total: led.length };
}

/** Inventory's own totals for a date range (the Accounts Checks screen compares its books with these). */
export async function accountsTotals(rec: Records, from: string, to: string) {
  const inRange = (d: unknown) => { const x = dayOf(d)!; return x >= from && x <= to; };
  const p = (v: unknown) => parseScaled(String(v ?? '0') || '0', 2);
  let sales = 0n, notes = 0n, gst = 0n, receipts = 0n, receivable = 0n;
  for (const i of (await rec.find('invoices', { status: { ne: 'void' } })).filter((r) => inRange(r.issue_date))) {
    // an invoice whose IRN was cancelled is not a supply any more (Accounts reverses it)
    if (i.irn_status === 'cancelled') continue;
    const tax = p(i.cgst) + p(i.sgst) + p(i.igst) + p(i.cess);
    if (i.type === 'credit_note') { notes += p(i.total); gst -= tax; } else { sales += p(i.total); gst += tax; }
  }
  for (const e of (await rec.find('ledger_entries', {})).filter((r) => inRange(r.entry_date))) {
    receivable += p(e.debit) - p(e.credit);
    if (e.ref_type === 'payment' && e.entry_type === 'payment') receipts += p(e.credit);
  }
  return { from, to, sales: formatScaled(sales, 2), creditNotes: formatScaled(notes, 2), netSales: formatScaled(sales - notes, 2), outputGst: formatScaled(gst, 2), receipts: formatScaled(receipts, 2), receivableMovement: formatScaled(receivable, 2) };
}

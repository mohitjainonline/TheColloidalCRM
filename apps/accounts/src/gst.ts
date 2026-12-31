import type { Records } from '@crm/app-sdk';
import { paise, rs, settings } from './books.js';
import type { InvDoc } from './inventory.js';

/**
 * GST returns from the books (plan §1, A5). Built from the Inventory documents Accounts posted (`source_posts.doc`, the
 * invoice as it was posted; reversed = IRN cancelled / void → counted as cancelled in "documents issued") and from the
 * bills entered here.
 *
 * NOT VERIFIED against an official source (the GST portal / offline tool pages could not be opened from this server on
 * 2026-12-31). Taken from the publicly known GSTR-1 offline-tool JSON layout; check with the current offline tool and a
 * CA before the first real upload:
 *  - top-level keys gstin, fp (MMYYYY), version, hash; section keys b2b / b2cl / b2cs / cdnr / cdnur / hsn / doc_issue
 *  - item layout itms[].num + itm_det { rt, txval, iamt, camt, samt, csamt }; dates dd-mm-yyyy; inv_typ "R"; rchrg "N"
 *  - B2CL limit: inter-state invoice to an unregistered buyer above Rs 1,00,000 (was 2,50,000 before 1 Aug 2024) — a setting
 *  - HSN summary split into B2B and B2C (hsn_b2b / hsn_b2c, from 2025) — the older single "data" list is not written
 *  - doc_issue doc_num 1 = invoices for outward supply, 5 = credit notes
 *  - credit notes: cdnr (registered) / cdnur typ "B2CL" (unregistered, against a B2CL invoice); a note against a B2CS
 *    invoice is netted in b2cs (negative values)
 * GSTR-3B: table numbers 3.1(a), 3.1(c), 3.1(d), 3.2, 4(A)(3), 4(A)(5), 4(B)(1) as on the form in 2025; blocked ITC is
 * shown in 4(A)(5) and reversed in 4(B)(1) — confirm with the CA.
 */
export const GST_UNVERIFIED = 'Format not verified against the official GST offline tool on 2026-12-31 — check with the current tool and your CA before uploading.';

const ddmmyyyy = (d: string) => `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}`;
const num = (p: bigint) => Number(rs(p));
const rateKey = (r: string) => String(Number(r));

export function periodOf(month: string): { from: string; to: string; fp: string } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}`, fp: `${String(m).padStart(2, '0')}${y}` };
}

interface Agg { txval: bigint; iamt: bigint; camt: bigint; samt: bigint; csamt: bigint }
const zero = (): Agg => ({ txval: 0n, iamt: 0n, camt: 0n, samt: 0n, csamt: 0n });
const addTo = (a: Agg, l: { taxable: string; igst: string; cgst: string; sgst: string; cess: string }, sg = 1n) => { a.txval += sg * paise(l.taxable); a.iamt += sg * paise(l.igst); a.camt += sg * paise(l.cgst); a.samt += sg * paise(l.sgst); a.csamt += sg * paise(l.cess); };
const itmDet = (rt: string, a: Agg, inter: boolean) => ({ rt: Number(rt), txval: num(a.txval), iamt: num(a.iamt), ...(inter ? {} : { camt: num(a.camt), samt: num(a.samt) }), csamt: num(a.csamt) });
function itms(d: InvDoc) {
  const by = new Map<string, Agg>();
  for (const l of d.lines) { const k = rateKey(l.rate); const a = by.get(k) ?? zero(); addTo(a, l); by.set(k, a); }
  const inter = d.lines.some((l) => paise(l.igst) !== 0n) || (!!d.sellerState && d.pos !== d.sellerState);
  return [...by.entries()].map(([rt, a], i) => ({ num: i + 1, itm_det: itmDet(rt, a, inter) }));
}

export async function docsFor(rec: Records, from: string, to: string) {
  const rows = (await rec.find('source_posts', { doc_date: { gte: from } } as never)).filter((r) => String(r.doc_date) <= to && r.kind !== 'payment');
  const docs = rows.map((r) => ({ status: r.status as string, doc: (typeof r.doc === 'string' ? JSON.parse(r.doc) : r.doc) as InvDoc }));
  docs.sort((a, b) => a.doc.number.localeCompare(b.doc.number));
  return docs;
}

/** GSTR-1 for a month: the JSON for the offline tool plus the same rows for the spreadsheet. */
export async function gstr1(rec: Records, month: string, ws: { gstin: string | null; stateCode: string | null }) {
  const { from, to, fp } = periodOf(month);
  const s = await settings(rec);
  const ours = s.businessState ?? ws.stateCode;
  const docs = await docsFor(rec, from, to);
  const live = docs.filter((d) => d.status === 'posted').map((d) => d.doc);
  const limit = BigInt(Math.round(s.b2clLimit * 100));
  const inter = (d: InvDoc) => !!(d.pos && (d.sellerState ?? ours) && d.pos !== (d.sellerState ?? ours));
  const isB2B = (d: InvDoc) => !!d.party.gstin;
  const isB2CL = (d: InvDoc) => !isB2B(d) && inter(d) && paise(d.total) > limit;
  // a credit note follows its invoice: B2B → CDNR; B2CL → CDNUR; B2CS → netted in B2CS. The invoice is looked up in the books (any month).
  const allInv = new Map((await rec.find('source_posts', { kind: 'invoice' })).map((r) => { const d = (typeof r.doc === 'string' ? JSON.parse(r.doc) : r.doc) as InvDoc; return [d.id, d]; }));
  const noteKind = (n: InvDoc): 'cdnr' | 'cdnur' | 'b2cs' => { if (isB2B(n)) return 'cdnr'; const o = n.creditOf ? allInv.get(n.creditOf) : undefined; return o && isB2CL(o) ? 'cdnur' : 'b2cs'; };

  const b2b = new Map<string, unknown[]>(), b2cl = new Map<string, unknown[]>(), cdnr = new Map<string, unknown[]>();
  const b2cs = new Map<string, Agg & { sply: string; pos: string; rt: string }>();
  const cdnur: unknown[] = [];
  const hsn = { b2b: new Map<string, Agg & { hsn: string; desc: string; uqc: string; qty: number; rt: string }>(), b2c: new Map<string, Agg & { hsn: string; desc: string; uqc: string; qty: number; rt: string }>() };
  const rowsX: Record<string, (string | number)[][]> = { b2b: [], b2cl: [], b2cs: [], cdnr: [], cdnur: [], hsn: [], docs: [] };
  const toHsn = (d: InvDoc, sg: bigint) => {
    const book = isB2B(d) ? hsn.b2b : hsn.b2c;
    for (const l of d.lines) {
      const k = `${l.hsn ?? ''}|${rateKey(l.rate)}|${l.uqc ?? ''}`;
      const h = book.get(k) ?? { ...zero(), hsn: l.hsn ?? '', desc: l.description.slice(0, 30), uqc: l.uqc ?? (l.isService ? 'NA' : 'OTH'), qty: 0, rt: rateKey(l.rate) };
      addTo(h, l, sg); h.qty += Number(sg) * Number(l.qty); book.set(k, h);
    }
  };
  for (const d of live) {
    const val = num(paise(d.total));
    if (d.type === 'invoice') {
      toHsn(d, 1n);
      if (isB2B(d)) {
        const list = b2b.get(d.party.gstin!) ?? [];
        list.push({ inum: d.number, idt: ddmmyyyy(d.date), val, pos: d.pos, rchrg: 'N', inv_typ: 'R', itms: itms(d) }); b2b.set(d.party.gstin!, list);
        rowsX.b2b!.push([d.party.gstin!, d.party.name, d.number, ddmmyyyy(d.date), val, d.pos, 'N', 'Regular', ...sumRow(d)]);
      } else if (isB2CL(d)) {
        const list = b2cl.get(d.pos) ?? [];
        list.push({ inum: d.number, idt: ddmmyyyy(d.date), val, itms: itms(d) }); b2cl.set(d.pos, list);
        rowsX.b2cl!.push([d.number, ddmmyyyy(d.date), val, d.pos, ...sumRow(d)]);
      } else addB2cs(b2cs, d, inter(d), 1n);
    } else {
      toHsn(d, -1n);
      const k = noteKind(d);
      const nt = { ntty: 'C', nt_num: d.number, nt_dt: ddmmyyyy(d.date), val, pos: d.pos, rchrg: 'N', inv_typ: 'R', itms: itms(d) };
      if (k === 'cdnr') { const list = cdnr.get(d.party.gstin!) ?? []; list.push(nt); cdnr.set(d.party.gstin!, list); rowsX.cdnr!.push([d.party.gstin!, d.party.name, d.number, ddmmyyyy(d.date), 'C', val, d.pos, d.creditOfNo ?? '', ...sumRow(d)]); }
      else if (k === 'cdnur') { cdnur.push({ typ: 'B2CL', ntty: 'C', nt_num: d.number, nt_dt: ddmmyyyy(d.date), val, pos: d.pos, itms: itms(d) }); rowsX.cdnur!.push(['B2CL', d.number, ddmmyyyy(d.date), 'C', val, d.pos, d.creditOfNo ?? '', ...sumRow(d)]); }
      else addB2cs(b2cs, d, inter(d), -1n);
    }
  }
  const b2csOut = [...b2cs.values()].filter((a) => a.txval || a.iamt || a.camt || a.samt || a.csamt).map((a) => ({ sply_ty: a.sply, pos: a.pos, typ: 'OE', ...itmDet(a.rt, a, a.sply === 'INTER') }));
  for (const a of b2csOut) rowsX.b2cs!.push([a.sply_ty, a.pos, a.rt, a.txval, a.iamt, a.camt ?? 0, a.samt ?? 0, a.csamt]);
  const hsnOut = (m: typeof hsn.b2b) => [...m.values()].map((h, i) => ({ num: i + 1, hsn_sc: h.hsn, desc: h.desc, uqc: h.uqc, qty: Math.round(h.qty * 1000) / 1000, rt: Number(h.rt), txval: num(h.txval), iamt: num(h.iamt), camt: num(h.camt), samt: num(h.samt), csamt: num(h.csamt) }));
  const hb2b = hsnOut(hsn.b2b), hb2c = hsnOut(hsn.b2c);
  for (const [t, list] of [['B2B', hb2b], ['B2C', hb2c]] as const) for (const h of list) rowsX.hsn!.push([t, h.hsn_sc, h.desc, h.uqc, h.qty, h.rt, h.txval, h.iamt, h.camt, h.samt, h.csamt]);
  // documents issued: per series, first / last number, total, cancelled (void / IRN cancelled)
  const series = (type: 'invoice' | 'credit_note') => {
    const ds = docs.filter((d) => d.doc.type === type);
    if (!ds.length) return null;
    const nums = ds.map((d) => d.doc.number).sort();
    const cancel = ds.filter((d) => d.status !== 'posted').length;
    return { num: 1, from: nums[0]!, to: nums[nums.length - 1]!, totnum: ds.length, cancel, net_issue: ds.length - cancel };
  };
  const docDet = [] as unknown[];
  const si = series('invoice'), sc = series('credit_note');
  if (si) { docDet.push({ doc_num: 1, docs: [si] }); rowsX.docs!.push(['Invoices for outward supply', si.from, si.to, si.totnum, si.cancel]); }
  if (sc) { docDet.push({ doc_num: 5, docs: [sc] }); rowsX.docs!.push(['Credit Note', sc.from, sc.to, sc.totnum, sc.cancel]); }

  const json: Record<string, unknown> = { gstin: ws.gstin ?? '', fp, version: 'GST3.2', hash: 'hash' };
  if (b2b.size) json.b2b = [...b2b.entries()].map(([ctin, inv]) => ({ ctin, inv }));
  if (b2cl.size) json.b2cl = [...b2cl.entries()].map(([pos, inv]) => ({ pos, inv }));
  if (b2csOut.length) json.b2cs = b2csOut;
  if (cdnr.size) json.cdnr = [...cdnr.entries()].map(([ctin, nt]) => ({ ctin, nt }));
  if (cdnur.length) json.cdnur = cdnur;
  if (hb2b.length || hb2c.length) json.hsn = { ...(hb2b.length ? { hsn_b2b: hb2b } : {}), ...(hb2c.length ? { hsn_b2c: hb2c } : {}) };
  if (docDet.length) json.doc_issue = { doc_det: docDet };

  // totals for the checks: taxable of B2B + B2C (net of notes) must equal the HSN summary
  const tx = (a: { txval: number }[]) => a.reduce((x, r) => x + Math.round(r.txval * 100), 0);
  const docsTaxable = live.reduce((a, d) => a + (d.type === 'invoice' ? 1n : -1n) * paise(d.taxable), 0n);
  const hsnTaxable = BigInt(tx(hb2b) + tx(hb2c));
  return { month, from, to, json, rows: rowsX, totals: { documentsTaxable: rs(docsTaxable), hsnTaxable: rs(hsnTaxable), match: docsTaxable === hsnTaxable, invoices: live.filter((d) => d.type === 'invoice').length, creditNotes: live.filter((d) => d.type === 'credit_note').length }, warning: GST_UNVERIFIED };
}
function sumRow(d: InvDoc): number[] { return [num(paise(d.taxable)), num(paise(d.igst)), num(paise(d.cgst)), num(paise(d.sgst)), num(paise(d.cess))]; }
function addB2cs(m: Map<string, Agg & { sply: string; pos: string; rt: string }>, d: InvDoc, inter: boolean, sg: bigint) {
  for (const l of d.lines) {
    const k = `${inter ? 'INTER' : 'INTRA'}|${d.pos}|${rateKey(l.rate)}`;
    const a = m.get(k) ?? { ...zero(), sply: inter ? 'INTER' : 'INTRA', pos: d.pos, rt: rateKey(l.rate) };
    addTo(a, l, sg); m.set(k, a);
  }
}

/** GSTR-3B summary for a month: 3.1 outward (and inward under reverse charge), 3.2 inter-state to unregistered, 4 ITC. */
export async function gstr3b(rec: Records, month: string, ws: { stateCode: string | null }) {
  const { from, to } = periodOf(month);
  const s = await settings(rec);
  const ours = s.businessState ?? ws.stateCode;
  const live = (await docsFor(rec, from, to)).filter((d) => d.status === 'posted').map((d) => d.doc);
  const a31 = zero(), c31 = zero(), d31 = zero();
  const by32 = new Map<string, { pos: string; txval: bigint; iamt: bigint }>();
  for (const d of live) {
    const sg = d.type === 'invoice' ? 1n : -1n;
    const inter = !!(d.pos && (d.sellerState ?? ours) && d.pos !== (d.sellerState ?? ours));
    for (const l of d.lines) {
      if (Number(l.rate) > 0) addTo(a31, l, sg); else addTo(c31, l, sg);
      if (!d.party.gstin && inter && Number(l.rate) > 0) { const x = by32.get(d.pos) ?? { pos: d.pos, txval: 0n, iamt: 0n }; x.txval += sg * paise(l.taxable); x.iamt += sg * paise(l.igst); by32.set(d.pos, x); }
    }
  }
  const bills = (await rec.find('bills', { bill_date: { gte: from } } as never)).filter((b) => String(b.bill_date) <= to && b.status === 'posted');
  const itcOther = zero(), itcRcm = zero(), blocked = zero();
  for (const b of bills) {
    const lines = await rec.find('bill_lines', { bill_id: b.id as string });
    for (const l of lines) {
      const row = { taxable: String(l.taxable), igst: String(l.igst), cgst: String(l.cgst), sgst: String(l.sgst), cess: String(l.cess) };
      if (b.reverse_charge === true || b.reverse_charge === 'true') addTo(d31, row);
      if (l.itc === 'blocked') addTo(blocked, row);
      else if (b.reverse_charge === true || b.reverse_charge === 'true') addTo(itcRcm, row);
      else addTo(itcOther, row);
    }
  }
  const tax = (a: Agg) => ({ taxable: rs(a.txval), igst: rs(a.iamt), cgst: rs(a.camt), sgst: rs(a.samt), cess: rs(a.csamt) });
  const taxOnly = (a: Agg) => ({ igst: rs(a.iamt), cgst: rs(a.camt), sgst: rs(a.samt), cess: rs(a.csamt) });
  const allItc = { ...zero(), iamt: itcOther.iamt + itcRcm.iamt + blocked.iamt, camt: itcOther.camt + itcRcm.camt + blocked.camt, samt: itcOther.samt + itcRcm.samt + blocked.samt, csamt: itcOther.csamt + itcRcm.csamt + blocked.csamt };
  const net = { ...zero(), iamt: itcOther.iamt + itcRcm.iamt, camt: itcOther.camt + itcRcm.camt, samt: itcOther.samt + itcRcm.samt, csamt: itcOther.csamt + itcRcm.csamt };
  const payable = { igst: rs(a31.iamt - net.iamt), cgst: rs(a31.camt - net.camt), sgst: rs(a31.samt - net.samt), cess: rs(a31.csamt - net.csamt) };
  return {
    month, from, to,
    t31: { a: tax(a31), c: tax(c31), d: tax(d31) },
    t32: [...by32.values()].map((x) => ({ pos: x.pos, taxable: rs(x.txval), igst: rs(x.iamt) })),
    t4: { a3: taxOnly(itcRcm), a5: taxOnly({ ...itcOther, iamt: itcOther.iamt + blocked.iamt, camt: itcOther.camt + blocked.camt, samt: itcOther.samt + blocked.samt, csamt: itcOther.csamt + blocked.csamt }), totalAvailable: taxOnly(allItc), b1: taxOnly(blocked), net: taxOnly(net) },
    payableAfterItc: payable, rcmPayableInCash: taxOnly(d31),
    warning: `${GST_UNVERIFIED} Blocked ITC (section 17(5)) is shown in 4(A)(5) and reversed in 4(B)(1).`
  };
}

// ------------------------------------------------------------------ spreadsheet output (no libraries)
const xmlEsc = (v: unknown) => String(v ?? '').replace(/[^\t\n\r -퟿-�]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** An Excel workbook (SpreadsheetML 2003, opens in Excel / LibreOffice / Google Sheets) with one sheet per table. */
export function workbook(sheets: { name: string; head: string[]; rows: (string | number)[][] }[]): string {
  const cell = (v: string | number) => (typeof v === 'number' ? `<Cell><Data ss:Type="Number">${v}</Data></Cell>` : `<Cell><Data ss:Type="String">${xmlEsc(v)}</Data></Cell>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<?mso-application progid="Excel.Sheet"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">\n` +
    sheets.map((s) => `<Worksheet ss:Name="${xmlEsc(s.name.slice(0, 31))}"><Table>\n<Row>${s.head.map(cell).join('')}</Row>\n${s.rows.map((r) => `<Row>${r.map(cell).join('')}</Row>`).join('\n')}\n</Table></Worksheet>`).join('\n') + '\n</Workbook>\n';
}
/** CSV with a guard against spreadsheet formulas in text cells. */
export function csv(head: string[], rows: (string | number)[][]): string {
  const c = (v: string | number) => { if (typeof v === 'number') return String(v); let s = String(v ?? ''); if (/^[=+\-@]/.test(s)) s = `'${s}`; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [head, ...rows].map((r) => r.map(c).join(',')).join('\n') + '\n';
}
const tax5 = ['Taxable value', 'IGST', 'CGST', 'SGST', 'Cess'];
export const GSTR1_HEADS: Record<string, string[]> = {
  b2b: ['GSTIN of recipient', 'Receiver name', 'Invoice number', 'Invoice date', 'Invoice value', 'Place of supply', 'Reverse charge', 'Invoice type', ...tax5],
  b2cl: ['Invoice number', 'Invoice date', 'Invoice value', 'Place of supply', ...tax5],
  b2cs: ['Type', 'Place of supply', 'Rate', 'Taxable value', 'IGST', 'CGST', 'SGST', 'Cess'],
  cdnr: ['GSTIN of recipient', 'Receiver name', 'Note number', 'Note date', 'Note type', 'Note value', 'Place of supply', 'Against invoice', ...tax5],
  cdnur: ['UR type', 'Note number', 'Note date', 'Note type', 'Note value', 'Place of supply', 'Against invoice', ...tax5],
  hsn: ['B2B / B2C', 'HSN', 'Description', 'UQC', 'Total quantity', 'Rate', 'Taxable value', 'IGST', 'CGST', 'SGST', 'Cess'],
  docs: ['Nature of document', 'Sr. no. from', 'Sr. no. to', 'Total number', 'Cancelled']
};
export type Gstr1 = Awaited<ReturnType<typeof gstr1>>;
export const gstr1Workbook = (g: Gstr1) => workbook(Object.keys(GSTR1_HEADS).map((k) => ({ name: k, head: GSTR1_HEADS[k]!, rows: g.rows[k] ?? [] })));

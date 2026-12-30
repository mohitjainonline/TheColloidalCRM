import { HttpError, type Records } from '@crm/app-sdk';
import { badRequest, businessDay, id, now, setting, setSetting } from './common.js';
import { formatScaled, parseScaled } from './money.js';

/**
 * N17 phase 1: "Export for Tally". Two XML files the subscriber (or their CA) imports in TallyPrime through
 * Gateway of Tally -> Import: masters first (units, stock items, ledgers), then vouchers (Sales, Credit Note, Receipt).
 * Format checked against help.tallysolutions.com (xml-integration, sample-xml, understanding-tally-xml-tags) on 2026-12-30:
 * envelope, TALLYMESSAGE, LEDGER / STOCKITEM / UNIT basics, VOUCHER with VCHTYPE + ACTION, DATE YYYYMMDD, PERSISTEDVIEW,
 * LEDGERENTRIES.LIST + ISDEEMEDPOSITIVE (debit = Yes + negative amount), ALLINVENTORYENTRIES.LIST, BILLALLOCATIONS.LIST
 * (New Ref / Agst Ref / On Account). NOT confirmed on an official page: the GST tags (GSTAPPLICABLE, GSTDETAILS.LIST,
 * PARTYGSTIN, GSTREGISTRATIONTYPE, TAXTYPE, GSTDUTYHEAD, GSTREPUOM) and ISBILLWISEON — taken from common Tally exports;
 * test on a TallyPrime install before telling subscribers it is final. Everything here is per workspace.
 */

// ------------------------------------------------------------------ settings
export interface TallyLedgers { sales: string; cgst: string; sgst: string; igst: string; cess: string; roundOff: string; freight: string; cash: string; bank: string; upi: string; gateway: string }
export interface TallySettings {
  company: string;
  ledgers: TallyLedgers;
  partyGroup: string;
  voucherTypes: { sales: string; creditNote: string; receipt: string };
  mode: 'inventory' | 'accounting';
  createLedgers: boolean;   // put the account and GST ledgers in the masters file (Tally keeps an existing one when "ignore duplicates" is chosen)
}
export const TALLY_DEFAULTS: TallySettings = {
  company: '',
  ledgers: { sales: 'Sales', cgst: 'Output CGST', sgst: 'Output SGST', igst: 'Output IGST', cess: 'Output Cess', roundOff: 'Round Off', freight: 'Freight Charges',
    cash: 'Cash', bank: 'Bank', upi: 'Bank', gateway: 'Bank' },
  partyGroup: 'Sundry Debtors',
  voucherTypes: { sales: 'Sales', creditNote: 'Credit Note', receipt: 'Receipt' },
  mode: 'inventory',
  createLedgers: true
};
export async function tallySettings(rec: Records): Promise<TallySettings> {
  const raw = await setting(rec, 'tally');
  let v: Partial<TallySettings> = {};
  try { v = raw ? JSON.parse(raw) as Partial<TallySettings> : {}; } catch { v = {}; }
  return { ...TALLY_DEFAULTS, ...v, ledgers: { ...TALLY_DEFAULTS.ledgers, ...(v.ledgers ?? {}) }, voucherTypes: { ...TALLY_DEFAULTS.voucherTypes, ...(v.voucherTypes ?? {}) } };
}
export async function saveTallySettings(rec: Records, patch: Partial<Omit<TallySettings, 'ledgers' | 'voucherTypes'>> & { ledgers?: Partial<TallyLedgers>; voucherTypes?: Partial<TallySettings['voucherTypes']> }) {
  const cur = await tallySettings(rec);
  const next: TallySettings = { ...cur, ...patch, ledgers: { ...cur.ledgers, ...(patch.ledgers ?? {}) }, voucherTypes: { ...cur.voucherTypes, ...(patch.voucherTypes ?? {}) } };
  await setSetting(rec, 'tally', JSON.stringify(next));
  return next;
}

// ------------------------------------------------------------------ XML helpers
/** Escapes text for XML and drops characters XML 1.0 does not allow (control characters). */
export function esc(v: unknown): string {
  return String(v ?? '').replace(/[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
const tag = (name: string, v: unknown) => `<${name}>${esc(v)}</${name}>`;
/** Tally's own "special" values start with &#4; (e.g. "&#4; Applicable", "&#4; Any") and are written raw. */
const special = (name: string, v: string) => `<${name}>&#4; ${esc(v)}</${name}>`;
const yn = (b: boolean) => (b ? 'Yes' : 'No');
const amt = (p: bigint) => formatScaled(p, 2);
export const tallyDate = (d: string) => d.slice(0, 10).replace(/-/g, '');

export const STATES: Record<string, string> = {
  '01': 'Jammu & Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan',
  '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya',
  '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat', '26': 'Dadra & Nagar Haveli and Daman & Diu',
  '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry', '35': 'Andaman & Nicobar Islands',
  '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh', '97': 'Other Territory'
};

function envelope(report: 'All Masters' | 'Vouchers', company: string) {
  const head = `<ENVELOPE>\n<HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>\n<BODY>\n<IMPORTDATA>\n<REQUESTDESC>${tag('REPORTNAME', report)}` +
    (company ? `<STATICVARIABLES>${tag('SVCURRENTCOMPANY', company)}</STATICVARIABLES>` : '') + `</REQUESTDESC>\n<REQUESTDATA>\n`;
  return { head, tail: `</REQUESTDATA>\n</IMPORTDATA>\n</BODY>\n</ENVELOPE>\n` };
}
const msg = (inner: string) => `<TALLYMESSAGE xmlns:UDF="TallyUDF">${inner}</TALLYMESSAGE>\n`;

// ------------------------------------------------------------------ documents (normalised from the store)
export interface Party { customerId: string; name: string; code: string | null; gstin: string | null; stateCode: string | null; line1?: string | null; line2?: string | null; city?: string | null; pincode?: string | null; legalName?: string | null }
export interface DocLine { name: string; hsn: string | null; uom: string; uqc: string | null; qty: string; taxable: bigint; taxRate: string; cessRate: string; isService: boolean }
export interface SalesDoc {
  kind: 'invoice' | 'credit_note'; id: string; number: string; date: string; createdAt: Date; party: Party; againstNo?: string | null; pos: string;
  cgst: bigint; sgst: bigint; igst: bigint; cess: bigint; shipping: bigint; roundOff: bigint; total: bigint; taxableHeader: bigint; lines: DocLine[]; narration: string;
}
export interface ReceiptDoc { id: string; number: string; date: string; createdAt: Date; party: Party; amount: bigint; method: string; allocations: { invoiceNo: string; amount: bigint }[]; reference: string | null }
export interface TallyData { sales: SalesDoc[]; receipts: ReceiptDoc[] }

export const partyLedgerName = (p: Pick<Party, 'name' | 'code'>) => (p.code ? `${p.name.trim()} (${p.code.trim()})` : p.name.trim());
export const unitName = (uom: string | null | undefined) => String(uom ?? '').trim() || 'Nos';
const bankLedger = (s: TallySettings, method: string) =>
  method === 'cash' ? s.ledgers.cash : method === 'upi' ? s.ledgers.upi : method === 'gateway' ? s.ledgers.gateway : s.ledgers.bank;

// ------------------------------------------------------------------ voucher entries + balance check
interface Entry { ledger: string; amount: bigint; party?: boolean; bills?: { name: string; type: 'New Ref' | 'Agst Ref' | 'On Account'; amount: bigint }[] }
/** Ledger entries of a sales invoice / credit note (Tally sign: debit negative). sign = -1 for an invoice (party debited), +1 for a credit note. */
function salesEntries(d: SalesDoc, s: TallySettings) {
  const inv = d.kind === 'invoice';
  const sgn = inv ? 1n : -1n;   // credit side of a sale is positive; a credit note mirrors it
  const party: Entry = { ledger: partyLedgerName(d.party), amount: -sgn * d.total, party: true,
    bills: [{ name: inv ? d.number : (d.againstNo || d.number), type: inv ? 'New Ref' : 'Agst Ref', amount: -sgn * d.total }] };
  const taxable = d.lines.reduce((a, l) => a + l.taxable, 0n);
  const others: Entry[] = [];
  const add = (ledger: string, v: bigint) => { if (v !== 0n) others.push({ ledger, amount: sgn * v }); };
  add(s.ledgers.cgst, d.cgst); add(s.ledgers.sgst, d.sgst); add(s.ledgers.igst, d.igst); add(s.ledgers.cess, d.cess);
  add(s.ledgers.freight, d.shipping); add(s.ledgers.roundOff, d.roundOff);
  return { party, taxable: sgn * taxable, others };
}
function receiptEntries(r: ReceiptDoc, s: TallySettings): Entry[] {
  const allocated = r.allocations.reduce((a, x) => a + x.amount, 0n);
  const bills: NonNullable<Entry['bills']> = r.allocations.map((x) => ({ name: x.invoiceNo, type: 'Agst Ref' as const, amount: x.amount }));
  if (r.amount - allocated > 0n) bills.push({ name: r.number, type: 'On Account', amount: r.amount - allocated });
  return [{ ledger: partyLedgerName(r.party), amount: r.amount, party: true, bills }, { ledger: bankLedger(s, r.method), amount: -r.amount }];
}

/** Plain-language problems that would make Tally refuse a voucher (debit must equal credit, names present, amounts sane). */
export function checkData(data: TallyData, s: TallySettings): { number: string; errors: string[] }[] {
  const out: { number: string; errors: string[] }[] = [];
  const need = (v: string, what: string, errs: string[]) => { if (!v.trim()) errs.push(`${what} has no Tally ledger name (Tally settings)`); };
  for (const d of data.sales) {
    const errs: string[] = [];
    const e = salesEntries(d, s);
    const sum = e.party.amount + e.taxable + e.others.reduce((a, x) => a + x.amount, 0n);
    if (sum !== 0n) errs.push(`debit and credit differ by Rs ${amt(sum < 0n ? -sum : sum)} (total ${amt(d.total)} is not lines + GST + shipping + round-off)`);
    if (d.lines.reduce((a, l) => a + l.taxable, 0n) !== d.taxableHeader) errs.push('the lines do not add up to the taxable value');
    if (!d.lines.length) errs.push('it has no lines');
    if (!d.party.name.trim()) errs.push('the customer has no name');
    if (d.total <= 0n) errs.push('the total is zero');
    need(s.ledgers.sales, 'Sales', errs);
    if (d.cgst || d.sgst) { need(s.ledgers.cgst, 'CGST', errs); need(s.ledgers.sgst, 'SGST', errs); }
    if (d.igst) need(s.ledgers.igst, 'IGST', errs);
    if (d.cess) need(s.ledgers.cess, 'Cess', errs);
    if (d.shipping) need(s.ledgers.freight, 'Shipping', errs);
    if (d.roundOff) need(s.ledgers.roundOff, 'Round-off', errs);
    if (d.kind === 'credit_note' && !d.againstNo) errs.push('the original invoice is missing');
    if (errs.length) out.push({ number: d.number, errors: errs });
  }
  for (const r of data.receipts) {
    const errs: string[] = [];
    const sum = receiptEntries(r, s).reduce((a, x) => a + x.amount, 0n);
    if (sum !== 0n) errs.push('debit and credit differ');
    if (r.allocations.reduce((a, x) => a + x.amount, 0n) > r.amount) errs.push('more is allocated to invoices than was received');
    if (r.amount <= 0n) errs.push('the amount is zero');
    need(bankLedger(s, r.method), `Payment method "${r.method}"`, errs);
    if (errs.length) out.push({ number: r.number, errors: errs });
  }
  return out;
}

// ------------------------------------------------------------------ masters file
function gstDetails(rate: string, cessRate: string, hsn: string | null, isService: boolean) {
  const r = parseScaled(rate || '0', 3), half = r / 2n;
  const f = (v: bigint) => formatScaled(v, 3).replace(/\.?0+$/, '') || '0';
  const rd = (head: string, v: bigint) => `<RATEDETAILS.LIST>${tag('GSTRATEDUTYHEAD', head)}${tag('GSTRATEVALUATIONTYPE', 'Based on Value')}${tag('GSTRATE', f(v))}</RATEDETAILS.LIST>`;
  return `<GSTDETAILS.LIST>${tag('APPLICABLEFROM', '20170701')}${tag('CALCULATIONTYPE', 'On Value')}${hsn ? tag('HSNCODE', hsn) : ''}` +
    `${tag('TAXABILITY', r > 0n ? 'Taxable' : 'Exempt')}${tag('GSTTYPEOFSUPPLY', isService ? 'Services' : 'Goods')}` +
    `<STATEWISEDETAILS.LIST>${special('STATENAME', 'Any')}${rd('Integrated Tax', r)}${rd('Central Tax', half)}${rd('State Tax', r - half)}${rd('Cess', parseScaled(cessRate || '0', 3))}</STATEWISEDETAILS.LIST></GSTDETAILS.LIST>`;
}
function ledgerXml(name: string, parent: string, extra = '') {
  return msg(`<LEDGER NAME="${esc(name)}" ACTION="Create"><NAME.LIST>${tag('NAME', name)}</NAME.LIST>${tag('PARENT', parent)}${extra}</LEDGER>`);
}

/** Masters: units, stock items (HSN, GST rate, UQC), party ledgers (GSTIN, state, address) and, when wanted, the account/GST ledgers. */
export function* mastersXml(data: TallyData, s: TallySettings): Generator<string> {
  const { head, tail } = envelope('All Masters', s.company);
  yield head;
  if (s.mode === 'inventory') {
    const units = new Map<string, string | null>(), items = new Map<string, DocLine>();
    for (const d of data.sales) for (const l of d.lines) {
      const u = unitName(l.uom);
      if (!units.has(u) || (!units.get(u) && l.uqc)) units.set(u, l.uqc);
      if (!items.has(l.name.trim())) items.set(l.name.trim(), l);
    }
    for (const [u, uqc] of units)
      yield msg(`<UNIT NAME="${esc(u)}" ACTION="Create">${tag('NAME', u)}${tag('ISSIMPLEUNIT', 'Yes')}${tag('DECIMALPLACES', 3)}${uqc ? tag('GSTREPUOM', uqc) : ''}</UNIT>`);
    for (const [name, l] of items)
      yield msg(`<STOCKITEM NAME="${esc(name)}" ACTION="Create"><NAME.LIST>${tag('NAME', name)}</NAME.LIST>${tag('PARENT', '')}${tag('BASEUNITS', unitName(l.uom))}` +
        `${special('GSTAPPLICABLE', 'Applicable')}${gstDetails(l.taxRate, l.cessRate, l.hsn, l.isService)}</STOCKITEM>`);
  }
  if (s.createLedgers) {
    const L = s.ledgers;
    yield ledgerXml(L.sales, 'Sales Accounts', special('GSTAPPLICABLE', 'Applicable'));
    for (const [name, head2] of [[L.cgst, 'Central Tax'], [L.sgst, 'State Tax'], [L.igst, 'Integrated Tax'], [L.cess, 'Cess']] as const)
      yield ledgerXml(name, 'Duties & Taxes', `${tag('TAXTYPE', 'GST')}${tag('GSTDUTYHEAD', head2)}`);
    yield ledgerXml(L.roundOff, 'Indirect Expenses');
    yield ledgerXml(L.freight, 'Indirect Incomes');
    yield ledgerXml(L.cash, 'Cash-in-Hand');
    for (const b of new Set([L.bank, L.upi, L.gateway])) yield ledgerXml(b, 'Bank Accounts');
  }
  const parties = new Map<string, Party>();
  for (const d of [...data.sales].reverse()) if (!parties.has(partyLedgerName(d.party))) parties.set(partyLedgerName(d.party), d.party);   // the newest address wins
  for (const r of data.receipts) if (!parties.has(partyLedgerName(r.party))) parties.set(partyLedgerName(r.party), r.party);
  for (const [name, p] of parties) {
    const addr = [p.line1, p.line2, [p.city, p.pincode].filter(Boolean).join(' ')].filter((x) => x && String(x).trim());
    const state = p.stateCode ? STATES[p.stateCode] : undefined;
    yield ledgerXml(name, s.partyGroup,
      `${tag('ISBILLWISEON', 'Yes')}<MAILINGNAME.LIST>${tag('MAILINGNAME', p.legalName || p.name)}</MAILINGNAME.LIST>` +
      (addr.length ? `<ADDRESS.LIST>${addr.map((a) => tag('ADDRESS', a)).join('')}</ADDRESS.LIST>` : '') +
      `${tag('COUNTRYNAME', 'India')}${state ? tag('LEDSTATENAME', state) : ''}${p.pincode ? tag('PINCODE', p.pincode) : ''}` +
      `${tag('GSTREGISTRATIONTYPE', p.gstin ? 'Regular' : 'Unregistered')}${p.gstin ? tag('PARTYGSTIN', p.gstin) : ''}`);
  }
  yield tail;
}

// ------------------------------------------------------------------ vouchers file
function entryXml(listTag: string, e: Entry) {
  const bills = (e.bills ?? []).map((b) => `<BILLALLOCATIONS.LIST>${tag('NAME', b.name)}${tag('BILLTYPE', b.type)}${tag('AMOUNT', amt(b.amount))}</BILLALLOCATIONS.LIST>`).join('');
  return `<${listTag}>${tag('LEDGERNAME', e.ledger)}${tag('ISDEEMEDPOSITIVE', yn(e.amount < 0n))}${e.party ? tag('ISPARTYLEDGER', 'Yes') : ''}${tag('AMOUNT', amt(e.amount))}${bills}</${listTag}>`;
}
/** Rate per unit as Tally shows it ("105.50/Ltr"): the taxable value per unit, so qty x rate = amount. */
function rateOf(l: DocLine) {
  const q = parseScaled(l.qty, 3);
  if (q === 0n) return '0.00';
  const paise = (l.taxable * 1000n * 2n + q) / (2n * q);   // half up
  return amt(paise < 0n ? -paise : paise);
}
function salesVoucher(d: SalesDoc, s: TallySettings) {
  const inv = d.kind === 'invoice';
  const vtype = inv ? s.voucherTypes.sales : s.voucherTypes.creditNote;
  const e = salesEntries(d, s);
  const state = STATES[d.pos] ?? '';
  const item = s.mode === 'inventory';
  const list = item ? 'LEDGERENTRIES.LIST' : 'ALLLEDGERENTRIES.LIST';
  let body = `<VOUCHER VCHTYPE="${esc(vtype)}" ACTION="Create" OBJVIEW="${item ? 'Invoice Voucher View' : 'Accounting Voucher View'}">` +
    `${tag('DATE', tallyDate(d.date))}${tag('VOUCHERTYPENAME', vtype)}${tag('VOUCHERNUMBER', d.number)}${tag('REFERENCE', inv ? d.number : (d.againstNo ?? ''))}` +
    `${tag('PARTYLEDGERNAME', e.party.ledger)}${tag('PARTYNAME', e.party.ledger)}${state ? tag('PLACEOFSUPPLY', state) + tag('STATENAME', state) : ''}` +
    `${d.party.gstin ? tag('PARTYGSTIN', d.party.gstin) : ''}${tag('COUNTRYOFRESIDENCE', 'India')}` +
    `${tag('PERSISTEDVIEW', item ? 'Invoice Voucher View' : 'Accounting Voucher View')}${tag('ISINVOICE', yn(item))}${tag('NARRATION', d.narration)}`;
  body += entryXml(list, e.party);
  if (item) {
    const sgn = inv ? 1n : -1n;
    for (const l of d.lines) {
      const a = sgn * l.taxable, u = unitName(l.uom), q = ` ${formatScaled(parseScaled(l.qty, 3), 3).replace(/\.?0+$/, '')} ${u}`;
      body += `<ALLINVENTORYENTRIES.LIST>${tag('STOCKITEMNAME', l.name.trim())}${tag('ISDEEMEDPOSITIVE', yn(a < 0n))}${tag('RATE', `${rateOf(l)}/${u}`)}` +
        `${tag('AMOUNT', amt(a))}${tag('ACTUALQTY', q)}${tag('BILLEDQTY', q)}` +
        `<ACCOUNTINGALLOCATIONS.LIST>${tag('LEDGERNAME', s.ledgers.sales)}${tag('ISDEEMEDPOSITIVE', yn(a < 0n))}${tag('AMOUNT', amt(a))}</ACCOUNTINGALLOCATIONS.LIST></ALLINVENTORYENTRIES.LIST>`;
    }
  } else body += entryXml(list, { ledger: s.ledgers.sales, amount: e.taxable });
  for (const o of e.others) body += entryXml(list, o);
  return msg(body + '</VOUCHER>');
}
function receiptVoucher(r: ReceiptDoc, s: TallySettings) {
  const vtype = s.voucherTypes.receipt;
  let body = `<VOUCHER VCHTYPE="${esc(vtype)}" ACTION="Create" OBJVIEW="Accounting Voucher View">${tag('DATE', tallyDate(r.date))}${tag('VOUCHERTYPENAME', vtype)}` +
    `${tag('VOUCHERNUMBER', r.number)}${tag('PARTYLEDGERNAME', partyLedgerName(r.party))}${tag('PERSISTEDVIEW', 'Accounting Voucher View')}` +
    `${tag('NARRATION', `Payment (${r.method})${r.reference ? ' ' + r.reference : ''}`)}`;
  for (const e of receiptEntries(r, s)) body += entryXml('ALLLEDGERENTRIES.LIST', e);
  return msg(body + '</VOUCHER>');
}
/** Vouchers in date order: sales invoices, credit notes and receipts. */
export function* vouchersXml(data: TallyData, s: TallySettings): Generator<string> {
  const { head, tail } = envelope('Vouchers', s.company);
  yield head;
  // same day: invoices first, then credit notes and receipts (they refer to the invoice's bill)
  const all: { date: string; k: number; n: string; x: () => string }[] = [
    ...data.sales.map((d) => ({ date: d.date, k: d.kind === 'invoice' ? 0 : 1, n: d.number, x: () => salesVoucher(d, s) })),
    ...data.receipts.map((r) => ({ date: r.date, k: 2, n: r.number, x: () => receiptVoucher(r, s) }))];
  all.sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.k !== b.k ? a.k - b.k : a.n < b.n ? -1 : a.n > b.n ? 1 : 0));
  for (const v of all) yield v.x();
  yield tail;
}

// ------------------------------------------------------------------ loading from the store (paginated)
export const MAX_DOCS = 5000;
const BATCH = 500;
export interface Window { from?: string | null; to?: string | null; createdAfter?: Date | null; createdUpto: Date }
const sc = (v: unknown) => parseScaled(String(v ?? '0'), 2);
const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v) as Record<string, any> | null; // eslint-disable-line @typescript-eslint/no-explicit-any
const dayOf = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? '')).slice(0, 10);
const inWindowCreated = (w: Window, c: unknown) => { const t = new Date(c as Date).getTime(); return t <= w.createdUpto.getTime() && (!w.createdAfter || t > w.createdAfter.getTime()); };
const tooMany = () => new HttpError(422, 'too_many', `More than ${MAX_DOCS} documents: pick a shorter date range and export in parts`);

/**
 * Invoices + credit notes (not void) and receipts of a window, read in pages. Customers without any invoice (a payment only)
 * are named through `nameOf` (core), asked for outside the store transaction by the caller.
 */
export async function loadTallyData(rec: Records, w: Window, timezone: string): Promise<{ data: TallyData; missingParties: string[] }> {
  const sales: SalesDoc[] = []; const byId = new Map<string, Record<string, unknown>>();
  const where: Record<string, unknown> = { status: { ne: 'void' } };
  if (w.from) where.issue_date = { gte: w.from };
  for (let offset = 0; ; offset += BATCH) {
    const rows = await rec.find('invoices', where as never, { orderBy: [['issue_date', 'asc'], ['invoice_no', 'asc']], limit: BATCH, offset });
    for (const r of rows) {
      if (w.to && dayOf(r.issue_date) > w.to) continue;
      if (!inWindowCreated(w, r.created_at)) continue;
      byId.set(r.id as string, r);
    }
    if (byId.size > MAX_DOCS) throw tooMany();
    if (rows.length < BATCH || (w.to && rows.length && dayOf(rows[rows.length - 1]!.issue_date) > w.to)) break;
  }
  const ids = [...byId.keys()];
  const lines = new Map<string, Record<string, unknown>[]>();
  for (let i = 0; i < ids.length; i += BATCH) {
    for (const l of await rec.find('invoice_lines', { invoice_id: { in: ids.slice(i, i + BATCH) } }, { orderBy: [['line_no', 'asc']] })) {
      const a = lines.get(l.invoice_id as string) ?? []; a.push(l); lines.set(l.invoice_id as string, a);
    }
  }
  const origNo = new Map<string, string>();
  const origIds = [...new Set([...byId.values()].map((r) => r.credit_of as string).filter(Boolean))];
  for (let i = 0; i < origIds.length; i += BATCH)
    for (const o of await rec.find('invoices', { id: { in: origIds.slice(i, i + BATCH) } })) origNo.set(o.id as string, o.invoice_no as string);
  const parties = new Map<string, Party>();
  const partyOf = (r: Record<string, unknown>): Party => {
    const b = json(r.buyer_snapshot) ?? {};
    const p: Party = { customerId: r.customer_id as string, name: String(b.name ?? ''), code: b.code ?? null, gstin: b.gstin ?? null, stateCode: b.state_code ?? b.state ?? null,
      line1: b.line1 ?? null, line2: b.line2 ?? null, city: b.city ?? null, pincode: b.pincode ?? null, legalName: b.legal_name ?? null };
    parties.set(p.customerId, p);
    return p;
  };
  for (const r of byId.values()) {
    const note = r.type === 'credit_note';
    const ls = (lines.get(r.id as string) ?? []).sort((a, b) => Number(a.line_no) - Number(b.line_no));
    sales.push({
      kind: note ? 'credit_note' : 'invoice', id: r.id as string, number: r.invoice_no as string, date: dayOf(r.issue_date), createdAt: new Date(r.created_at as Date),
      party: partyOf(r), againstNo: note ? origNo.get(r.credit_of as string) ?? null : null, pos: String(r.place_of_supply ?? ''),
      cgst: sc(r.cgst), sgst: sc(r.sgst), igst: sc(r.igst), cess: sc(r.cess), shipping: sc(r.shipping_charge), roundOff: sc(r.round_off), total: sc(r.total), taxableHeader: sc(r.taxable_value),
      lines: ls.map((l) => ({ name: String(l.description ?? ''), hsn: (l.hsn_sac as string) ?? null, uom: unitName(l.uom as string), uqc: (l.uqc as string) ?? null, qty: String(l.qty),
        taxable: sc(l.taxable_value), taxRate: String(l.tax_rate ?? '0'), cessRate: String(l.cess_rate ?? '0'), isService: l.is_service === true || l.is_service === 'true' })),
      narration: note ? `Credit note against ${origNo.get(r.credit_of as string) ?? ''}${r.note_reason ? ': ' + String(r.note_reason) : ''}` : `Invoice ${String(r.invoice_no)} from One`
    });
  }

  // receipts: paid_at is a timestamp; the business day decides the range (read a day early, filter exactly)
  const receipts: ReceiptDoc[] = [];
  const pw: Record<string, unknown> = {};
  if (w.from) pw.paid_at = { gte: new Date(Date.parse(`${w.from}T00:00:00Z`) - 86_400_000) };
  const pays: Record<string, unknown>[] = [];
  for (let offset = 0; ; offset += BATCH) {
    const rows = await rec.find('payments', pw as never, { orderBy: [['paid_at', 'asc'], ['id', 'asc']], limit: BATCH, offset });
    for (const p of rows) {
      const d = businessDay(timezone, new Date(p.paid_at as Date));
      if ((w.from && d < w.from) || (w.to && d > w.to) || !inWindowCreated(w, p.created_at) || (p.status && p.status !== 'captured')) continue;
      pays.push({ ...p, day: d });
    }
    if (pays.length + byId.size > MAX_DOCS) throw tooMany();
    if (rows.length < BATCH) break;
  }
  const pids = pays.map((p) => p.id as string);
  const allocs = new Map<string, Record<string, unknown>[]>();
  for (let i = 0; i < pids.length; i += BATCH)
    for (const a of await rec.find('payment_allocations', { payment_id: { in: pids.slice(i, i + BATCH) } }, { orderBy: [['created_at', 'asc'], ['id', 'asc']] })) {
      const x = allocs.get(a.payment_id as string) ?? []; x.push(a); allocs.set(a.payment_id as string, x);
    }
  const invNo = new Map<string, string>();
  const allocInv = [...new Set([...allocs.values()].flat().map((a) => a.invoice_id as string))];
  for (let i = 0; i < allocInv.length; i += BATCH)
    for (const r of await rec.find('invoices', { id: { in: allocInv.slice(i, i + BATCH) } })) { invNo.set(r.id as string, r.invoice_no as string); if (!parties.has(r.customer_id as string)) partyOf(r); }
  // customers with only payments in the window: their newest invoice names them, else core does (caller)
  const missing = new Set<string>();
  for (const p of pays) {
    const c = p.customer_id as string;
    if (parties.has(c)) continue;
    const last = (await rec.find('invoices', { customer_id: c }, { orderBy: [['issue_date', 'desc']], limit: 1 }))[0];
    if (last) partyOf(last); else missing.add(c);
  }
  for (const p of pays) {
    const c = p.customer_id as string;
    receipts.push({ id: p.id as string, number: `RCPT-${String(p.id).replace(/-/g, '').slice(-10).toUpperCase()}`, date: p.day as string, createdAt: new Date(p.created_at as Date),
      party: parties.get(c) ?? { customerId: c, name: '', code: null, gstin: null, stateCode: null }, amount: sc(p.amount), method: String(p.method ?? 'manual'),
      allocations: (allocs.get(p.id as string) ?? []).map((a) => ({ invoiceNo: invNo.get(a.invoice_id as string) ?? '', amount: sc(a.amount) })), reference: (p.provider_ref as string) ?? null });
  }
  return { data: { sales, receipts }, missingParties: [...missing] };
}
/** Fills in parties named by core (customers with payments but no invoice). */
export function nameParties(data: TallyData, named: Map<string, { name: string; code: string | null; gstin: string | null }>) {
  for (const r of data.receipts) if (!r.party.name) {
    const c = named.get(r.party.customerId);
    if (c) r.party = { ...r.party, name: c.name, code: c.code, gstin: c.gstin, stateCode: c.gstin ? c.gstin.slice(0, 2) : null };
  }
}

// ------------------------------------------------------------------ export history
export interface ExportRow { id: string; mode: string; from_date: string | null; to_date: string | null; created_after: Date | null; created_upto: Date; created_by: string | null; created_at: Date; counts: unknown; warnings: unknown }
export async function exportHistory(rec: Records, limit = 50): Promise<ExportRow[]> {
  return (await rec.find('tally_exports', {}, { orderBy: [['created_at', 'desc']], limit })).map((r) => ({ ...r, counts: json(r.counts), warnings: json(r.warnings) })) as unknown as ExportRow[];
}
export const windowOf = (e: ExportRow): Window => ({ from: e.from_date ? dayOf(e.from_date) : null, to: e.to_date ? dayOf(e.to_date) : null,
  createdAfter: e.created_after ? new Date(e.created_after) : null, createdUpto: new Date(e.created_upto) });
/** Was a document (its date + when it was made) in an earlier export? */
export function sentBefore(doc: { date: string; createdAt: Date }, past: ExportRow[]): ExportRow | undefined {
  return past.find((e) => { const w = windowOf(e); return inWindowCreated(w, doc.createdAt) && (!w.from || doc.date >= w.from) && (!w.to || doc.date <= w.to); });
}

/** Invoices that were sent to Tally earlier and were cancelled (voided) in One after that: the CA must cancel them in Tally by hand. */
export async function voidedAfterSending(rec: Records, past: ExportRow[]): Promise<string[]> {
  if (!past.length) return [];
  const oldest = past.reduce((a, e) => (new Date(e.created_upto) < a ? new Date(e.created_upto) : a), new Date());
  const adj = await rec.find('ledger_entries', { entry_type: 'adjustment', created_at: { gt: oldest } }, { limit: 2000 });
  const out: string[] = [];
  const ids = [...new Set(adj.filter((a) => a.ref_type === 'invoice').map((a) => a.ref_id as string))];
  for (let i = 0; i < ids.length; i += BATCH)
    for (const r of await rec.find('invoices', { id: { in: ids.slice(i, i + BATCH) }, status: 'void' })) {
      const voidAt = adj.find((a) => a.ref_id === r.id)!.created_at as Date;
      const sent = sentBefore({ date: dayOf(r.issue_date), createdAt: new Date(r.created_at as Date) }, past.filter((e) => new Date(e.created_upto) < new Date(voidAt)));
      if (sent) out.push(`${String(r.invoice_no)} was sent to Tally on ${dayOf(sent.created_at)} and is now cancelled in One: cancel it in Tally too`);
    }
  return out;
}

export async function recordExport(rec: Records, e: { mode: string; from?: string | null; to?: string | null; createdAfter?: Date | null; createdUpto: Date; userId: string | null; counts: Record<string, number>; warnings: string[] }) {
  const row = { id: id(), mode: e.mode, from_date: e.from ?? null, to_date: e.to ?? null, created_after: e.createdAfter ?? null, created_upto: e.createdUpto,
    created_by: e.userId, created_at: now(), counts: e.counts, warnings: e.warnings };
  await rec.insert('tally_exports', row);
  return row;
}
export const countsOf = (d: TallyData) => ({
  invoices: d.sales.filter((x) => x.kind === 'invoice').length, creditNotes: d.sales.filter((x) => x.kind === 'credit_note').length, receipts: d.receipts.length,
  parties: new Set([...d.sales.map((x) => x.party.customerId), ...d.receipts.map((x) => x.party.customerId)]).size,
  items: new Set(d.sales.flatMap((x) => x.lines.map((l) => l.name.trim()))).size });
export const validDay = (v: string) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw badRequest('Dates must be YYYY-MM-DD'); return v; };

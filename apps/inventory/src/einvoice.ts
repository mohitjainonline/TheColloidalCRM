import { HttpError, type Records, type RecordsTx } from '@crm/app-sdk';
import { badRequest, id, notFound, now, setting, setSetting } from './common.js';

/**
 * N16 phase 1: GST e-invoice through the FREE government portal (no GSP, no API registration).
 * One builds the invoice JSON in the e-invoice schema (INV-01, version 1.1), the subscriber uploads it on the IRP portal
 * (einvoice1.gst.gov.in, bulk upload) and imports the signed result (IRN, Ack no / date, signed QR) back here.
 * Everything is per workspace (its own settings, its own invoices). Field names follow the NIC schema; see docs/einvoice-research.md
 * for what was verified against official pages and what was not.
 */

// ------------------------------------------------------------------ units (UQC)
/** The GST Unit Quantity Codes (UQC) accepted in the Unit field (GST common portal / e-invoice master list). */
export const UQC: Record<string, string> = {
  BAG: 'Bags', BAL: 'Bale', BDL: 'Bundles', BKL: 'Buckles', BOU: 'Billion of units', BOX: 'Box', BTL: 'Bottles', BUN: 'Bunches',
  CAN: 'Cans', CBM: 'Cubic meters', CCM: 'Cubic centimeters', CMS: 'Centimeters', CTN: 'Cartons', DOZ: 'Dozens', DRM: 'Drums',
  GGK: 'Great gross', GMS: 'Grammes', GRS: 'Gross', GYD: 'Gross yards', KGS: 'Kilograms', KLR: 'Kilolitre', KME: 'Kilometre',
  LTR: 'Litres', MLT: 'Millilitre', MTR: 'Meters', MTS: 'Metric ton', NOS: 'Numbers', OTH: 'Others', PAC: 'Packs', PCS: 'Pieces',
  PRS: 'Pairs', QTL: 'Quintal', ROL: 'Rolls', SET: 'Sets', SQF: 'Square feet', SQM: 'Square meters', SQY: 'Square yards',
  TBS: 'Tablets', TGM: 'Ten gross', THD: 'Thousands', TON: 'Tonnes', TUB: 'Tubes', UGS: 'US gallons', UNT: 'Units', YDS: 'Yards'
};
/** Common free-text units people type, and the UQC they mean. */
const UNIT_ALIASES: Record<string, string> = {
  pc: 'PCS', pcs: 'PCS', piece: 'PCS', pieces: 'PCS', nos: 'NOS', no: 'NOS', number: 'NOS', numbers: 'NOS', ea: 'NOS', each: 'NOS',
  kg: 'KGS', kgs: 'KGS', kilo: 'KGS', kilogram: 'KGS', kilograms: 'KGS', g: 'GMS', gm: 'GMS', gms: 'GMS', gram: 'GMS', grams: 'GMS',
  l: 'LTR', lt: 'LTR', ltr: 'LTR', ltrs: 'LTR', litre: 'LTR', litres: 'LTR', liter: 'LTR', liters: 'LTR', ml: 'MLT',
  m: 'MTR', mtr: 'MTR', mtrs: 'MTR', meter: 'MTR', meters: 'MTR', metre: 'MTR', metres: 'MTR', cm: 'CMS', km: 'KME',
  box: 'BOX', boxes: 'BOX', bag: 'BAG', bags: 'BAG', bori: 'BAG', bottle: 'BTL', bottles: 'BTL', btl: 'BTL', can: 'CAN', cans: 'CAN',
  carton: 'CTN', cartons: 'CTN', ctn: 'CTN', dozen: 'DOZ', doz: 'DOZ', pack: 'PAC', packs: 'PAC', pkt: 'PAC', packet: 'PAC', packets: 'PAC',
  pair: 'PRS', pairs: 'PRS', set: 'SET', sets: 'SET', roll: 'ROL', rolls: 'ROL', ton: 'TON', tons: 'TON', tonne: 'TON', tonnes: 'TON',
  mt: 'MTS', quintal: 'QTL', qtl: 'QTL', sqft: 'SQF', 'sq ft': 'SQF', sqm: 'SQM', 'sq m': 'SQM', unit: 'UNT', units: 'UNT',
  bundle: 'BDL', bundles: 'BDL', drum: 'DRM', drums: 'DRM', tube: 'TUB', tubes: 'TUB', tablet: 'TBS', tablets: 'TBS', strip: 'PAC'
};
export const unitKey = (uom: string | null | undefined) => String(uom ?? '').trim().toLowerCase();
/** The UQC for a free-text unit: the workspace's own choice first, then the common meanings, else none. */
export function uqcFor(uom: string | null | undefined, map: Record<string, string>): string | null {
  const k = unitKey(uom);
  if (!k) return null;
  if (map[k]) return map[k]!;
  if (UQC[k.toUpperCase()]) return k.toUpperCase();
  return UNIT_ALIASES[k] ?? null;
}
export async function unitMap(rec: Records): Promise<Record<string, string>> {
  try { return JSON.parse((await setting(rec, 'uqc_map')) ?? '{}') as Record<string, string>; } catch { return {}; }
}

// ------------------------------------------------------------------ settings
/** AATO bands: e-invoice is mandatory from Rs 5 crore; the 30-day reporting limit applies from Rs 10 crore. */
export const AATO_BANDS = ['below_5cr', '5cr_to_10cr', '10cr_plus'] as const;
export type AatoBand = typeof AATO_BANDS[number];
export interface EinvoiceSettings { enabled: boolean; aatoBand: AatoBand; roundOff: boolean }
export async function einvoiceSettings(rec: Records): Promise<EinvoiceSettings> {
  const band = (await setting(rec, 'einvoice_aato')) as AatoBand | undefined;
  return { enabled: (await setting(rec, 'einvoice_enabled')) === 'true', aatoBand: band && AATO_BANDS.includes(band) ? band : 'below_5cr', roundOff: (await setting(rec, 'round_off')) === 'true' };
}
export async function saveEinvoiceSettings(rec: Records, s: Partial<EinvoiceSettings>) {
  if (s.enabled !== undefined) await setSetting(rec, 'einvoice_enabled', String(s.enabled));
  if (s.aatoBand !== undefined) await setSetting(rec, 'einvoice_aato', s.aatoBand);
  if (s.roundOff !== undefined) await setSetting(rec, 'round_off', String(s.roundOff));
}
/** Minimum HSN digits on a B2B invoice: 4 up to Rs 5 crore AATO, 6 above (CBIC notification 78/2020). */
export const hsnMinDigits = (band: AatoBand) => (band === 'below_5cr' ? 4 : 6);

/** Plain-language HSN check ('' = fine). */
export function hsnProblem(hsn: string | null | undefined, minDigits: number): string {
  const h = String(hsn ?? '').trim();
  if (!h) return 'HSN/SAC code is missing';
  if (!/^\d+$/.test(h)) return `HSN/SAC "${h}" must be digits only`;
  if (![4, 6, 8].includes(h.length)) return `HSN/SAC "${h}" must have 4, 6 or 8 digits`;
  if (h.length < minDigits) return `HSN/SAC "${h}" is too short: your turnover band needs at least ${minDigits} digits`;
  return '';
}
/** SAC codes (services) start with 99. */
export const looksLikeService = (hsn: string | null | undefined) => /^99/.test(String(hsn ?? '').trim());

// ------------------------------------------------------------------ addresses
export interface Address { legal_name?: string | null; line1?: string | null; line2?: string | null; city?: string | null; pincode?: string | null; state_code?: string | null }
export const ADDRESS_KEYS = ['legal_name', 'line1', 'line2', 'city', 'pincode', 'state_code'] as const;
export async function customerAddresses(rec: Records, customerId: string): Promise<{ billing: Address | null; shipping: Address | null }> {
  const rows = await rec.find('customer_addresses', { customer_id: customerId });
  const of = (t: string) => { const r = rows.find((x) => x.type === t); return r ? Object.fromEntries(ADDRESS_KEYS.map((k) => [k, (r[k] as string | null) ?? null])) as Address : null; };
  return { billing: of('billing'), shipping: of('shipping') };
}
export async function saveCustomerAddress(rec: Records, customerId: string, type: 'billing' | 'shipping', a: Address | null) {
  const key = `${customerId}:${type}`;
  if (a === null) { await rec.delete('customer_addresses', { id: key }); return; }
  const row = { ...Object.fromEntries(ADDRESS_KEYS.map((k) => [k, a[k] ?? null])), updated_at: now() };
  if (!(await rec.update('customer_addresses', { id: key }, row))) await rec.insert('customer_addresses', { id: key, customer_id: customerId, type, ...row });
}
/** The seller's address from the business profile (structured {line1, line2, city, pincode}; an old free-text address becomes line1). */
export function sellerAddress(address: unknown): Address {
  if (typeof address === 'string') return { line1: address };
  const a = (address && typeof address === 'object' ? address : {}) as Record<string, unknown>;
  const s = (k: string) => (typeof a[k] === 'string' && a[k] ? a[k] as string : null);
  return { line1: s('line1') ?? s('address'), line2: s('line2'), city: s('city'), pincode: s('pincode'), state_code: s('stateCode') ?? s('state_code') };
}

// ------------------------------------------------------------------ the official JSON
type Row = Record<string, unknown>;
const obj = (v: unknown): Row => (typeof v === 'string' ? JSON.parse(v) : (v ?? {})) as Row;
const n2 = (v: unknown) => Math.round(Number(v ?? 0) * 100) / 100;
const n3 = (v: unknown) => Math.round(Number(v ?? 0) * 1000) / 1000;
const day = (d: unknown) => (d instanceof Date ? d.toISOString() : String(d ?? '')).slice(0, 10);
/** yyyy-mm-dd -> dd/mm/yyyy (the schema's date format) */
export const ddmmyyyy = (d: unknown) => { const [y, m, dd] = day(d).split('-'); return `${dd}/${m}/${y}`; };
const str = (v: unknown) => (v === null || v === undefined ? '' : String(v).trim());
const opt = (o: Row) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v !== null && v !== undefined));

export interface Check { errors: string[]; warnings: string[] }
const GSTIN = /^\d{2}[A-Z0-9]{13}$/;
const PIN = /^[1-9]\d{5}$/;

function checkParty(who: string, p: Row, c: Check, needGstin: boolean) {
  if (needGstin && !GSTIN.test(str(p.gstin))) c.errors.push(`${who}: GSTIN is missing or not 15 characters`);
  if (str(p.legal_name || p.name).length < 3) c.errors.push(`${who}: legal name must have at least 3 letters`);
  if (!str(p.line1)) c.errors.push(`${who}: address line 1 is missing`);
  if (str(p.line1).length > 100 || str(p.line2).length > 100) c.errors.push(`${who}: an address line is longer than 100 characters`);
  if (str(p.city).length < 3) c.errors.push(`${who}: city (place) is missing`);
  if (!PIN.test(str(p.pincode))) c.errors.push(`${who}: PIN code must be 6 digits`);
  if (!/^\d{2}$/.test(str(p.state_code))) c.errors.push(`${who}: state code is missing`);
  else if (needGstin && GSTIN.test(str(p.gstin)) && str(p.gstin).slice(0, 2) !== str(p.state_code) && who === 'Seller') c.errors.push(`${who}: state code ${str(p.state_code)} does not match the GSTIN`);
}

/**
 * Builds the e-invoice JSON (INV-01 v1.1) for one stored invoice or credit note, and checks it first:
 * errors = the portal would refuse it (fix before uploading); warnings = worth a look. Only stored values are used.
 */
export function buildEinvoice(inv: Row & { lines: Row[] }, s: EinvoiceSettings, opts: { today: string; original?: Row | null }): Check & { json: Row | null } {
  const c: Check = { errors: [], warnings: [] };
  const seller = obj(inv.seller_snapshot), buyer = obj(inv.buyer_snapshot);
  const ship = inv.ship_snapshot ? obj(inv.ship_snapshot) : null;
  const isNote = inv.type === 'credit_note';
  if (inv.status === 'void') c.errors.push('This invoice is void: it is not reported');
  if (str(inv.irn) && inv.irn_status === 'active') c.errors.push('This invoice already has an IRN');
  if (!GSTIN.test(str(buyer.gstin))) c.errors.push('The buyer has no GSTIN: e-invoice is only for B2B (business) sales. A B2C invoice needs no IRN');
  const no = str(inv.invoice_no);
  if (!/^[1-9A-Za-z][A-Za-z0-9/-]{0,15}$/.test(no)) c.errors.push(`Invoice number "${no}" must be at most 16 characters (letters, digits, / and -) and must not start with 0, / or -`);
  const sellerP = { ...sellerAddress(seller.address), ...seller, legal_name: seller.name, state_code: str(seller.state) || str(seller.state_code) };
  checkParty('Seller', sellerP, c, true);
  const buyerP = { ...buyer, legal_name: buyer.legal_name || buyer.name, state_code: buyer.state_code || str(buyer.gstin).slice(0, 2) };
  checkParty('Buyer', buyerP, c, true);
  if (ship) checkParty('Ship-to', { ...ship, legal_name: ship.legal_name || buyerP.legal_name }, c, false);
  if (!/^\d{2}$/.test(str(inv.place_of_supply))) c.errors.push('Place of supply is missing');
  const min = hsnMinDigits(s.aatoBand);
  if (s.aatoBand === '10cr_plus') {
    const age = (Date.parse(`${opts.today}T00:00:00Z`) - Date.parse(`${day(inv.issue_date)}T00:00:00Z`)) / 86_400_000;
    if (age > 30) c.errors.push(`Dated ${day(inv.issue_date)}: with AATO of Rs 10 crore or more the portal refuses invoices older than 30 days`);
  }
  if (isNote && !opts.original) c.errors.push('The invoice this credit note is against was not found');

  const items = inv.lines.map((l, i) => {
    const qty = n3(l.qty), taxable = n2(l.taxable_value), disc = n2(l.discount_amt);
    const isServc = l.is_service === true || l.is_service === 'true' || (l.is_service === null || l.is_service === undefined ? looksLikeService(str(l.hsn_sac)) : false);
    const p = hsnProblem(str(l.hsn_sac), min);
    if (p) c.errors.push(`Line ${l.line_no} (${str(l.description)}): ${p}`);
    if (isServc && !looksLikeService(str(l.hsn_sac)) && !p) c.warnings.push(`Line ${l.line_no}: marked as a service but the code does not start with 99 (SAC)`);
    if (!isServc && looksLikeService(str(l.hsn_sac))) c.errors.push(`Line ${l.line_no}: code ${str(l.hsn_sac)} is a service (SAC) code but the product is marked as goods`);
    const unit = str(l.uqc);
    if (!isServc && !unit) c.errors.push(`Line ${l.line_no} (${str(l.description)}): the unit "${str(l.uom)}" has no GST unit code (UQC). Pick one in E-invoice → Units`);
    if (qty <= 0 && !isServc) c.errors.push(`Line ${l.line_no}: quantity must be more than 0`);
    const tot = n2(taxable + disc);
    const igst = n2(l.igst), cgst = n2(l.cgst), sgst = n2(l.sgst), ces = n2(l.cess_amt);
    return opt({
      SlNo: String(i + 1), PrdDesc: str(l.description).slice(0, 300), IsServc: isServc ? 'Y' : 'N', HsnCd: str(l.hsn_sac),
      Qty: qty, Unit: unit || (isServc ? '' : 'OTH'), UnitPrice: qty > 0 ? n3(tot / qty) : n3(tot), TotAmt: tot, Discount: disc, AssAmt: taxable,
      GstRt: n3(l.tax_rate), IgstAmt: igst, CgstAmt: cgst, SgstAmt: sgst, CesRt: n3(l.cess_rate), CesAmt: ces, CesNonAdvlAmt: 0,
      StateCesRt: 0, StateCesAmt: 0, StateCesNonAdvlAmt: 0, OthChrg: 0, TotItemVal: n2(taxable + igst + cgst + sgst + ces)
    });
  });
  if (!items.length) c.errors.push('The invoice has no lines');
  if (items.length > 1000) c.errors.push('More than 1000 lines: the portal takes at most 1000 per invoice');

  const party = (p: Row, extra: Row = {}) => opt({ Gstin: str(p.gstin) || undefined, LglNm: str(p.legal_name).slice(0, 100), TrdNm: str(p.trade_name).slice(0, 100) || undefined,
    Addr1: str(p.line1).slice(0, 100), Addr2: str(p.line2).slice(0, 100) || undefined, Loc: str(p.city).slice(0, 100), Pin: Number(str(p.pincode)) || undefined, Stcd: str(p.state_code), ...extra });
  const json: Row = {
    Version: '1.1',
    TranDtls: { TaxSch: 'GST', SupTyp: str(inv.supply_type) || 'B2B', RegRev: 'N', IgstOnIntra: 'N' },
    DocDtls: { Typ: isNote ? 'CRN' : 'INV', No: no, Dt: ddmmyyyy(inv.issue_date) },
    SellerDtls: party({ ...sellerP, trade_name: seller.trade_name }, opt({ Ph: str(seller.phone).replace(/\D/g, '').slice(-12) || undefined, Em: str(seller.email) || undefined })),
    BuyerDtls: party({ ...buyerP, trade_name: buyer.name !== buyerP.legal_name ? buyer.name : undefined }, opt({ Pos: str(inv.place_of_supply),
      Ph: str(buyer.phone).replace(/\D/g, '').slice(-12) || undefined, Em: str(buyer.email) || undefined })),
    ...(ship ? { ShipDtls: party({ ...ship, legal_name: ship.legal_name || buyerP.legal_name }) } : {}),
    ItemList: items,
    ValDtls: opt({ AssVal: n2(inv.taxable_value), CgstVal: n2(inv.cgst), SgstVal: n2(inv.sgst), IgstVal: n2(inv.igst), CesVal: n2(inv.cess), StCesVal: 0,
      Discount: 0, OthChrg: n2(inv.shipping_charge), RndOffAmt: n2(inv.round_off), TotInvVal: n2(inv.total) }),
    ...(isNote && opts.original ? { RefDtls: { PrecDocDtls: [{ InvNo: str(opts.original.invoice_no), InvDt: ddmmyyyy(opts.original.issue_date) }] } } : {})
  };
  // e-way bill Part B (only when transport details were entered; distance 0 = let the portal compute it from the PIN codes)
  const veh = str(inv.vehicle_no).toUpperCase().replace(/[\s-]/g, '');
  if (veh || str(inv.transporter_id) || inv.distance_km !== null && inv.distance_km !== undefined) {
    if (veh && !/^[A-Z0-9]{4,15}$/.test(veh)) c.errors.push(`Vehicle number "${str(inv.vehicle_no)}" looks wrong (letters and digits, like MH12AB1234)`);
    if (str(inv.transporter_id) && !GSTIN.test(str(inv.transporter_id))) c.errors.push('Transporter ID must be the transporter\'s 15-character GSTIN / TRANSIN');
    const dist = Number(inv.distance_km ?? 0);
    if (!(dist >= 0 && dist <= 4000)) c.errors.push('Distance must be between 0 and 4000 km');
    if (!veh && !str(inv.transporter_id)) c.errors.push('For the e-way bill give a vehicle number or a transporter ID');
    if (inv.lines.every((l) => l.is_service === true)) c.warnings.push('Only services: no e-way bill is needed');
    json.EwbDtls = opt({ TransId: str(inv.transporter_id) || undefined, TransName: str(inv.transporter_name) || undefined, Distance: dist,
      TransDocNo: str(inv.trans_doc_no) || undefined, TransDocDt: inv.trans_doc_date ? ddmmyyyy(inv.trans_doc_date) : undefined,
      VehNo: veh || undefined, VehType: veh ? (str(inv.vehicle_type) || 'R') : undefined, TransMode: veh ? (str(inv.trans_mode) || '1') : (str(inv.trans_mode) || undefined) });
  }
  // the totals must add up (the portal checks them too)
  const sum = (k: string) => items.reduce((a, it) => a + Number((it as Row)[k] ?? 0), 0);
  if (Math.abs(sum('AssAmt') - n2(inv.taxable_value)) > 1) c.errors.push('Line taxable values do not add up to the invoice taxable value');
  const expected = sum('TotItemVal') + n2(inv.shipping_charge) + n2(inv.round_off);
  if (Math.abs(expected - n2(inv.total)) > 1) c.errors.push('Line totals do not add up to the invoice total');
  return { ...c, json: c.errors.length ? null : json };
}

// ------------------------------------------------------------------ the signed result from the portal
export interface IrnResult { docNo: string | null; irn: string; ackNo: string | null; ackDate: string | null; signedQr: string | null; ewbNo: string | null; ewbDate: string | null; ewbValidTill: string | null }
/** The JSON inside a signed QR (a JWT whose "data" holds SellerGstin, DocNo, Irn ...); unverified, used to match the invoice only. */
export function qrPayload(jwt: string): Row | null {
  try {
    const part = jwt.split('.')[1]; if (!part) return null;
    const p = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Row;
    return typeof p.data === 'string' ? JSON.parse(p.data) as Row : (p.data as Row) ?? p;
  } catch { return null; }
}
const pickKey = (o: Row, ...keys: string[]) => { for (const k of keys) for (const [ok, v] of Object.entries(o)) if (ok.toLowerCase() === k.toLowerCase() && v !== null && v !== undefined && v !== '') return String(v); return null; };
/** Finds every IRN result in what the portal gave back (one object, an array, or wrapped in data / results), any key case. */
export function parseIrnResults(data: unknown): IrnResult[] {
  const out: IrnResult[] = [];
  const walk = (v: unknown, depth: number) => {
    if (depth > 6 || v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) { v.forEach((x) => walk(x, depth + 1)); return; }
    const o = v as Row;
    const irn = pickKey(o, 'Irn');
    if (irn) {
      const qr = pickKey(o, 'SignedQRCode', 'SignedQrCode');
      const doc = o.DocDtls && typeof o.DocDtls === 'object' ? pickKey(o.DocDtls as Row, 'No') : null;
      out.push({ irn, docNo: pickKey(o, 'DocNo', 'InvNo', 'Doc No', 'Document No') ?? doc ?? (qr ? str(qrPayload(qr)?.DocNo) || null : null),
        ackNo: pickKey(o, 'AckNo', 'Ack No'), ackDate: pickKey(o, 'AckDt', 'AckDate', 'Ack Date'), signedQr: qr,
        ewbNo: pickKey(o, 'EwbNo'), ewbDate: pickKey(o, 'EwbDt'), ewbValidTill: pickKey(o, 'EwbValidTill') });
      return;
    }
    for (const x of Object.values(o)) {
      if (typeof x === 'string' && x.trim().startsWith('{')) { try { walk(JSON.parse(x), depth + 1); } catch { /* not JSON */ } }
      else walk(x, depth + 1);
    }
  };
  walk(data, 0);
  return out;
}

/** Stores a signed IRN on one invoice: from then on the invoice is locked (no void, no edits) until the IRN is cancelled. */
export async function storeIrn(rec: Records, invoiceId: string, r: Omit<IrnResult, 'docNo'>) {
  const inv = await rec.get('invoices', invoiceId, { forUpdate: true }) as Row | undefined;
  if (!inv) throw notFound('Invoice');
  if (!/^[0-9a-f]{64}$/i.test(r.irn)) throw badRequest('The IRN must be 64 characters (letters a-f and digits)');
  if (inv.status === 'void') throw new HttpError(409, 'invoice_void', `${String(inv.invoice_no)} is void`);
  if (inv.irn_status === 'active') {
    if (String(inv.irn).toLowerCase() === r.irn.toLowerCase()) return 'unchanged' as const;
    throw new HttpError(409, 'irn_exists', `${String(inv.invoice_no)} already has another IRN`);
  }
  if (r.signedQr) {
    const p = qrPayload(r.signedQr);
    if (p?.Irn && String(p.Irn).toLowerCase() !== r.irn.toLowerCase()) throw badRequest('The signed QR code belongs to another IRN');
  }
  await rec.update('invoices', { id: invoiceId }, { irn: r.irn.toLowerCase(), ack_no: r.ackNo, ack_date: r.ackDate, signed_qr: r.signedQr, irn_status: 'active', irn_imported_at: now(),
    irn_cancelled_at: null, irn_cancel_reason: null, irn_cancel_remark: null,
    ...(r.ewbNo ? { ewb_no: r.ewbNo, ewb_date: r.ewbDate, ewb_valid_till: r.ewbValidTill } : {}) });
  return 'stored' as const;
}

export async function importIrnResults(rec: Records, data: unknown) {
  const results = parseIrnResults(data);
  if (!results.length) throw badRequest('No IRN found in this file. Upload the JSON the e-invoice portal gave back after generating the IRN');
  const report: { docNo: string | null; irn: string; status: 'stored' | 'unchanged' | 'not_found' | 'error'; message?: string }[] = [];
  for (const r of results) {
    const inv = r.docNo ? (await rec.find('invoices', { invoice_no: r.docNo }, { limit: 1 }))[0] : undefined;
    if (!inv) { report.push({ docNo: r.docNo, irn: r.irn, status: 'not_found', message: r.docNo ? `No invoice ${r.docNo} here` : 'The invoice number is not in the file' }); continue; }
    try { report.push({ docNo: r.docNo, irn: r.irn, status: await storeIrn(rec, inv.id as string, r) }); }
    catch (e) { report.push({ docNo: r.docNo, irn: r.irn, status: 'error', message: (e as Error).message }); }
  }
  return { found: results.length, stored: report.filter((x) => x.status === 'stored').length, report };
}

/** IRP ack dates are Indian time ("2026-12-30 18:05:00"); a stored timestamp is a fallback. */
export function ackTime(ackDate: string | null | undefined, fallback: unknown): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(str(ackDate));
  if (m) return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}+05:30`);
  const d = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(str(ackDate));
  if (d) return Date.parse(`${d[3]}-${d[2]}-${d[1]}T00:00:00+05:30`);
  return fallback instanceof Date ? fallback.getTime() : Date.parse(str(fallback));
}
export const CANCEL_REASONS: Record<string, string> = { '1': 'Duplicate', '2': 'Data entry mistake', '3': 'Order cancelled', '4': 'Others' };
/** Records that the subscriber cancelled the IRN on the portal (allowed there within 24 hours only). The invoice can then be voided. */
export async function recordIrnCancel(t: RecordsTx, invoiceId: string, reason: string, remark: string, at: Date = new Date()) {
  const rec = t.rec;
  const inv = await rec.get('invoices', invoiceId, { forUpdate: true }) as Row | undefined;
  if (!inv) throw notFound('Invoice');
  if (inv.irn_status !== 'active') throw new HttpError(409, 'no_irn', 'This invoice has no active IRN');
  if (!CANCEL_REASONS[reason]) throw badRequest('Reason must be 1 (duplicate), 2 (data entry mistake), 3 (order cancelled) or 4 (others)');
  const ack = ackTime(inv.ack_date as string | null, inv.irn_imported_at);
  if (Number.isFinite(ack) && at.getTime() - ack > 24 * 3_600_000)
    throw new HttpError(409, 'cancel_window_over', 'An IRN can be cancelled only within 24 hours of its acknowledgement. Issue a credit note instead');
  await rec.update('invoices', { id: invoiceId }, { irn_status: 'cancelled', irn_cancelled_at: at, irn_cancel_reason: reason, irn_cancel_remark: remark.slice(0, 100) });
  await t.publish('invoice.irn_cancelled', { invoiceId, invoiceNo: inv.invoice_no, reason });
  return rec.get('invoices', invoiceId);
}

/** GST details per product (goods / service, UQC, cess), keyed by product id. */
export async function productGst(rec: Records, productIds: string[]) {
  const rows = productIds.length ? await rec.find('product_gst', { product_id: { in: [...new Set(productIds)] } }) : [];
  return new Map(rows.map((r) => [r.product_id as string, r]));
}
export async function saveProductGst(rec: Records, productId: string, v: { isService?: boolean | null; uqc?: string | null; cessRate?: string | null }) {
  if (v.uqc && !UQC[v.uqc]) throw badRequest(`"${v.uqc}" is not a GST unit code`);
  const row = { ...(v.isService !== undefined ? { is_service: v.isService } : {}), ...(v.uqc !== undefined ? { uqc: v.uqc } : {}), ...(v.cessRate !== undefined ? { cess_rate: v.cessRate } : {}), updated_at: now() };
  if (!(await rec.update('product_gst', { product_id: productId }, row))) await rec.insert('product_gst', { product_id: productId, is_service: null, uqc: null, cess_rate: null, ...row });
}
export const newId = id;

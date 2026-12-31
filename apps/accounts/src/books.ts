import { HttpError, uuidv7, type Records, type Row } from '@crm/app-sdk';

/**
 * The books: money in paise, the default Indian chart of accounts (Tally-like groups, GST ledgers), settings (books start,
 * period lock), posting a voucher (Dr = Cr, never edited), reversal, ledgers for customers / vendors, balances.
 */
// ------------------------------------------------------------------ money (paise, bigint; the same half-up rule as Inventory's money.ts)
export function paise(v: unknown): bigint {
  const s = String(v ?? '0').trim() || '0';
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new HttpError(400, 'bad_amount', `Not an amount: ${s}`);
  const [, sign, int, frac = ''] = m;
  const digits = (frac + '000').slice(0, 3);
  let n = BigInt(int! + digits.slice(0, 2));
  if (Number(digits[2]) >= 5) n += 1n;
  return sign === '-' ? -n : n;
}
export function rs(n: bigint): string {
  const neg = n < 0n; const a = (neg ? -n : n).toString().padStart(3, '0');
  return `${neg ? '-' : ''}${a.slice(0, -2)}.${a.slice(-2)}`;
}
export const abs = (n: bigint) => (n < 0n ? -n : n);
/** a / b rounded half up (a >= 0, b > 0) */
export const divRound = (a: bigint, b: bigint) => (a * 2n + b) / (2n * b);
/** tax on a taxable value at a rate like "18" or "2.5" (thousandths of a percent inside), half up */
export function taxOn(taxable: bigint, rate: string | number): bigint {
  const r = BigInt(Math.round(Number(rate) * 1000));
  const t = taxable * r; return t < 0n ? -divRound(-t, 100_000n) : divRound(t, 100_000n);
}

export const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const addDays = (day: string, n: number) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
/** The financial year (April–March) a day falls in. */
export function fyOf(day: string): { from: string; to: string; label: string } {
  const y = Number(day.slice(0, 4)), mth = Number(day.slice(5, 7));
  const start = mth >= 4 ? y : y - 1;
  return { from: `${start}-04-01`, to: `${start + 1}-03-31`, label: `${start}-${String(start + 1).slice(2)}` };
}
export function dayIn(tz: string, at: Date): string {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at); }
  catch { return at.toISOString().slice(0, 10); }
}
export const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : typeof v === 'string' && v ? JSON.parse(v) as Record<string, unknown> : {});
export const arr = <T = unknown>(v: unknown): T[] => (Array.isArray(v) ? v as T[] : typeof v === 'string' && v ? JSON.parse(v) as T[] : []);

// ------------------------------------------------------------------ people
export interface Ctx { userId: string | null; perms: string[]; roles: string[] }
export const can = (c: Ctx, p: string) => !c.userId || c.perms.includes('*') || c.perms.includes(p);
export const need = (c: Ctx, p: string) => { if (!can(c, p)) throw new HttpError(403, 'forbidden', `Needs permission ${p}`); };
/** Only the owner or an admin unlocks a period. */
export const isOwnerOrAdmin = (c: Ctx) => c.perms.includes('*') || c.roles.includes('owner') || c.roles.includes('admin');
export const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found`);
export const bad = (msg: string, code = 'bad_request') => new HttpError(400, code, msg);

export async function audit(rec: Records, action: string, entityId: string | null, c: Ctx | null, detail: unknown = null) {
  await rec.insert('audit', { id: uuidv7(), action, entity_id: entityId, actor: c?.userId ?? 'app', detail: (detail ?? null) as Row[string], created_at: new Date() });
}

// ------------------------------------------------------------------ chart of accounts
export type Nature = 'asset' | 'liability' | 'income' | 'expense';
/** Tally's primary groups, simplified (plan §2). Seeded groups cannot be deleted, only renamed. */
export const GROUPS: { id: string; name: string; parent: string | null; nature: Nature; direct?: boolean }[] = [
  { id: 'capital', name: 'Capital Account', parent: null, nature: 'liability' },
  { id: 'reserves', name: 'Reserves & Surplus', parent: 'capital', nature: 'liability' },
  { id: 'loans', name: 'Loans (Liability)', parent: null, nature: 'liability' },
  { id: 'current_liabilities', name: 'Current Liabilities', parent: null, nature: 'liability' },
  { id: 'duties_taxes', name: 'Duties & Taxes', parent: 'current_liabilities', nature: 'liability' },
  { id: 'sundry_creditors', name: 'Sundry Creditors', parent: 'current_liabilities', nature: 'liability' },
  { id: 'provisions', name: 'Provisions', parent: 'current_liabilities', nature: 'liability' },
  { id: 'suspense', name: 'Suspense A/c', parent: null, nature: 'liability' },
  { id: 'fixed_assets', name: 'Fixed Assets', parent: null, nature: 'asset' },
  { id: 'investments', name: 'Investments', parent: null, nature: 'asset' },
  { id: 'current_assets', name: 'Current Assets', parent: null, nature: 'asset' },
  { id: 'cash_in_hand', name: 'Cash-in-Hand', parent: 'current_assets', nature: 'asset' },
  { id: 'bank_accounts', name: 'Bank Accounts', parent: 'current_assets', nature: 'asset' },
  { id: 'sundry_debtors', name: 'Sundry Debtors', parent: 'current_assets', nature: 'asset' },
  { id: 'stock_in_hand', name: 'Stock-in-Hand', parent: 'current_assets', nature: 'asset' },
  { id: 'loans_advances', name: 'Loans & Advances (Asset)', parent: 'current_assets', nature: 'asset' },
  { id: 'sales', name: 'Sales Accounts', parent: null, nature: 'income', direct: true },
  { id: 'direct_income', name: 'Direct Incomes', parent: null, nature: 'income', direct: true },
  { id: 'indirect_income', name: 'Indirect Incomes', parent: null, nature: 'income' },
  { id: 'purchases', name: 'Purchase Accounts', parent: null, nature: 'expense', direct: true },
  { id: 'direct_expenses', name: 'Direct Expenses', parent: null, nature: 'expense', direct: true },
  { id: 'indirect_expenses', name: 'Indirect Expenses', parent: null, nature: 'expense' }
];
/** Seeded ledgers. Names match the N17 "Export for Tally" defaults (Sales, Output CGST…, Round Off, Freight Charges, Cash, Bank) so both exports land on the same Tally ledgers. */
export const LEDGERS: { id: string; name: string; group: string }[] = [
  { id: 'cash', name: 'Cash', group: 'cash_in_hand' },
  { id: 'bank', name: 'Bank', group: 'bank_accounts' },
  { id: 'sales', name: 'Sales', group: 'sales' },
  { id: 'purchases', name: 'Purchases', group: 'purchases' },
  { id: 'output_cgst', name: 'Output CGST', group: 'duties_taxes' },
  { id: 'output_sgst', name: 'Output SGST', group: 'duties_taxes' },
  { id: 'output_igst', name: 'Output IGST', group: 'duties_taxes' },
  { id: 'output_cess', name: 'Output Cess', group: 'duties_taxes' },
  { id: 'input_cgst', name: 'Input CGST', group: 'duties_taxes' },
  { id: 'input_sgst', name: 'Input SGST', group: 'duties_taxes' },
  { id: 'input_igst', name: 'Input IGST', group: 'duties_taxes' },
  { id: 'input_cess', name: 'Input Cess', group: 'duties_taxes' },
  { id: 'rcm_payable', name: 'GST Payable (Reverse Charge)', group: 'duties_taxes' },
  { id: 'round_off', name: 'Round Off', group: 'indirect_expenses' },
  { id: 'freight', name: 'Freight Charges', group: 'direct_income' },
  { id: 'rent', name: 'Rent', group: 'indirect_expenses' },
  { id: 'salary', name: 'Salary', group: 'indirect_expenses' },
  { id: 'electricity', name: 'Electricity', group: 'indirect_expenses' },
  { id: 'telephone', name: 'Telephone', group: 'indirect_expenses' },
  { id: 'bank_charges', name: 'Bank Charges', group: 'indirect_expenses' },
  { id: 'office_expenses', name: 'Office Expenses', group: 'indirect_expenses' },
  { id: 'opening_stock', name: 'Opening Stock', group: 'stock_in_hand' },
  { id: 'capital', name: 'Capital', group: 'capital' },
  { id: 'profit_loss', name: 'Profit & Loss A/c', group: 'reserves' }
];
export const OPENING_DIFF = 'Opening Difference';

export async function ensureChart(rec: Records) {
  if (await rec.get('ledgers', 'profit_loss')) return;
  const at = new Date();
  for (const [i, g] of GROUPS.entries()) await rec.insertIfAbsent('groups', { id: g.id, name: g.name, parent_id: g.parent, nature: g.nature, direct: !!g.direct, seeded: true, position: i, created_at: at });
  for (const l of LEDGERS) await rec.insertIfAbsent('ledgers', { id: l.id, name: l.name, group_id: l.group, party_type: null, party_id: null, gstin: null, state_code: null, opening: '0.00', opening_bills: null, seeded: true, active: true, created_at: at });
}

export interface GroupInfo { id: string; name: string; parent: string | null; nature: Nature; direct: boolean; primary: string }
export async function groupMap(rec: Records): Promise<Map<string, GroupInfo>> {
  const rows = await rec.find('groups', {}, { orderBy: [['position', 'asc']] });
  const raw = new Map(rows.map((g) => [g.id as string, g]));
  const primary = (id: string): string => { let cur = id; for (let i = 0; i < 20; i++) { const p = raw.get(cur)?.parent_id as string | null; if (!p) return cur; cur = p; } return cur; };
  return new Map(rows.map((g) => [g.id as string, { id: g.id as string, name: g.name as string, parent: (g.parent_id as string) ?? null, nature: g.nature as Nature, direct: g.direct === true || g.direct === 'true', primary: primary(g.id as string) }]));
}
/** Is `id` the group `anc` or inside it? */
export function within(groups: Map<string, GroupInfo>, id: string, anc: string): boolean {
  let cur: string | null = id;
  for (let i = 0; cur && i < 20; i++) { if (cur === anc) return true; cur = groups.get(cur)?.parent ?? null; }
  return false;
}

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
/** A ledger name not used yet (names are unique, ignoring case); "Sharma Traders (CUS-1)", then " 2", " 3"… */
export async function freeName(rec: Records, want: string, exceptId?: string): Promise<string> {
  const used = new Set((await rec.find('ledgers', {})).filter((l) => l.id !== exceptId).map((l) => String(l.name).toLowerCase()));
  used.add(OPENING_DIFF.toLowerCase());
  const base = clean(want).slice(0, 120) || 'Ledger';
  if (!used.has(base.toLowerCase())) return base;
  for (let i = 2; ; i++) if (!used.has(`${base} ${i}`.toLowerCase())) return `${base} ${i}`;
}
export const partyLedgerName = (name: string, code?: string | null) => (code ? `${clean(name)} (${clean(code)})` : clean(name));

/** The customer's ledger under Sundry Debtors (made on first use, linked by the customer id). */
export async function customerLedger(rec: Records, customerId: string, party: { name: string; code?: string | null; gstin?: string | null; stateCode?: string | null }): Promise<string> {
  await rec.lock(`acc-party:customer:${customerId}`);
  const hit = (await rec.find('ledgers', { party_type: 'customer', party_id: customerId }, { limit: 1 }))[0];
  if (hit) {
    if (party.gstin && !hit.gstin) await rec.update('ledgers', { id: hit.id as string }, { gstin: party.gstin, state_code: party.stateCode ?? hit.state_code ?? null });
    return hit.id as string;
  }
  const id = uuidv7();
  await rec.insert('ledgers', { id, name: await freeName(rec, partyLedgerName(party.name || `Customer ${customerId.slice(0, 8)}`, party.code)), group_id: 'sundry_debtors', party_type: 'customer', party_id: customerId,
    gstin: party.gstin ?? null, state_code: party.stateCode ?? null, opening: '0.00', opening_bills: null, seeded: false, active: true, created_at: new Date() });
  return id;
}

// ------------------------------------------------------------------ settings
export interface Settings {
  booksStart: string | null;          // chosen at setup; Inventory documents from this day are posted (back-fill)
  lockedUntil: string | null;         // nothing posts or reverses on or before this day
  receiptLedgers: Record<string, string>;   // Inventory payment method → cash / bank ledger
  b2clLimit: number;                  // GSTR-1: inter-state B2C invoices above this go to B2CL (rupees; verify — see guide)
  includeSalesInTally: boolean;       // Tally export: also the vouchers from Inventory (off: N17 already exports them)
  businessState: string | null;       // 2-digit state code; from the business profile when empty
}
export const SETTINGS_DEFAULT: Settings = {
  booksStart: null, lockedUntil: null,
  receiptLedgers: { cash: 'cash', manual: 'bank', upi: 'bank', bank_transfer: 'bank', cheque: 'bank', gateway: 'bank' },
  b2clLimit: 100000, includeSalesInTally: false, businessState: null
};
export async function settings(rec: Records): Promise<Settings> {
  const r = await rec.get('settings', 'books');
  const v = obj(r?.value) as Partial<Settings>;
  return { ...SETTINGS_DEFAULT, ...v, receiptLedgers: { ...SETTINGS_DEFAULT.receiptLedgers, ...(v.receiptLedgers ?? {}) } };
}
export async function saveSettings(rec: Records, patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await settings(rec)), ...patch };
  if (await rec.get('settings', 'books')) await rec.update('settings', { key: 'books' }, { value: next as unknown as Row[string] });
  else await rec.insert('settings', { key: 'books', value: next as unknown as Row[string] });
  return next;
}

// ------------------------------------------------------------------ posting
export interface EntryIn { ledgerId: string; amount: bigint; billRef?: string | null }   // amount: + debit, − credit
export interface VoucherIn {
  type: string; date: string; narration?: string | null; entries: EntryIn[];
  source?: string | null; sourceRef?: string | null; createdBy?: string | null;
  /** auto (from Inventory, a reversal of one): a date in a locked period moves to the first open day, with a note. By hand: refused. */
  auto?: boolean; reversalOf?: string | null;
}
const PREFIX: Record<string, string> = { sales: 'SAL', credit_note: 'CN', receipt: 'RCT', purchase: 'PUR', expense: 'EXP', payment: 'PMT', journal: 'JV', contra: 'CTR', reversal: 'REV' };
export const VOUCHER_TYPES = Object.keys(PREFIX);

async function nextNo(rec: Records, type: string): Promise<string> {
  const code = PREFIX[type] ?? 'JV';
  await rec.lock(`acc-seq:${code}`);
  const r = await rec.get('sequences', code, { forUpdate: true });
  if (!r) { await rec.insert('sequences', { code, next_value: 2 }); return `${code}-00001`; }
  await rec.update('sequences', { code }, { next_value: { inc: 1 } });
  return `${code}-${String(r.next_value).padStart(5, '0')}`;
}

/** Plain-language problems with a voucher (empty = fine). Dr must equal Cr, at least one debit and one credit. */
export function voucherProblems(v: Pick<VoucherIn, 'entries'>): string[] {
  const out: string[] = [];
  const sum = v.entries.reduce((a, e) => a + e.amount, 0n);
  if (sum !== 0n) out.push(`Debit and credit differ by Rs ${rs(abs(sum))}`);
  if (!v.entries.some((e) => e.amount > 0n) || !v.entries.some((e) => e.amount < 0n)) out.push('A voucher needs a debit and a credit');
  return out;
}

/** The day a voucher really gets: before the books start = refused; in a locked period = the first open day (auto) or refused (by hand). */
export function postingDate(s: Settings, date: string, auto: boolean): { date: string; note: string | null } {
  if (!DAY.test(date)) throw bad('Date must be YYYY-MM-DD');
  if (s.booksStart && date < s.booksStart) throw new HttpError(409, 'before_books_start', `The books start on ${s.booksStart}`);
  if (s.lockedUntil && date <= s.lockedUntil) {
    if (!auto) throw new HttpError(409, 'period_locked', `The books are locked till ${s.lockedUntil}. Ask the owner or an admin to unlock first.`);
    const open = addDays(s.lockedUntil, 1);
    return { date: open, note: `Dated ${open}: ${date} is in the period locked till ${s.lockedUntil}` };
  }
  return { date, note: null };
}

/** Saves a voucher with its entries (call inside a records transaction). Never edits an existing one. */
export async function postVoucher(rec: Records, v: VoucherIn): Promise<{ id: string; number: string; date: string; note: string | null }> {
  const problems = voucherProblems(v);
  if (problems.length) throw new HttpError(422, 'unbalanced', problems.join('; '));
  const s = await settings(rec);
  const d = postingDate(s, v.date, !!v.auto);
  const ids = [...new Set(v.entries.map((e) => e.ledgerId))];
  const found = await rec.find('ledgers', { id: { in: ids } });
  if (found.length !== ids.length) throw bad('A ledger in the voucher does not exist', 'no_ledger');
  const id = uuidv7(), number = await nextNo(rec, v.type);
  const debit = v.entries.reduce((a, e) => a + (e.amount > 0n ? e.amount : 0n), 0n);
  await rec.insert('vouchers', { id, type: v.type, number, date: d.date, narration: v.narration?.slice(0, 500) ?? null, source: v.source ?? null, source_ref: v.sourceRef ?? null, status: 'posted',
    reversal_of: v.reversalOf ?? null, reversed_by: null, amount: rs(debit), note: d.note, created_by: v.createdBy ?? null, created_at: new Date() });
  let i = 0;
  for (const e of v.entries) {
    if (e.amount === 0n) continue;
    await rec.insert('entries', { id: uuidv7(), voucher_id: id, line_no: ++i, ledger_id: e.ledgerId, date: d.date, dr: e.amount > 0n ? rs(e.amount) : '0.00', cr: e.amount < 0n ? rs(-e.amount) : '0.00', bill_ref: e.billRef ?? null });
  }
  return { id, number, date: d.date, note: d.note };
}

/** A reversal voucher: the same lines with debit and credit swapped, linked both ways. The original is marked reversed. */
export async function reverseVoucher(rec: Records, voucherId: string, o: { reason: string; date?: string | null; by?: string | null; auto?: boolean }) {
  await rec.lock(`acc-voucher:${voucherId}`);
  const v = await rec.get('vouchers', voucherId, { forUpdate: true });
  if (!v) throw notFound('Voucher');
  if (v.status !== 'posted' || v.reversed_by) throw new HttpError(409, 'already_reversed', 'This voucher is reversed already');
  if (v.reversal_of) throw new HttpError(409, 'is_reversal', 'A reversal cannot be reversed; post a new voucher instead');
  const lines = await rec.find('entries', { voucher_id: voucherId }, { orderBy: [['line_no', 'asc']] });
  const r = await postVoucher(rec, { type: 'reversal', date: o.date ?? (v.date as string), auto: o.date ? !!o.auto : true, reversalOf: voucherId, createdBy: o.by ?? null,
    narration: `Reversal of ${v.number}: ${o.reason}`.slice(0, 500), source: (v.source as string) ?? null, sourceRef: (v.source_ref as string) ?? null,
    entries: lines.map((e) => ({ ledgerId: e.ledger_id as string, amount: paise(e.cr) - paise(e.dr), billRef: (e.bill_ref as string) ?? null })) });
  await rec.update('vouchers', { id: voucherId }, { status: 'reversed', reversed_by: r.id });
  return r;
}

export async function loadVoucher(rec: Records, id: string) {
  const v = await rec.get('vouchers', id);
  if (!v) return null;
  const lines = await rec.find('entries', { voucher_id: id }, { orderBy: [['line_no', 'asc']] });
  const names = new Map((lines.length ? await rec.find('ledgers', { id: { in: [...new Set(lines.map((l) => l.ledger_id))] } }) : []).map((l) => [l.id as string, l.name as string]));
  const notes = await rec.find('notes', { voucher_id: id }, { orderBy: [['at', 'asc']] });
  return { ...v, entries: lines.map((l) => ({ ledgerId: l.ledger_id, ledger: names.get(l.ledger_id as string) ?? l.ledger_id, dr: l.dr, cr: l.cr, billRef: l.bill_ref })), notes };
}

import type { Records } from '@crm/app-sdk';
import { groupMap, paise, rs, settings } from './books.js';

/**
 * Tally export of the Accounts vouchers (plan A5), the same file shape as Inventory's N17 export (apps/inventory/src/tally.ts:
 * envelope, TALLYMESSAGE, VOUCHER with VCHTYPE + ACTION, DATE YYYYMMDD, LEDGERENTRIES.LIST with ISDEEMEDPOSITIVE — debit =
 * Yes + negative amount, BILLALLOCATIONS.LIST). Ledger names: the seeded ledgers carry N17's default names (Sales, Output
 * CGST…, Round Off, Freight Charges, Cash, Bank) and customers "Name (code)", so both exports meet on the same Tally ledgers.
 * By default the vouchers that came from Inventory are left out (N17 already sends those); a setting includes them.
 * Not confirmed on an official Tally page: ISBILLWISEON on party ledgers (as in N17). Test in TallyPrime first.
 */
export function esc(v: unknown): string {
  return String(v ?? '').replace(/[^\t\n\r -퟿-�]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
const tag = (n: string, v: unknown) => `<${n}>${esc(v)}</${n}>`;
const msg = (inner: string) => `<TALLYMESSAGE xmlns:UDF="TallyUDF">${inner}</TALLYMESSAGE>\n`;
const envelope = (report: string, company: string, body: string) => `<ENVELOPE>\n<HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>\n<BODY>\n<IMPORTDATA>\n<REQUESTDESC>${tag('REPORTNAME', report)}` +
  (company ? `<STATICVARIABLES>${tag('SVCURRENTCOMPANY', company)}</STATICVARIABLES>` : '') + `</REQUESTDESC>\n<REQUESTDATA>\n${body}</REQUESTDATA>\n</IMPORTDATA>\n</BODY>\n</ENVELOPE>\n`;
/** Tally's voucher types for ours. */
const VCH: Record<string, string> = { sales: 'Sales', credit_note: 'Credit Note', receipt: 'Receipt', purchase: 'Purchase', expense: 'Payment', payment: 'Payment', journal: 'Journal', contra: 'Contra', reversal: 'Journal' };
/** Tally's own group names (the seeded groups have Tally's names already; custom groups go under their primary). */
const TALLY_GROUP: Record<string, string> = { capital: 'Capital Account', reserves: 'Reserves & Surplus', loans: 'Loans (Liability)', current_liabilities: 'Current Liabilities', duties_taxes: 'Duties & Taxes',
  sundry_creditors: 'Sundry Creditors', provisions: 'Provisions', suspense: 'Suspense A/c', fixed_assets: 'Fixed Assets', investments: 'Investments', current_assets: 'Current Assets', cash_in_hand: 'Cash-in-Hand',
  bank_accounts: 'Bank Accounts', sundry_debtors: 'Sundry Debtors', stock_in_hand: 'Stock-in-Hand', loans_advances: 'Loans & Advances (Asset)', sales: 'Sales Accounts', direct_income: 'Direct Incomes',
  indirect_income: 'Indirect Incomes', purchases: 'Purchase Accounts', direct_expenses: 'Direct Expenses', indirect_expenses: 'Indirect Expenses' };

export async function tallyExport(rec: Records, from: string, to: string, o: { company?: string; includeInventory?: boolean } = {}) {
  const s = await settings(rec);
  const withInv = o.includeInventory ?? s.includeSalesInTally;
  const vouchers = (await rec.find('vouchers', { date: { gte: from } } as never, { orderBy: [['date', 'asc'], ['number', 'asc']] }))
    .filter((v) => String(v.date) <= to && (withInv || v.source !== 'inventory') && !(v.source === 'inventory' && v.type === 'reversal' && !withInv));
  const ids = vouchers.map((v) => v.id as string);
  const entries = ids.length ? await rec.find('entries', { voucher_id: { in: ids } }, { orderBy: [['line_no', 'asc']] }) : [];
  const groups = await groupMap(rec);
  const leds = new Map((await rec.find('ledgers', {})).map((l) => [l.id as string, l]));
  const used = new Set(entries.map((e) => e.ledger_id as string));
  const problems: string[] = [];
  let body = '';
  for (const v of vouchers) {
    const es = entries.filter((e) => e.voucher_id === v.id);
    const sum = es.reduce((a, e) => a + paise(e.dr) - paise(e.cr), 0n);
    if (sum !== 0n || !es.length) { problems.push(`${v.number}: debit and credit differ`); continue; }
    const lines = es.map((e) => {
      const l = leds.get(e.ledger_id as string);
      const amt = paise(e.cr) - paise(e.dr);          // Tally: debit negative
      const party = !!l?.party_type;
      const bill = party ? `<BILLALLOCATIONS.LIST>${tag('NAME', e.bill_ref ?? v.number)}${tag('BILLTYPE', e.bill_ref ? (amt < 0n === (l?.party_type === 'customer') ? 'New Ref' : 'Agst Ref') : 'On Account')}${tag('AMOUNT', rs(amt))}</BILLALLOCATIONS.LIST>` : '';
      return `<ALLLEDGERENTRIES.LIST>${tag('LEDGERNAME', l?.name ?? e.ledger_id)}${tag('ISDEEMEDPOSITIVE', amt < 0n ? 'Yes' : 'No')}${tag('ISPARTYLEDGER', party ? 'Yes' : 'No')}${tag('AMOUNT', rs(amt))}${bill}</ALLLEDGERENTRIES.LIST>`;
    }).join('');
    const type = VCH[v.type as string] ?? 'Journal';
    body += msg(`<VOUCHER VCHTYPE="${esc(type)}" ACTION="Create">${tag('DATE', String(v.date).replace(/-/g, ''))}${tag('VOUCHERTYPENAME', type)}${tag('VOUCHERNUMBER', v.number)}${tag('NARRATION', v.narration ?? '')}${tag('PERSISTEDVIEW', 'Accounting Voucher View')}${lines}</VOUCHER>`);
  }
  let masters = '';
  for (const id of used) {
    const l = leds.get(id);
    if (!l) continue;
    const g = groups.get(l.group_id as string);
    const parent = TALLY_GROUP[l.group_id as string] ?? (g ? TALLY_GROUP[g.primary] ?? g.name : 'Suspense A/c');
    masters += msg(`<LEDGER NAME="${esc(l.name)}" ACTION="Create"><NAME.LIST>${tag('NAME', l.name)}</NAME.LIST>${tag('PARENT', parent)}${l.party_type ? tag('ISBILLWISEON', 'Yes') : ''}${l.gstin ? tag('PARTYGSTIN', l.gstin) : ''}</LEDGER>`);
  }
  const company = o.company ?? '';
  return { vouchers: vouchers.length - problems.length, problems, mastersXml: envelope('All Masters', company, masters), vouchersXml: envelope('Vouchers', company, body) };
}

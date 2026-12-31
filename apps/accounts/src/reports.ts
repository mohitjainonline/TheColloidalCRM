import type { Records, Row } from '@crm/app-sdk';
import { OPENING_DIFF, addDays, arr, groupMap, paise, rs, settings, within, type GroupInfo } from './books.js';

/**
 * Reports from the books (plan §5): trial balance, P&L, balance sheet (closing stock typed by hand per period), ledger
 * statement / cash and bank book, day book, debtor ageing. Everything is computed from the entries (nothing is copied at
 * year end: the P&L of earlier years shows on "Profit & Loss A/c").
 */
interface Led { id: string; name: string; group: string; opening: bigint; party_type: string | null; party_id: string | null }
async function ledgers(rec: Records): Promise<Led[]> {
  return (await rec.find('ledgers', {}, { orderBy: [['name', 'asc']] })).map((l) => ({ id: l.id as string, name: l.name as string, group: l.group_id as string, opening: paise(l.opening ?? '0'), party_type: (l.party_type as string) ?? null, party_id: (l.party_id as string) ?? null }));
}
/** Entries on or before `to` (and from `from`), as { ledger, date, amount (+Dr) }. */
async function entries(rec: Records, to: string, from?: string) {
  const w: Record<string, unknown> = { date: from ? { gte: from } : { lte: to } };
  const rows = await rec.find('entries', w as never);
  return rows.filter((e) => String(e.date) <= to && (!from || String(e.date) >= from)).map((e) => ({ ledger: e.ledger_id as string, date: String(e.date), voucher: e.voucher_id as string, amount: paise(e.dr) - paise(e.cr), billRef: (e.bill_ref as string) ?? null }));
}
const isPL = (groups: Map<string, GroupInfo>, g: string) => { const n = groups.get(g)?.nature; return n === 'income' || n === 'expense'; };
const side = (v: bigint) => ({ dr: v > 0n ? rs(v) : '0.00', cr: v < 0n ? rs(-v) : '0.00' });

/** The sum of all opening balances (+Dr). Non-zero = the openings do not balance; the difference shows on "Opening Difference". */
export async function openingDifference(rec: Records): Promise<bigint> { return (await ledgers(rec)).reduce((a, l) => a + l.opening, 0n); }

/** Closing stock typed by hand for a period end on or before `date` (latest), else the Opening Stock ledger's opening. */
export async function stockAt(rec: Records, date: string): Promise<{ amount: bigint; date: string | null; typed: boolean }> {
  const rows = (await rec.find('closing_stock', { date: { lte: date } }, { orderBy: [['date', 'desc']], limit: 1 }));
  if (rows[0]) return { amount: paise(rows[0].amount), date: rows[0].date as string, typed: true };
  const o = await rec.get('ledgers', 'opening_stock');
  return { amount: paise(o?.opening ?? '0'), date: null, typed: false };
}

/** Trial balance as on `to`: balance-sheet ledgers cumulative; income / expense ledgers for [from, to] (earlier years' result on Profit & Loss A/c). */
export async function trialBalance(rec: Records, from: string, to: string) {
  const [groups, leds, ens] = await Promise.all([groupMap(rec), ledgers(rec), entries(rec, to)]);
  const bal = new Map<string, bigint>(leds.map((l) => [l.id, l.opening]));
  let earlier = 0n;
  for (const e of ens) {
    const l = leds.find((x) => x.id === e.ledger);
    if (l && isPL(groups, l.group) && e.date < from) { earlier += e.amount; continue; }
    bal.set(e.ledger, (bal.get(e.ledger) ?? 0n) + e.amount);
  }
  bal.set('profit_loss', (bal.get('profit_loss') ?? 0n) + earlier);
  const diff = leds.reduce((a, l) => a + l.opening, 0n);
  const rows = leds.filter((l) => bal.get(l.id)).map((l) => ({ ledgerId: l.id, ledger: l.name, groupId: l.group, group: groups.get(l.group)?.name ?? l.group, ...side(bal.get(l.id)!) }));
  if (diff) rows.push({ ledgerId: 'opening_difference', ledger: OPENING_DIFF, groupId: 'suspense', group: groups.get('suspense')?.name ?? 'Suspense', ...side(-diff) });
  const tdr = rows.reduce((a, r) => a + paise(r.dr), 0n), tcr = rows.reduce((a, r) => a + paise(r.cr), 0n);
  return { from, to, rows, totalDr: rs(tdr), totalCr: rs(tcr), balanced: tdr === tcr, openingDifference: rs(diff) };
}

/** Profit and loss for [from, to]: the trading part (gross profit, with opening and closing stock) and the rest (net profit). */
export async function profitLoss(rec: Records, from: string, to: string) {
  const [groups, leds, ens] = await Promise.all([groupMap(rec), ledgers(rec), entries(rec, to, from)]);
  const mv = new Map<string, bigint>();
  for (const e of ens) mv.set(e.ledger, (mv.get(e.ledger) ?? 0n) + e.amount);
  const lines = (direct: boolean, nature: 'income' | 'expense') => leds.filter((l) => { const g = groups.get(l.group); return g?.nature === nature && g.direct === direct && mv.get(l.id); })
    .map((l) => ({ ledgerId: l.id, ledger: l.name, group: groups.get(l.group)?.name ?? '', amount: nature === 'income' ? -(mv.get(l.id) ?? 0n) : (mv.get(l.id) ?? 0n) }));
  const openStock = await stockAt(rec, addDays(from, -1));
  const closeStock = await stockAt(rec, to);
  const dInc = lines(true, 'income'), dExp = lines(true, 'expense'), iInc = lines(false, 'income'), iExp = lines(false, 'expense');
  const sum = (x: { amount: bigint }[]) => x.reduce((a, r) => a + r.amount, 0n);
  const gross = sum(dInc) + closeStock.amount - sum(dExp) - openStock.amount;
  const net = gross + sum(iInc) - sum(iExp);
  const fmt = (x: { ledgerId: string; ledger: string; group: string; amount: bigint }[]) => x.map((r) => ({ ...r, amount: rs(r.amount) }));
  return { from, to, trading: { income: fmt(dInc), expenses: fmt(dExp), openingStock: rs(openStock.amount), closingStock: rs(closeStock.amount), closingStockTyped: closeStock.typed && closeStock.date === to, closingStockDate: closeStock.date },
    grossProfit: rs(gross), indirect: { income: fmt(iInc), expenses: fmt(iExp) }, netProfit: rs(net) };
}

/** Balance sheet on `asOf`: assets / liabilities by primary group; stock-in-hand = the closing stock; profit since the books start on Profit & Loss A/c. */
export async function balanceSheet(rec: Records, asOf: string) {
  const [groups, leds, ens, s] = await Promise.all([groupMap(rec), ledgers(rec), entries(rec, asOf), settings(rec)]);
  const bal = new Map<string, bigint>(leds.map((l) => [l.id, l.opening]));
  for (const e of ens) bal.set(e.ledger, (bal.get(e.ledger) ?? 0n) + e.amount);
  let profit = 0n;
  for (const l of leds) if (isPL(groups, l.group)) profit -= bal.get(l.id) ?? 0n;
  // stock: the ledgers under Stock-in-Hand carry the opening stock; the balance sheet shows the closing stock instead
  const stockLedgers = leds.filter((l) => within(groups, l.group, 'stock_in_hand'));
  const stockBooks = stockLedgers.reduce((a, l) => a + (bal.get(l.id) ?? 0n), 0n);
  const closing = await stockAt(rec, asOf);
  profit += closing.amount - stockBooks;
  const diff = leds.reduce((a, l) => a + l.opening, 0n);
  const assets: Record<string, { group: string; amount: bigint; ledgers: { ledger: string; amount: bigint }[] }> = {};
  const liabilities: typeof assets = {};
  for (const l of leds) {
    const g = groups.get(l.group);
    if (!g || isPL(groups, l.group) || within(groups, l.group, 'stock_in_hand')) continue;
    let v = bal.get(l.id) ?? 0n;
    if (l.id === 'profit_loss') { v -= profit; }
    if (!v) continue;
    const top = groups.get(g.primary)!;
    // a debtor with a credit balance stays under its group (as Tally shows it), with a minus sign
    const target = top.nature === 'asset' ? assets : liabilities;
    const amt = top.nature === 'asset' ? v : -v;
    const t = target[top.id] ?? { group: top.name, amount: 0n, ledgers: [] };
    t.amount += amt; t.ledgers.push({ ledger: l.name, amount: amt }); target[top.id] = t;
  }
  if (closing.amount) { const t = assets.current_assets ?? { group: groups.get('current_assets')?.name ?? 'Current Assets', amount: 0n, ledgers: [] }; t.amount += closing.amount; t.ledgers.push({ ledger: `Closing Stock${closing.typed ? ` (as typed for ${closing.date})` : ' (opening stock — type the closing stock)'}`, amount: closing.amount }); assets.current_assets = t; }
  if (diff) { const t = liabilities.suspense ?? { group: groups.get('suspense')?.name ?? 'Suspense A/c', amount: 0n, ledgers: [] }; t.amount += diff; t.ledgers.push({ ledger: OPENING_DIFF, amount: diff }); liabilities.suspense = t; }
  const out = (x: typeof assets) => Object.values(x).filter((g) => g.amount || g.ledgers.length).map((g) => ({ group: g.group, amount: rs(g.amount), ledgers: g.ledgers.map((l) => ({ ledger: l.ledger, amount: rs(l.amount) })) }));
  const ta = Object.values(assets).reduce((a, g) => a + g.amount, 0n), tl = Object.values(liabilities).reduce((a, g) => a + g.amount, 0n);
  return { asOf, booksStart: s.booksStart, assets: out(assets), liabilities: out(liabilities), totalAssets: rs(ta), totalLiabilities: rs(tl), balanced: ta === tl, profit: rs(profit), closingStockTyped: closing.typed };
}

/** A ledger's statement (also the cash book and each bank book): opening, each line with the running balance, closing. */
export async function ledgerStatement(rec: Records, ledgerId: string, from: string, to: string) {
  const l = await rec.get('ledgers', ledgerId);
  if (!l) return null;
  const all = (await rec.find('entries', { ledger_id: ledgerId }, { orderBy: [['date', 'asc']] })).filter((e) => String(e.date) <= to);
  let run = paise(l.opening ?? '0');
  for (const e of all) if (String(e.date) < from) run += paise(e.dr) - paise(e.cr);
  const opening = run;
  const inRange = all.filter((e) => String(e.date) >= from);
  const vs = new Map((inRange.length ? await rec.find('vouchers', { id: { in: [...new Set(inRange.map((e) => e.voucher_id))] } }) : []).map((v) => [v.id as string, v]));
  inRange.sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(vs.get(a.voucher_id as string)?.number ?? '').localeCompare(String(vs.get(b.voucher_id as string)?.number ?? '')));
  const lines = inRange.map((e) => {
    run += paise(e.dr) - paise(e.cr);
    const v = vs.get(e.voucher_id as string);
    return { date: e.date, voucherId: e.voucher_id, number: v?.number ?? '', type: v?.type ?? '', narration: v?.narration ?? '', billRef: e.bill_ref ?? null, dr: e.dr, cr: e.cr, balance: rs(run) };
  });
  return { ledger: { id: l.id, name: l.name, group: l.group_id }, from, to, opening: rs(opening), lines, closing: rs(run) };
}

export async function dayBook(rec: Records, from: string, to: string, type?: string) {
  const rows = (await rec.find('vouchers', { date: { gte: from } } as never, { orderBy: [['date', 'asc'], ['number', 'asc']] })).filter((v) => String(v.date) <= to && (!type || v.type === type));
  return rows.map((v) => ({ id: v.id, date: v.date, number: v.number, type: v.type, narration: v.narration, amount: v.amount, status: v.status, source: v.source, note: v.note, reversalOf: v.reversal_of }));
}

/** Debtors by invoice: what is still open per bill reference (invoices − receipts / credit notes against it), aged from the invoice date. */
export async function debtorAgeing(rec: Records, asOf: string) {
  const leds = (await rec.find('ledgers', { group_id: 'sundry_debtors' }));
  const out = [];
  for (const l of leds) {
    const es = (await rec.find('entries', { ledger_id: l.id as string })).filter((e) => String(e.date) <= asOf);
    const bills = new Map<string, { date: string; due: bigint }>();
    let onAccount = 0n;
    for (const b of arr<{ ref: string; date: string; amount: string }>(l.opening_bills)) bills.set(b.ref, { date: b.date, due: paise(b.amount) });
    for (const e of es) {
      const v = paise(e.dr) - paise(e.cr);
      if (!e.bill_ref) { onAccount += v; continue; }
      const b = bills.get(e.bill_ref as string) ?? { date: String(e.date), due: 0n };
      if (v > 0n && String(e.date) < b.date) b.date = String(e.date);
      b.due += v; bills.set(e.bill_ref as string, b);
    }
    const age = (d: string) => Math.floor((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`)) / 86400_000);
    let b0 = 0n, b30 = 0n, b60 = 0n, b90 = 0n;
    const open = [...bills.entries()].filter(([, b]) => b.due !== 0n).map(([ref, b]) => { const a = age(b.date); if (a <= 30) b0 += b.due; else if (a <= 60) b30 += b.due; else if (a <= 90) b60 += b.due; else b90 += b.due; return { ref, date: b.date, due: rs(b.due), days: a }; });
    const total = b0 + b30 + b60 + b90 + onAccount;
    if (!open.length && !onAccount) continue;
    out.push({ ledgerId: l.id, ledger: l.name, customerId: l.party_id ?? null, b0: rs(b0), b30: rs(b30), b60: rs(b60), b90: rs(b90), onAccount: rs(onAccount), total: rs(total), bills: open });
  }
  return out;
}

/** Totals of the posted Inventory documents (not reversed) by document date — the Accounts side of the Checks screen. */
export async function inventoryTotalsInBooks(rec: Records, from: string, to: string) {
  const rows = (await rec.find('source_posts', { doc_date: { gte: from } } as never)).filter((r) => String(r.doc_date) <= to && r.status === 'posted');
  let sales = 0n, notes = 0n, gst = 0n, receipts = 0n;
  for (const r of rows) {
    const d = (typeof r.doc === 'string' ? JSON.parse(r.doc) : r.doc) as Row;
    if (r.kind === 'payment') { receipts += paise(d.amount); continue; }
    const tax = paise(d.cgst) + paise(d.sgst) + paise(d.igst) + paise(d.cess);
    if (r.kind === 'credit_note') { notes += paise(d.total); gst -= tax; } else { sales += paise(d.total); gst += tax; }
  }
  // the receivable movement: entries of auto vouchers (and their reversals) on customer ledgers, by voucher date
  const custLeds = new Set((await rec.find('ledgers', { party_type: 'customer' })).map((l) => l.id as string));
  const vs = new Map((await rec.find('vouchers', { source: 'inventory' })).map((v) => [v.id as string, v]));
  let recv = 0n;
  for (const e of (await rec.find('entries', { date: { gte: from } } as never)).filter((e) => String(e.date) <= to)) if (custLeds.has(e.ledger_id as string) && vs.has(e.voucher_id as string)) recv += paise(e.dr) - paise(e.cr);
  return { sales: rs(sales), creditNotes: rs(notes), netSales: rs(sales - notes), outputGst: rs(gst), receipts: rs(receipts), receivableMovement: rs(recv) };
}

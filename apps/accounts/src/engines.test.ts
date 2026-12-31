// The Accounts app on every engine (Postgres, MySQL, SQL Server, MongoDB, a Google Sheet): setup + opening balances,
// posting from Inventory events (waiting before setup, back-fill by Rebuild, duplicates and replays, credit note, IRN
// cancel → reversal, receipt with allocation and advance, a failed read then Retry), bills and expenses with ITC types
// (eligible, blocked 17(5), reverse charge), vendor payment, manual journal / contra rules, period lock (late event moved,
// unlock owner-only), trial balance, P&L and balance sheet figures, GSTR-1 / GSTR-3B on a fixture, Tally XML balanced,
// Checks against Inventory's totals, CA role (read + export, no posting). Core and Inventory are stand-ins.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { generateKeyPair, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines } from '@crm/app-sdk/testing';
import { buildAccountsApp, buildStores } from './app.js';
import { paise, postingDate, rs, SETTINGS_DEFAULT, taxOn } from './books.js';
import { billEntries } from './purchases.js';
import type { InvDoc, PayDoc } from './inventory.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);

test('money and dates: half-up paise, tax, posting date in a locked period', () => {
  assert.equal(rs(paise('12.345')), '12.35');
  assert.equal(rs(paise('-0.5')), '-0.50');
  assert.equal(rs(taxOn(paise('1999.70'), 12)), '239.96');
  assert.equal(rs(taxOn(paise('1000'), 2.5)), '25.00');
  const s = { ...SETTINGS_DEFAULT, booksStart: '2026-04-01', lockedUntil: '2026-05-31' };
  assert.deepEqual(postingDate(s, '2026-06-02', false), { date: '2026-06-02', note: null });
  assert.equal(postingDate(s, '2026-05-30', true).date, '2026-06-01');
  assert.throws(() => postingDate(s, '2026-05-30', false), /locked till 2026-05-31/);
  assert.throws(() => postingDate(s, '2026-03-30', true), /books start/);
  // reverse charge: the vendor gets the taxable value; GST to "GST Payable (Reverse Charge)" and to input credit
  const w = billEntries({ kind: 'bill', billDate: '2026-05-15', reverseCharge: true, roundOff: '0', lines: [{ ledgerId: 'x', taxable: paise('10000'), rate: 18, cessRate: 0, itc: 'eligible' }] }, { ourState: '27', vendorLedger: 'v', vendorState: '29' });
  assert.deepEqual(w.entries.map((e) => [e.ledgerId, rs(e.amount)]), [['x', '10000.00'], ['input_igst', '1800.00'], ['rcm_payable', '-1800.00'], ['v', '-10000.00']]);
});

const OWNER = randomUUID(), ACC = randomUUID(), CA = randomUUID(), SP = randomUUID();
const C1 = randomUUID(), C2 = randomUUID(), C3 = randomUUID();
const GSTIN_C1 = '27AABCS1234D1Z2';

const line = (o: Partial<InvDoc['lines'][number]> & { taxable: string; rate: string }): InvDoc['lines'][number] =>
  ({ lineNo: 1, description: 'Paint 1 L', hsn: '3208', uqc: 'LTR', uom: 'L', qty: '1.000', isService: false, cgst: '0.00', sgst: '0.00', igst: '0.00', cess: '0.00', ...o });
function inv(o: Partial<InvDoc> & { id: string; number: string; date: string; customerId: string; lines: InvDoc['lines'] }): InvDoc {
  const sum = (k: 'taxable' | 'cgst' | 'sgst' | 'igst' | 'cess') => rs(o.lines.reduce((a, l) => a + paise(l[k]), 0n));
  const d: InvDoc = { type: 'invoice', status: 'issued', creditOf: null, creditOfNo: null, party: { name: 'Walk-in Retail', code: 'CUS-3', gstin: null, stateCode: '27' }, pos: '27', sellerState: '27',
    taxable: sum('taxable'), cgst: sum('cgst'), sgst: sum('sgst'), igst: sum('igst'), cess: sum('cess'), shipping: '0.00', roundOff: '0.00', total: '0', irnStatus: null, ...o };
  if (!o.total) d.total = rs(paise(d.taxable) + paise(d.cgst) + paise(d.sgst) + paise(d.igst) + paise(d.cess) + paise(d.shipping) + paise(d.roundOff));
  return d;
}
const SHARMA = { name: 'Sharma Traders', code: 'CUS-1', gstin: GSTIN_C1, stateCode: '27' };

for (const eng of engines) {
  test(`accounts on ${eng.name}: events, bills, payments, lock, reports, GST, Tally, checks, CA`, { skip: eng.skip, timeout: 600_000 }, async () => {
    const T = `T-accounts-${eng.name}`;
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());

    // ---- Inventory stand-in: the documents, and its own totals computed the way Inventory does
    const invoices = new Map<string, InvDoc>(), payments = new Map<string, PayDoc>();
    let inventoryDown = false;
    const notes: Record<string, unknown>[] = [];
    const inRange = (d: string, b: Record<string, unknown>) => (!b.from || d >= String(b.from)) && (!b.to || d <= String(b.to));
    const core = {
      workspace: { get: async () => ({ legalName: 'Colloidal Paints Pvt Ltd', displayName: 'Colloidal Paints', gstin: '27AAACC1234F1Z5', stateCode: '27', timezone: 'Asia/Kolkata' }) },
      notifications: { notify: async (_t: string, n: Record<string, unknown>) => { notes.push(n); return { id: randomUUID() }; } },
      call: async (app: string, path: string, o: { body: Record<string, unknown> }) => {
        assert.equal(app, 'inventory');
        if (inventoryDown) throw Object.assign(new Error('inventory: unavailable'), { status: 503 });
        const b = o.body;
        if (path === '/accounts_docs') {
          const src: (InvDoc | PayDoc)[] = b.kind === 'invoice' ? [...invoices.values()] : [...payments.values()];
          const rows = src.filter((d) => (b.ids ? (b.ids as string[]).includes(d.id) : inRange(d.date, b))).sort((x, y) => x.date.localeCompare(y.date));
          const off = Number(b.offset ?? 0), lim = Number(b.limit ?? 200);
          return { data: rows.slice(off, off + lim), total: rows.length };
        }
        if (path === '/accounts_totals') {
          let sales = 0n, cn = 0n, gst = 0n, rec = 0n;
          for (const d of invoices.values()) {
            if (!inRange(d.date, b) || d.status === 'void' || d.irnStatus === 'cancelled') continue;
            const tax = paise(d.cgst) + paise(d.sgst) + paise(d.igst) + paise(d.cess);
            if (d.type === 'credit_note') { cn += paise(d.total); gst -= tax; } else { sales += paise(d.total); gst += tax; }
          }
          for (const p of payments.values()) if (inRange(p.date, b)) rec += paise(p.amount);
          return { netSales: rs(sales - cn), outputGst: rs(gst), receipts: rs(rec), receivableMovement: rs(sales - cn - rec) };
        }
        throw new Error(`unexpected ${path}`);
      }
    } as unknown as CoreClient;
    const app = await buildAccountsApp({ corePublicKey: keys.publicKey, stores, core, now: () => new Date('2026-06-10T06:00:00Z') });
    cleanup.push(() => app.close());

    const token = (uid: string, roles: string[], perms: string[]) => signToken(keys.privateKey, { iss: 'core', aud: 'accounts', sub: `user:${uid}`, tid: T, uid, roles, perms, mode: 'full' });
    const OWN = token(OWNER, ['owner'], ['*']);
    const ACT = token(ACC, ['accounts'], ['accounts.read', 'accounts.post', 'accounts.pay', 'accounts.export', 'accounts.settings']);
    const CAT = token(CA, ['ca'], ['accounts.read', 'accounts.export']);
    const SPT = token(SP, ['salesperson'], ['order.read']);
    const as = (tok: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, payload, headers: { 'x-crm-internal': tok } });
    const ok = async (tok: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => { const r = await as(tok, method, url, payload); assert.ok(r.statusCode < 300, `${method} ${url}: ${r.statusCode} ${r.body}`); return r.json(); };
    const ev = (type: string, payload: object, eventId = randomUUID()) => app.inject({ method: 'POST', url: '/_events', payload: { eventId, tenantId: T, type, source: 'inventory', payload },
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'accounts', sub: 'core', tid: T, mode: 'full' }) } });
    const vouchers = async () => (await ok(OWN, 'GET', '/vouchers?from=2026-04-01&to=2026-12-31')).data as { id: string; type: string; number: string; status: string; date: string; note: string | null; amount: string; source: string | null }[];
    const bal = async (ledger: string, to = '2026-05-31') => { const tb = await ok(OWN, 'GET', `/reports/trial-balance?from=2026-04-01&to=${to}`); const r = tb.rows.find((x: { ledgerId: string }) => x.ledgerId === ledger); return r ? rs(paise(r.dr) - paise(r.cr)) : '0.00'; };

    // ---- who may: a salesperson sees nothing; the CA reads and exports but does not post
    assert.equal((await as(SPT, 'GET', '/meta')).statusCode, 403);
    const meta0 = await ok(CAT, 'GET', '/meta');
    assert.equal(meta0.settings.booksStart, null);
    assert.ok(meta0.ledgers.some((l: { name: string }) => l.name === 'Output CGST') && meta0.groups.some((g: { name: string }) => g.name === 'Sundry Debtors'));
    assert.deepEqual([meta0.me.canPost, meta0.me.canExport, meta0.me.canUnlock], [false, true, false]);
    assert.equal((await as(CAT, 'POST', '/setup', { booksStart: '2026-04-01' })).statusCode, 403);

    // ---- an invoice before setup waits; setup + Rebuild back-fills from the books start (an older one is skipped)
    invoices.set('i0', inv({ id: 'i0', number: 'INV-00000', date: '2026-03-15', customerId: C3, lines: [line({ taxable: '500.00', rate: '0' })] }));
    invoices.set('i1', inv({ id: 'i1', number: 'INV-00001', date: '2026-05-02', customerId: C3, lines: [line({ taxable: '1000.00', rate: '5', cgst: '25.00', sgst: '25.00' })] }));
    assert.equal((await ev('invoice.created', { invoiceId: 'i1', invoiceNo: 'INV-00001', total: '1050.00' })).statusCode, 200);
    assert.equal((await ok(OWN, 'GET', '/events?status=waiting')).data.length, 1);
    await ok(OWN, 'POST', '/setup', { booksStart: '2026-04-01' });
    const rb = await ok(OWN, 'POST', '/rebuild', {});
    assert.deepEqual([rb.from, rb.posted, rb.skipped, rb.failed], ['2026-04-01', 1, 0, 0]);   // INV-00000 (March) is before the books start: not read
    assert.equal((await ok(OWN, 'GET', '/events?status=waiting')).data.length, 0);

    // ---- opening balances must balance; the difference shows on "Opening Difference"
    let op = await ok(OWN, 'PUT', '/openings', { rows: [{ ledgerId: 'cash', dr: '50000' }, { ledgerId: 'capital', cr: '100000' }, { ledgerId: 'opening_stock', dr: '40000' }] });
    assert.deepEqual([op.difference, op.balanced], ['-10000.00', false]);
    let tb = await ok(OWN, 'GET', '/reports/trial-balance?from=2026-04-01&to=2026-05-31');
    assert.ok(tb.balanced && tb.rows.some((r: { ledger: string; dr: string }) => r.ledger === 'Opening Difference' && r.dr === '10000.00'));
    op = await ok(OWN, 'PUT', '/openings', { rows: [{ ledgerId: 'bank', dr: '10000' }] });
    assert.deepEqual([op.difference, op.balanced], ['0.00', true]);

    // ---- events: B2B invoice, the same event twice (deduped), the same document under a new event (no second voucher)
    invoices.set('i2', inv({ id: 'i2', number: 'INV-00002', date: '2026-05-05', customerId: C1, party: SHARMA, lines: [line({ taxable: '10000.00', rate: '18', cgst: '900.00', sgst: '900.00', qty: '10.000' })] }));
    const e2 = randomUUID();
    await ev('invoice.created', { invoiceId: 'i2' }, e2);
    await ev('invoice.created', { invoiceId: 'i2' }, e2);
    await ev('invoice.created', { invoiceId: 'i2' });
    let vs = await vouchers();
    assert.equal(vs.filter((v) => v.type === 'sales').length, 2);
    assert.equal((await ok(OWN, 'GET', '/events?status=duplicate')).data.length, 1);
    invoices.set('i3', inv({ id: 'i3', number: 'INV-00003', date: '2026-05-10', customerId: C2, party: { name: 'Delhi Buyer', code: 'CUS-2', gstin: null, stateCode: '07' }, pos: '07', lines: [line({ taxable: '200000.00', rate: '18', igst: '36000.00', qty: '400.000' })] }));
    invoices.set('i4', inv({ id: 'i4', number: 'INV-00004', date: '2026-05-12', customerId: C3, shipping: '100.00', roundOff: '0.34', lines: [line({ taxable: '1999.70', rate: '12', cgst: '119.98', sgst: '119.98', hsn: '3209', description: 'Primer 4 L' })] }));
    assert.equal(invoices.get('i4')!.total, '2340.00');
    await ev('invoice.created', { invoiceId: 'i3' }); await ev('invoice.created', { invoiceId: 'i4' });
    // credit note against INV-00002
    invoices.set('n1', inv({ id: 'n1', number: 'CRN-00001', type: 'credit_note', date: '2026-05-20', customerId: C1, party: SHARMA, creditOf: 'i2', creditOfNo: 'INV-00002', reason: 'damaged', lines: [line({ taxable: '1000.00', rate: '18', cgst: '90.00', sgst: '90.00' })] }));
    await ev('invoice.credit_note_created', { invoiceId: 'n1', creditOf: 'i2' });
    // IRN cancelled (then voided in Inventory): the sales voucher is reversed once
    invoices.set('i5', inv({ id: 'i5', number: 'INV-00005', date: '2026-05-22', customerId: C1, party: SHARMA, lines: [line({ taxable: '5000.00', rate: '18', cgst: '450.00', sgst: '450.00' })] }));
    await ev('invoice.created', { invoiceId: 'i5' });
    invoices.set('i5', { ...invoices.get('i5')!, irnStatus: 'cancelled', status: 'void' });
    await ev('invoice.irn_cancelled', { invoiceId: 'i5', reason: '2' });
    await ev('invoice.irn_cancelled', { invoiceId: 'i5', reason: '2' });
    vs = await vouchers();
    const rev = vs.filter((v) => v.type === 'reversal');
    assert.equal(rev.length, 1);
    assert.equal(vs.find((v) => v.type === 'sales' && v.status === 'reversed')?.amount, '5900.00');
    // receipt: 6,000 by UPI, 5,000 against INV-00002, 1,000 on account
    payments.set('p1', { id: 'p1', date: '2026-05-25', customerId: C1, party: { name: 'Sharma Traders', code: 'CUS-1' }, method: 'upi', amount: '6000.00', reference: 'UTR123', allocations: [{ invoiceId: 'i2', invoiceNo: 'INV-00002', amount: '5000.00' }] });
    await ev('payment.received', { paymentId: 'p1', amount: '6000.00' });
    const rcpt = vs.length + 1 === (await vouchers()).length ? (await vouchers()).find((v) => v.type === 'receipt')! : assert.fail('no receipt');
    const rv = await ok(OWN, 'GET', `/vouchers/${rcpt.id}`);
    assert.deepEqual(rv.entries.map((e: { ledger: string; dr: string; cr: string; billRef: string | null }) => [e.ledger, rs(paise(e.dr) - paise(e.cr)), e.billRef]),
      [['Bank', '6000.00', null], ['Sharma Traders (CUS-1)', '-5000.00', 'INV-00002'], ['Sharma Traders (CUS-1)', '-1000.00', null]]);
    // a document Inventory cannot give right now → failed (+ one bell); Retry posts it
    inventoryDown = true;
    await ev('payment.received', { paymentId: 'p2' });
    inventoryDown = false;
    const failed = (await ok(OWN, 'GET', '/events?status=failed')).data;
    assert.equal(failed.length, 1);
    assert.ok(notes.some((n) => n.kind === 'accounts_failed'));
    payments.set('p2', { id: 'p2', date: '2026-05-26', customerId: C3, party: { name: 'Walk-in Retail', code: 'CUS-3' }, method: 'cash', amount: '1050.00', reference: null, allocations: [{ invoiceId: 'i1', invoiceNo: 'INV-00001', amount: '1050.00' }] });
    assert.equal((await ok(ACT, 'POST', `/events/${encodeURIComponent(failed[0].event_id)}/retry`)).status, 'posted');
    assert.equal((await ok(OWN, 'GET', '/events?status=failed')).data.length, 0);
    // an auto voucher is corrected in Inventory, not here
    assert.equal((await as(OWN, 'POST', `/vouchers/${rcpt.id}/reverse`, { reason: 'test it' })).json().error.code, 'from_inventory');

    // ---- vendors, bills (eligible ITC), reverse charge, blocked expense paid in cash, vendor payment
    const v1 = await ok(ACT, 'POST', '/vendors', { name: 'Asian Chem Supplies', gstin: '27AAACA1111B1Z1', termsDays: 30 });
    const v2 = await ok(ACT, 'POST', '/vendors', { name: 'Bengaluru Legal LLP', stateCode: '29' });
    const legal = await ok(OWN, 'POST', '/ledgers', { name: 'Legal Fees', groupId: 'indirect_expenses' });
    assert.equal((await as(OWN, 'POST', '/ledgers', { name: 'legal fees', groupId: 'indirect_expenses' })).statusCode, 409);
    const b1 = await ok(ACT, 'POST', '/bills', { vendorId: v1.id, billNo: 'AC/101', billDate: '2026-05-08', lines: [{ ledgerId: 'purchases', taxable: '50000', rate: 18, hsn: '3208' }] });
    assert.deepEqual([b1.cgst, b1.sgst, b1.igst, b1.itc, b1.total], ['4500.00', '4500.00', '0.00', '9000.00', '59000.00']);
    assert.equal((await as(ACT, 'POST', '/bills', { vendorId: v1.id, billNo: 'ac/ 101', billDate: '2026-05-09', lines: [{ ledgerId: 'purchases', taxable: '1', rate: 0 }] })).json().error.code, 'duplicate_bill');
    const b2 = await ok(ACT, 'POST', '/bills', { vendorId: v2.id, billNo: 'BL-7', billDate: '2026-05-15', reverseCharge: true, lines: [{ ledgerId: legal.id, taxable: '10000', rate: 18, hsn: '9982' }] });
    assert.deepEqual([b2.igst, b2.total], ['1800.00', '10000.00']);
    const e1 = await ok(ACT, 'POST', '/bills', { kind: 'expense', paidFrom: 'cash', billDate: '2026-05-18', notes: 'Staff lunch', lines: [{ ledgerId: 'office_expenses', taxable: '1000', rate: 5, itc: 'blocked' }] });
    assert.deepEqual([e1.itc, e1.blocked, e1.total], ['0.00', '50.00', '1050.00']);
    assert.equal((await as(CAT, 'POST', '/bills', { kind: 'expense', paidFrom: 'cash', billDate: '2026-05-18', lines: [{ ledgerId: 'office_expenses', taxable: '1', rate: 0 }] })).statusCode, 403);
    const vp = await ok(ACT, 'POST', '/vendor-payments', { vendorId: v1.id, date: '2026-05-28', amount: '30000', fromLedgerId: 'bank', reference: 'NEFT 991' });
    assert.deepEqual(vp.allocated.map((a: { billNo: string; amount: string }) => [a.billNo, a.amount]), [['AC/101', '30000.00']]);
    assert.equal((await as(ACT, 'POST', `/bills/${b1.id}/reverse`, { reason: 'wrong bill' })).json().error.code, 'has_payments');
    const ageC = (await ok(OWN, 'GET', '/ageing?kind=creditors&asOf=2026-05-31')).data;
    assert.deepEqual(ageC.map((r: { vendor: string; total: string }) => [r.vendor, r.total]).sort(), [['Asian Chem Supplies', '29000.00'], ['Bengaluru Legal LLP', '10000.00']]);
    const ageD = (await ok(OWN, 'GET', '/ageing?kind=debtors&asOf=2026-05-31')).data;
    const sharma = ageD.find((r: { ledger: string }) => r.ledger === 'Sharma Traders (CUS-1)');
    // INV-00002: 11,800 − 1,180 credit note − 5,000 received = 5,620 open; 1,000 advance on account
    assert.deepEqual([sharma.bills.find((b: { ref: string }) => b.ref === 'INV-00002').due, sharma.onAccount, sharma.total], ['5620.00', '-1000.00', '4620.00']);

    // ---- manual journal and contra rules
    assert.equal((await as(ACT, 'POST', '/vouchers', { type: 'journal', date: '2026-05-31', lines: [{ ledgerId: 'salary', dr: '20000' }, { ledgerId: 'cash', cr: '19000' }] })).json().error.code, 'unbalanced');
    assert.equal((await as(ACT, 'POST', '/vouchers', { type: 'contra', date: '2026-05-31', lines: [{ ledgerId: 'salary', dr: '1' }, { ledgerId: 'cash', cr: '1' }] })).statusCode, 400);
    await ok(ACT, 'POST', '/vouchers', { type: 'journal', date: '2026-05-31', narration: 'May salary', lines: [{ ledgerId: 'salary', dr: '20000' }, { ledgerId: 'cash', cr: '20000' }] });
    const wrong = await ok(ACT, 'POST', '/vouchers', { type: 'contra', date: '2026-05-30', lines: [{ ledgerId: 'bank', dr: '5000' }, { ledgerId: 'cash', cr: '5000' }] });
    const back = await ok(ACT, 'POST', `/vouchers/${wrong.id}/reverse`, { reason: 'entered twice' });
    assert.equal((await as(ACT, 'POST', `/vouchers/${wrong.id}/reverse`, { reason: 'again' })).json().error.code, 'already_reversed');
    assert.equal((await as(ACT, 'POST', `/vouchers/${back.id}/reverse`, { reason: 'undo' })).json().error.code, 'is_reversal');
    assert.equal((await ok(CAT, 'POST', `/vouchers/${wrong.id}/notes`, { body: 'CA: fine' })).id.length > 0, true);

    // ---- trial balance, P&L, balance sheet on 31 May (closing stock typed by hand)
    await ok(OWN, 'PUT', '/closing-stock', { date: '2026-05-31', amount: '60000' });
    tb = await ok(CAT, 'GET', '/reports/trial-balance?from=2026-04-01&to=2026-05-31');
    assert.ok(tb.balanced, JSON.stringify(tb));
    assert.equal(await bal('sales'), '-211999.70');
    assert.equal(await bal('output_cgst'), '-954.98');
    assert.equal(await bal('output_igst'), '-36000.00');
    assert.equal(await bal('input_cgst'), '4500.00');
    assert.equal(await bal('input_igst'), '1800.00');
    assert.equal(await bal('rcm_payable'), '-1800.00');
    assert.equal(await bal('round_off'), '-0.34');
    assert.equal(await bal('cash'), rs(paise('50000') - paise('1050') - paise('20000') + paise('1050')));   // opening − lunch − salary + cash receipt
    assert.equal(await bal('bank'), rs(paise('10000') + paise('6000') - paise('30000')));
    const pl = await ok(OWN, 'GET', '/reports/pl?from=2026-04-01&to=2026-05-31');
    assert.deepEqual([pl.trading.openingStock, pl.trading.closingStock, pl.grossProfit, pl.netProfit], ['40000.00', '60000.00', '182099.70', '151050.04']);
    const bs = await ok(OWN, 'GET', '/reports/bs?asOf=2026-05-31');
    assert.ok(bs.balanced, JSON.stringify(bs));
    assert.equal(bs.profit, '151050.04');
    assert.equal(bs.totalAssets, bs.totalLiabilities);

    // ---- GSTR-1 (May) on the fixture
    const g1 = await ok(OWN, 'GET', '/gst/gstr1?month=2026-05');
    assert.ok(g1.totals.match);
    assert.equal(g1.totals.documentsTaxable, '211999.70');
    const j = JSON.parse((await as(CAT, 'GET', '/gst/gstr1/download?month=2026-05&format=json')).body);
    assert.deepEqual([j.gstin, j.fp], ['27AAACC1234F1Z5', '052026']);
    assert.deepEqual(j.b2b, [{ ctin: GSTIN_C1, inv: [{ inum: 'INV-00002', idt: '05-05-2026', val: 11800, pos: '27', rchrg: 'N', inv_typ: 'R', itms: [{ num: 1, itm_det: { rt: 18, txval: 10000, iamt: 0, camt: 900, samt: 900, csamt: 0 } }] }] }]);
    assert.deepEqual(j.b2cl, [{ pos: '07', inv: [{ inum: 'INV-00003', idt: '10-05-2026', val: 236000, itms: [{ num: 1, itm_det: { rt: 18, txval: 200000, iamt: 36000, csamt: 0 } }] }] }]);
    assert.deepEqual(j.b2cs.map((x: { sply_ty: string; pos: string; rt: number; txval: number; camt: number }) => [x.sply_ty, x.pos, x.rt, x.txval, x.camt]).sort(), [['INTRA', '27', 12, 1999.7, 119.98], ['INTRA', '27', 5, 1000, 25]]);
    assert.equal(j.cdnr[0].ctin, GSTIN_C1);
    assert.deepEqual([j.cdnr[0].nt[0].nt_num, j.cdnr[0].nt[0].ntty, j.cdnr[0].nt[0].val], ['CRN-00001', 'C', 1180]);
    const hsnB2b = j.hsn.hsn_b2b.find((h: { hsn_sc: string }) => h.hsn_sc === '3208');
    assert.deepEqual([hsnB2b.qty, hsnB2b.txval], [9, 9000]);   // 10 sold − 1 credited
    assert.deepEqual(j.doc_issue.doc_det, [{ doc_num: 1, docs: [{ num: 1, from: 'INV-00001', to: 'INV-00005', totnum: 5, cancel: 1, net_issue: 4 }] }, { doc_num: 5, docs: [{ num: 1, from: 'CRN-00001', to: 'CRN-00001', totnum: 1, cancel: 0, net_issue: 1 }] }]);
    const xls = (await as(CAT, 'GET', '/gst/gstr1/download?month=2026-05&format=xls')).body;
    assert.ok(xls.includes('<Worksheet ss:Name="b2b">') && xls.includes('INV-00003'));
    assert.ok((await as(CAT, 'GET', '/gst/gstr1/download?month=2026-05&format=csv&section=b2cl')).body.startsWith('Invoice number,'));
    // GSTR-3B
    const g3 = await ok(OWN, 'GET', '/gst/gstr3b?month=2026-05');
    assert.deepEqual(g3.t31.a, { taxable: '211999.70', igst: '36000.00', cgst: '954.98', sgst: '954.98', cess: '0.00' });
    assert.deepEqual(g3.t31.d, { taxable: '10000.00', igst: '1800.00', cgst: '0.00', sgst: '0.00', cess: '0.00' });
    assert.deepEqual([g3.t4.a3.igst, g3.t4.a5.cgst, g3.t4.b1.cgst, g3.t4.net.cgst, g3.t4.net.igst], ['1800.00', '4525.00', '25.00', '4500.00', '1800.00']);
    assert.deepEqual(g3.t32, [{ pos: '07', taxable: '200000.00', igst: '36000.00' }]);

    // ---- Tally: every voucher balanced (Accounts' own vouchers; with Inventory's on request)
    const chk = await ok(CAT, 'GET', '/tally?from=2026-04-01&to=2026-05-31');
    assert.deepEqual([chk.vouchers, chk.problems], [7, []]);    // 2 bills, expense, vendor payment, journal, contra + its reversal
    for (const inc of ['0', '1']) {
      const xml = (await as(CAT, 'GET', `/tally?from=2026-04-01&to=2026-05-31&part=vouchers&includeInventory=${inc}`)).body;
      const vouchersXml = xml.split('<VOUCHER ').slice(1);
      assert.equal(vouchersXml.length, inc === '1' ? 7 + 9 : 7);
      for (const v of vouchersXml) {
        const amts = [...v.matchAll(/<ISPARTYLEDGER>\w+<\/ISPARTYLEDGER><AMOUNT>(-?[\d.]+)<\/AMOUNT>/g)].map((m) => paise(m[1]!));
        assert.equal(amts.reduce((a, x) => a + x, 0n), 0n, v.slice(0, 200));
      }
    }
    assert.ok((await as(CAT, 'GET', '/tally?from=2026-04-01&to=2026-05-31&part=masters')).body.includes('<PARENT>Sundry Creditors</PARENT>'));

    // ---- Checks: Accounts = Inventory
    const ch = await ok(CAT, 'GET', '/checks?from=2026-04-01&to=2026-05-31');
    for (const c of ch.checks as { key: string; ok: boolean; detail: string }[]) assert.equal(c.ok, true, `${c.key}: ${c.detail}`);

    // ---- replay: a second Rebuild posts nothing new
    const before = (await vouchers()).length;
    const rb2 = await ok(OWN, 'POST', '/rebuild', {});
    assert.deepEqual([rb2.posted, rb2.reversed, rb2.failed], [0, 0, 0]);
    assert.equal((await vouchers()).length, before);

    // ---- period lock: manual posting refused; a late Inventory invoice lands on the first open day; unlock owner / admin only
    await ok(ACT, 'POST', '/lock', { until: '2026-05-31', reason: 'May filed' });
    assert.equal((await as(ACT, 'POST', '/vouchers', { type: 'journal', date: '2026-05-30', lines: [{ ledgerId: 'rent', dr: '1' }, { ledgerId: 'cash', cr: '1' }] })).json().error.code, 'period_locked');
    assert.equal((await as(ACT, 'PUT', '/closing-stock', { date: '2026-05-31', amount: '1' })).json().error.code, 'period_locked');
    invoices.set('i6', inv({ id: 'i6', number: 'INV-00006', date: '2026-05-30', customerId: C3, lines: [line({ taxable: '300.00', rate: '0' })] }));
    await ev('invoice.created', { invoiceId: 'i6' });
    const late = (await vouchers()).find((v) => v.type === 'sales' && v.date === '2026-06-01')!;
    assert.match(String(late.note), /locked till 2026-05-31/);
    assert.equal(await bal('sales'), '-211999.70');               // May unchanged
    assert.equal((await as(ACT, 'POST', '/unlock', { reason: 'fix entry' })).statusCode, 403);
    assert.equal((await as(ACT, 'POST', '/lock', { until: '2026-04-30' })).json().error.code, 'use_unlock');
    await ok(OWN, 'POST', '/unlock', { until: null, reason: 'CA asked to fix a bill' });
    const lk = await ok(CAT, 'GET', '/lock');
    assert.deepEqual([lk.lockedUntil, lk.history.map((h: { action: string }) => h.action)], [null, ['unlock', 'lock']]);
    const auditRows = (await ok(OWN, 'GET', '/audit')).data.map((a: { action: string }) => a.action);
    for (const a of ['period.unlocked', 'period.locked', 'export', 'bill.posted', 'vendor.paid', 'voucher.reversed', 'openings', 'rebuild']) assert.ok(auditRows.includes(a), a);
    assert.equal((await as(CAT, 'GET', '/audit')).statusCode, 403);
  });
}

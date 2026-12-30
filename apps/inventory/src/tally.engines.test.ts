// N17 P1 on every engine: Tally settings, export check + history, the masters / vouchers XML files, the repeat guard and
// the warning for an invoice cancelled after it was sent.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { generateKeyPair, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines, userToken } from '@crm/app-sdk/testing';
import { buildInventoryApp, buildStores } from './app.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);

for (const eng of engines) {
  test(`inventory Tally export on ${eng.name}`, { skip: eng.skip }, async () => {
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const C1 = randomUUID(), C2 = randomUUID(), P1 = randomUUID();
    const products = [{ id: P1, sku: 'OIL-1', name: 'Mustard Oil & Co', uom: 'Ltr', hsn_sac: '1514', track_stock: false, is_active: true }];
    const custs: Record<string, object> = {
      [C1]: { id: C1, code: 'CUS-1', business_name: 'Sharma Stores', gstin: '07AAACS1234A1Z1', assigned_user_id: null, credit_limit: null, credit_policy: null, opening_balance: '0.00', payment_terms_days: 0, whatsapp_number: null, email: null },
      [C2]: { id: C2, code: 'CUS-2', business_name: 'Gupta Mart', gstin: '09AAACG1234A1Z1', assigned_user_id: null, credit_limit: null, credit_policy: null, opening_balance: '0.00', payment_terms_days: 0, whatsapp_number: null, email: null } };
    const core = {
      customers: { get: async (_t: string, id: string) => custs[id] },
      workspace: { get: async () => ({ legalName: 'Check Traders', displayName: null, gstin: '07ABCDE1234F1Z5', stateCode: '07', address: { line1: '12 MG Road', city: 'New Delhi', pincode: '110001' }, timezone: 'Asia/Kolkata', currency: 'INR',
        settings: { creditPolicy: 'flag', orderApprovalThreshold: null, allowBackorder: false } }) },
      products: { list: async () => products, get: async (_t: string, id: string) => products.find((p) => p.id === id) },
      pricing: { quote: async (_t: string, _c: string, lines: { productId: string; qty: number }[]) => lines.map((l) => {
        const taxable = 200 * l.qty, tax = taxable * 0.05;
        return { ok: true, productId: l.productId, qty: l.qty, sku: 'OIL-1', name: 'Mustard Oil & Co', listPrice: '200.00', unitPrice: '200.00', discountAmt: '0.00',
          taxableValue: taxable.toFixed(2), taxRate: '5.000', taxAmt: tax.toFixed(2), lineTotal: (taxable + tax).toFixed(2), priceIncludesTax: false, priceSource: 'base', priceRuleId: null };
      }) }
    } as unknown as CoreClient;
    const app = await buildInventoryApp({ corePublicKey: keys.publicKey, stores, core });
    cleanup.push(() => app.close());
    const as = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
      app.inject({ method, url, payload, headers: { 'x-crm-internal': userToken(keys.privateKey, { app: 'inventory', tenantId: 'T-tally', userId: 'user-1' }), 'idempotency-key': randomUUID() } });
    const invoiceFor = async (customerId: string, qty: number) => {
      const o = (await as('POST', '/orders', { customerId, lines: [{ productId: P1, qty }], shippingCharge: 50 })).json();
      const r = await as('POST', `/orders/${o.id}/invoice`, {}); assert.equal(r.statusCode, 201, r.body); return r.json();
    };

    // settings: defaults, then the CA's names
    const st0 = (await as('GET', '/tally/settings')).json();
    assert.deepEqual([st0.ledgers.sales, st0.ledgers.cgst, st0.partyGroup, st0.voucherTypes.receipt, st0.mode], ['Sales', 'Output CGST', 'Sundry Debtors', 'Receipt', 'inventory']);
    const st = (await as('PUT', '/tally/settings', { company: 'Check Traders 2026-27', ledgers: { sales: 'Sales GST', upi: 'HDFC Bank' } })).json();
    assert.deepEqual([st.company, st.ledgers.sales, st.ledgers.upi, st.ledgers.igst], ['Check Traders 2026-27', 'Sales GST', 'HDFC Bank', 'Output IGST']);
    assert.equal((await as('PUT', '/tally/settings', { ledgers: { sales: '' } })).statusCode, 400);
    assert.equal((await as('GET', '/tally/exports')).json().data.length, 0);
    assert.equal((await as('POST', '/tally/export', {})).json().empty, true);

    // documents: intra-state (CGST+SGST), inter-state (IGST), a UPI payment, a credit note
    const I1 = await invoiceFor(C1, 2);   // 400 + 20 GST + 50 shipping = 470
    const I2 = await invoiceFor(C2, 1);   // 200 + 10 IGST + 50 = 260
    assert.equal((await as('POST', '/payments', { customerId: C1, amount: '500.00', method: 'upi', reference: 'UTR123' })).statusCode, 201);
    assert.equal((await as('POST', `/invoices/${I2.id}/credit-note`, { reason: 'Returned', lines: [{ lineNo: 1, qty: 1 }] })).statusCode, 201);

    const dry = (await as('POST', '/tally/export', { dryRun: true })).json();
    assert.deepEqual([dry.counts, dry.problems, dry.recorded], [{ invoices: 2, creditNotes: 1, receipts: 1, parties: 2, items: 1 }, [], false]);
    const ex = await as('POST', '/tally/export', {});
    assert.equal(ex.statusCode, 200, ex.body);
    const E = ex.json().export;
    assert.equal(ex.json().recorded, true);
    const hist = (await as('GET', '/tally/exports')).json().data;
    assert.deepEqual([hist.length, hist[0].created_by, hist[0].counts.invoices, hist[0].mode], [1, 'user-1', 2, 'since_last']);

    const m = await as('GET', `/tally/exports/${E.id}/masters.xml`);
    assert.equal(m.statusCode, 200);
    assert.match(String(m.headers['content-type']), /xml/);
    assert.match(m.body, /<SVCURRENTCOMPANY>Check Traders 2026-27<\/SVCURRENTCOMPANY>/);
    assert.match(m.body, /<STOCKITEM NAME="Mustard Oil &amp; Co" ACTION="Create">/);
    assert.match(m.body, /<LEDGER NAME="Sharma Stores \(CUS-1\)" ACTION="Create">/);
    assert.match(m.body, /<LEDSTATENAME>Uttar Pradesh<\/LEDSTATENAME>/);
    const v = (await as('GET', `/tally/exports/${E.id}/vouchers.xml`)).body;
    assert.equal(v.match(/<VOUCHER /g)!.length, 4);
    assert.match(v, /<VOUCHERNUMBER>INV-00001<\/VOUCHERNUMBER>/);
    assert.match(v, /<LEDGERNAME>Output IGST<\/LEDGERNAME><ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE><AMOUNT>10.00/);
    assert.match(v, /<LEDGERNAME>Output SGST<\/LEDGERNAME><ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE><AMOUNT>10.00/);
    assert.match(v, /<LEDGERNAME>HDFC Bank<\/LEDGERNAME><ISDEEMEDPOSITIVE>Yes<\/ISDEEMEDPOSITIVE><AMOUNT>-500.00/);
    assert.match(v, /<NAME>INV-00001<\/NAME><BILLTYPE>Agst Ref<\/BILLTYPE><AMOUNT>470.00/);
    assert.match(v, /<NAME>INV-00002<\/NAME><BILLTYPE>Agst Ref<\/BILLTYPE><AMOUNT>210.00/);   // credit note against invoice 2 (the line, not the shipping)
    assert.ok(v.indexOf('INV-00002</VOUCHERNUMBER>') < v.indexOf('CRN-00001</VOUCHERNUMBER>'), 'invoice before its credit note')

    // nothing new since; the same range again is refused unless confirmed (Tally would add the vouchers twice)
    assert.equal((await as('POST', '/tally/export', {})).json().empty, true);
    const rep = await as('POST', '/tally/export', { mode: 'range', from: '2000-01-01', to: '2999-12-31' });
    assert.deepEqual([rep.statusCode, rep.json().error.code], [409, 'already_sent']);
    const again = (await as('POST', '/tally/export', { mode: 'range', from: '2000-01-01', to: '2999-12-31', allowRepeat: true })).json();
    assert.deepEqual([again.recorded, again.repeated], [true, 4]);
    assert.equal((await as('POST', '/tally/export', { mode: 'range', from: '2999-01-01', to: '2000-12-31' })).statusCode, 400);

    // an invoice voided after it was sent: left out from now on, and the CA is told to cancel it in Tally
    const I3 = await invoiceFor(C1, 1);
    assert.equal((await as('POST', '/tally/export', {})).json().counts.invoices, 1);
    assert.equal((await as('POST', `/invoices/${I3.id}/void`, { reason: 'mistake' })).statusCode, 200);
    const w = (await as('POST', '/tally/export', { mode: 'range', from: '2000-01-01', to: '2999-12-31', dryRun: true })).json();
    assert.equal(w.counts.invoices, 2);
    assert.ok(w.warnings.some((x: string) => x.includes(`${I3.invoice_no} was sent to Tally`)), JSON.stringify(w.warnings));
    assert.equal(I1.invoice_no, 'INV-00001');
  });
}

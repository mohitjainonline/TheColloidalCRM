// N16 P1 on every engine: e-invoice through the free portal. Settings, HSN rule, UQC, cess + round-off, addresses,
// export JSON (INV-01 v1.1), import of the signed result (IRN locks the invoice), cancel within 24 h, credit notes with
// GST reversed, e-way bill Part B.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { generateKeyPair, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines, userToken } from '@crm/app-sdk/testing';
import { buildInventoryApp, buildStores } from './app.js';

const keys = generateKeyPair();
const paiseOf = (v: string) => BigInt(v.replace('.', ''));
const paiseSum = (d: { taxable: string; cgst: string; sgst: string; igst: string; cess: string; shipping: string; roundOff: string }) => [d.taxable, d.cgst, d.sgst, d.igst, d.cess, d.shipping, d.roundOff].reduce((a, x) => a + paiseOf(x), 0n);
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);

for (const eng of engines) {
  test(`inventory e-invoice on ${eng.name}`, { skip: eng.skip }, async () => {
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const C2 = randomUUID(), P1 = randomUUID(), P2 = randomUUID();
    const products = [{ id: P1, sku: 'OIL-1', name: 'Mustard Oil', uom: 'Ltr', hsn_sac: '1514', track_stock: false, is_active: true },
      { id: P2, sku: 'PAN-1', name: 'Pan Masala', uom: 'box', hsn_sac: '2106', track_stock: false, is_active: true }];
    const price = { [P1]: '200.00', [P2]: '500.00' } as Record<string, string>;
    const core = {
      customers: { get: async () => ({ id: C2, code: 'CUS-9', business_name: 'Gupta Mart', gstin: '09AAACG1234A1Z1', assigned_user_id: null, credit_limit: null, credit_policy: null, opening_balance: '0.00', payment_terms_days: 0, whatsapp_number: '+919811111111', email: null }) },
      workspace: { get: async () => ({ legalName: 'Check Traders Pvt Ltd', displayName: null, gstin: '07ABCDE1234F1Z5', stateCode: '07', address: { line1: '12 MG Road', city: 'New Delhi', pincode: '110001' }, timezone: 'Asia/Kolkata', currency: 'INR',
        settings: { creditPolicy: 'flag', orderApprovalThreshold: null, allowBackorder: false } }) },
      products: { list: async () => products, get: async (_t: string, id: string) => products.find((p) => p.id === id) },
      pricing: { quote: async (_t: string, _c: string, lines: { productId: string; qty: number }[]) => lines.map((l) => {
        const p = products.find((x) => x.id === l.productId)!; const unit = Number(price[l.productId]); const taxable = unit * l.qty; const tax = taxable * 0.05;
        return { ok: true, productId: l.productId, qty: l.qty, sku: p.sku, name: p.name, listPrice: unit.toFixed(2), unitPrice: unit.toFixed(2), discountAmt: '0.00',
          taxableValue: taxable.toFixed(2), taxRate: '5.000', taxAmt: tax.toFixed(2), lineTotal: (taxable + tax).toFixed(2), priceIncludesTax: false, priceSource: 'base', priceRuleId: null };
      }) }
    } as unknown as CoreClient;
    const app = await buildInventoryApp({ corePublicKey: keys.publicKey, stores, core });
    cleanup.push(() => app.close());
    const as = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
      app.inject({ method, url, payload, headers: { 'x-crm-internal': userToken(keys.privateKey, { app: 'inventory', tenantId: 'T-einv', userId: 'user-1' }), 'idempotency-key': randomUUID() } });
    const invoiceFor = async (lines: object[]) => { const o = (await as('POST', '/orders', { customerId: C2, lines })).json(); return as('POST', `/orders/${o.id}/invoice`, {}); };

    // settings: e-invoice on, above Rs 5 crore = 6-digit HSN needed; our 4-digit codes are refused (only because e-invoice is on)
    const st = await as('PUT', '/settings', { roundOff: true, einvoice: { enabled: true, aatoBand: '5cr_to_10cr' } });
    assert.deepEqual(st.json(), { stockTracking: false, roundOff: true, einvoice: { enabled: true, aatoBand: '5cr_to_10cr' } });
    const refused = await invoiceFor([{ productId: P1, qty: 1 }]);
    assert.deepEqual([refused.statusCode, refused.json().error.code], [422, 'hsn_invalid']);
    await as('PUT', '/settings', { einvoice: { aatoBand: 'below_5cr' } });

    // product GST data (cess 1.5 % on pan masala), units and the customer's billing address
    assert.equal((await as('PUT', `/einvoice/products/${P2}`, { cessRate: '1.5' })).statusCode, 200);
    assert.equal((await as('PUT', `/einvoice/products/${P1}`, { uqc: 'XYZ' })).statusCode, 400);
    const units = (await as('GET', '/einvoice/units')).json();
    assert.ok(units.uqc.LTR && units.uqc.NOS);
    assert.equal((await as('PUT', '/einvoice/units', { map: { box: 'BOX' } })).json().map.box, 'BOX');
    const ad = await as('PUT', `/customers/${C2}/addresses`, { billing: { legal_name: 'Gupta Mart LLP', line1: '5 Civil Lines', city: 'Lucknow', pincode: '226001', state_code: '09' } });
    assert.equal(ad.json().billing.city, 'Lucknow', ad.body);
    assert.equal((await as('PUT', `/customers/${C2}/addresses`, { billing: { pincode: '12' } })).statusCode, 400);

    // invoice: 1 oil (210.00) + 1 pan masala (525.00 + cess 7.50) = 742.50 -> rounded to 743.00
    const r = await invoiceFor([{ productId: P1, qty: 1 }, { productId: P2, qty: 1 }]);
    assert.equal(r.statusCode, 201, r.body);
    const I = r.json();
    assert.deepEqual([I.total, I.cess, I.round_off, I.lines[0].uqc, I.lines[1].uqc, I.lines[1].cess_amt, I.warnings], ['743.00', '7.50', '0.50', 'LTR', 'BOX', '7.50', []]);
    assert.equal((await as('GET', `/customers/${C2}/ledger`)).json().entries[0].debit, '743.00');

    // export (one, then by date range), with Part B of the e-way bill
    assert.equal((await as('PUT', `/invoices/${I.id}/einvoice-details`, { transport: { vehicle_no: 'dl 01 ab 1234', distance_km: 550, trans_mode: '1' } })).statusCode, 200);
    const x = (await as('GET', `/invoices/${I.id}/einvoice`)).json();
    assert.deepEqual(x.errors, []);
    const j = x.json;
    assert.deepEqual([j.Version, j.TranDtls.SupTyp, j.DocDtls.Typ, j.DocDtls.No, j.SellerDtls.Pin, j.SellerDtls.Stcd, j.BuyerDtls.LglNm, j.BuyerDtls.Pos, j.BuyerDtls.Stcd],
      ['1.1', 'B2B', 'INV', 'INV-00001', 110001, '07', 'Gupta Mart LLP', '09', '09']);
    assert.match(j.DocDtls.Dt, /^\d{2}\/\d{2}\/\d{4}$/);
    assert.deepEqual([j.ItemList.length, j.ItemList[1].Unit, j.ItemList[1].CesAmt, j.ItemList[1].IgstAmt, j.ItemList[0].IsServc], [2, 'BOX', 7.5, 25, 'N']);
    assert.deepEqual([j.ValDtls.AssVal, j.ValDtls.IgstVal, j.ValDtls.CesVal, j.ValDtls.RndOffAmt, j.ValDtls.TotInvVal], [700, 35, 7.5, 0.5, 743]);
    assert.deepEqual(j.EwbDtls, { Distance: 550, VehNo: 'DL01AB1234', VehType: 'R', TransMode: '1' });
    const bulk = (await as('POST', '/einvoice/export', { from: '2000-01-01', to: '2999-12-31' })).json();
    assert.deepEqual([bulk.count, bulk.problems.length], [1, 0]);
    const file = await as('GET', `/invoices/${I.id}/einvoice.json`);
    assert.deepEqual([file.statusCode, file.headers['content-disposition'], file.json()[0].DocDtls.No], [200, 'attachment; filename="einvoice-INV-00001.json"', 'INV-00001']);
    assert.equal((await as('GET', '/einvoice/export.json?from=2000-01-01&to=2999-12-31')).json().length, 1);

    // the portal's answer: IRN + signed QR (a JWT whose data names the document); the invoice is then locked
    const irn = 'a'.repeat(64);
    const qr = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ data: JSON.stringify({ DocNo: 'INV-00001', Irn: irn, SellerGstin: '07ABCDE1234F1Z5' }) })).toString('base64url')}.sig`;
    const ist = new Date(Date.now() + 5.5 * 3_600_000).toISOString().replace('T', ' ').slice(0, 19);
    const imp = (await as('POST', '/einvoice/import', { data: { Status: 1, Data: [{ AckNo: 112010036563310, AckDt: ist, Irn: irn, SignedInvoice: 'x', SignedQRCode: qr }, { Irn: 'b'.repeat(64), DocNo: 'INV-99999' }] } })).json();
    assert.deepEqual([imp.found, imp.stored, imp.report[1].status], [2, 1, 'not_found']);
    const locked = (await as('GET', `/invoices/${I.id}`)).json();
    assert.deepEqual([locked.irn, locked.irn_status, locked.irn_locked, locked.ack_no], [irn, 'active', true, '112010036563310']);
    assert.equal((await as('POST', `/invoices/${I.id}/void`, { reason: 'mistake' })).json().error.code, 'irn_active');
    assert.equal((await as('PUT', `/invoices/${I.id}/einvoice-details`, { buyer: { city: 'Kanpur' } })).json().error.code, 'irn_locked');
    assert.deepEqual((await as('GET', `/invoices/${I.id}/einvoice`)).json().errors, ['This invoice already has an IRN']);
    const pdf = await as('GET', `/invoices/${I.id}/pdf`);
    assert.equal(pdf.statusCode, 200);
    assert.equal(pdf.rawPayload.subarray(0, 4).toString(), '%PDF');
    assert.ok((pdf.rawPayload.toString('latin1').match(/ re\n/g) ?? []).length > 200, 'the QR code is drawn');      // its squares

    // credit note against the invoice (half the oil back): its own series, GST reversed, ledger credited, due goes down
    const cn = await as('POST', `/invoices/${I.id}/credit-note`, { reason: 'Goods returned', lines: [{ lineNo: 1, qty: 0.5 }] });
    assert.equal(cn.statusCode, 201, cn.body);
    assert.deepEqual([cn.json().invoice_no, cn.json().type, cn.json().taxable_value, cn.json().igst, cn.json().total], ['CRN-00001', 'credit_note', '100.00', '5.00', '105.00']);
    assert.equal((await as('POST', `/invoices/${I.id}/credit-note`, { reason: 'again', lines: [{ lineNo: 1, qty: 1 }] })).statusCode, 400);
    const after1 = (await as('GET', `/invoices/${I.id}`)).json();
    assert.deepEqual([after1.credited, after1.status], ['105.00', 'issued']);
    const cj = (await as('GET', `/invoices/${cn.json().id}/einvoice`)).json();
    assert.deepEqual([cj.errors, cj.json?.DocDtls.Typ, cj.json?.RefDtls.PrecDocDtls[0].InvNo], [[], 'CRN', 'INV-00001']);
    assert.equal((await as('GET', `/customers/${C2}/outstanding`)).json().outstanding, '638.00');

    // N3 Accounts reads the full documents (read only) by id and by date range
    const accOp = (name: string, body: object, scope = 'inventory:read') => app.inject({ method: 'POST', url: `/_api/${name}`, payload: body,
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'inventory', sub: 'app:accounts', tid: 'T-einv', mode: 'full', scopes: [scope] }) } });
    const ad1 = (await accOp('accounts_docs', { kind: 'invoice', ids: [cn.json().id] })).json();
    const nd = ad1.data[0];
    assert.deepEqual([ad1.total, nd.type, nd.number, nd.creditOfNo, nd.taxable, nd.igst, nd.total, nd.party.gstin, nd.pos, nd.sellerState, nd.lines.length, nd.lines[0].hsn],
      [1, 'credit_note', 'CRN-00001', 'INV-00001', '100.00', '5.00', '105.00', '09AAACG1234A1Z1', '09', '07', 1, '1514']);
    const today = nd.date as string;
    const all = (await accOp('accounts_docs', { kind: 'invoice', from: today, to: today })).json();
    assert.equal(all.total, 2);
    const id1 = all.data.find((d: { type: string }) => d.type === 'invoice');
    assert.equal(paiseSum(id1), paiseOf(id1.total));
    assert.equal((await accOp('accounts_docs', { kind: 'invoice', ids: [I.id] }, 'inventory:create_order')).statusCode, 403);

    // cancelled on the portal within 24 hours: recorded with a reason; then the invoice may be voided (after its credit note)
    assert.equal((await as('POST', `/invoices/${I.id}/irn/cancel`, { reason: '9', remark: 'x' })).statusCode, 400);
    const can = (await as('POST', `/invoices/${I.id}/irn/cancel`, { reason: '2', remark: 'wrong rate' })).json();
    assert.deepEqual([can.irn_status, can.irn_cancel_reason], ['cancelled', '2']);
    assert.equal((await as('POST', `/invoices/${I.id}/void`, { reason: 'wrong rate' })).json().error.code, 'has_credit_notes');
    assert.equal((await as('POST', `/invoices/${cn.json().id}/void`, { reason: 'undo' })).statusCode, 200);
    assert.equal((await as('POST', `/invoices/${I.id}/void`, { reason: 'wrong rate' })).statusCode, 200);
    assert.equal((await as('GET', `/customers/${C2}/outstanding`)).json().outstanding, '0.00');
    assert.ok((await as('GET', `/invoices/${I.id}/einvoice`)).json().errors.includes('This invoice is void: it is not reported'));
    // N3: a payment with nothing open (an advance) and Inventory's totals for the Accounts checks (void documents left out)
    const pay = await accOp('record_payment', { customerId: C2, amount: '100.00', provider: 'fieldsales', providerRef: 'visit-1', method: 'cash' }, 'inventory:record_payment');
    assert.equal(pay.statusCode, 200, pay.body);
    const pd = (await accOp('accounts_docs', { kind: 'payment', ids: [pay.json().paymentId] })).json().data[0];
    assert.deepEqual([pd.method, pd.amount, pd.party.name, pd.allocations, pd.date], ['cash', '100.00', 'Gupta Mart', [], today]);
    const tot = (await accOp('accounts_totals', { from: today, to: today })).json();
    assert.deepEqual([tot.sales, tot.creditNotes, tot.outputGst, tot.receipts, tot.receivableMovement], ['0.00', '0.00', '0.00', '100.00', '-100.00']);
  });
}

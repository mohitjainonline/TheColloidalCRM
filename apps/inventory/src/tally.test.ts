import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TALLY_DEFAULTS, checkData, esc, mastersXml, partyLedgerName, sentBefore, tallyDate, vouchersXml, type ReceiptDoc, type SalesDoc, type TallyData } from './tally.js';

const party = { customerId: 'c1', name: 'Gupta & Sons <Mart>', code: 'CUS-1', gstin: '09AAACG1234A1Z1', stateCode: '09', line1: '5 Civil Lines', city: 'Lucknow', pincode: '226001' };
const line = (o: Partial<SalesDoc['lines'][0]> = {}) => ({ name: 'Mustard Oil', hsn: '1514', uom: 'Ltr', uqc: 'LTR', qty: '2.000', taxable: 40000n, taxRate: '5.000', cessRate: '0', isService: false, ...o });
const inv = (o: Partial<SalesDoc> = {}): SalesDoc => ({ kind: 'invoice', id: 'i1', number: 'INV-00001', date: '2026-12-05', createdAt: new Date('2026-12-05T10:00:00Z'), party, pos: '07',
  cgst: 1000n, sgst: 1000n, igst: 0n, cess: 0n, shipping: 5000n, roundOff: 0n, total: 47000n, taxableHeader: 40000n, lines: [line()], narration: 'Invoice INV-00001', ...o });
const s = TALLY_DEFAULTS;
const xml = (d: TallyData, set = s) => [...vouchersXml(d, set)].join('');
/** every voucher's AMOUNTs at the ledger level (not bill / accounting allocations) add up to zero */
function balanced(x: string) {
  for (const v of x.split('<VOUCHER ').slice(1)) {
    const flat = v.replace(/<BILLALLOCATIONS\.LIST>.*?<\/BILLALLOCATIONS\.LIST>/g, '').replace(/<ACCOUNTINGALLOCATIONS\.LIST>.*?<\/ACCOUNTINGALLOCATIONS\.LIST>/g, '');
    const sum = [...flat.matchAll(/<AMOUNT>(-?\d+\.\d\d)<\/AMOUNT>/g)].reduce((a, m) => a + Math.round(Number(m[1]) * 100), 0);
    assert.equal(sum, 0, v.slice(0, 200));
  }
}

test('escaping: XML specials and control characters', () => {
  assert.equal(esc(`a&b<c>"d'\u0001e`), 'a&amp;b&lt;c&gt;&quot;d&apos;e');
  assert.equal(esc('हिंदी ₹'), 'हिंदी ₹');
  assert.equal(tallyDate('2026-12-05'), '20261205');
  assert.equal(partyLedgerName(party), 'Gupta & Sons <Mart> (CUS-1)');
});
test('intra-state sales invoice: balanced, CGST + SGST, party debited with a New Ref bill', () => {
  const x = xml({ sales: [inv()], receipts: [] });
  balanced(x);
  assert.match(x, /<TALLYREQUEST>Import Data<\/TALLYREQUEST>/);
  assert.match(x, /<REPORTNAME>Vouchers<\/REPORTNAME>/);
  assert.match(x, /<DATE>20261205<\/DATE>/);
  assert.match(x, /<LEDGERNAME>Gupta &amp; Sons &lt;Mart&gt; \(CUS-1\)<\/LEDGERNAME><ISDEEMEDPOSITIVE>Yes<\/ISDEEMEDPOSITIVE><ISPARTYLEDGER>Yes<\/ISPARTYLEDGER><AMOUNT>-470.00<\/AMOUNT>/);
  assert.match(x, /<BILLTYPE>New Ref<\/BILLTYPE><AMOUNT>-470.00/);
  assert.match(x, /<LEDGERNAME>Output CGST<\/LEDGERNAME><ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE><AMOUNT>10.00/);
  assert.match(x, /<RATE>200.00\/Ltr<\/RATE><AMOUNT>400.00<\/AMOUNT><ACTUALQTY> 2 Ltr<\/ACTUALQTY>/);
  assert.match(x, /<LEDGERNAME>Freight Charges<\/LEDGERNAME>/);
  assert.doesNotMatch(x, /<\w+>[^<]*&(?!amp;|lt;|gt;|quot;|apos;|#4;)/);
  assert.deepEqual(checkData({ sales: [inv()], receipts: [] }, s), []);
});
test('inter-state with round-off (negative) and cess; accounting mode', () => {
  const d = inv({ cgst: 0n, sgst: 0n, igst: 2000n, cess: 300n, shipping: 0n, roundOff: -30n, total: 42270n });
  const x = xml({ sales: [d], receipts: [] }, { ...s, mode: 'accounting' });
  balanced(x);
  assert.match(x, /<LEDGERNAME>Output IGST<\/LEDGERNAME><ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE><AMOUNT>20.00/);
  assert.match(x, /<LEDGERNAME>Round Off<\/LEDGERNAME><ISDEEMEDPOSITIVE>Yes<\/ISDEEMEDPOSITIVE><AMOUNT>-0.30/);
  assert.doesNotMatch(x, /ALLINVENTORYENTRIES|Output CGST/);
  assert.match(x, /<ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales<\/LEDGERNAME><ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE><AMOUNT>400.00/);
});
test('credit note: mirrored signs, Agst Ref to the original invoice', () => {
  const d = inv({ kind: 'credit_note', number: 'CRN-00001', againstNo: 'INV-00001', shipping: 0n, total: 42000n });
  const x = xml({ sales: [d], receipts: [] });
  balanced(x);
  assert.match(x, /VCHTYPE="Credit Note"/);
  assert.match(x, /<ISPARTYLEDGER>Yes<\/ISPARTYLEDGER><AMOUNT>420.00<\/AMOUNT><BILLALLOCATIONS.LIST><NAME>INV-00001<\/NAME><BILLTYPE>Agst Ref<\/BILLTYPE>/);
  assert.match(x, /<STOCKITEMNAME>Mustard Oil<\/STOCKITEMNAME><ISDEEMEDPOSITIVE>Yes<\/ISDEEMEDPOSITIVE><RATE>200.00\/Ltr<\/RATE><AMOUNT>-400.00/);
});
test('receipt: bank debited, party credited against invoices, the rest on account', () => {
  const r: ReceiptDoc = { id: 'p1', number: 'RCPT-ABC', date: '2026-12-06', createdAt: new Date(), party, amount: 50000n, method: 'upi', allocations: [{ invoiceNo: 'INV-00001', amount: 47000n }], reference: 'UTR1' };
  const x = xml({ sales: [], receipts: [r] }, { ...s, ledgers: { ...s.ledgers, upi: 'HDFC Bank' } });
  balanced(x);
  assert.match(x, /<LEDGERNAME>HDFC Bank<\/LEDGERNAME><ISDEEMEDPOSITIVE>Yes<\/ISDEEMEDPOSITIVE><AMOUNT>-500.00/);
  assert.match(x, /<NAME>INV-00001<\/NAME><BILLTYPE>Agst Ref<\/BILLTYPE><AMOUNT>470.00/);
  assert.match(x, /<BILLTYPE>On Account<\/BILLTYPE><AMOUNT>30.00/);
});
test('unbalanced or incomplete documents are refused in plain words', () => {
  const p = checkData({ sales: [inv({ total: 47001n })], receipts: [] }, { ...s, ledgers: { ...s.ledgers, freight: ' ' } });
  assert.equal(p[0]!.number, 'INV-00001');
  assert.match(p[0]!.errors.join(' '), /differ by Rs 0.01/);
  assert.match(p[0]!.errors.join(' '), /Shipping has no Tally ledger/);
});
test('masters: unit with UQC, stock item with HSN + GST rates, party ledger with GSTIN and state', () => {
  const x = [...mastersXml({ sales: [inv(), inv({ id: 'i2', number: 'INV-2' })], receipts: [] }, { ...s, company: 'A & B Traders' })].join('');
  assert.match(x, /<REPORTNAME>All Masters<\/REPORTNAME><STATICVARIABLES><SVCURRENTCOMPANY>A &amp; B Traders</);
  assert.equal(x.match(/<STOCKITEM /g)!.length, 1);
  assert.match(x, /<UNIT NAME="Ltr" ACTION="Create"><NAME>Ltr<\/NAME><ISSIMPLEUNIT>Yes<\/ISSIMPLEUNIT>.*<GSTREPUOM>LTR<\/GSTREPUOM>/);
  assert.match(x, /<HSNCODE>1514<\/HSNCODE>/);
  assert.match(x, /<GSTRATEDUTYHEAD>Integrated Tax<\/GSTRATEDUTYHEAD><GSTRATEVALUATIONTYPE>Based on Value<\/GSTRATEVALUATIONTYPE><GSTRATE>5<\/GSTRATE>/);
  assert.match(x, /<GSTRATEDUTYHEAD>Central Tax<\/GSTRATEDUTYHEAD><GSTRATEVALUATIONTYPE>Based on Value<\/GSTRATEVALUATIONTYPE><GSTRATE>2.5<\/GSTRATE>/);
  assert.match(x, /<LEDGER NAME="Gupta &amp; Sons &lt;Mart&gt; \(CUS-1\)" ACTION="Create">.*<PARENT>Sundry Debtors<\/PARENT><ISBILLWISEON>Yes<\/ISBILLWISEON>.*<LEDSTATENAME>Uttar Pradesh<\/LEDSTATENAME>.*<PARTYGSTIN>09AAACG1234A1Z1</);
  assert.match(x, /<LEDGER NAME="Output CGST" ACTION="Create">.*?<PARENT>Duties &amp; Taxes<\/PARENT><TAXTYPE>GST<\/TAXTYPE><GSTDUTYHEAD>Central Tax</);
  assert.doesNotMatch([...mastersXml({ sales: [inv()], receipts: [] }, { ...s, createLedgers: false, mode: 'accounting' })].join(''), /STOCKITEM|Output CGST/);
});
test('sent before: a document inside an earlier export window', () => {
  const past = [{ id: 'e', mode: 'range', from_date: '2026-12-01', to_date: '2026-12-31', created_after: null, created_upto: new Date('2026-12-20T00:00:00Z'), created_by: null, created_at: new Date(), counts: {}, warnings: [] }];
  assert.ok(sentBefore({ date: '2026-12-05', createdAt: new Date('2026-12-05T00:00:00Z') }, past));
  assert.equal(sentBefore({ date: '2026-12-05', createdAt: new Date('2026-12-21T00:00:00Z') }, past), undefined);
  assert.equal(sentBefore({ date: '2027-01-02', createdAt: new Date('2026-12-05T00:00:00Z') }, past), undefined);
});

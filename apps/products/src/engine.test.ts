import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePrice, type PriceQuote, type PriceRule, type PricingInput } from './engine.js';
import { formatScaled, parseScaled } from './money.js';

const product = {
  id: 'p1', sku: 'SKU1', name: 'Widget', base_price: '100.00', tax_rate: '18.000', price_includes_tax: false,
  min_order_qty: '1', qty_multiple: null as string | null, is_active: true
};
const rule = (id: string, extra: Partial<PriceRule>): PriceRule => ({
  id, min_qty: '1', price: null, discount_pct: null, discount_amt: null, valid_from: null, valid_to: null, ...extra
});
const input = (o: Partial<PricingInput> = {}): PricingInput => ({
  product, qty: 1, today: '2026-11-27', customerProduct: [], customerList: [], groupList: [], ...o
});
const ok = (o: Partial<PricingInput> = {}): PriceQuote => {
  const r = resolvePrice(input(o));
  assert.equal(r.ok, true, JSON.stringify(r));
  return r as PriceQuote;
};

test('money: parse/format exact and round half up', () => {
  assert.equal(parseScaled('10.005', 2), 1001n);
  assert.equal(parseScaled('10.004', 2), 1000n);
  assert.equal(formatScaled(1001n, 2), '10.01');
  assert.equal(formatScaled(5n, 3), '0.005');
  assert.throws(() => parseScaled('1e-7', 2));
});

test('no rules -> base price, tax exclusive', () => {
  const q = ok({ qty: 2 });
  assert.equal(q.priceSource, 'base');
  assert.equal(q.priceRuleId, null);
  assert.equal(q.unitPrice, '100.00');
  assert.equal(q.taxableValue, '200.00');
  assert.equal(q.taxAmt, '36.00');
  assert.equal(q.lineTotal, '236.00');
});

test('precedence: customer-product > customer list > group list > base', () => {
  const all = {
    customerProduct: [rule('cp', { price: '70' })],
    customerList: [rule('cl', { price: '80' })],
    groupList: [rule('gl', { price: '90' })]
  };
  assert.deepEqual([ok(all).priceSource, ok(all).unitPrice], ['customer_product', '70.00']);
  assert.deepEqual([ok({ ...all, customerProduct: [] }).priceSource, ok({ ...all, customerProduct: [] }).unitPrice], ['customer_list', '80.00']);
  assert.deepEqual([ok({ groupList: all.groupList }).priceSource, ok({ groupList: all.groupList }).unitPrice], ['group_list', '90.00']);
  assert.equal(ok(all).priceRuleId, 'cp');
});

test('quantity slabs: highest min_qty <= qty wins within a source', () => {
  const groupList = [rule('s1', { price: '95' }), rule('s10', { min_qty: '10', price: '90' }), rule('s50', { min_qty: '50', price: '80' })];
  assert.equal(ok({ groupList, qty: 5 }).unitPrice, '95.00');
  assert.equal(ok({ groupList, qty: 10 }).unitPrice, '90.00');
  assert.equal(ok({ groupList, qty: 49 }).priceRuleId, 's10');
  assert.equal(ok({ groupList, qty: 50 }).unitPrice, '80.00');
});

test('a higher-precedence source wins even if a lower one is cheaper (no "best price" guessing)', () => {
  const q = ok({ customerList: [rule('cl', { price: '99' })], groupList: [rule('gl', { price: '50' })] });
  assert.equal(q.unitPrice, '99.00');
});

test('validity window: expired / future rules are ignored', () => {
  const q = ok({
    customerProduct: [rule('old', { price: '10', valid_to: '2026-11-26' }), rule('future', { price: '11', valid_from: '2026-11-28' })],
    customerList: [rule('cl', { price: '80', valid_from: '2026-11-27', valid_to: '2026-11-27' })]
  });
  assert.equal(q.priceSource, 'customer_list');
  assert.equal(q.unitPrice, '80.00');
});

test('slab tie-break is deterministic (latest valid_from, then id)', () => {
  const customerList = [rule('a', { price: '80', valid_from: '2026-01-01' }), rule('b', { price: '85', valid_from: '2026-06-01' })];
  assert.equal(ok({ customerList }).priceRuleId, 'b');
  assert.equal(ok({ customerList: [...customerList].reverse() }).priceRuleId, 'b');
});

test('discount_pct and discount_amt are taken off the base price', () => {
  assert.equal(ok({ groupList: [rule('d', { discount_pct: '12.5' })] }).unitPrice, '87.50');
  assert.equal(ok({ groupList: [rule('d', { discount_amt: '15' })] }).unitPrice, '85.00');
  assert.equal(ok({ groupList: [rule('d', { discount_amt: '500' })] }).unitPrice, '0.00'); // never negative
});

test('tax-inclusive price: total stays, tax is carved out', () => {
  const q = ok({ product: { ...product, price_includes_tax: true }, qty: 1 });
  assert.equal(q.lineTotal, '100.00');
  assert.equal(q.taxableValue, '84.75');
  assert.equal(q.taxAmt, '15.25');
  assert.equal(Number(q.taxableValue) + Number(q.taxAmt), 100);
});

test('fractional quantity and rounding are exact', () => {
  const q = ok({ product: { ...product, base_price: '33.33', tax_rate: '5.000' }, qty: '2.5' });
  assert.equal(q.taxableValue, '83.33');   // 33.33*2.5 = 83.325 -> half up
  assert.equal(q.taxAmt, '4.17');          // 83.33*5% = 4.1665
  assert.equal(q.lineTotal, '87.50');
});

test('discountAmt reflects savings vs list price', () => {
  assert.equal(ok({ customerProduct: [rule('cp', { price: '70' })], qty: 3 }).discountAmt, '90.00');
});

test('exclusion blocks purchase; expired exclusion does not', () => {
  const r = resolvePrice(input({ customerProduct: [rule('x', { price: '0', is_excluded: true })] }));
  assert.deepEqual([r.ok, !r.ok && r.code], [false, 'excluded']);
  assert.equal(resolvePrice(input({ customerProduct: [rule('x', { price: '0', is_excluded: true, valid_to: '2026-01-01' })] })).ok, true);
});

test('order rules: inactive, qty<=0, min qty, multiples', () => {
  const code = (o: Partial<PricingInput>) => { const r = resolvePrice(input(o)); return r.ok ? 'ok' : r.code; };
  assert.equal(code({ product: { ...product, is_active: false } }), 'product_inactive');
  assert.equal(code({ qty: 0 }), 'invalid_qty');
  assert.equal(code({ qty: -3 }), 'invalid_qty');
  assert.equal(code({ qty: 'abc' }), 'invalid_qty');
  assert.equal(code({ product: { ...product, min_order_qty: '10' }, qty: 5 }), 'below_min_qty');
  assert.equal(code({ product: { ...product, qty_multiple: '6' }, qty: 10 }), 'qty_multiple');
  assert.equal(code({ product: { ...product, qty_multiple: '6' }, qty: 12 }), 'ok');
});

test('calcDetails records the rule used (for the order-line snapshot)', () => {
  const q = ok({ customerList: [rule('cl', { min_qty: '10', price: '80' })], qty: 12 });
  assert.equal((q.calcDetails as { ruleId: string }).ruleId, 'cl');
  assert.equal((q.calcDetails as { slabMinQty: string }).slabMinQty, '10');
});

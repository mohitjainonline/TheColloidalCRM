import { divRound, formatScaled, parseScaled } from './money.js';

/**
 * Deterministic price resolution (pure function, no I/O). Precedence:
 *   0. customer–product exclusion            -> not purchasable
 *   1. negotiated customer–product price     (customer_product_prices)
 *   2. customer-specific price list          (customers.price_list_id)
 *   3. customer-group price list             (customer_groups.price_list_id)
 *   4. tenant default selling price          (products.base_price)
 * Quantity slabs are applied INSIDE each source: the matching rule with the highest min_qty <= qty wins.
 * The winning rule is returned so the order line can store source + rule id + calculation (snapshot).
 */
export type PriceSource = 'customer_product' | 'customer_list' | 'group_list' | 'base';

export interface ProductPricingInfo {
  id: string; sku: string; name: string;
  base_price: string; tax_rate: string; price_includes_tax: boolean;
  min_order_qty: string; qty_multiple: string | null; is_active: boolean;
}

export interface PriceRule {
  id: string;
  min_qty: string;
  price: string | null;
  discount_pct: string | null;
  discount_amt: string | null;
  valid_from: string | null;   // YYYY-MM-DD
  valid_to: string | null;
  is_excluded?: boolean;
}

export interface PricingInput {
  product: ProductPricingInfo;
  qty: string | number;
  today: string;               // tenant-local date, YYYY-MM-DD
  customerProduct: PriceRule[];
  customerList: PriceRule[];
  groupList: PriceRule[];
}

export interface PriceQuote {
  ok: true;
  productId: string; sku: string; name: string;
  qty: string;
  listPrice: string;           // tenant default price per unit (reference)
  unitPrice: string;           // resolved price per unit (as configured: tax-inclusive or exclusive per product)
  discountAmt: string;         // (listPrice - unitPrice) * qty, informational
  taxableValue: string;
  taxRate: string;
  taxAmt: string;
  lineTotal: string;
  priceIncludesTax: boolean;
  priceSource: PriceSource;
  priceRuleId: string | null;
  calcDetails: Record<string, unknown>;
}
export interface PriceRejection {
  ok: false;
  code: 'product_inactive' | 'excluded' | 'invalid_qty' | 'below_min_qty' | 'qty_multiple';
  message: string;
}

const inWindow = (r: { valid_from: string | null; valid_to: string | null }, today: string) =>
  (!r.valid_from || r.valid_from <= today) && (!r.valid_to || r.valid_to >= today);

/** Highest min_qty <= qty; ties -> latest valid_from; then id (fully deterministic). */
export function pickRule(rules: PriceRule[], qtyMilli: bigint, today: string): PriceRule | undefined {
  return rules
    .filter((r) => inWindow(r, today) && parseScaled(r.min_qty, 3) <= qtyMilli)
    .sort((a, b) => {
      const d = parseScaled(b.min_qty, 3) - parseScaled(a.min_qty, 3);
      if (d !== 0n) return d > 0n ? 1 : -1;
      const vf = (b.valid_from ?? '').localeCompare(a.valid_from ?? '');
      return vf !== 0 ? vf : a.id.localeCompare(b.id);
    })[0];
}

function ruleUnitPrice(rule: PriceRule, baseMinor: bigint): { unit: bigint; how: string } {
  if (rule.price !== null) return { unit: parseScaled(rule.price, 2), how: 'fixed_price' };
  if (rule.discount_pct !== null) {
    const off = divRound(baseMinor * parseScaled(rule.discount_pct, 3), 100_000n);
    return { unit: baseMinor - off, how: `discount_pct:${rule.discount_pct}` };
  }
  if (rule.discount_amt !== null) {
    const unit = baseMinor - parseScaled(rule.discount_amt, 2);
    return { unit: unit < 0n ? 0n : unit, how: `discount_amt:${rule.discount_amt}` };
  }
  throw new Error(`Price rule ${rule.id} has no price or discount`);
}

export function resolvePrice(input: PricingInput): PriceQuote | PriceRejection {
  const { product, today } = input;
  let qty: bigint;
  try { qty = parseScaled(input.qty, 3); } catch { return { ok: false, code: 'invalid_qty', message: 'Invalid quantity' }; }
  if (qty <= 0n) return { ok: false, code: 'invalid_qty', message: 'Quantity must be greater than zero' };
  if (!product.is_active) return { ok: false, code: 'product_inactive', message: 'Product is not available' };
  if (input.customerProduct.some((r) => r.is_excluded && inWindow(r, today)))
    return { ok: false, code: 'excluded', message: 'Product is not available for this customer' };
  if (qty < parseScaled(product.min_order_qty, 3))
    return { ok: false, code: 'below_min_qty', message: `Minimum order quantity is ${product.min_order_qty}` };
  if (product.qty_multiple && qty % parseScaled(product.qty_multiple, 3) !== 0n)
    return { ok: false, code: 'qty_multiple', message: `Quantity must be a multiple of ${product.qty_multiple}` };

  const baseMinor = parseScaled(product.base_price, 2);
  const candidates: [PriceSource, PriceRule[]][] = [
    ['customer_product', input.customerProduct.filter((r) => !r.is_excluded)],
    ['customer_list', input.customerList],
    ['group_list', input.groupList]
  ];

  let source: PriceSource = 'base';
  let rule: PriceRule | undefined;
  let unit = baseMinor;
  let how = 'base_price';
  for (const [src, rules] of candidates) {
    const hit = pickRule(rules, qty, today);
    if (hit) { source = src; rule = hit; ({ unit, how } = ruleUnitPrice(hit, baseMinor)); break; }
  }

  // line amounts (minor units). unit is paise, qty is milli -> /1000
  const rate = parseScaled(product.tax_rate, 3);                 // e.g. 18.000 -> 18000
  let taxable: bigint, tax: bigint, total: bigint;
  if (product.price_includes_tax) {
    total = divRound(unit * qty, 1000n);
    taxable = divRound(total * 100_000n, 100_000n + rate);
    tax = total - taxable;
  } else {
    taxable = divRound(unit * qty, 1000n);
    tax = divRound(taxable * rate, 100_000n);
    total = taxable + tax;
  }
  const disc = baseMinor > unit ? divRound((baseMinor - unit) * qty, 1000n) : 0n;

  return {
    ok: true,
    productId: product.id, sku: product.sku, name: product.name,
    qty: formatScaled(qty, 3),
    listPrice: formatScaled(baseMinor, 2),
    unitPrice: formatScaled(unit, 2),
    discountAmt: formatScaled(disc, 2),
    taxableValue: formatScaled(taxable, 2),
    taxRate: formatScaled(rate, 3),
    taxAmt: formatScaled(tax, 2),
    lineTotal: formatScaled(total, 2),
    priceIncludesTax: product.price_includes_tax,
    priceSource: source,
    priceRuleId: rule?.id ?? null,
    calcDetails: { source, ruleId: rule?.id ?? null, method: how, slabMinQty: rule?.min_qty ?? null, basePrice: product.base_price, asOf: today }
  };
}

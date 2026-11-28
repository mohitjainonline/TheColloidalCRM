import type { PoolClient } from 'pg';
import { badRequest, notFound } from '@crm/shared';
import { resolvePrice, type PriceQuote, type PriceRejection, type PriceRule } from './engine.js';

/**
 * Loads the candidate rules for (customer, product) from the database and runs the pure engine.
 * This is THE function orders must call (server-side) to price a line: prices submitted by a
 * browser or a WhatsApp message are never trusted. Must run inside withTenant().
 */
export async function quoteLine(c: PoolClient, customerId: string, productId: string, qty: string | number): Promise<PriceQuote | PriceRejection> {
  const cust = (await c.query<{ price_list_id: string | null; group_price_list_id: string | null; today: string }>(
    `SELECT cu.price_list_id, g.price_list_id AS group_price_list_id,
            (now() AT TIME ZONE t.timezone)::date::text AS today
       FROM customers cu JOIN tenants t ON t.id = cu.tenant_id
       LEFT JOIN customer_groups g ON g.id = cu.group_id
      WHERE cu.id=$1 AND cu.deleted_at IS NULL`, [customerId])).rows[0];
  if (!cust) throw notFound('Customer not found');

  const product = (await c.query(
    `SELECT id, sku, name, base_price::text, tax_rate::text, price_includes_tax, min_order_qty::text, qty_multiple::text, is_active
       FROM products WHERE id=$1 AND deleted_at IS NULL`, [productId])).rows[0];
  if (!product) throw notFound('Product not found');

  const window = `(valid_from IS NULL OR valid_from <= $3::date) AND (valid_to IS NULL OR valid_to >= $3::date)`;
  // customer_product_prices only holds fixed prices (no discount columns), so those come back as NULL
  const cols = `id, min_qty::text, price::text, NULL::text AS discount_pct, NULL::text AS discount_amt, valid_from::text, valid_to::text`;

  const customerProduct = (await c.query<PriceRule>(
    `SELECT ${cols}, is_excluded FROM customer_product_prices WHERE customer_id=$1 AND product_id=$2 AND ${window}`,
    [customerId, productId, cust.today])).rows;

  const listRules = async (listId: string | null): Promise<PriceRule[]> => !listId ? [] : (await c.query<PriceRule>(
    `SELECT i.id, i.min_qty::text, i.price::text, i.discount_pct::text, i.discount_amt::text, i.valid_from::text, i.valid_to::text
       FROM price_list_items i JOIN price_lists l ON l.id=i.price_list_id
      WHERE i.price_list_id=$1 AND i.product_id=$2 AND l.is_active
        AND (l.valid_from IS NULL OR l.valid_from <= $3::date) AND (l.valid_to IS NULL OR l.valid_to >= $3::date)
        AND (i.valid_from IS NULL OR i.valid_from <= $3::date) AND (i.valid_to IS NULL OR i.valid_to >= $3::date)`,
    [listId, productId, cust.today])).rows;

  return resolvePrice({
    product, qty, today: cust.today, customerProduct,
    customerList: await listRules(cust.price_list_id),
    groupList: await listRules(cust.group_price_list_id)
  });
}

export function assertQuote(q: PriceQuote | PriceRejection): PriceQuote {
  if (!q.ok) throw badRequest(q.message);
  return q;
}

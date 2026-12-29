import { defineManifest } from '@crm/app-sdk';

const R = 'products:read', W = 'products:write', P = 'products:pricing';
/** The operations core calls (core keeps the public API and checks people's rights; this app keeps the data and rules). */
export const OPS = [
  ...['list', 'get', 'match', 'count', 'photos', 'photo_file', 'photo_check', 'price_lists', 'price_list_items', 'customer_prices'].map((name) => ({ name, scope: R, write: false })),
  { name: 'quote', scope: P, write: false },
  ...['create', 'update', 'delete', 'photo_add', 'photo_remove', 'photo_main', 'price_list_create', 'price_list_item_add', 'customer_price_add', 'assign_list'].map((name) => ({ name, scope: W, write: true })),
  // N2 step 4: core moves a workspace's data from core into this app (only core holds this scope)
  { name: 'move_fingerprint', scope: 'products:move', write: false }, { name: 'move_import', scope: 'products:move', write: true }
];
/** The tables core's move (N2 step 4) may fill: the data that used to be core's. */
export const MOVABLE = ['products', 'photos', 'price_lists', 'price_list_items', 'customer_prices'] as const;

/**
 * Products (N2 step 2, 2026-12-14): the catalogue, price lists, customer-wise prices, the pricing engine and which photos
 * each product has, in the workspace's own store (hosted, its own Postgres / MySQL, or a Google Sheet). The photos
 * themselves stay in the workspace's Google Drive (core holds that connection and serves the signed photo addresses).
 * People and other apps keep using core's addresses (/v1/products, /internal/core/products, /internal/core/pricing/quote);
 * for a workspace whose products are in this app, core forwards to the operations below.
 */
export const manifest = defineManifest({
  slug: 'products',
  name: 'Products',
  tagline: 'Your catalogue and your prices.',
  icon: '🏷️',
  version: '0.1.0',
  priceMonthlyInr: 199,
  trialDays: 14,
  dependsOn: [],
  tablePrefix: 'prd_',
  engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
  // a quote needs the customer's group (customers are core's) and the business's time zone (today's date)
  permissions: ['core:customers_read', 'core:workspace_read'],
  provides: OPS,
  events: { emits: ['product.created', 'product.updated', 'product.deleted'], consumes: [] },
  guide: { setupSteps: [
    'Add your products: name, SKU, price, GST rate and unit. Photos go to your own Google Drive.',
    'Optional: price lists for customer groups, and special prices for one customer. Every order picks the right price.'
  ] }
});

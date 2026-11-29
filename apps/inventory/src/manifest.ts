import { defineManifest } from '@crm/app-sdk';

/** Inventory: stock, orders, GST invoices, payments and the customer ledger in one app (decided 2026-11-29). */
export const manifest = defineManifest({
  slug: 'inventory',
  name: 'Inventory',
  tagline: 'Orders, stock, GST invoices and payments.',
  icon: '📦',
  version: '0.1.0',
  priceMonthlyInr: 299,
  trialDays: 14,
  dependsOn: [],                 // customers and products are core master data, read through core's API
  tablePrefix: 'inv_',
  engines: ['postgres'],
  permissions: ['core:customers_read', 'core:products_read', 'core:pricing_read', 'core:workspace_read'],
  provides: [
    { name: 'create_order', scope: 'inventory:create_order', write: true },
    { name: 'record_payment', scope: 'inventory:record_payment', write: true },
    { name: 'outstanding', scope: 'inventory:read' }
  ],
  events: { emits: ['order.created', 'order.status_changed', 'invoice.created', 'payment.received'], consumes: ['product.created'] },
  ui: { bundle: '/ui/app.js', nav: [{ label: 'Orders', path: '/orders', icon: '🧾' }, { label: 'Invoices & payments', path: '/invoices', icon: '💰' }, { label: 'Stock', path: '/stock', icon: '📦' }] },
  guide: { setupSteps: ['Make sure Customers and Products have at least one entry each.', 'Fill in your GSTIN and state in the business profile before issuing invoices.', 'Turn on stock tracking if you want orders to reserve stock.'] }
});

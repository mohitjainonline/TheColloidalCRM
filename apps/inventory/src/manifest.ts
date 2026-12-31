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
  engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
  permissions: ['core:customers_read', 'core:products_read', 'core:pricing_read', 'core:workspace_read'],
  // operations for other apps and for core (WhatsApp ordering, AI assistant, online payments, workspace counts)
  provides: [
    { name: 'create_order', scope: 'inventory:create_order', write: true },
    { name: 'change_order_status', scope: 'inventory:update_order', write: true },
    { name: 'record_payment', scope: 'inventory:record_payment', write: true },
    { name: 'outstanding', scope: 'inventory:read' },
    { name: 'recent_orders', scope: 'inventory:read' },
    { name: 'customer_summary', scope: 'inventory:read' },
    { name: 'list_invoices', scope: 'inventory:read' },
    { name: 'get_invoice', scope: 'inventory:read' },
    { name: 'counts', scope: 'inventory:read' },
    { name: 'customer_stats', scope: 'inventory:read' },
    // N3 Accounts: full documents (by id or date range) and totals for its checks; read only
    { name: 'accounts_docs', scope: 'inventory:read', write: false },
    { name: 'accounts_totals', scope: 'inventory:read', write: false }
  ],
  // N1: a permission for people, checked by this app (opening stock is a one-time, sensitive entry)
  userPermissions: [{ key: 'inventory.opening_stock', label: 'Enter opening stock', roles: ['admin', 'inventory_manager'] }],
  events: { emits: ['order.created', 'order.status_changed', 'invoice.created', 'invoice.credit_note_created', 'invoice.irn_cancelled', 'payment.received'], consumes: ['product.created'] },
  ui: { bundle: '/ui/app.js', nav: [{ label: 'Orders', path: '/orders', icon: '🧾' }, { label: 'Invoices & payments', path: '/invoices', icon: '💰' }, { label: 'Stock', path: '/stock', icon: '📦' }, { label: 'E-invoice', path: '/einvoice', icon: '🧾' }, { label: 'Tally', path: '/tally', icon: '📒' }] },
  guide: { setupSteps: ['Make sure Customers and Products have at least one entry each.', 'Fill in your GSTIN and state in the business profile before issuing invoices.', 'Turn on stock tracking if you want orders to reserve stock.'] }
});

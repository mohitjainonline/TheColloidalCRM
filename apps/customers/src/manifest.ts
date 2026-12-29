import { defineManifest } from '@crm/app-sdk';

const R = 'customers:read', W = 'customers:write';
/** The operations core calls (core keeps the public API and checks people's rights; this app keeps the data, the rules and the scope). */
export const OPS = [
  ...['list', 'get', 'match', 'count', 'groups'].map((name) => ({ name, scope: R, write: false })),
  ...['create', 'update', 'delete', 'group_create', 'group_update'].map((name) => ({ name, scope: W, write: true })),
  // N2 step 4: core moves a workspace's data from core into this app (only core holds this scope)
  { name: 'move_fingerprint', scope: 'customers:move', write: false }, { name: 'move_import', scope: 'customers:move', write: true }
];
/** The tables core's move (N2 step 4) may fill: the data that used to be core's. */
export const MOVABLE = ['customers', 'groups', 'contacts', 'addresses', 'notes', 'consents', 'vendors', 'sequences'] as const;

/**
 * Customers (N2 step 3, 2026-12-15): customers, groups (with their price list), contacts, addresses, notes, consents and
 * vendors, in the workspace's own store (hosted, its own Postgres / MySQL, or a Google Sheet). The role scope lives here,
 * once: without `customer.all` a person sees and changes only the customers assigned to them (others: 404).
 * People and other apps keep using core's addresses (/v1/customers, /v1/customer-groups, /internal/core/customers);
 * for a workspace whose customers are in this app, core forwards to the operations below.
 */
export const manifest = defineManifest({
  slug: 'customers',
  name: 'Customers',
  tagline: 'Everyone you sell to, in one place.',
  icon: '👥',
  version: '0.1.0',
  priceMonthlyInr: 199,
  trialDays: 14,
  dependsOn: [],
  tablePrefix: 'cus_',
  engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
  permissions: [],
  provides: OPS,
  events: { emits: ['customer.created', 'customer.updated', 'customer.deleted'], consumes: [] },
  guide: { setupSteps: [
    'Add the businesses you sell to: a name is enough to start; WhatsApp number, GSTIN, credit limit and payment terms when you have them.',
    'Optional: customer groups (for example Retail, Wholesale) with their own price list, and assign customers to your salespeople.'
  ] }
});

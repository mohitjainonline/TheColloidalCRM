import { defineManifest } from '@crm/app-sdk';

/**
 * Accounts (N3, plan docs/accounts-plan.md, owner 2026-12-31): the business's books for a small Indian business. Default
 * Indian chart of accounts (Tally-like groups, GST ledgers), financial year April–March, opening balances; journals posted
 * by themselves from Inventory's invoices, credit notes, IRN cancellations and payments (read only — Accounts never writes
 * to Inventory); expenses and vendor bills with GST input credit (eligible / blocked 17(5) / reverse charge), vendor
 * payments; cash and bank books; manual journals; reversal-only corrections; period lock; trial balance, P&L, balance
 * sheet, GSTR-1 (offline tool JSON + Excel), GSTR-3B summary, Tally export and a Checks screen. Reports are business-wide
 * (no "Kya dikhe" module): only people with the Accounts permissions see them. A CA is invited per workspace with a role
 * that has accounts.read + accounts.export.
 */
export const OPS = [
  // balances / P&L summary for other apps and core later (AI operator, onboarding)
  { name: 'summary', scope: 'accounts:read', write: false }
];

export const manifest = defineManifest({
  slug: 'accounts',
  name: 'Accounts',
  tagline: 'Books, GST returns and Tally export — posted from your invoices by themselves.',
  icon: '📚',
  version: '0.1.0',
  priceMonthlyInr: 399,
  trialDays: 14,
  // works alone for expenses and journals; the auto journals need Inventory (not a hard dependency)
  dependsOn: [],
  tablePrefix: 'acc_',
  engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
  permissions: ['core:workspace_read', 'core:notify', 'inventory:read'],
  userPermissions: [
    { key: 'accounts.read', label: 'See the books: vouchers, ledgers, reports, GST returns', roles: ['admin', 'accounts'] },
    { key: 'accounts.post', label: 'Post vouchers, bills and expenses; reverse them', roles: ['admin', 'accounts'] },
    { key: 'accounts.pay', label: 'Record payments to vendors', roles: ['admin', 'accounts'] },
    { key: 'accounts.settings', label: 'Chart, opening balances, books start, closing stock, period lock', roles: ['admin'] },
    { key: 'accounts.export', label: 'Download GSTR-1 / 3B, Tally and Excel files (CA: this + See the books)', roles: ['admin', 'accounts'] }
  ],
  provides: OPS,
  events: { emits: [], consumes: ['invoice.created', 'invoice.credit_note_created', 'invoice.irn_cancelled', 'payment.received'] },
  ui: { bundle: '/ui/app.js', nav: [{ label: 'Accounts', path: '/', icon: '📚' }, { label: 'Bills & expenses', path: '/bills', icon: '🧾' }, { label: 'Reports', path: '/reports', icon: '📊' }, { label: 'GST returns', path: '/gst', icon: '🏛️' }] },
  guide: { setupSteps: [
    'Accounts → Set up: choose the books start date (for example 1 April). Invoices, credit notes and payments in Inventory from that day are posted by themselves (old ones too).',
    'Opening balances: type each ledger\'s balance on the start date (cash, bank, capital, loans, customers, vendors, opening stock). Debit must equal credit; any difference shows as "Opening Difference" until fixed.',
    'Add your vendors and enter their bills (or expenses paid in cash / bank) with GST: eligible input credit, blocked (section 17(5)) or reverse charge.',
    'Every month: type the closing stock, look at Checks (all green?), download GSTR-1 (JSON for the offline tool) and the GSTR-3B summary, and lock the period.',
    'Your CA: Settings → Roles → new role "CA" with "See the books" and "Download … files", then invite the CA with that role (one email = one login per business).'
  ] }
});

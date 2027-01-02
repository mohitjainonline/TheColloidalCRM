/** Permission strings used by requirePerm(). '*' = everything (owner only). */
export const PERMISSIONS = [
  'customer.read', 'customer.write', 'customer.all', 'vendor.read', 'vendor.write',
  'product.read', 'product.write', 'pricing.read', 'pricing.write', 'pricing.view_negotiated',
  'inventory.read', 'inventory.write',
  'order.read', 'order.create', 'order.update', 'order.approve', 'order.cancel',
  'invoice.read', 'invoice.write', 'payment.read', 'payment.record', 'ledger.read',
  'comms.read', 'comms.send',
  'integration.manage', 'ai.use', 'workflow.manage', 'plugin.manage', 'import.run',
  'report.read', 'audit.read', 'user.manage', 'role.manage', 'settings.manage', 'billing.manage',
  'team.manage',                      // N1: Settings → Team and Roles (owner has '*'; admin has it)
  'calls.read', 'calls.settings'      // N12 One Team app: phone calls (whose: "Kya dikhe" → Phone calls) and call tracking settings
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const READ = PERMISSIONS.filter((p) => p.endsWith('.read'));

export const DEFAULT_ROLES: Record<string, readonly string[]> = {
  owner: ['*'],
  admin: PERMISSIONS.filter((p) => p !== 'billing.manage'),
  sales_manager: [...READ, 'customer.all', 'customer.write', 'order.create', 'order.update', 'order.approve', 'order.cancel', 'pricing.view_negotiated', 'comms.send', 'ai.use'],
  salesperson: ['calls.read', 'customer.read', 'product.read', 'pricing.read', 'pricing.view_negotiated', 'inventory.read', 'order.read', 'order.create', 'order.update', 'comms.read', 'comms.send', 'ai.use'],
  accounts: ['customer.read', 'customer.all', 'order.read', 'invoice.read', 'invoice.write', 'payment.read', 'payment.record', 'ledger.read', 'report.read', 'comms.send'],
  inventory_manager: ['product.read', 'product.write', 'inventory.read', 'inventory.write', 'order.read', 'import.run'],
  support: ['customer.read', 'customer.all', 'order.read', 'order.update', 'comms.read', 'comms.send'],
  read_only: [...READ.filter((p) => !p.startsWith('audit')), 'customer.all']
};

/** Plain words for the Roles screen (Settings → Roles), grouped. Apps add their own (manifest userPermissions). */
export const PERMISSION_GROUPS: { group: string; items: [Permission, string][] }[] = [
  { group: 'Customers', items: [['customer.read', 'See customers'], ['customer.write', 'Add and edit customers'], ['customer.all', 'See every customer (not only their own)'], ['vendor.read', 'See vendors'], ['vendor.write', 'Add and edit vendors']] },
  { group: 'Products and prices', items: [['product.read', 'See products'], ['product.write', 'Add and edit products'], ['pricing.read', 'See prices'], ['pricing.write', 'Change prices'], ['pricing.view_negotiated', 'See special customer prices']] },
  { group: 'Stock', items: [['inventory.read', 'See stock'], ['inventory.write', 'Change stock']] },
  { group: 'Orders', items: [['order.read', 'See orders'], ['order.create', 'Take orders'], ['order.update', 'Edit orders'], ['order.approve', 'Approve orders'], ['order.cancel', 'Cancel orders']] },
  { group: 'Invoices and payments', items: [['invoice.read', 'See invoices'], ['invoice.write', 'Make invoices'], ['payment.read', 'See payments'], ['payment.record', 'Record payments'], ['ledger.read', 'See customer ledgers']] },
  { group: 'Messages and AI', items: [['comms.read', 'Read customer messages'], ['comms.send', 'Send messages'], ['ai.use', 'Use the AI assistant']] },
  { group: 'Phone app (One Team)', items: [['calls.read', 'See phone calls and recordings (whose: "Kya dikhe" → Phone calls)'], ['calls.settings', 'Turn call tracking on or off for the business']] },
  { group: 'Business', items: [['report.read', 'See reports'], ['audit.read', 'See the activity log'], ['import.run', 'Import data'], ['workflow.manage', 'Manage automations'], ['integration.manage', 'Connect accounts (WhatsApp, AI, payments)'], ['plugin.manage', 'Add and turn off apps'], ['settings.manage', 'Change business settings'], ['billing.manage', 'Billing and payments to One'], ['team.manage', 'Manage team and roles'], ['user.manage', 'Manage users (old)'], ['role.manage', 'Manage roles (old)']] }
];

export function hasPermission(perms: readonly string[], needed: string): boolean {
  return perms.includes('*') || perms.includes(needed);
}

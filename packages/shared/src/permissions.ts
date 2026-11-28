/** Permission strings used by requirePerm(). '*' = everything (owner only). */
export const PERMISSIONS = [
  'customer.read', 'customer.write', 'customer.all', 'vendor.read', 'vendor.write',
  'product.read', 'product.write', 'pricing.read', 'pricing.write', 'pricing.view_negotiated',
  'inventory.read', 'inventory.write',
  'order.read', 'order.create', 'order.update', 'order.approve', 'order.cancel',
  'invoice.read', 'invoice.write', 'payment.read', 'payment.record', 'ledger.read',
  'comms.read', 'comms.send',
  'integration.manage', 'ai.use', 'workflow.manage', 'plugin.manage', 'import.run',
  'report.read', 'audit.read', 'user.manage', 'role.manage', 'settings.manage', 'billing.manage'
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const READ = PERMISSIONS.filter((p) => p.endsWith('.read'));

export const DEFAULT_ROLES: Record<string, readonly string[]> = {
  owner: ['*'],
  admin: PERMISSIONS.filter((p) => p !== 'billing.manage'),
  sales_manager: [...READ, 'customer.all', 'customer.write', 'order.create', 'order.update', 'order.approve', 'order.cancel', 'pricing.view_negotiated', 'comms.send', 'ai.use'],
  salesperson: ['customer.read', 'product.read', 'pricing.read', 'pricing.view_negotiated', 'inventory.read', 'order.read', 'order.create', 'order.update', 'comms.read', 'comms.send', 'ai.use'],
  accounts: ['customer.read', 'customer.all', 'order.read', 'invoice.read', 'invoice.write', 'payment.read', 'payment.record', 'ledger.read', 'report.read', 'comms.send'],
  inventory_manager: ['product.read', 'product.write', 'inventory.read', 'inventory.write', 'order.read', 'import.run'],
  support: ['customer.read', 'customer.all', 'order.read', 'order.update', 'comms.read', 'comms.send'],
  read_only: [...READ.filter((p) => !p.startsWith('audit')), 'customer.all']
};

export function hasPermission(perms: readonly string[], needed: string): boolean {
  return perms.includes('*') || perms.includes(needed);
}

import type { Pool, PoolClient } from '@crm/db';
import { appRolePermissions } from '../marketplace/registry.js';

/**
 * A person's permissions in ONE business, as their login token gets them: the role's permissions, plus (for a ready-made
 * role) the apps' own permissions that role has by default. Null when they are not an active member there (inactive in
 * that business, or the account is off). Used for login tokens and for app-to-app calls made for a person (N2 step 1),
 * so the app that answers applies that person's scope (e.g. a salesperson's own customers).
 */
export async function memberPerms(q: Pool | PoolClient, tenantId: string, userId: string): Promise<{ perms: string[]; role: string } | null> {
  const m = (await q.query<{ permissions: string[]; status: string; is_system: boolean; role: string; ustatus: string }>(
    `SELECT r.permissions, m.status, r.is_system, r.name AS role, u.status AS ustatus FROM memberships m JOIN roles r ON r.id=m.role_id JOIN users u ON u.id=m.user_id
      WHERE m.tenant_id=$1 AND m.user_id=$2`, [tenantId, userId])).rows[0];
  if (!m || m.status !== 'active' || m.ustatus !== 'active') return null;
  return { perms: m.is_system ? [...new Set([...m.permissions, ...appRolePermissions(m.role)])] : m.permissions, role: m.role };
}

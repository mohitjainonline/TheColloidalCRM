import type { Pool, PoolClient } from '@crm/db';
import { defaultScope, defaultSwitch, isScope, SWITCHES, type Scope, type VisibilitySetting } from '@crm/shared';
import { packVisible, unpackVisible } from '@crm/app-sdk';
import { appRolePermissions, visibilityModules } from '../marketplace/registry.js';

/**
 * What a person may do and see in ONE business, computed in one place (N1 / N2 step 1 / N1b):
 *  - perms: the role's permissions, plus (for a ready-made role) the apps' own permissions that role has by default;
 *  - vis:   per module, whose records they see: '*' (everyone) or the packed user ids (own / team / chain), from the
 *           person's override, else their role's choice (Settings → Roles → "Kya dikhe"), else the default (everyone
 *           for '*' and customer.all, otherwise their own: the old rule);
 *  - vsw:   the switches that are on for them (e.g. 'export').
 * The customer.all permission follows the customers scope, so older checks agree: added when the scope is 'all',
 * removed when it is narrower.
 * Null when they are not an active member there (inactive in that business, or the account is off).
 * Used for login tokens and for every call core signs for a person (gateway, callAppOp, app → app).
 */
export interface MemberAccess { perms: string[]; role: string; vis: Record<string, string>; vsw: string[] }

type Q = Pool | PoolClient;
const cache = new Map<string, { at: number; v: MemberAccess | null }>();
const TTL_MS = 10_000;
/** Forget cached access (a business's team, roles or teams changed); all businesses when no id. */
export function forgetAccess(tenantId?: string) {
  if (!tenantId) { cache.clear(); return; }
  for (const k of cache.keys()) if (k.startsWith(`${tenantId}:`)) cache.delete(k);
}

/** The people whose records this scope shows (always including the person), or '*'. */
async function people(q: Q, tid: string, uid: string, scope: Scope, extraTeams: string[]): Promise<'*' | Set<string>> {
  if (scope === 'all') return '*';
  const out = new Set<string>([uid]);
  if (scope === 'own') return out;
  // team: the teams they are in or lead, plus extra teams given to them personally
  const teams = (await q.query<{ id: string }>(
    `SELECT team_id AS id FROM team_members WHERE tenant_id=$1 AND user_id=$2
     UNION SELECT id FROM teams WHERE tenant_id=$1 AND lead_user_id=$2
     UNION SELECT id FROM teams WHERE tenant_id=$1 AND id = ANY($3::uuid[])`, [tid, uid, extraTeams])).rows.map((r) => r.id);
  if (teams.length) {
    for (const r of (await q.query<{ user_id: string }>(
      `SELECT user_id FROM team_members WHERE tenant_id=$1 AND team_id = ANY($2::uuid[])
       UNION SELECT lead_user_id FROM teams WHERE tenant_id=$1 AND id = ANY($2::uuid[]) AND lead_user_id IS NOT NULL`, [tid, teams])).rows) out.add(r.user_id);
  }
  if (scope === 'chain') {
    // everyone below them, any depth (UNION stops a cycle, should one ever slip in)
    for (const r of (await q.query<{ user_id: string }>(
      `WITH RECURSIVE down AS (
         SELECT user_id FROM memberships WHERE tenant_id=$1 AND reports_to=$2
         UNION SELECT m.user_id FROM memberships m JOIN down d ON m.reports_to = d.user_id WHERE m.tenant_id=$1)
       SELECT user_id FROM down`, [tid, uid])).rows) out.add(r.user_id);
  }
  return out;
}

export async function memberAccess(q: Q, tenantId: string, userId: string, o: { fresh?: boolean } = {}): Promise<MemberAccess | null> {
  const key = `${tenantId}:${userId}`;
  const hit = cache.get(key);
  if (!o.fresh && hit && Date.now() - hit.at < TTL_MS) return hit.v;
  const m = (await q.query<{ permissions: string[]; status: string; is_system: boolean; role: string; ustatus: string; rvis: VisibilitySetting | null; mvis: VisibilitySetting | null }>(
    `SELECT r.permissions, m.status, r.is_system, r.name AS role, u.status AS ustatus, r.visibility AS rvis, m.visibility AS mvis
       FROM memberships m JOIN roles r ON r.id=m.role_id JOIN users u ON u.id=m.user_id
      WHERE m.tenant_id=$1 AND m.user_id=$2`, [tenantId, userId])).rows[0];
  if (!m || m.status !== 'active' || m.ustatus !== 'active') { cache.set(key, { at: Date.now(), v: null }); return null; }
  const base = m.is_system ? [...new Set([...m.permissions, ...appRolePermissions(m.role)])] : m.permissions;
  const owner = base.includes('*');
  const rvis = m.rvis ?? {}; const mvis = owner ? {} : (m.mvis ?? {});   // the owner always sees everything
  const scopeFor = (mod: string): Scope => {
    if (owner) return 'all';
    const s = mvis.scopes?.[mod] ?? rvis.scopes?.[mod];
    return isScope(s) ? s : defaultScope(base);
  };
  const extraTeams = Array.isArray(mvis.teams) ? mvis.teams.filter((t) => typeof t === 'string' && /^[0-9a-f-]{36}$/i.test(t)) : [];
  const vis: Record<string, string> = {};
  const modules = new Set(['customers', ...visibilityModules().map((x) => x.key)]);
  for (const mod of modules) vis[mod] = packVisible(await people(q, tenantId, userId, scopeFor(mod), extraTeams));
  // customer.all follows the customers scope, so checks written before N1b agree with it
  let perms = base;
  if (!owner) perms = scopeFor('customers') === 'all' ? [...new Set([...base, 'customer.all'])] : base.filter((p) => p !== 'customer.all');
  const switchKeys = [...SWITCHES.map((s) => s.key), ...visibilityModules().flatMap((x) => x.switches.map((s) => s.key))];
  const vsw = switchKeys.filter((k) => {
    if (owner) return true;
    const v = mvis.switches?.[k] ?? rvis.switches?.[k];
    return typeof v === 'boolean' ? v : defaultSwitch(k, base);
  });
  const v: MemberAccess = { perms, role: m.role, vis, vsw };
  cache.set(key, { at: Date.now(), v });
  if (cache.size > 5000) { const first = cache.keys().next().value; if (first) cache.delete(first); }
  return v;
}

/** The permissions part (login tokens and the older callers). Always fresh for sign-in. */
export async function memberPerms(q: Q, tenantId: string, userId: string): Promise<{ perms: string[]; role: string } | null> {
  const a = await memberAccess(q, tenantId, userId, { fresh: true });
  return a ? { perms: a.perms, role: a.role } : null;
}

/**
 * For core's own customer code (a business whose customers are still in core): whose customers this person sees.
 * undefined = everyone; else the user ids (assigned_user_id IN ...). A person not active here sees nothing.
 */
export async function customerScope(q: Q, tenantId: string, userId: string | null | undefined, module = 'customers'): Promise<string[] | undefined> {
  if (!userId) return undefined;
  const a = await memberAccess(q, tenantId, userId);
  if (!a) return [];
  const v = unpackVisible(a.vis[module] ?? packVisible([userId]));
  return v === '*' ? undefined : [...v];
}

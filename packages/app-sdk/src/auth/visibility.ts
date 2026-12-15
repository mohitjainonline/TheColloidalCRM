/**
 * N1b: whose records a person sees, per module ("customers", later "leads", "email"), as core computed it for this call.
 *
 * Core signs it into the internal token (claim `vis`), computed from the business's roles, teams and reporting chain:
 *   vis[module] = '*'                       everyone (no limit)
 *   vis[module] = '<22 chars><22 chars>…'   the people whose records they see, each user id packed to 22 characters
 *                                           (base64url of the 16 bytes), so 500 people are ~11 KB, not ~19 KB of JSON
 * plus `vsw`: the switches that are on for them (e.g. 'export').
 *
 * Without `vis` (an older core, or a call with no person) the old rule applies: everything with customer.all or '*',
 * otherwise only their own. A call made for no person (a WhatsApp message, a webhook, an app on its own) has no limit
 * here; the operation's scope alone decides.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A user id (uuid) as 22 base64url characters. */
export function packId(id: string): string {
  if (!UUID.test(id)) throw new Error('not a uuid');
  return Buffer.from(id.replace(/-/g, ''), 'hex').toString('base64url');
}
export function unpackId(s: string): string {
  const h = Buffer.from(s, 'base64url').toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
/** '*' or the people, packed. */
export function packVisible(v: '*' | Iterable<string>): string { return v === '*' ? '*' : [...new Set(v)].map(packId).join(''); }
export function unpackVisible(s: string): '*' | Set<string> {
  if (s === '*') return '*';
  const out = new Set<string>();
  for (let i = 0; i + 22 <= s.length; i += 22) out.add(unpackId(s.slice(i, i + 22)));
  return out;
}

/** Who is asking: a request's ctx, or an app's own actor shape (userId may be null = no person). */
export interface VisSubject { userId?: string | null; perms: readonly string[]; vis?: Record<string, string>; vsw?: string[] }
const decoded = new WeakMap<object, Map<string, '*' | Set<string>>>();

/**
 * Whose records this person may see in `module`: null = no limit, else the set of user ids (always including theirs).
 * Customers' records follow the customer's assigned person (Inventory, Payments, WhatsApp, AI use "customers").
 */
export function visibleUsers(ctx: VisSubject, module = 'customers'): Set<string> | null {
  if (!ctx.userId) return null;
  const raw = ctx.vis?.[module];
  if (raw === undefined) {
    // older core / no setting: the pre-N1b rule
    if (ctx.perms.includes('*') || (module === 'customers' && ctx.perms.includes('customer.all'))) return null;
    return new Set([ctx.userId]);
  }
  let cache = decoded.get(ctx);
  if (!cache) { cache = new Map(); decoded.set(ctx, cache); }
  let v = cache.get(module);
  if (!v) { v = unpackVisible(raw); cache.set(module, v); }
  if (v === '*') return null;
  v.add(ctx.userId);
  return v;
}

/** May this person see a record that belongs to `ownerUserId` (null / unassigned: only those who see everything)? */
export function seesUser(ctx: VisSubject, ownerUserId: string | null | undefined, module = 'customers'): boolean {
  const v = visibleUsers(ctx, module);
  return !v || (!!ownerUserId && v.has(ownerUserId));
}

/** Is a switch (e.g. 'export') on for this person? Without a person (an app on its own): yes. */
export function switchOn(ctx: VisSubject, key: string): boolean {
  if (!ctx.userId || ctx.perms.includes('*')) return true;
  return (ctx.vsw ?? []).includes(key);
}

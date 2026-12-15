import { HttpError } from '../errors.js';
import type { InternalClaims } from './tokens.js';

/** Who is calling and for which workspace. Built only from a verified core token, never from request input. */
export interface TenantContext {
  tenantId: string;
  userId?: string;
  roles: string[];
  /** The person's permissions in this workspace ('order.create', ...); empty for core and app callers. */
  perms: string[];
  /** N1b: whose records the person sees, per module (use visibleUsers / seesUser from auth/visibility.ts) and switches on. */
  vis?: Record<string, string>;
  vsw?: string[];
  mode: 'full' | 'read_only';
  /** "user:<id>" (a person via the gateway), "core" (event delivery) or "app:<slug>" (another app via core) */
  caller: string;
  scopes: string[];
}

export function contextFromClaims(c: InternalClaims): TenantContext {
  return { tenantId: c.tid, userId: c.uid, roles: c.roles ?? [], perms: c.perms ?? [], ...(c.vis ? { vis: c.vis } : {}), ...(c.vsw ? { vsw: c.vsw } : {}), mode: c.mode ?? 'full', caller: c.sub, scopes: c.scopes ?? [] };
}

/** Route guard for app code: throws 403 unless the person has the permission ('*' = owner). */
export function requirePerm(ctx: TenantContext, perm: string): void {
  if (ctx.perms.includes('*') || ctx.perms.includes(perm)) return;
  throw new HttpError(403, 'forbidden', 'You do not have permission to do this.');
}

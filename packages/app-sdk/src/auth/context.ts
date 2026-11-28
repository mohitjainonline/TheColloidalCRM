import type { InternalClaims } from './tokens.js';

/** Who is calling and for which workspace. Built only from a verified core token, never from request input. */
export interface TenantContext {
  tenantId: string;
  userId?: string;
  roles: string[];
  mode: 'full' | 'read_only';
  /** "user:<id>" (a person via the gateway), "core" (event delivery) or "app:<slug>" (another app via core) */
  caller: string;
  scopes: string[];
}

export function contextFromClaims(c: InternalClaims): TenantContext {
  return { tenantId: c.tid, userId: c.uid, roles: c.roles ?? [], mode: c.mode ?? 'full', caller: c.sub, scopes: c.scopes ?? [] };
}

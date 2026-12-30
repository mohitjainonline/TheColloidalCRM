import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from '@crm/db';
import { AppError, type SecretVault } from '@crm/shared';
import { memberAccess } from '../identity/perms.js';
import { appRolePermissions } from '../marketplace/registry.js';
import { audit } from '../common/helpers.js';

/**
 * N9 One Public API keys. A business makes its own keys (Settings → API). A key:
 *  - is `one_live_<prefix>_<secret>`; shown once; only sha256 of the whole key is kept (found by its prefix);
 *  - has scopes (module:read / module:write) — what parts of the API it may call;
 *  - has a role — the most it may do (the role's permissions, capped by the person's own);
 *  - acts as one person of the business — whose records it sees (their N1b "Kya dikhe"); that person must stay active;
 *  - may expire, may be limited to some IP addresses, may require an HMAC signature (its signing secret, shown once,
 *    kept encrypted in the vault), has a rate limit per minute.
 */
export const API_MODULES = ['customers', 'products', 'prices', 'stock', 'orders', 'invoices', 'payments', 'leads', 'helpdesk', 'channel'] as const;
export type ApiModule = typeof API_MODULES[number];
/** what each module offers: read, and write where the API has a write call */
export const MODULE_OPS: Record<ApiModule, ('read' | 'write')[]> = {
  customers: ['read', 'write'], products: ['read'], prices: ['read'], stock: ['read'], orders: ['read', 'write'],
  invoices: ['read'], payments: ['read'], leads: ['read', 'write'], helpdesk: ['read', 'write'], channel: ['read', 'write']
};
export const ALL_SCOPES = API_MODULES.flatMap((m) => MODULE_OPS[m].map((o) => `${m}:${o}`));

export const DEFAULT_RATE_PER_MIN = 60;
export const SIGNATURE_WINDOW_SEC = 300;

export interface KeyRow {
  id: string; tenant_id: string; name: string; prefix: string; key_hash: string; scopes: string[]; role_id: string;
  act_as_user_id: string; expires_at: Date | null; ip_allow: string[] | null; require_signature: boolean;
  secret_enc: Buffer | null; key_version: number | null; rate_per_min: number; created_by: string; created_at: Date;
  last_used_at: Date | null; last_ip: string | null; use_count: string; revoked_at: Date | null; replaced_by: string | null;
}
export interface KeyAccess { key: KeyRow; perms: string[] }

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
function base62(n: number): string {
  const b = randomBytes(n); let s = '';
  for (const x of b) s += B62[x % 62];
  return s;
}
export const KEY_RE = /^one_live_([A-Za-z0-9]{12})_([A-Za-z0-9_-]{43})$/;

/** The most a key may do: the person's permissions, capped by the key's role. */
export function capPerms(person: string[], role: string[]): string[] {
  if (role.includes('*')) return person;
  if (person.includes('*')) return role;
  const r = new Set(role);
  return person.filter((p) => r.has(p));
}

/** HMAC-SHA256(secret, `${timestamp}.${METHOD}${path}${body}`), hex. The path includes the query string. */
export function signature(secret: string, timestamp: string, method: string, path: string, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${method.toUpperCase()}${path}${body}`).digest('hex');
}

export interface NewKey {
  name: string; scopes: string[]; roleId: string; actAsUserId?: string; expiresAt?: string | null; ipAllow?: string[] | null;
  requireSignature?: boolean; ratePerMin?: number;
}

const PUBLIC_COLS = `k.id, k.name, k.prefix, k.scopes, k.role_id AS "roleId", r.name AS "roleName", k.act_as_user_id AS "actAsUserId",
  u.full_name AS "actAsName", k.expires_at AS "expiresAt", k.ip_allow AS "ipAllow", k.require_signature AS "requireSignature",
  (k.secret_enc IS NOT NULL) AS "hasSecret", k.rate_per_min AS "ratePerMin", k.created_at AS "createdAt", k.last_used_at AS "lastUsedAt",
  k.last_ip AS "lastIp", k.use_count::int AS "useCount", k.revoked_at AS "revokedAt", k.replaced_by AS "replacedBy"`;

export class ApiKeys {
  constructor(private d: { adminPool: Pool; vault: SecretVault }) {}

  private aad = (tid: string, id: string) => `${tid}:apikey:${id}`;

  async list(tid: string) {
    return (await this.d.adminPool.query(
      `SELECT ${PUBLIC_COLS} FROM api_keys k JOIN roles r ON r.id=k.role_id JOIN users u ON u.id=k.act_as_user_id
        WHERE k.tenant_id=$1 ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC`, [tid])).rows;
  }

  /** Makes a key; returns it (and the signing secret) once. */
  async create(tid: string, by: string, b: NewKey): Promise<{ key: string; signingSecret: string; row: Record<string, unknown> }> {
    const scopes = [...new Set(b.scopes)];
    if (!scopes.length || scopes.some((s) => !ALL_SCOPES.includes(s))) throw new AppError(400, 'bad_scopes', `Scopes must be some of: ${ALL_SCOPES.join(', ')}`);
    const role = (await this.d.adminPool.query<{ id: string; permissions: string[] }>('SELECT id, permissions FROM roles WHERE id=$1 AND tenant_id=$2', [b.roleId, tid])).rows[0];
    if (!role) throw new AppError(400, 'bad_role', 'Choose a role of this business');
    const actAs = b.actAsUserId ?? by;
    const who = await memberAccess(this.d.adminPool, tid, actAs, { fresh: true });
    if (!who) throw new AppError(400, 'bad_person', 'The key must act as an active person of this business');
    // nobody makes a key stronger than themselves: the creator must have every permission of the chosen role
    const mine = await memberAccess(this.d.adminPool, tid, by, { fresh: true });
    if (!mine) throw new AppError(403, 'forbidden', 'Not allowed');
    if (!mine.perms.includes('*') && (role.permissions.includes('*') || role.permissions.some((p) => !mine.perms.includes(p))))
      throw new AppError(403, 'role_above_you', 'You can only give a key a role whose permissions you have yourself');
    if (b.expiresAt && new Date(b.expiresAt).getTime() <= Date.now()) throw new AppError(400, 'bad_expiry', 'The expiry date must be in the future');
    const id = randomUUID();
    const prefix = base62(12);
    const key = `one_live_${prefix}_${randomBytes(32).toString('base64url')}`;
    const signingSecret = `ones_${randomBytes(32).toString('base64url')}`;
    const { data, keyVersion } = this.d.vault.encrypt(signingSecret, this.aad(tid, id));
    const c = await this.d.adminPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash, scopes, role_id, act_as_user_id, expires_at, ip_allow, require_signature, secret_enc, key_version, rate_per_min, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [id, tid, b.name, prefix, sha256(key), scopes, role.id, actAs, b.expiresAt ?? null, b.ipAllow?.length ? b.ipAllow : null, !!b.requireSignature, data, keyVersion,
          b.ratePerMin ?? DEFAULT_RATE_PER_MIN, by]);
      await audit(c, tid, by, 'api_key.create', 'api_key', id, { name: b.name, scopes, role: role.id, actAs });   // never the key itself
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    const row = (await this.list(tid)).find((r) => r.id === id) as Record<string, unknown>;
    return { key, signingSecret, row };
  }

  async revoke(tid: string, by: string, id: string) {
    const r = await this.d.adminPool.query(`UPDATE api_keys SET revoked_at=now() WHERE id=$1 AND tenant_id=$2 AND revoked_at IS NULL RETURNING id`, [id, tid]);
    if (!r.rowCount) throw new AppError(404, 'not_found', 'Key not found');
    await audit(this.d.adminPool as unknown as PoolClient, tid, by, 'api_key.revoke', 'api_key', id);
  }

  /** A new key with the same settings; the old one stops at once. */
  async rotate(tid: string, by: string, id: string) {
    const old = (await this.d.adminPool.query<KeyRow>(`SELECT * FROM api_keys WHERE id=$1 AND tenant_id=$2 AND revoked_at IS NULL`, [id, tid])).rows[0];
    if (!old) throw new AppError(404, 'not_found', 'Key not found');
    const made = await this.create(tid, by, { name: old.name, scopes: old.scopes, roleId: old.role_id, actAsUserId: old.act_as_user_id,
      expiresAt: old.expires_at ? old.expires_at.toISOString() : null, ipAllow: old.ip_allow, requireSignature: old.require_signature, ratePerMin: old.rate_per_min });
    await this.d.adminPool.query(`UPDATE api_keys SET revoked_at=now(), replaced_by=$3 WHERE id=$1 AND tenant_id=$2`, [id, tid, made.row.id]);
    await audit(this.d.adminPool as unknown as PoolClient, tid, by, 'api_key.rotate', 'api_key', id, { newKey: made.row.id });
    return made;
  }

  /** The key behind a bearer token, or null (unknown / wrong). Revoked and expired keys are returned (the caller refuses them). */
  async find(token: string): Promise<KeyRow | null> {
    const m = KEY_RE.exec(token);
    if (!m) return null;
    const k = (await this.d.adminPool.query<KeyRow>('SELECT * FROM api_keys WHERE prefix=$1', [m[1]])).rows[0];
    if (!k) return null;
    const a = Buffer.from(sha256(token)), b = Buffer.from(k.key_hash);
    return a.length === b.length && timingSafeEqual(a, b) ? k : null;
  }

  secretOf(k: KeyRow): string | null {
    return k.secret_enc && k.key_version ? this.d.vault.decrypt(k.secret_enc, k.key_version, this.aad(k.tenant_id, k.id)) : null;
  }

  /** What the key may do now: the person's permissions capped by the role. Null when the person is no longer active. */
  async access(k: KeyRow): Promise<string[] | null> {
    const who = await memberAccess(this.d.adminPool, k.tenant_id, k.act_as_user_id);
    if (!who) return null;
    const role = (await this.d.adminPool.query<{ permissions: string[]; is_system: boolean; name: string }>(
      'SELECT permissions, is_system, name FROM roles WHERE id=$1 AND tenant_id=$2', [k.role_id, k.tenant_id])).rows[0];
    if (!role) return null;
    const rolePerms = role.is_system ? [...new Set([...role.permissions, ...appRolePermissions(role.name)])] : role.permissions;
    return capPerms(who.perms, rolePerms);
  }

  async touch(k: KeyRow, ip: string) {
    await this.d.adminPool.query(`UPDATE api_keys SET last_used_at=now(), last_ip=$2, use_count=use_count+1 WHERE id=$1`, [k.id, ip.slice(0, 64)]);
  }

  /** The business's usage: per day and route (90 days), and the last calls (7 days, no bodies). */
  async usage(tid: string) {
    const daily = (await this.d.adminPool.query(
      `SELECT d.day, d.key_id AS "keyId", k.name AS "keyName", d.route, d.calls::int, d.errors::int, CASE WHEN d.calls > 0 THEN (d.ms_total / d.calls)::int ELSE 0 END AS "avgMs"
         FROM api_calls_daily d LEFT JOIN api_keys k ON k.id=d.key_id WHERE d.tenant_id=$1 AND d.day > current_date - 30 ORDER BY d.day DESC, d.calls DESC LIMIT 500`, [tid])).rows;
    const recent = (await this.d.adminPool.query(
      `SELECT c.at, c.key_id AS "keyId", k.name AS "keyName", c.ip, c.method, c.route, c.status, c.ms FROM api_calls c LEFT JOIN api_keys k ON k.id=c.key_id
        WHERE c.tenant_id=$1 ORDER BY c.at DESC LIMIT 100`, [tid])).rows;
    return { daily, recent };
  }
}

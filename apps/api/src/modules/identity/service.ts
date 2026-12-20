import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { withTx, type Pool } from '@crm/db';
import { AppError, DEFAULT_ROLES, badRequest, unauthorized } from '@crm/shared';
import { appRolePermissions } from '../marketplace/registry.js';
import { notify } from '../notifications/routes.js';
import { hashPassword, verifyPassword } from './password.js';
import { memberPerms } from './perms.js';
import { generateOtp, hashOtp, otpMatches, type OtpSender } from './otp.js';
import { grantDefaultApps } from '../marketplace/service.js';

export interface RequestCtx { ip?: string; userAgent?: string }
export interface Tokens { accessToken: string; refreshToken: string; expiresIn: number; tenantId: string }
/** A business the signed-in account can enter (its own memberships only). */
export interface Business { id: string; name: string; role: string; last: boolean }
export interface NeedsTenant { needsTenant: true; tenants: Business[] }
type Sign = (claims: { sub: string; tid: string; perms: string[] }) => string;

const ACCESS_TTL_SEC = 15 * 60;
const REFRESH_TTL_DAYS = 30;
const OTP_TTL_MIN = 10;
const OTP_MAX_ATTEMPTS = 5;
const PIN_MAX_ATTEMPTS = 5;
const PIN_LOCK_MIN = 15;

/** Messages of the team rules (N1), shown as they are. */
export const MSG = {
  emailTaken: 'Is email se One account pehle se hai. Sign in karein; ek subscriber account me kai business chal sakte hain ("Add another business"). Yahan sahi password daalne par naya business isi account me ban jaata hai.',
  socialTaken: 'Is email se One account pehle se hai. Email aur password se sign in karein; wahan "Add another business" se naya business bana sakte hain.',
  memberEmail: 'Ye email team member ke roop me registered hai. Apna business banane ke liye nayi email se sign up karein.',
  inactive: 'Aapka account is business me inactive hai. Apne owner se sampark karein.',
  useCode: 'Aapka login employee code se hota hai. Email ki jagah apna employee code (jaise SHT-07) aur PIN daalein.',
  useEmail: 'Aapka login email se hota hai. Code ki jagah apni email daalein.',
  invited: 'Aapka invite abhi accept nahi hua. Owner ka bheja hua invite link kholein.',
  badCode: 'Employee code ya PIN galat hai.',
  locked: `Bahut baar galat PIN. ${PIN_LOCK_MIN} minute baad dobara koshish karein, ya apne owner se PIN reset karwayein.`,
  noPin: 'Aapka PIN abhi set nahi hua. Owner ka bheja hua PIN set-up link kholein.'
};

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
/** 3 letters from the business name (SHA for "Sharma Traders"); a digit is added when taken. Prefix of its employee codes. */
export async function newShortCode(c: PoolClient, name: string): Promise<string> {
  const base = (name.replace(/[^A-Za-z]/g, '') + 'XXX').slice(0, 3).toUpperCase();
  for (let i = 1; i < 1000; i++) {
    const code = i === 1 ? base : `${base}${i}`;
    if (!(await c.query('SELECT 1 FROM tenants WHERE short_code=$1', [code])).rowCount) return code;
  }
  throw new AppError(500, 'short_code_failed', 'Could not make a business code');
}
const slugify = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'workspace';

/**
 * Identity service. Uses the ADMIN pool on purpose: users/tenants/sessions are platform-level
 * (login happens before any tenant context exists). Everything tenant-facing uses withTenant().
 */
export class IdentityService {
  constructor(
    private readonly admin: Pool,
    private readonly sign: Sign,
    private readonly otp: OtpSender,
    private readonly secret: string,
    private readonly defaultApps: string[] = [],
    /** extra settings every NEW workspace starts with (e.g. productsIn: 'app', N2) */
    private readonly newTenantSettings: Record<string, unknown> = {}
  ) {}

  // ---------------------------------------------------------------- signup
  async signup(i: { email: string; password: string; fullName: string; businessName: string }, ctx: RequestCtx): Promise<Tokens> {
    const email = i.email.trim().toLowerCase();
    const passwordHash = await hashPassword(i.password);

    const existing = (await this.admin.query<{ id: string; password_hash: string | null; status: string; login_method: string; account_type: string }>(
      'SELECT id, password_hash, status, login_method, account_type FROM users WHERE email = $1', [email])).rows[0];
    if (existing) {
      // one email = one One account (N1). A team member's email never starts a business; a subscriber's own password adds
      // another business to that account (never a takeover); otherwise the person is told to sign in.
      if (existing.account_type === 'member') throw new AppError(409, 'member_email', MSG.memberEmail);
      if (existing.status !== 'active' || existing.login_method !== 'email' || !(await verifyPassword(i.password, existing.password_hash)))
        throw new AppError(409, 'email_taken', MSG.emailTaken);
      return withTx(this.admin, (c) => this.ownerWorkspace(c, existing.id, i.businessName, ctx));
    }
    const { tokens, userId } = await withTx(this.admin, async (c) => {

      const user = (await c.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, full_name, account_type) VALUES ($1,$2,$3,'subscriber') RETURNING id`, [email, passwordHash, i.fullName.trim()]
      )).rows[0]!;

      return { userId: user.id, tokens: await this.ownerWorkspace(c, user.id, i.businessName, ctx) };
    });

    await this.sendOtp(userId, email).catch((e) => console.error('otp send failed', (e as Error).message));
    return tokens;
  }

  /** Another business for an existing account (signed in by Google / Facebook): subscribers only. */
  private async ownerWorkspaceFor(c: PoolClient, userId: string, businessName: string, ctx: RequestCtx): Promise<Tokens> {
    const u = (await c.query<{ account_type: string }>('SELECT account_type FROM users WHERE id=$1', [userId])).rows[0];
    if (u?.account_type !== 'subscriber') throw new AppError(409, 'member_email', MSG.memberEmail);
    return this.ownerWorkspace(c, userId, businessName, ctx);
  }

  /** A new workspace with this person as its owner, and a session in it. */
  private async ownerWorkspace(c: PoolClient, userId: string, businessName: string, ctx: RequestCtx): Promise<Tokens> {
    const tenantId = await this.createTenant(c, businessName.trim());
    const roleId = (await c.query<{ id: string }>('SELECT id FROM roles WHERE tenant_id=$1 AND name=$2', [tenantId, 'owner'])).rows[0]!.id;
    await c.query('INSERT INTO memberships (tenant_id, user_id, role_id, joined_at) VALUES ($1,$2,$3,now())', [tenantId, userId, roleId]);
    await this.audit(c, tenantId, userId, 'tenant.created', 'tenant', tenantId, ctx);
    return this.issueSession(c, userId, tenantId, ctx);
  }

  // ---------------------------------------------------------------- sign in / sign up with Facebook or Google
  /**
   * The person was confirmed by Meta or Google (FacebookLogin / GoogleLogin .profile). A known Facebook identity signs in. A new one signs up
   * (Facebook's email, already confirmed by Facebook; no password) once a business name is given; until then the
   * answer is `needsSignup`. An email that already has an account is NOT linked automatically: that person signs in
   * with their password (taking over an account by email alone is what this prevents). Exception (2026-12-10): Google,
   * for an address Google itself owns (`emailOwned`: Gmail, or the Workspace domain of the account): that Google account
   * is the email's owner, so it is linked to the existing account and signs in (one Google account per user).
   */
  async social(provider: 'facebook' | 'google', p: { id: string; name: string | null; email: string | null; emailOwned?: boolean }, i: { businessName?: string; fullName?: string; tenantId?: string }, ctx: RequestCtx):
    Promise<Tokens | NeedsTenant | { needsSignup: true; name: string | null; email: string }> {
    return withTx(this.admin, async (c) => {
      const known = (await c.query<{ user_id: string; status: string }>(
        `SELECT ui.user_id, u.status FROM user_identities ui JOIN users u ON u.id = ui.user_id WHERE ui.provider=$2 AND ui.subject=$1`, [p.id, provider])).rows[0];
      if (known) {
        if (known.status !== 'active') throw unauthorized('This account is disabled');
        await c.query(`UPDATE user_identities SET last_used_at=now() WHERE provider=$2 AND subject=$1`, [p.id, provider]);
        // signing up again with the same Google / Facebook account = another business in the same One account
        if (i.businessName?.trim()) return this.ownerWorkspaceFor(c, known.user_id, i.businessName, ctx);
        return this.enter(c, known.user_id, ctx, `auth.login_${provider}`, 'email', i.tenantId);
      }
      const who = provider === 'google' ? 'Google' : 'Facebook';
      if (!p.email) throw new AppError(400, `${provider}_no_email`, `${who} did not share a confirmed email address. Allow it in the ${who} window, or sign up with email and password.`);
      const existing = (await c.query<{ id: string; status: string; account_type: string }>('SELECT id, status, account_type FROM users WHERE email=$1', [p.email])).rows[0];
      if (existing && provider === 'google' && p.emailOwned) {
        if (existing.status !== 'active') throw unauthorized('This account is disabled');
        if ((await c.query(`SELECT 1 FROM user_identities WHERE user_id=$1 AND provider='google'`, [existing.id])).rowCount)
          throw new AppError(409, 'account_exists', 'This account is linked to another Google account. Sign in with that one, or with your email and password.');
        const um = (await c.query<{ login_method: string }>('SELECT login_method FROM users WHERE id=$1', [existing.id])).rows[0];
        if (um?.login_method === 'ecode') throw new AppError(400, 'use_employee_code', MSG.useCode);
        await c.query(`INSERT INTO user_identities (provider, subject, user_id, email, last_used_at) VALUES ('google',$1,$2,$3,now())`, [p.id, existing.id, p.email]);
        await c.query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id=$1', [existing.id]);
        if (i.businessName?.trim()) return this.ownerWorkspaceFor(c, existing.id, i.businessName, ctx);
        return this.enter(c, existing.id, ctx, 'auth.link_google', 'email', i.tenantId);
      }
      if (existing && existing.account_type === 'member')   // a team member's email never starts a business
        throw new AppError(409, i.businessName?.trim() ? 'member_email' : 'account_exists', i.businessName?.trim() ? MSG.memberEmail : 'Is email se One account pehle se hai. Email aur password se sign in karein.');
      if (existing)   // not linked by email alone (takeover protection): the person signs in with their password first
        throw new AppError(409, 'account_exists', provider === 'google'
          ? `${MSG.socialTaken} (Google se seedha sirf Gmail ya company Google address par.)`
          : MSG.socialTaken);
      if (!i.businessName?.trim()) return { needsSignup: true as const, name: p.name, email: p.email };
      const name = i.fullName?.trim() || p.name || p.email.split('@')[0]!;
      const user = (await c.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, full_name, email_verified_at, account_type) VALUES ($1,NULL,$2,now(),'subscriber') RETURNING id`, [p.email, name])).rows[0]!;
      await c.query(`INSERT INTO user_identities (provider, subject, user_id, email, last_used_at) VALUES ($4,$1,$2,$3,now())`, [p.id, user.id, p.email, provider]);
      return this.ownerWorkspace(c, user.id, i.businessName, ctx);
    });
  }

  private async createTenant(c: PoolClient, name: string): Promise<string> {
    const base = slugify(name);
    let slug = base;
    for (let n = 0; (await c.query('SELECT 1 FROM tenants WHERE slug=$1', [slug])).rowCount; n++) {
      slug = `${base}-${randomBytes(2).toString('hex')}`;
      if (n > 5) throw new AppError(500, 'slug_failed', 'Could not allocate workspace');
    }
    const tenantId = (await c.query<{ id: string }>(
      'INSERT INTO tenants (slug, legal_name, display_name, settings, short_code) VALUES ($1,$2,$2,$3,$4) RETURNING id', [slug, name, JSON.stringify({ ...this.newTenantSettings, plugins: this.defaultApps }), await newShortCode(c, name)]
    )).rows[0]!.id;
    await grantDefaultApps(c, tenantId, this.defaultApps); // product default: none (a new workspace is empty)

    // The admin role bypasses RLS, but we still set the context so WITH CHECK-style bugs show up in tests.
    for (const [role, perms] of Object.entries(DEFAULT_ROLES)) {
      await c.query('INSERT INTO roles (tenant_id, name, is_system, permissions) VALUES ($1,$2,true,$3)', [tenantId, role, perms]);
    }
    for (const [code, prefix] of [['customer', 'CUS-']] as const) {
      await c.query('INSERT INTO number_sequences (tenant_id, code, prefix) VALUES ($1,$2,$3)', [tenantId, code, prefix]);
    }
    return tenantId;
  }

  // ---------------------------------------------------------------- login / sessions
  /**
   * One box, "Email or employee code" (N1): with '@' it is an email (password; Google/Facebook have their own buttons),
   * otherwise an employee code with its PIN. Unknown person and wrong secret give the same 401 (no user enumeration).
   * An account in several businesses chooses one (`needsTenant`, then the same call again with `tenantId`).
   */
  async login(i: { identifier: string; password?: string; pin?: string; tenantId?: string }, ctx: RequestCtx): Promise<Tokens | NeedsTenant> {
    const id = i.identifier.trim();
    if (!id.includes('@')) return this.pinLogin(id, i.pin ?? i.password ?? '', ctx, i.tenantId);
    const email = id.toLowerCase();
    return withTx(this.admin, async (c) => {
      const u = (await c.query<{ id: string; password_hash: string | null; status: string; login_method: string }>(
        'SELECT id, password_hash, status, login_method FROM users WHERE email=$1', [email])).rows[0];
      if (u?.login_method === 'ecode') throw new AppError(400, 'use_employee_code', MSG.useCode);
      const ok = await verifyPassword(i.password ?? '', u?.password_hash);
      if (!u || !ok || u.status !== 'active') {
        throw Object.assign(unauthorized('Invalid email or password'), { failedLogin: u?.id ?? null });
      }
      return this.enter(c, u.id, ctx, 'auth.login', 'email', i.tenantId);
    }).catch(async (e) => {
      if (e && typeof e === 'object' && 'failedLogin' in e) {
        await this.admin.query(
          `INSERT INTO audit_log (actor_user_id, actor_type, action, entity_type, entity_id, ip, after_data)
           VALUES ($1,'system','auth.login_failed','user',$1,$2,$3)`,
          [(e as { failedLogin: string | null }).failedLogin, ctx.ip ?? null, JSON.stringify({ email })]
        ).catch(() => undefined);
      }
      throw e;
    });
  }

  /** Employee code + PIN (a member of one subscriber, in one or more of its businesses). 5 wrong PINs lock it for 15 minutes. */
  private async pinLogin(code: string, pin: string, ctx: RequestCtx, wanted?: string): Promise<Tokens | NeedsTenant> {
    const u = (await this.admin.query<{ id: string; pin_hash: string | null; status: string; login_method: string; locked: boolean; tenants: string[]; name: string | null; employee_code: string }>(
      `SELECT u.id, u.pin_hash, u.status, u.login_method, COALESCE(u.pin_locked_until > now(), false) AS locked,
              ARRAY(SELECT m.tenant_id FROM memberships m WHERE m.user_id=u.id AND m.status<>'deactivated') AS tenants, u.full_name AS name, u.employee_code
         FROM users u WHERE u.employee_code=$1`, [code])).rows[0];
    if (u && u.login_method === 'email') throw new AppError(400, 'use_email', MSG.useEmail);
    if (u?.locked) throw new AppError(429, 'pin_locked', MSG.locked);
    const ok = /^\d{4,6}$/.test(pin) && await verifyPassword(pin, u?.pin_hash);
    if (!u || !ok || u.status !== 'active') {
      if (u?.pin_hash) {
        const r = (await this.admin.query<{ locked: boolean }>(
          `UPDATE users SET pin_failed = CASE WHEN pin_failed + 1 >= $2 THEN 0 ELSE pin_failed + 1 END,
                            pin_locked_until = CASE WHEN pin_failed + 1 >= $2 THEN now() + ($3 || ' minutes')::interval ELSE pin_locked_until END
            WHERE id=$1 RETURNING COALESCE(pin_locked_until > now(), false) AS locked`, [u.id, PIN_MAX_ATTEMPTS, String(PIN_LOCK_MIN)])).rows[0];
        for (const tid of r?.locked ? u.tenants : []) {   // every business they work in hears about it
          await notify(this.admin, tid, 'core', { kind: 'team.pin_locked', title: `${u.employee_code} locked: ${PIN_MAX_ATTEMPTS} wrong PINs`,
            body: `${u.name ?? u.employee_code} could not sign in. The code is locked for ${PIN_LOCK_MIN} minutes; you can reset the PIN in Settings → Team.`,
            link: '/app/settings', perm: 'team.manage' }).catch(() => undefined);
          await this.admin.query(`INSERT INTO audit_log (tenant_id, actor_user_id, actor_type, action, entity_type, entity_id, ip) VALUES ($1,$2,'system','team.pin_locked','user',$2,$3)`,
            [tid, u.id, ctx.ip ?? null]).catch(() => undefined);
        }
      }
      throw new AppError(401, 'invalid_code_or_pin', MSG.badCode);
    }
    return withTx(this.admin, async (c) => {
      await c.query('UPDATE users SET pin_failed=0, pin_locked_until=NULL WHERE id=$1', [u.id]);
      return this.enter(c, u.id, ctx, 'auth.login_pin', 'ecode', wanted);
    });
  }

  /** The businesses this account can enter now (active membership, active business), the last chosen first. */
  private async activeBusinesses(c: PoolClient | Pool, userId: string): Promise<Business[]> {
    return (await c.query<Business>(
      `SELECT t.id, COALESCE(t.display_name, t.legal_name) AS name, r.name AS role, (u.last_tenant_id = t.id) AS last
         FROM memberships m JOIN tenants t ON t.id=m.tenant_id JOIN roles r ON r.id=m.role_id JOIN users u ON u.id=m.user_id
        WHERE m.user_id=$1 AND m.status='active' AND t.status='active'
        ORDER BY (u.last_tenant_id = t.id) DESC NULLS LAST, m.created_at`, [userId])).rows.map((b) => ({ ...b, last: !!b.last }));
  }

  /**
   * A signed-in person enters a business: straight in with one; a choice with several (unless `wanted` names one).
   * Refused with a clear message: the other sign-in method, inactive there, invite not yet accepted.
   */
  private async enter(c: PoolClient, userId: string, ctx: RequestCtx, action: string, method: 'email' | 'ecode' = 'email', wanted?: string): Promise<Tokens | NeedsTenant> {
    const u = (await c.query<{ login_method: string }>('SELECT login_method FROM users WHERE id=$1', [userId])).rows[0];
    if (u && u.login_method !== method) throw new AppError(400, method === 'email' ? 'use_employee_code' : 'use_email', method === 'email' ? MSG.useCode : MSG.useEmail);
    const list = await this.activeBusinesses(c, userId);
    const why = async (tenantId?: string) => {
      const st = (await c.query<{ status: string }>(`SELECT m.status FROM memberships m JOIN tenants t ON t.id=m.tenant_id WHERE m.user_id=$1 AND t.status='active'${tenantId ? ' AND m.tenant_id=$2' : ''}`,
        tenantId ? [userId, tenantId] : [userId])).rows.map((r) => r.status);
      if (st.includes('deactivated') && !st.includes('invited')) return new AppError(403, 'account_inactive', MSG.inactive);
      if (st.includes('invited')) return new AppError(403, 'invite_pending', MSG.invited);
      return tenantId ? new AppError(403, 'no_access', 'Aap is business ke member nahi hain.') : unauthorized('No active workspace');
    };
    let tenantId = wanted;
    if (tenantId) { if (!list.some((b) => b.id === tenantId)) throw await why(tenantId); }
    else if (list.length === 0) throw await why();
    else if (list.length > 1) return { needsTenant: true as const, tenants: list };
    else tenantId = list[0]!.id;
    await this.audit(c, tenantId!, userId, action, 'user', userId, ctx);
    return this.issueSession(c, userId, tenantId!, ctx);
  }

  /** Team module: a session for a member who just accepted an invite or set their PIN, in THAT business. */
  async sessionFor(c: PoolClient, userId: string, tenantId: string, ctx: RequestCtx, action: string): Promise<Tokens> {
    await this.audit(c, tenantId, userId, action, 'user', userId, ctx);
    return this.issueSession(c, userId, tenantId, ctx);
  }

  // ---------------------------------------------------------------- several businesses in one account
  /** The signed-in account's businesses (only its own memberships; never other people's). */
  async businesses(userId: string): Promise<{ data: Business[]; accountType: 'subscriber' | 'member' }> {
    const t = (await this.admin.query<{ account_type: 'subscriber' | 'member' }>('SELECT account_type FROM users WHERE id=$1', [userId])).rows[0];
    return { data: await this.activeBusinesses(this.admin, userId), accountType: t?.account_type ?? 'member' };
  }

  /** Business switcher: a fresh session in another business of the same account (the old session is ended). */
  async switchTo(userId: string, tenantId: string, ctx: RequestCtx, oldRefresh?: string): Promise<Tokens> {
    const t = await withTx(this.admin, async (c) => {
      const u = (await c.query<{ login_method: 'email' | 'ecode' }>('SELECT login_method FROM users WHERE id=$1', [userId])).rows[0];
      return this.enter(c, userId, ctx, 'auth.switch', u?.login_method ?? 'email', tenantId) as Promise<Tokens>;
    });
    if (oldRefresh) await this.logout(oldRefresh);
    return t;
  }

  /** "Add another business": a new workspace owned by this account. Subscribers only (a team member never owns a business). */
  async addBusiness(userId: string, businessName: string, ctx: RequestCtx): Promise<Tokens> {
    return withTx(this.admin, async (c) => {
      const u = (await c.query<{ account_type: string; status: string }>('SELECT account_type, status FROM users WHERE id=$1', [userId])).rows[0];
      if (!u || u.status !== 'active') throw unauthorized();
      if (u.account_type !== 'subscriber') throw new AppError(403, 'member_no_business', 'Team member account business nahi bana sakta. Apna business banane ke liye nayi email se sign up karein.');
      return this.ownerWorkspace(c, userId, businessName, ctx);
    });
  }

  async refresh(refreshToken: string, ctx: RequestCtx): Promise<Tokens> {
    const [sid, secret] = refreshToken.split('.');
    if (!sid || !secret || !/^[0-9a-f-]{36}$/i.test(sid)) throw unauthorized();

    // Reuse detection: presenting an already-revoked token => revoke the whole user's sessions. Ended by the team
    // (inactive, PIN reset): just refused. Just rotated (< 2 min ago): two tabs refreshing at the same moment, not theft
    // (2026-12-20: this logged the owner out everywhere) — just refused; the other tab already holds the new token.
    const reused = (await this.admin.query<{ user_id: string; revoked_reason: string | null; recent: boolean }>(
      `SELECT user_id, revoked_reason, revoked_at > now() - interval '2 minutes' AS recent FROM sessions WHERE id=$1 AND revoked_at IS NOT NULL AND refresh_token_hash=$2`, [sid, sha256(secret)])).rows[0];
    if (reused) {
      const theft = reused.revoked_reason === null || (reused.revoked_reason === 'rotated' && !reused.recent);
      if (theft) await this.admin.query(`UPDATE sessions SET revoked_at=now(), revoked_reason='reuse_detected' WHERE user_id=$1 AND revoked_at IS NULL`, [reused.user_id]);
      throw unauthorized();
    }

    return withTx(this.admin, async (c) => {
      const s = (await c.query<{ user_id: string; tenant_id: string; refresh_token_hash: string }>(
        `UPDATE sessions SET revoked_at=now(), revoked_reason='rotated' WHERE id=$1 AND revoked_at IS NULL AND expires_at>now()
          RETURNING user_id, tenant_id, refresh_token_hash`, [sid])).rows[0];
      if (!s) throw unauthorized();
      const a = Buffer.from(s.refresh_token_hash), b = Buffer.from(sha256(secret));
      if (a.length !== b.length || !timingSafeEqual(a, b)) throw unauthorized();
      // permissions are re-read here, so role changes apply within one access-token lifetime
      return this.issueSession(c, s.user_id, s.tenant_id, ctx);
    });
  }

  async logout(refreshToken: string): Promise<void> {
    const [sid, secret] = refreshToken.split('.');
    if (!sid || !secret || !/^[0-9a-f-]{36}$/i.test(sid)) return;
    await this.admin.query(`UPDATE sessions SET revoked_at=now(), revoked_reason='logout' WHERE id=$1 AND refresh_token_hash=$2 AND revoked_at IS NULL`, [sid, sha256(secret)]);
  }

  private async issueSession(c: PoolClient, userId: string, tenantId: string, ctx: RequestCtx): Promise<Tokens> {
    // apps' own permissions (manifest userPermissions) that a system role gets by default; custom roles list them themselves
    const m = await memberPerms(c, tenantId, userId);
    if (!m) throw unauthorized('No active membership');
    const perms = m.perms;
    await c.query('UPDATE users SET last_tenant_id=$2 WHERE id=$1 AND last_tenant_id IS DISTINCT FROM $2', [userId, tenantId]);   // offered first next time

    const sid = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    await c.query(
      `INSERT INTO sessions (id, user_id, tenant_id, refresh_token_hash, user_agent, ip, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6, now() + ($7 || ' days')::interval)`,
      [sid, userId, tenantId, sha256(secret), ctx.userAgent?.slice(0, 300) ?? null, ctx.ip ?? null, String(REFRESH_TTL_DAYS)]
    );
    return {
      accessToken: this.sign({ sub: userId, tid: tenantId, perms }),
      refreshToken: `${sid}.${secret}`,
      expiresIn: ACCESS_TTL_SEC,
      tenantId
    };
  }

  // ---------------------------------------------------------------- OTP verification
  async sendOtp(userId: string, email: string): Promise<void> {
    const code = generateOtp();
    await this.admin.query(
      `INSERT INTO otp_challenges (user_id, purpose, code_hash, expires_at)
       VALUES ($1,'verify_email',$2, now() + ($3 || ' minutes')::interval)`,
      [userId, hashOtp(code, this.secret), String(OTP_TTL_MIN)]);
    await this.otp.send({ email }, code, 'verify_email');
  }

  async requestEmailOtp(userId: string): Promise<void> {
    const u = (await this.admin.query<{ email: string; email_verified_at: Date | null }>('SELECT email, email_verified_at FROM users WHERE id=$1', [userId])).rows[0];
    if (!u?.email || u.email_verified_at) return;
    // throttle: one code per 60 s
    const recent = await this.admin.query(`SELECT 1 FROM otp_challenges WHERE user_id=$1 AND purpose='verify_email' AND created_at > now() - interval '60 seconds'`, [userId]);
    if (recent.rowCount) throw new AppError(429, 'otp_throttled', 'Please wait before requesting another code');
    await this.sendOtp(userId, u.email);
  }

  async confirmEmailOtp(userId: string, code: string): Promise<void> {
    const ch = (await this.admin.query<{ id: string; code_hash: string }>(
      `SELECT id, code_hash FROM otp_challenges
        WHERE user_id=$1 AND purpose='verify_email' AND consumed_at IS NULL AND expires_at>now()
        ORDER BY created_at DESC LIMIT 1`, [userId])).rows[0];
    if (!ch) throw badRequest('Code expired or not requested');
    // count the attempt first (atomic) so parallel guesses can't exceed the limit
    const bumped = await this.admin.query(
      'UPDATE otp_challenges SET attempts=attempts+1 WHERE id=$1 AND attempts<$2 RETURNING id', [ch.id, OTP_MAX_ATTEMPTS]);
    if (!bumped.rowCount) throw badRequest('Too many attempts, request a new code');
    if (!otpMatches(code, ch.code_hash, this.secret)) throw badRequest('Invalid code');
    const used = await this.admin.query('UPDATE otp_challenges SET consumed_at=now() WHERE id=$1 AND consumed_at IS NULL RETURNING id', [ch.id]);
    if (!used.rowCount) throw badRequest('Code already used');
    await this.admin.query('UPDATE users SET email_verified_at=now() WHERE id=$1', [userId]);
  }

  // ---------------------------------------------------------------- me
  async me(userId: string, tenantId: string) {
    const r = await this.admin.query(
      `SELECT u.id, u.email, u.full_name, (u.email_verified_at IS NOT NULL) AS email_verified, u.login_method, u.employee_code, u.account_type,
              t.id AS tenant_id, t.display_name AS tenant_name, t.slug, t.short_code, ro.name AS role
         FROM users u JOIN memberships m ON m.user_id=u.id AND m.tenant_id=$2
         JOIN tenants t ON t.id=m.tenant_id JOIN roles ro ON ro.id=m.role_id
        WHERE u.id=$1`, [userId, tenantId]);
    if (!r.rowCount) throw unauthorized();
    return r.rows[0];
  }

  private async audit(c: PoolClient, tenantId: string | null, actor: string | null, action: string, entity: string, entityId: string | null, ctx: RequestCtx, data?: unknown) {
    await c.query(
      `INSERT INTO audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, ip, after_data) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [tenantId, actor, action, entity, entityId, ctx.ip ?? null, data ? JSON.stringify(data) : null]);
  }
}

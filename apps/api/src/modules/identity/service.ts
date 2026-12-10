import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { withTx, type Pool } from '@crm/db';
import { AppError, DEFAULT_ROLES, badRequest, unauthorized } from '@crm/shared';
import { hashPassword, verifyPassword } from './password.js';
import { generateOtp, hashOtp, otpMatches, type OtpSender } from './otp.js';
import { grantDefaultApps } from '../marketplace/service.js';

export interface RequestCtx { ip?: string; userAgent?: string }
export interface Tokens { accessToken: string; refreshToken: string; expiresIn: number; tenantId: string }
type Sign = (claims: { sub: string; tid: string; perms: string[] }) => string;

const ACCESS_TTL_SEC = 15 * 60;
const REFRESH_TTL_DAYS = 30;
const OTP_TTL_MIN = 10;
const OTP_MAX_ATTEMPTS = 5;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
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
    private readonly defaultApps: string[] = []
  ) {}

  // ---------------------------------------------------------------- signup
  async signup(i: { email: string; password: string; fullName: string; businessName: string }, ctx: RequestCtx): Promise<Tokens> {
    const email = i.email.trim().toLowerCase();
    const passwordHash = await hashPassword(i.password);

    const { tokens, userId } = await withTx(this.admin, async (c) => {
      const dup = await c.query('SELECT 1 FROM users WHERE email = $1', [email]);
      if (dup.rowCount) throw new AppError(409, 'email_taken', 'An account with this email already exists');

      const user = (await c.query<{ id: string }>(
        'INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, passwordHash, i.fullName.trim()]
      )).rows[0]!;

      return { userId: user.id, tokens: await this.ownerWorkspace(c, user.id, i.businessName, ctx) };
    });

    await this.sendOtp(userId, email).catch((e) => console.error('otp send failed', (e as Error).message));
    return tokens;
  }

  /** A new workspace with this person as its owner, and a session in it. */
  private async ownerWorkspace(c: PoolClient, userId: string, businessName: string, ctx: RequestCtx): Promise<Tokens> {
    const tenantId = await this.createTenant(c, businessName.trim());
    const roleId = (await c.query<{ id: string }>('SELECT id FROM roles WHERE tenant_id=$1 AND name=$2', [tenantId, 'owner'])).rows[0]!.id;
    await c.query('INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,$3)', [tenantId, userId, roleId]);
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
  async social(provider: 'facebook' | 'google', p: { id: string; name: string | null; email: string | null; emailOwned?: boolean }, i: { tenantId?: string; businessName?: string; fullName?: string }, ctx: RequestCtx):
    Promise<Tokens | { needsTenant: true; tenants: { id: string; name: string }[] } | { needsSignup: true; name: string | null; email: string }> {
    return withTx(this.admin, async (c) => {
      const known = (await c.query<{ user_id: string; status: string }>(
        `SELECT ui.user_id, u.status FROM user_identities ui JOIN users u ON u.id = ui.user_id WHERE ui.provider=$2 AND ui.subject=$1`, [p.id, provider])).rows[0];
      if (known) {
        if (known.status !== 'active') throw unauthorized('This account is disabled');
        await c.query(`UPDATE user_identities SET last_used_at=now() WHERE provider=$2 AND subject=$1`, [p.id, provider]);
        return this.enter(c, known.user_id, i.tenantId, ctx, `auth.login_${provider}`);
      }
      const who = provider === 'google' ? 'Google' : 'Facebook';
      if (!p.email) throw new AppError(400, `${provider}_no_email`, `${who} did not share a confirmed email address. Allow it in the ${who} window, or sign up with email and password.`);
      const existing = (await c.query<{ id: string; status: string }>('SELECT id, status FROM users WHERE email=$1', [p.email])).rows[0];
      if (existing && provider === 'google' && p.emailOwned) {
        if (existing.status !== 'active') throw unauthorized('This account is disabled');
        if ((await c.query(`SELECT 1 FROM user_identities WHERE user_id=$1 AND provider='google'`, [existing.id])).rowCount)
          throw new AppError(409, 'account_exists', 'This account is linked to another Google account. Sign in with that one, or with your email and password.');
        await c.query(`INSERT INTO user_identities (provider, subject, user_id, email, last_used_at) VALUES ('google',$1,$2,$3,now())`, [p.id, existing.id, p.email]);
        await c.query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id=$1', [existing.id]);
        return this.enter(c, existing.id, i.tenantId, ctx, 'auth.link_google');
      }
      if (existing)
        throw new AppError(409, 'account_exists', provider === 'google'
          ? 'An account with this email already exists. Sign in with your email and password (Google can be used for it only with a Gmail or company Google address).'
          : 'An account with this email already exists. Sign in with your email and password.');
      if (!i.businessName?.trim()) return { needsSignup: true as const, name: p.name, email: p.email };
      const name = i.fullName?.trim() || p.name || p.email.split('@')[0]!;
      const user = (await c.query<{ id: string }>(
        'INSERT INTO users (email, password_hash, full_name, email_verified_at) VALUES ($1,NULL,$2,now()) RETURNING id', [p.email, name])).rows[0]!;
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
      'INSERT INTO tenants (slug, legal_name, display_name, settings) VALUES ($1,$2,$2,$3) RETURNING id', [slug, name, JSON.stringify({ plugins: this.defaultApps })]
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
  async login(i: { email: string; password: string; tenantId?: string }, ctx: RequestCtx):
    Promise<Tokens | { needsTenant: true; tenants: { id: string; name: string }[] }> {
    const email = i.email.trim().toLowerCase();
    return withTx(this.admin, async (c) => {
      const u = (await c.query<{ id: string; password_hash: string | null; status: string }>(
        'SELECT id, password_hash, status FROM users WHERE email=$1', [email])).rows[0];
      const ok = await verifyPassword(i.password, u?.password_hash);
      if (!u || !ok || u.status !== 'active') {
        throw Object.assign(unauthorized('Invalid email or password'), { failedLogin: u?.id ?? null });
      }
      return this.enter(c, u.id, i.tenantId, ctx, 'auth.login');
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

  /** A signed-in person enters one of their workspaces (asked to choose when they have several). */
  private async enter(c: PoolClient, userId: string, wanted: string | undefined, ctx: RequestCtx, action: string):
    Promise<Tokens | { needsTenant: true; tenants: { id: string; name: string }[] }> {
    const memberships = (await c.query<{ id: string; name: string }>(
      `SELECT t.id, t.display_name AS name FROM memberships m JOIN tenants t ON t.id=m.tenant_id
        WHERE m.user_id=$1 AND m.status='active' AND t.status='active' ORDER BY m.created_at`, [userId])).rows;
    if (memberships.length === 0) throw unauthorized('No active workspace');
    let tenantId = wanted;
    if (!tenantId) {
      if (memberships.length > 1) return { needsTenant: true as const, tenants: memberships };
      tenantId = memberships[0]!.id;
    }
    if (!memberships.some((m) => m.id === tenantId)) throw unauthorized('No access to this workspace');
    await this.audit(c, tenantId, userId, action, 'user', userId, ctx);
    return this.issueSession(c, userId, tenantId, ctx);
  }

  async refresh(refreshToken: string, ctx: RequestCtx): Promise<Tokens> {
    const [sid, secret] = refreshToken.split('.');
    if (!sid || !secret || !/^[0-9a-f-]{36}$/i.test(sid)) throw unauthorized();

    // Reuse detection: presenting an already-revoked token => revoke the whole user's sessions.
    const reused = await this.admin.query<{ user_id: string }>(
      `SELECT user_id FROM sessions WHERE id=$1 AND revoked_at IS NOT NULL AND refresh_token_hash=$2`, [sid, sha256(secret)]);
    if (reused.rowCount) {
      await this.admin.query('UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [reused.rows[0]!.user_id]);
      throw unauthorized();
    }

    return withTx(this.admin, async (c) => {
      const s = (await c.query<{ user_id: string; tenant_id: string; refresh_token_hash: string }>(
        `UPDATE sessions SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL AND expires_at>now()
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
    await this.admin.query('UPDATE sessions SET revoked_at=now() WHERE id=$1 AND refresh_token_hash=$2 AND revoked_at IS NULL', [sid, sha256(secret)]);
  }

  private async issueSession(c: PoolClient, userId: string, tenantId: string, ctx: RequestCtx): Promise<Tokens> {
    const m = (await c.query<{ permissions: string[]; status: string }>(
      `SELECT r.permissions, m.status FROM memberships m JOIN roles r ON r.id=m.role_id
        WHERE m.tenant_id=$1 AND m.user_id=$2`, [tenantId, userId])).rows[0];
    if (!m || m.status !== 'active') throw unauthorized('No active membership');

    const sid = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    await c.query(
      `INSERT INTO sessions (id, user_id, tenant_id, refresh_token_hash, user_agent, ip, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6, now() + ($7 || ' days')::interval)`,
      [sid, userId, tenantId, sha256(secret), ctx.userAgent?.slice(0, 300) ?? null, ctx.ip ?? null, String(REFRESH_TTL_DAYS)]
    );
    return {
      accessToken: this.sign({ sub: userId, tid: tenantId, perms: m.permissions }),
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
      `SELECT u.id, u.email, u.full_name, (u.email_verified_at IS NOT NULL) AS email_verified,
              t.id AS tenant_id, t.display_name AS tenant_name, t.slug, ro.name AS role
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

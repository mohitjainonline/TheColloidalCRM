import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { withTx, type Pool } from '@crm/db';
import { AppError, PERMISSIONS, PERMISSION_GROUPS, badRequest, notFound } from '@crm/shared';
import { hashPassword, verifyPassword } from '../identity/password.js';
import { newShortCode, type IdentityService, type RequestCtx, type Tokens } from '../identity/service.js';
import type { OtpSender } from '../identity/otp.js';
import type { GoogleLogin } from '../identity/google-login.js';
import { APPS } from '../marketplace/registry.js';
import { forgetAccess } from '../identity/perms.js';
import { HierarchyService } from './hierarchy.js';
import type { VisibilitySetting } from '@crm/shared';

/**
 * Team & roles (N1, owner's rules 2026-12-12, changed the same day). Core, optional: a lone owner never sees any of it.
 * - One email = one One account, in any number of businesses (owner in some, member in others). Role per business.
 *   Nothing here shows which other businesses an account belongs to.
 * - Removing someone = inactive in THIS business (membership 'deactivated'): sign-in here refused, this business's sessions
 *   revoked, history kept; the account keeps working in its other businesses. Active again with the same role.
 * - A member works for ONE subscriber (the owner who first added them), in one or more of that subscriber's businesses;
 *   another subscriber cannot add them (the database refuses it too). The same subscriber adds an existing member to another
 *   of its businesses directly (no invite: same owner), from the list of its members or by their email / employee code.
 * - Sign-in per person: 'email' (password / Google / Facebook) or 'ecode' (code like SHA-07 + 4-6 digit PIN).
 *   Owner and anyone who can manage the team always use email.
 * - Nobody changes the owner; nobody hands out more than they have themselves (role permissions must be within theirs).
 * Platform tables (users, memberships, roles, sessions) are read with the admin pool, always filtered by the workspace.
 */
const INVITE_DAYS = 7;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const PIN = /^\d{4,6}$/;
export const ALREADY_MEMBER = 'Ye email pehle se aapki team me hai.';
export const SUBSCRIBER_EMAIL = 'Ye email ek subscriber account hai, team member nahi ban sakti. Is vyakti se doosri email maangein.';
export const OTHER_TEAM = 'Ye email kisi aur business ki team me hai. Is vyakti se doosri email maangein.';
export const EMAIL_IS_CODE = 'Is email wala account employee code se login karta hai; use email se nahi joda ja sakta. Is member se doosri email maangein.';

export type Method = 'email' | 'ecode';
export interface Actor { tid: string; sub: string; perms: string[] }
interface Member { user_id: string; name: string | null; email: string | null; employee_code: string | null; login_method: Method; status: string;
  role_id: string; role: string; is_system: boolean; permissions: string[]; pin_set: boolean; locked: boolean; last_login: Date | null; created_at: Date }

/** Can this role sign in with an employee code? Not the owner, not anyone who manages the team (they use email). */
const ecodeAllowed = (r: { name: string; is_system: boolean; permissions: string[] }) =>
  !(r.is_system && (r.name === 'owner' || r.name === 'admin')) && !r.permissions.includes('*') && !r.permissions.includes('team.manage');
/** The actor may give / touch this role only if it holds nothing the actor does not have. */
const within = (actorPerms: string[], rolePerms: string[]) => actorPerms.includes('*') || rolePerms.every((p) => p !== '*' && actorPerms.includes(p));

export class TeamService {
  /** N1b: reporting line, teams and "who sees what" (team/hierarchy.ts). */
  readonly hierarchy: HierarchyService;
  constructor(private d: { admin: Pool; identity: IdentityService; otp: OtpSender; publicUrl?: string; google?: GoogleLogin; installed: (tid: string) => Promise<string[]> }) {
    this.hierarchy = new HierarchyService({ admin: d.admin, installed: d.installed });
  }

  // ---------------------------------------------------------------- reading
  private memberSql = `
    SELECT u.id AS user_id, u.full_name AS name, u.email, u.employee_code, u.login_method, m.status, m.role_id, r.name AS role, r.is_system, r.permissions,
           (u.pin_hash IS NOT NULL) AS pin_set, COALESCE(u.pin_locked_until > now(), false) AS locked, m.created_at,
           (SELECT max(a.created_at) FROM audit_log a WHERE a.tenant_id=m.tenant_id AND a.actor_user_id=u.id AND a.action LIKE 'auth.l%') AS last_login
      FROM memberships m JOIN users u ON u.id=m.user_id JOIN roles r ON r.id=m.role_id WHERE m.tenant_id=$1`;
  private view = (m: Member) => ({
    id: m.user_id, name: m.name, email: m.email, employeeCode: m.employee_code, loginMethod: m.login_method,
    status: m.status === 'deactivated' ? 'inactive' : m.status, role: { id: m.role_id, name: m.role, isSystem: m.is_system },
    isOwner: m.is_system && m.role === 'owner', pinSet: m.pin_set, locked: m.locked, lastLoginAt: m.last_login, addedAt: m.created_at });

  async list(a: Actor) {
    const rows = (await this.d.admin.query<Member>(`${this.memberSql} ORDER BY (r.name='owner' AND r.is_system) DESC, m.created_at`, [a.tid])).rows;
    const t = (await this.d.admin.query<{ short_code: string | null }>('SELECT short_code FROM tenants WHERE id=$1', [a.tid])).rows[0];
    const roles = (await this.d.admin.query<{ id: string; name: string; is_system: boolean; permissions: string[] }>(
      'SELECT id, name, is_system, permissions FROM roles WHERE tenant_id=$1 ORDER BY is_system DESC, name', [a.tid])).rows;
    const st = await this.hierarchy.structure(a.tid);
    const members = rows.map((m) => ({ ...this.view(m), reportsTo: st.get(m.user_id)?.reportsTo ?? null, teams: st.get(m.user_id)?.teams ?? [], visibility: st.get(m.user_id)?.visibility ?? null }));
    return { members, shortCode: t?.short_code ?? null, teams: await this.hierarchy.teams(a.tid), visibility: await this.hierarchy.catalog(a.tid),
      roles: roles.filter((r) => !(r.is_system && r.name === 'owner')).map((r) => ({ id: r.id, name: r.name, isSystem: r.is_system, ecodeAllowed: ecodeAllowed(r), assignable: within(a.perms, r.permissions) })) };
  }

  private async member(c: PoolClient, tid: string, userId: string): Promise<Member> {
    const m = (await c.query<Member>(`${this.memberSql} AND m.user_id=$2 FOR UPDATE OF m`, [tid, userId])).rows[0];
    if (!m) throw notFound('Team member not found');
    return m;
  }
  private async role(c: PoolClient, tid: string, roleId: string) {
    const r = (await c.query<{ id: string; name: string; is_system: boolean; permissions: string[] }>('SELECT id, name, is_system, permissions FROM roles WHERE id=$1 AND tenant_id=$2', [roleId, tid])).rows[0];
    if (!r) throw badRequest('Unknown role');
    return r;
  }
  /** The common rules before changing a member. */
  private guard(a: Actor, m: Member) {
    if (m.is_system && m.role === 'owner') throw new AppError(403, 'owner_protected', 'Owner ko koi badal nahi sakta.');
    if (!within(a.perms, m.permissions)) throw new AppError(403, 'role_above_you', 'Is member ke paas aapse zyada adhikar hain; inhe owner hi badal sakta hai.');
  }
  private assignable(a: Actor, r: { name: string; is_system: boolean; permissions: string[] }, method: Method) {
    if (r.is_system && r.name === 'owner') throw new AppError(403, 'owner_role', 'Owner ka role kisi ko nahi diya ja sakta.');
    if (!within(a.perms, r.permissions)) throw new AppError(403, 'role_above_you', 'Aap apne se zyada adhikar wala role nahi de sakte.');
    if (method === 'ecode' && !ecodeAllowed(r)) throw new AppError(400, 'role_needs_email', 'Admin aur team sambhalne wale log hamesha email se login karte hain. Is role ke liye email chunein.');
  }

  // ---------------------------------------------------------------- links (invite / PIN set-up)
  private async link(c: PoolClient, tid: string, userId: string, purpose: 'accept' | 'set_pin', by: string) {
    await c.query('UPDATE team_invites SET used_at=now() WHERE user_id=$1 AND tenant_id=$2 AND used_at IS NULL', [userId, tid]);   // only the newest link works
    const token = randomBytes(32).toString('base64url');
    const r = (await c.query<{ expires_at: Date }>(
      `INSERT INTO team_invites (tenant_id, user_id, purpose, token_hash, expires_at, created_by) VALUES ($1,$2,$3,$4, now() + ($5 || ' days')::interval, $6) RETURNING expires_at`,
      [tid, userId, purpose, sha256(token), String(INVITE_DAYS), by])).rows[0]!;
    return { url: `${(this.d.publicUrl ?? '').replace(/\/$/, '')}/join/${token}`, purpose, expiresAt: r.expires_at };
  }
  /** The invite by email too (the link is also shown to the owner, to share on WhatsApp). Best effort. */
  private async mailInvite(email: string, url: string, tid: string) {
    const business = (await this.d.admin.query<{ name: string }>('SELECT COALESCE(display_name, legal_name) AS name FROM tenants WHERE id=$1', [tid]).catch(() => ({ rows: [] as { name: string }[] }))).rows[0]?.name;
    await this.d.otp.send({ email }, url, 'team_invite', { business }).catch(() => undefined);
  }

  private async nextCode(c: PoolClient, tid: string): Promise<string> {
    let t = (await c.query<{ short_code: string | null; name: string }>('SELECT short_code, COALESCE(display_name, legal_name) AS name FROM tenants WHERE id=$1 FOR UPDATE', [tid])).rows[0]!;
    if (!t.short_code) { const sc = await newShortCode(c, t.name); await c.query('UPDATE tenants SET short_code=$2 WHERE id=$1', [tid, sc]); t = { ...t, short_code: sc }; }
    await c.query(`INSERT INTO number_sequences (tenant_id, code, prefix, padding) VALUES ($1,'staff',$2,2) ON CONFLICT DO NOTHING`, [tid, `${t.short_code}-`]);
    for (let i = 0; i < 50; i++) {   // skip a code already taken (e.g. a short code reused after a rename)
      const r = (await c.query<{ prefix: string; n: string; padding: number }>(
        `UPDATE number_sequences SET next_value=next_value+1 WHERE tenant_id=$1 AND code='staff' AND fiscal_year='' RETURNING prefix, (next_value-1)::text AS n, padding`, [tid])).rows[0]!;
      const code = `${r.prefix}${r.n.padStart(r.padding, '0')}`;
      if (!(await c.query('SELECT 1 FROM users WHERE employee_code=$1', [code])).rowCount) return code;
    }
    throw new AppError(500, 'code_failed', 'Could not make an employee code');
  }

  private async audit(c: PoolClient, a: Actor, action: string, entity: string, id: string, data?: unknown) {
    await c.query(`INSERT INTO audit_log (tenant_id, actor_user_id, actor_type, action, entity_type, entity_id, after_data) VALUES ($1,$2,'user',$3,$4,$5,$6)`,
      [a.tid, a.sub, action, entity, id, data === undefined ? null : JSON.stringify(data)]);
  }
  /** Sessions are per business: inactive here ends only this business's sessions. */
  private revokeSessions = (c: PoolClient, userId: string, tid?: string) => tid
    ? c.query(`UPDATE sessions SET revoked_at=now(), revoked_reason='team' WHERE user_id=$1 AND tenant_id=$2 AND revoked_at IS NULL`, [userId, tid])
    : c.query(`UPDATE sessions SET revoked_at=now(), revoked_reason='team' WHERE user_id=$1 AND revoked_at IS NULL`, [userId]);

  // ---------------------------------------------------------------- add
  async add(a: Actor, b: { name: string; roleId: string; method: Method; email?: string; pin?: string }) {
    return withTx(this.d.admin, async (c) => {
      const r = await this.role(c, a.tid, b.roleId);
      this.assignable(a, r, b.method);
      let userId: string; let link: Awaited<ReturnType<TeamService['link']>> | null = null; let mailTo: string | null = null;
      if (b.method === 'email') {
        const email = (b.email ?? '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('Enter the member\'s email');
        // an existing One account is invited as it is (it joins this business when it accepts); a new email gets a new account
        const ex = (await c.query<{ id: string; login_method: string; account_type: string }>('SELECT id, login_method, account_type FROM users WHERE email=$1', [email])).rows[0];
        if (ex && (await c.query('SELECT 1 FROM memberships WHERE tenant_id=$1 AND user_id=$2', [a.tid, ex.id])).rowCount) throw new AppError(409, 'already_member', ALREADY_MEMBER);
        if (ex?.account_type === 'subscriber') throw new AppError(409, 'subscriber_email', SUBSCRIBER_EMAIL);   // a subscriber is never a team member
        if (ex?.login_method === 'ecode') throw new AppError(409, 'email_is_code', EMAIL_IS_CODE);
        if (ex) {
          // a member of this same subscriber (from another of its businesses) joins directly; anyone else's member: refused, unnamed
          if (!(await this.sameSubscriber(c, a.tid, ex.id))) throw new AppError(409, 'other_team', OTHER_TEAM);
          return this.joinExisting(c, a, ex.id, r);
        }
        userId = (await c.query<{ id: string }>(`INSERT INTO users (email, full_name, login_method, account_type) VALUES ($1,$2,'email','member') RETURNING id`, [email, b.name.trim()])).rows[0]!.id;
        await c.query(`INSERT INTO memberships (tenant_id, user_id, role_id, status, invited_by) VALUES ($1,$2,$3,'invited',$4)`, [a.tid, userId, r.id, a.sub]);
        link = await this.link(c, a.tid, userId, 'accept', a.sub); mailTo = email;
      } else {
        if (b.pin !== undefined && !PIN.test(b.pin)) throw badRequest('PIN must be 4 to 6 digits');
        const code = await this.nextCode(c, a.tid);
        userId = (await c.query<{ id: string }>(`INSERT INTO users (employee_code, full_name, login_method, pin_hash, account_type) VALUES ($1,$2,'ecode',$3,'member') RETURNING id`,
          [code, b.name.trim(), b.pin ? await hashPassword(b.pin) : null])).rows[0]!.id;
        await c.query(`INSERT INTO memberships (tenant_id, user_id, role_id, status, invited_by, joined_at) VALUES ($1,$2,$3,'active',$4,now())`, [a.tid, userId, r.id, a.sub]);
        if (!b.pin) link = await this.link(c, a.tid, userId, 'set_pin', a.sub);   // the staff member sets their own PIN through this link
      }
      await this.audit(c, a, 'team.member_added', 'user', userId, { name: b.name.trim(), role: r.name, method: b.method });
      const m = await this.member(c, a.tid, userId);
      return { member: this.view(m), link, mailTo };
    }).then(async (r) => { if (r.mailTo && r.link) await this.mailInvite(r.mailTo, r.link.url, a.tid); return { member: r.member, link: r.link }; })
      .catch((e) => { if ((e as { code?: string }).code === '23505') throw new AppError(409, 'already_member', ALREADY_MEMBER); throw e; });
  }

  private async sameSubscriber(c: PoolClient, tid: string, userId: string): Promise<boolean> {
    return !!(await c.query(`SELECT 1 FROM users u JOIN tenants t ON t.id=$1 WHERE u.id=$2 AND u.account_type='member' AND u.subscriber_id = t.owner_user_id`, [tid, userId])).rowCount;
  }
  /** An existing member of the same subscriber joins this business: active at once when they have joined anywhere (no invite), else invited. */
  private async joinExisting(c: PoolClient, a: Actor, userId: string, r: { id: string; name: string; is_system: boolean; permissions: string[] }) {
    const u = (await c.query<{ login_method: Method; joined: boolean; email: string | null }>(
      `SELECT login_method, email, EXISTS (SELECT 1 FROM memberships m WHERE m.user_id=$1 AND m.joined_at IS NOT NULL) AS joined FROM users WHERE id=$1`, [userId])).rows[0]!;
    this.assignable(a, r, u.login_method);
    if ((await c.query('SELECT 1 FROM memberships WHERE tenant_id=$1 AND user_id=$2', [a.tid, userId])).rowCount) throw new AppError(409, 'already_member', ALREADY_MEMBER);
    const active = u.joined || u.login_method === 'ecode';
    await c.query(`INSERT INTO memberships (tenant_id, user_id, role_id, status, invited_by, joined_at) VALUES ($1,$2,$3,$4,$5,$6)`,
      [a.tid, userId, r.id, active ? 'active' : 'invited', a.sub, active ? new Date() : null]);
    const link = active ? null : await this.link(c, a.tid, userId, 'accept', a.sub);
    await this.audit(c, a, 'team.member_added', 'user', userId, { role: r.name, method: u.login_method, existing: true });
    return { member: this.view(await this.member(c, a.tid, userId)), link, mailTo: link ? u.email : null };
  }

  /** The subscriber's own members who are not in this business yet (for "Add an existing member"). Owner and anyone
   *  with team.manage here (owner's decision 2026-12-13: "both"): the list is the subscriber's members, never another's. */
  async candidates(a: Actor) {
    const t = (await this.d.admin.query<{ owner_user_id: string | null }>('SELECT owner_user_id FROM tenants WHERE id=$1', [a.tid])).rows[0];
    if (!t?.owner_user_id) return { data: [] };
    return { data: (await this.d.admin.query(
      `SELECT u.id, u.full_name AS name, u.email, u.employee_code AS "employeeCode", u.login_method AS "loginMethod"
         FROM users u WHERE u.account_type='member' AND u.subscriber_id=$1 AND u.status='active'
          AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id=u.id AND m.tenant_id=$2)
        ORDER BY u.full_name NULLS LAST`, [t.owner_user_id, a.tid])).rows };
  }
  /** Add an existing member of the same subscriber: by id (from the owner's list), email or employee code. */
  async addExisting(a: Actor, b: { userId?: string; email?: string; employeeCode?: string; roleId: string }) {
    const r = await withTx(this.d.admin, async (c) => {
      const role = await this.role(c, a.tid, b.roleId);
      const u = (await c.query<{ id: string }>(
        `SELECT id FROM users WHERE ${b.userId ? 'id=$1' : b.email ? 'email=$1' : 'employee_code=$1'}`, [b.userId ?? b.email?.trim().toLowerCase() ?? b.employeeCode?.trim()])).rows[0];
      if (!u || !(await this.sameSubscriber(c, a.tid, u.id))) throw new AppError(404, 'not_your_member', 'Aapke businesses me aisa koi team member nahi mila.');
      return this.joinExisting(c, a, u.id, role);
    });
    if (r.mailTo && r.link) await this.mailInvite(r.mailTo, r.link.url, a.tid);
    return { member: r.member, link: r.link };
  }

  /** A fresh invite (email member not yet accepted, or one without a password) or PIN set-up link. */
  async newLink(a: Actor, userId: string) {
    const r = await withTx(this.d.admin, async (c) => {
      const m = await this.member(c, a.tid, userId);
      this.guard(a, m);
      if (m.status === 'deactivated') throw new AppError(409, 'member_inactive', 'Pehle member ko Active karein.');
      const purpose = m.login_method === 'ecode' ? 'set_pin' : 'accept';
      if (purpose === 'accept' && m.status !== 'invited') throw new AppError(409, 'already_joined', 'Ye member pehle se join kar chuke hain.');
      const link = await this.link(c, a.tid, userId, purpose, a.sub);
      await this.audit(c, a, 'team.link_sent', 'user', userId, { purpose });
      return { link, mailTo: purpose === 'accept' ? m.email : null };
    });
    if (r.mailTo) await this.mailInvite(r.mailTo, r.link.url, a.tid);
    return { link: r.link };
  }

  // ---------------------------------------------------------------- change
  async update(a: Actor, userId: string, b: { roleId?: string; method?: Method; email?: string; name?: string; reportsTo?: string | null; visibility?: VisibilitySetting | null }) {
    const r = await withTx(this.d.admin, async (c) => {
      const m = await this.member(c, a.tid, userId);
      this.guard(a, m);
      const isOwner = m.is_system && m.role === 'owner';
      if (b.reportsTo !== undefined) await this.hierarchy.setReportsTo(c, a, userId, isOwner, b.reportsTo);
      if (b.visibility !== undefined) await this.hierarchy.setOverride(c, a, userId, isOwner, b.visibility);
      const method = b.method ?? m.login_method;
      const role = b.roleId ? await this.role(c, a.tid, b.roleId) : { id: m.role_id, name: m.role, is_system: m.is_system, permissions: m.permissions };
      if (b.roleId || b.method) this.assignable(a, role, method);
      if (b.roleId && b.roleId !== m.role_id) {
        if (userId === a.sub) throw new AppError(403, 'own_role', 'Apna role khud nahi badal sakte.');
        await c.query('UPDATE memberships SET role_id=$3 WHERE tenant_id=$1 AND user_id=$2', [a.tid, userId, role.id]);
        await this.audit(c, a, 'team.role_changed', 'user', userId, { from: m.role, to: role.name });
        forgetAccess(a.tid);
      }
      if (b.name?.trim() && b.name.trim() !== m.name) {
        if (m.login_method !== 'ecode') throw new AppError(400, 'name_by_member', 'Email wale member apna naam khud rakhte hain.');
        await c.query('UPDATE users SET full_name=$2, updated_at=now() WHERE id=$1', [userId, b.name.trim()]);
        await this.audit(c, a, 'team.name_changed', 'user', userId, { to: b.name.trim() });
      }
      let link: Awaited<ReturnType<TeamService['link']>> | null = null; let mailTo: string | null = null;
      if (b.method && b.method !== m.login_method) {
        if (userId === a.sub) throw new AppError(403, 'own_method', 'Apna login tareeka khud nahi badal sakte.');
        if (b.method === 'ecode') {
          // a code belongs to one business: an email account that is also somewhere else stays on email (add a code member instead)
          if ((await c.query('SELECT 1 FROM memberships WHERE user_id=$1 AND tenant_id<>$2', [userId, a.tid])).rowCount)
            throw new AppError(409, 'account_elsewhere', 'Is email account ka login tareeka yahan se nahi badla ja sakta. Employee code chahiye to is insaan ko "Add member" se code ke saath jodein.');
          const code = m.employee_code ?? await this.nextCode(c, a.tid);
          await c.query(`UPDATE users SET login_method='ecode', employee_code=$2, updated_at=now() WHERE id=$1`, [userId, code]);
          const pinSet = (await c.query<{ p: boolean }>('SELECT pin_hash IS NOT NULL AS p FROM users WHERE id=$1', [userId])).rows[0]!.p;
          if (!pinSet && m.status !== 'deactivated') link = await this.link(c, a.tid, userId, 'set_pin', a.sub);
        } else {
          let email = m.email;
          if (!email) {
            email = (b.email ?? '').trim().toLowerCase();
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('Enter the member\'s email for email sign-in');
            if ((await c.query('SELECT 1 FROM users WHERE email=$1', [email])).rowCount)
              throw new AppError(409, 'email_has_account', 'Is email ka One account pehle se hai. Us email ko "Add member" se invite karein (aur ye code wala member inactive kar dein).');
          }
          await c.query(`UPDATE users SET login_method='email', email=$2, updated_at=now() WHERE id=$1`, [userId, email]);
          const hasPw = (await c.query<{ p: boolean }>('SELECT password_hash IS NOT NULL AS p FROM users WHERE id=$1', [userId])).rows[0]!.p;
          if (!hasPw && m.status !== 'deactivated') { link = await this.link(c, a.tid, userId, 'accept', a.sub); mailTo = email; }
        }
        await this.revokeSessions(c, userId);   // signed in the old way: sign in again the new way
        await this.audit(c, a, 'team.method_changed', 'user', userId, { from: m.login_method, to: b.method });
      }
      return { member: this.view(await this.member(c, a.tid, userId)), link, mailTo };
    }).catch((e) => { if ((e as { code?: string }).code === '23505') throw new AppError(409, 'email_has_account', 'Is email ka One account pehle se hai.'); throw e; });
    if (r.mailTo && r.link) await this.mailInvite(r.mailTo, r.link.url, a.tid);
    return { member: r.member, link: r.link };
  }

  /** Inactive: sign-in refused, every session revoked at once (an access token still in hand ends within 15 minutes). */
  async setActive(a: Actor, userId: string, active: boolean) {
    return withTx(this.d.admin, async (c) => {
      const m = await this.member(c, a.tid, userId);
      if (!active && userId === a.sub) throw new AppError(403, 'self_inactive', 'Aap khud ko inactive nahi kar sakte.');
      this.guard(a, m);
      if (active) {
        if (m.status !== 'deactivated') return this.view(m);
        // back with the same role; one who never joined this business goes back to "invited"
        await c.query(`UPDATE memberships SET status = CASE WHEN joined_at IS NOT NULL THEN 'active' ELSE 'invited' END WHERE tenant_id=$1 AND user_id=$2`, [a.tid, userId]);
        await this.audit(c, a, 'team.member_activated', 'user', userId);
        forgetAccess(a.tid);
      } else {
        if (m.status === 'deactivated') return this.view(m);
        await c.query(`UPDATE memberships SET status='deactivated' WHERE tenant_id=$1 AND user_id=$2`, [a.tid, userId]);
        await this.revokeSessions(c, userId, a.tid);   // only this business; the account keeps its other businesses
        await c.query('UPDATE team_invites SET used_at=now() WHERE user_id=$1 AND tenant_id=$2 AND used_at IS NULL', [userId, a.tid]);
        await this.audit(c, a, 'team.member_deactivated', 'user', userId);
        forgetAccess(a.tid);
      }
      return this.view(await this.member(c, a.tid, userId));
    });
  }

  /** New PIN from the owner, or none (the staff member sets it through a link). Unlocks and signs them out. */
  async resetPin(a: Actor, userId: string, pin?: string) {
    if (pin !== undefined && !PIN.test(pin)) throw badRequest('PIN must be 4 to 6 digits');
    return withTx(this.d.admin, async (c) => {
      const m = await this.member(c, a.tid, userId);
      this.guard(a, m);
      if (m.login_method !== 'ecode') throw new AppError(400, 'not_ecode', 'Ye member email se login karte hain; PIN unke liye nahi hai.');
      await c.query('UPDATE users SET pin_hash=$2, pin_failed=0, pin_locked_until=NULL, updated_at=now() WHERE id=$1', [userId, pin ? await hashPassword(pin) : null]);
      await this.revokeSessions(c, userId);
      const link = !pin && m.status !== 'deactivated' ? await this.link(c, a.tid, userId, 'set_pin', a.sub) : null;
      if (pin) await c.query('UPDATE team_invites SET used_at=now() WHERE user_id=$1 AND tenant_id=$2 AND used_at IS NULL', [userId, a.tid]);
      await this.audit(c, a, 'team.pin_reset', 'user', userId, { by: pin ? 'owner' : 'link' });
      return { member: this.view(await this.member(c, a.tid, userId)), link };
    });
  }

  /** What changed in the team, by whom and when (owner / admins). */
  async activity(a: Actor) {
    return (await this.d.admin.query(
      `SELECT a.id, a.action, a.created_at AS at, a.after_data AS data, actor.full_name AS by_name, COALESCE(actor.email, actor.employee_code) AS by_login,
              target.full_name AS target_name, COALESCE(target.email, target.employee_code) AS target_login, r.name AS role_name
         FROM audit_log a LEFT JOIN users actor ON actor.id=a.actor_user_id
         LEFT JOIN users target ON a.entity_type='user' AND target.id=a.entity_id
         LEFT JOIN roles r ON a.entity_type='role' AND r.id=a.entity_id
        WHERE a.tenant_id=$1 AND (a.action LIKE 'team.%' OR a.action LIKE 'role.%') ORDER BY a.created_at DESC LIMIT 200`, [a.tid])).rows;
  }

  // ---------------------------------------------------------------- roles
  /** Core's permissions plus those of the workspace's installed apps (manifest userPermissions). */
  async catalog(tid: string) {
    const installed = new Set(await this.d.installed(tid));
    const core = PERMISSION_GROUPS.map((g) => ({ group: g.group, app: null as string | null, items: g.items.map(([key, label]) => ({ key, label })) }));
    const apps = APPS.filter((x) => installed.has(x.slug) && x.userPermissions?.length).map((x) => ({ group: x.name, app: x.slug, items: x.userPermissions!.map((p) => ({ key: p.key, label: p.label })) }));
    return [...core, ...apps];
  }
  async roles(a: Actor) {
    const rows = (await this.d.admin.query<{ id: string; name: string; is_system: boolean; permissions: string[]; members: string; visibility: VisibilitySetting | null }>(
      `SELECT r.id, r.name, r.is_system, r.permissions, r.visibility, (SELECT count(*) FROM memberships m WHERE m.role_id=r.id AND m.status<>'deactivated')::text AS members
         FROM roles r WHERE r.tenant_id=$1 ORDER BY r.is_system DESC, r.name`, [a.tid])).rows;
    const vcat = await this.hierarchy.catalog(a.tid);
    return { roles: rows.map((r) => ({ id: r.id, name: r.name, isSystem: r.is_system, permissions: r.permissions, members: Number(r.members), editable: !r.is_system && within(a.perms, r.permissions),
        // N1b: "Kya dikhe" can be set for every role but the owner's (ready-made roles too: only their visibility)
        visibility: this.hierarchy.view(r.permissions, r.visibility, vcat), visibilityEditable: !r.permissions.includes('*') && within(a.perms, r.permissions) })),
      catalog: await this.catalog(a.tid), visibilityCatalog: vcat };
  }
  private async checkPerms(a: Actor, perms: string[]) {
    const known = new Set<string>([...PERMISSIONS, ...(await this.catalog(a.tid)).flatMap((g) => g.items.map((i) => i.key))]);
    const bad = perms.filter((p) => !known.has(p));
    if (bad.length) throw badRequest(`Unknown permission: ${bad.join(', ')}`);
    if (!within(a.perms, perms)) throw new AppError(403, 'role_above_you', 'Aap apne se zyada adhikar wala role nahi bana sakte.');
  }
  async createRole(a: Actor, b: { name: string; permissions: string[]; visibility?: VisibilitySetting }) {
    const perms = [...new Set(b.permissions)];
    await this.checkPerms(a, perms);
    return withTx(this.d.admin, async (c) => {
      const name = b.name.trim();
      if ((await c.query('SELECT 1 FROM roles WHERE tenant_id=$1 AND lower(name)=lower($2)', [a.tid, name])).rowCount) throw new AppError(409, 'role_exists', 'Is naam ka role pehle se hai.');
      const id = (await c.query<{ id: string }>('INSERT INTO roles (tenant_id, name, is_system, permissions) VALUES ($1,$2,false,$3) RETURNING id', [a.tid, name, perms])).rows[0]!.id;
      await this.audit(c, a, 'role.created', 'role', id, { name, permissions: perms });
      if (b.visibility) await this.hierarchy.setRoleVisibility(c, a, { id, name, is_system: false, permissions: perms }, b.visibility);
      return { id, name, isSystem: false, permissions: perms, members: 0, editable: true };
    });
  }
  async updateRole(a: Actor, id: string, b: { name?: string; permissions?: string[]; visibility?: VisibilitySetting }) {
    if (b.permissions) await this.checkPerms(a, [...new Set(b.permissions)]);
    const out = await withTx(this.d.admin, async (c) => {
      const r = (await c.query<{ id: string; name: string; is_system: boolean; permissions: string[] }>('SELECT id, name, is_system, permissions FROM roles WHERE id=$1 AND tenant_id=$2 FOR UPDATE', [id, a.tid])).rows[0];
      if (!r) throw notFound('Role not found');
      // N1b: a ready-made role keeps its permissions, but its "Kya dikhe" (visibility) is the subscriber's to choose
      if (b.visibility) {
        if (!within(a.perms, r.permissions)) throw new AppError(403, 'role_above_you', 'Is role me aapse zyada adhikar hain.');
        await this.hierarchy.setRoleVisibility(c, a, r, b.visibility);
      }
      if (r.is_system && (b.name !== undefined || b.permissions !== undefined)) throw new AppError(403, 'system_role', 'Bane-banaye roles badle nahi ja sakte. Inki copy bana kar badlein.');
      if (b.name === undefined && b.permissions === undefined) return { id, name: r.name, isSystem: r.is_system, permissions: r.permissions };
      if (!within(a.perms, r.permissions)) throw new AppError(403, 'role_above_you', 'Is role me aapse zyada adhikar hain.');
      const name = b.name?.trim() || r.name;
      if (name.toLowerCase() !== r.name.toLowerCase() && (await c.query('SELECT 1 FROM roles WHERE tenant_id=$1 AND lower(name)=lower($2)', [a.tid, name])).rowCount) throw new AppError(409, 'role_exists', 'Is naam ka role pehle se hai.');
      const perms = b.permissions ? [...new Set(b.permissions)] : r.permissions;
      // a role that would manage the team cannot be held by someone who signs in with a code
      if (perms.includes('team.manage') && (await c.query(`SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.role_id=$1 AND u.login_method='ecode'`, [id])).rowCount)
        throw new AppError(400, 'role_needs_email', 'Is role ke kuch log employee code se login karte hain; team sambhalne ka adhikar sirf email wale logon ko mil sakta hai.');
      await c.query('UPDATE roles SET name=$2, permissions=$3 WHERE id=$1', [id, name, perms]);
      await this.audit(c, a, 'role.updated', 'role', id, { name, permissions: perms });
      return { id, name, isSystem: false, permissions: perms };
    });
    forgetAccess(a.tid);
    return out;
  }
  async deleteRole(a: Actor, id: string) {
    return withTx(this.d.admin, async (c) => {
      const r = (await c.query<{ is_system: boolean; name: string; permissions: string[] }>('SELECT is_system, name, permissions FROM roles WHERE id=$1 AND tenant_id=$2 FOR UPDATE', [id, a.tid])).rows[0];
      if (!r) throw notFound('Role not found');
      if (r.is_system) throw new AppError(403, 'system_role', 'Bane-banaye roles hataye nahi ja sakte.');
      if (!within(a.perms, r.permissions)) throw new AppError(403, 'role_above_you', 'Is role me aapse zyada adhikar hain.');
      const n = Number((await c.query<{ n: string }>('SELECT count(*)::text AS n FROM memberships WHERE role_id=$1', [id])).rows[0]!.n);
      if (n) throw new AppError(409, 'role_in_use', `Is role par ${n} log hain (inactive bhi). Pehle unka role badlein.`);
      await c.query('DELETE FROM roles WHERE id=$1', [id]);
      await this.audit(c, a, 'role.deleted', 'role', id, { name: r.name });
    });
  }

  // ---------------------------------------------------------------- the member's side (public, by link)
  private async invite(c: PoolClient, token: string, lock = false) {
    const i = (await c.query<{ id: string; tenant_id: string; user_id: string; purpose: 'accept' | 'set_pin'; email: string | null; employee_code: string | null; name: string | null; business: string; mstatus: string; login_method: Method;
        password_hash: string | null; has_account: boolean }>(
      `SELECT i.id, i.tenant_id, i.user_id, i.purpose, u.email, u.employee_code, u.full_name AS name, COALESCE(t.display_name, t.legal_name) AS business, m.status AS mstatus, u.login_method,
              u.password_hash,
              -- already a working account (a password, Google / Facebook, or a business it has joined): it must sign in to accept
              (u.password_hash IS NOT NULL OR EXISTS (SELECT 1 FROM user_identities x WHERE x.user_id=u.id)
               OR EXISTS (SELECT 1 FROM memberships o WHERE o.user_id=u.id AND o.joined_at IS NOT NULL)) AS has_account
         FROM team_invites i JOIN users u ON u.id=i.user_id JOIN tenants t ON t.id=i.tenant_id JOIN memberships m ON m.user_id=i.user_id AND m.tenant_id=i.tenant_id
        WHERE i.token_hash=$1 AND i.used_at IS NULL AND i.expires_at > now()${lock ? ' FOR UPDATE OF i' : ''}`, [sha256(token)])).rows[0];
    if (!i || i.mstatus === 'deactivated') throw new AppError(410, 'link_invalid', 'Ye link purana ho gaya hai ya pehle istemal ho chuka hai. Apne owner se naya link maangein.');
    return i;
  }
  async inviteInfo(token: string) {
    const c = await this.d.admin.connect();
    try {
      const i = await this.invite(c, token);
      return { business: i.business, name: i.name, purpose: i.purpose, email: i.purpose === 'accept' ? i.email : null, employeeCode: i.purpose === 'set_pin' ? i.employee_code : null,
        existingAccount: i.purpose === 'accept' && i.has_account, googleAvailable: !!this.d.google?.available };
    } finally { c.release(); }
  }
  /**
   * Accept: a new account sets a password (or uses Google with the same address); an existing One account signs in with
   * its own password or its Google account, and this business is added to it. PIN set-up: choose the PIN.
   * Signs the member in to THIS business. The link alone never opens an existing account (takeover protection).
   */
  async acceptInvite(token: string, b: { password?: string; pin?: string; googleCredential?: string }, ctx: RequestCtx): Promise<Tokens> {
    const google = b.googleCredential ? await this.d.google?.profile(b.googleCredential) : undefined;
    if (b.googleCredential && !google) throw new AppError(404, 'not_available', 'Signing in with Google is not available.');
    const pwHash = b.password ? await hashPassword(b.password) : null;

    const pinHash = b.pin ? (PIN.test(b.pin) ? await hashPassword(b.pin) : null) : null;
    return withTx(this.d.admin, async (c) => {
      const i = await this.invite(c, token, true);
      if (i.purpose === 'set_pin') {
        if (!pinHash) throw badRequest('PIN must be 4 to 6 digits');
        await c.query('UPDATE users SET pin_hash=$2, pin_failed=0, pin_locked_until=NULL, updated_at=now() WHERE id=$1', [i.user_id, pinHash]);
      } else if (google) {
        if (!google.email || google.email !== i.email) throw new AppError(400, 'google_other_email', `Is invite ke liye ${i.email} wala Google account chunein, ya password set karein.`);
        const linked = (await c.query<{ user_id: string; subject: string }>(`SELECT user_id, subject FROM user_identities WHERE provider='google' AND (subject=$1 OR user_id=$2)`, [google.id, i.user_id])).rows;
        if (linked.some((l) => (l.subject === google.id) !== (l.user_id === i.user_id)))
          throw new AppError(409, 'account_exists', 'Ye Google account kisi aur One account se juda hai. Password se join karein.');
        if (!linked.length) await c.query(`INSERT INTO user_identities (provider, subject, user_id, email, last_used_at) VALUES ('google',$1,$2,$3,now())`, [google.id, i.user_id, google.email]);
        await c.query('UPDATE users SET email_verified_at=COALESCE(email_verified_at, now()) WHERE id=$1', [i.user_id]);
      } else {
        if (!pwHash || !b.password) throw badRequest('Choose a password (at least 10 characters) or continue with Google');
        if (i.has_account) {
          // an existing account: its own password (the link alone must not open it)
          if (!(await verifyPassword(b.password, i.password_hash)))
            throw new AppError(401, 'wrong_password', i.password_hash ? 'Password galat hai. Apne One account ka password daalein, ya Google se join karein.' : 'Is account me password nahi hai; Google (ya Facebook) se sign in hota hai. Google se join karein.');
        } else {
          await c.query('UPDATE users SET password_hash=$2, updated_at=now() WHERE id=$1', [i.user_id, pwHash]);   // the link may have come by WhatsApp: the email is not confirmed by it
        }
      }
      await c.query('UPDATE team_invites SET used_at=now() WHERE id=$1', [i.id]);
      await c.query(`UPDATE memberships SET status='active', joined_at=COALESCE(joined_at, now()) WHERE tenant_id=$1 AND user_id=$2 AND status='invited'`, [i.tenant_id, i.user_id]);
      await c.query(`INSERT INTO audit_log (tenant_id, actor_user_id, actor_type, action, entity_type, entity_id, ip) VALUES ($1,$2,'user',$3,'user',$2,$4)`,
        [i.tenant_id, i.user_id, i.purpose === 'set_pin' ? 'team.pin_set' : 'team.invite_accepted', ctx.ip ?? null]);
      return this.d.identity.sessionFor(c, i.user_id, i.tenant_id, ctx, i.purpose === 'set_pin' ? 'auth.login_pin' : 'auth.login');
    });
  }
}


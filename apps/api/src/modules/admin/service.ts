import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import qrcode from 'qrcode-generator';
import type { Pool } from '@crm/db';
import { AppError, type SecretVault } from '@crm/shared';
import { newBackupCodes, newTotpSecret, otpauthUri, verifyTotp } from './totp.js';

/**
 * N13 One Admin (the platform owner's console). Who may enter: a One account whose e-mail is in PLATFORM_ADMIN_EMAILS
 * (only someone with the server can change that list) AND who passes 2-step (authenticator app) for every admin session.
 * An admin session is short: it ends after 30 minutes without use. Optional IP allowlist (PLATFORM_ADMIN_IPS).
 * Everything an admin does is written to platform_audit. An admin sees platform metadata only (names, counts, statuses),
 * never a subscriber's business data (no customer names, phones, orders).
 */
export interface AdminConfig { emails: string[]; ips: string[]; idleMs?: number; platformDir: string }
export interface Admin { userId: string; email: string; ip: string; sessionId: string }

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const IDLE_MS = 30 * 60_000;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60_000;

export function parseList(v?: string): string[] { return (v ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean); }
function qrSvg(text: string): string { const q = qrcode(0, 'M'); q.addData(text); q.make(); return q.createSvgTag({ cellSize: 4, margin: 2, scalable: true }); }

export class AdminService {
  private emails: Set<string>;
  private ips: Set<string>;
  constructor(private d: { adminPool: Pool; vault: SecretVault; config: AdminConfig; now?: () => number;
    countsOf?: (tenantId: string) => Promise<Record<string, number | null>> }) {
    this.emails = new Set(d.config.emails.map((e) => e.toLowerCase()));
    this.ips = new Set(d.config.ips);
  }
  get enabled() { return this.emails.size > 0; }
  private now() { return (this.d.now ?? Date.now)(); }
  private get idle() { return this.d.config.idleMs ?? IDLE_MS; }

  // ------------------------------------------------------------------------------------------------ who may enter
  /** The person's e-mail if they are a platform admin (active account, e-mail in the list), else null. */
  async adminEmail(userId: string): Promise<string | null> {
    if (!this.enabled) return null;
    const u = (await this.d.adminPool.query<{ email: string | null; status: string }>('SELECT email, status FROM users WHERE id=$1', [userId])).rows[0];
    return u?.email && u.status === 'active' && this.emails.has(u.email.toLowerCase()) ? u.email : null;
  }
  checkIp(ip: string) {
    if (this.ips.size && !this.ips.has(ip)) throw new AppError(403, 'admin_ip_not_allowed', 'One Admin cannot be opened from this network.');
  }
  private async need(userId: string, ip: string): Promise<string> {
    this.checkIp(ip);
    const email = await this.adminEmail(userId);
    if (!email) throw new AppError(403, 'not_admin', 'This is only for the One team.');
    return email;
  }

  async audit(adminUserId: string | null, action: string, ip: string, target?: string | null, detail?: unknown) {
    await this.d.adminPool.query('INSERT INTO platform_audit (admin_user_id, action, target, detail, ip) VALUES ($1,$2,$3,$4,$5)',
      [adminUserId, action, target ?? null, detail === undefined ? null : JSON.stringify(detail), ip]);
  }

  /** What the web app shows before the admin pages: admin or not, and the 2-step state. */
  async me(userId: string, ip: string) {
    const email = await this.adminEmail(userId);
    if (!email) return { admin: false as const };
    const r = (await this.d.adminPool.query<{ totp_enabled_at: Date | null; locked_until: Date | null }>('SELECT totp_enabled_at, locked_until FROM platform_admins WHERE user_id=$1', [userId])).rows[0];
    return { admin: true as const, email, twoStep: r?.totp_enabled_at ? 'on' : 'off', ipAllowed: !this.ips.size || this.ips.has(ip),
      lockedUntil: r?.locked_until && r.locked_until.getTime() > this.now() ? r.locked_until : null };
  }

  // ------------------------------------------------------------------------------------------------ 2-step
  /** First time: a new authenticator secret (QR + the text to type). Only while 2-step is not on yet. */
  async setup(userId: string, ip: string) {
    const email = await this.need(userId, ip);
    const cur = (await this.d.adminPool.query<{ totp_enabled_at: Date | null }>('SELECT totp_enabled_at FROM platform_admins WHERE user_id=$1', [userId])).rows[0];
    if (cur?.totp_enabled_at) throw new AppError(409, 'two_step_on', '2-step is already on. To set it up again, ask the server owner to reset it.');
    const secret = newTotpSecret();
    const { data, keyVersion } = this.d.vault.encrypt(secret, `platform:admin:${userId}`);
    await this.d.adminPool.query(`INSERT INTO platform_admins (user_id, totp_enc, totp_key_version) VALUES ($1,$2,$3)
      ON CONFLICT (user_id) DO UPDATE SET totp_enc=$2, totp_key_version=$3, totp_enabled_at=NULL, backup_codes='{}', failed_attempts=0, locked_until=NULL`, [userId, data, keyVersion]);
    await this.audit(userId, 'admin.2fa_setup_started', ip);
    const uri = otpauthUri(secret, email);
    return { secret, otpauthUri: uri, qrSvg: qrSvg(uri) };
  }

  /** The first code from the app turns 2-step on: ten backup codes (shown once) and an admin session. */
  async enable(userId: string, code: string, ip: string) {
    await this.need(userId, ip);
    const r = (await this.d.adminPool.query<{ totp_enc: Buffer | null; totp_key_version: number | null; totp_enabled_at: Date | null }>('SELECT totp_enc, totp_key_version, totp_enabled_at FROM platform_admins WHERE user_id=$1', [userId])).rows[0];
    if (!r?.totp_enc || r.totp_key_version === null) throw new AppError(409, 'two_step_not_started', 'Start the 2-step set-up first.');
    if (r.totp_enabled_at) throw new AppError(409, 'two_step_on', '2-step is already on.');
    const secret = this.d.vault.decrypt(r.totp_enc, r.totp_key_version, `platform:admin:${userId}`);
    if (!verifyTotp(secret, code.trim(), this.now())) throw new AppError(400, 'code_wrong', 'That code is not right. Type the 6 digits your authenticator app shows now.');
    const codes = newBackupCodes();
    await this.d.adminPool.query('UPDATE platform_admins SET totp_enabled_at=now(), backup_codes=$2, failed_attempts=0, locked_until=NULL WHERE user_id=$1', [userId, codes.map(sha256)]);
    await this.audit(userId, 'admin.2fa_enabled', ip);
    return { backupCodes: codes, ...(await this.openSession(userId, ip)) };
  }

  /** Entering One Admin: the code from the app, or one backup code (used up). 5 wrong tries lock it for 15 minutes. */
  async login(userId: string, b: { code?: string; backupCode?: string }, ip: string) {
    await this.need(userId, ip);
    const r = (await this.d.adminPool.query<{ totp_enc: Buffer | null; totp_key_version: number | null; totp_enabled_at: Date | null; backup_codes: string[]; failed_attempts: number; locked_until: Date | null }>(
      'SELECT totp_enc, totp_key_version, totp_enabled_at, backup_codes, failed_attempts, locked_until FROM platform_admins WHERE user_id=$1', [userId])).rows[0];
    if (!r?.totp_enabled_at || !r.totp_enc || r.totp_key_version === null) throw new AppError(403, 'two_step_required', 'Set up 2-step first.');
    if (r.locked_until && r.locked_until.getTime() > this.now()) throw new AppError(429, 'admin_locked', 'Too many wrong codes. Try again in 15 minutes.');
    let ok = false;
    if (b.code) ok = verifyTotp(this.d.vault.decrypt(r.totp_enc, r.totp_key_version, `platform:admin:${userId}`), b.code.trim(), this.now());
    else if (b.backupCode) {
      const h = sha256(b.backupCode.trim().toLowerCase());
      if (r.backup_codes.includes(h)) {
        ok = true;
        await this.d.adminPool.query('UPDATE platform_admins SET backup_codes=array_remove(backup_codes, $2) WHERE user_id=$1', [userId, h]);
        await this.audit(userId, 'admin.backup_code_used', ip, null, { left: r.backup_codes.length - 1 });
      }
    }
    if (!ok) {
      const fails = r.failed_attempts + 1;
      const lock = fails >= MAX_FAILS;
      await this.d.adminPool.query('UPDATE platform_admins SET failed_attempts=$2, locked_until=$3 WHERE user_id=$1', [userId, lock ? 0 : fails, lock ? new Date(this.now() + LOCK_MS) : null]);
      await this.audit(userId, lock ? 'admin.locked' : 'admin.code_wrong', ip);
      throw new AppError(lock ? 429 : 400, lock ? 'admin_locked' : 'code_wrong', lock ? 'Too many wrong codes. Try again in 15 minutes.' : 'That code is not right.');
    }
    await this.d.adminPool.query('UPDATE platform_admins SET failed_attempts=0, locked_until=NULL WHERE user_id=$1', [userId]);
    return this.openSession(userId, ip);
  }

  private async openSession(userId: string, ip: string) {
    const token = randomBytes(32).toString('base64url');
    const id = randomUUID();
    await this.d.adminPool.query('INSERT INTO platform_admin_sessions (id, user_id, token_hash, ip, created_at, last_seen_at) VALUES ($1,$2,$3,$4,$5,$5)', [id, userId, sha256(token), ip, new Date(this.now())]);
    await this.audit(userId, 'admin.session_opened', ip, id);
    return { adminSession: token, idleMinutes: Math.round(this.idle / 60_000) };
  }

  /** Every admin request: the login (userId) plus the admin session; ends after the idle time. */
  async check(userId: string, token: string | undefined, ip: string): Promise<Admin> {
    const email = await this.need(userId, ip);
    if (!token) throw new AppError(403, 'admin_session_required', 'Enter your 2-step code to open One Admin.');
    const s = (await this.d.adminPool.query<{ id: string; user_id: string; last_seen_at: Date; revoked_at: Date | null }>('SELECT id, user_id, last_seen_at, revoked_at FROM platform_admin_sessions WHERE token_hash=$1', [sha256(token)])).rows[0];
    if (!s || s.user_id !== userId || s.revoked_at) throw new AppError(403, 'admin_session_required', 'Enter your 2-step code to open One Admin.');
    if (this.now() - s.last_seen_at.getTime() > this.idle) {
      await this.d.adminPool.query('UPDATE platform_admin_sessions SET revoked_at=now() WHERE id=$1', [s.id]);
      throw new AppError(403, 'admin_session_expired', 'One Admin was closed after 30 minutes without use. Enter your 2-step code again.');
    }
    await this.d.adminPool.query('UPDATE platform_admin_sessions SET last_seen_at=$2 WHERE id=$1', [s.id, new Date(this.now())]);
    return { userId, email, ip, sessionId: s.id };
  }

  async logout(a: Admin) {
    await this.d.adminPool.query('UPDATE platform_admin_sessions SET revoked_at=now() WHERE id=$1', [a.sessionId]);
    await this.audit(a.userId, 'admin.session_closed', a.ip, a.sessionId);
  }

  // ------------------------------------------------------------------------------------------------ businesses (metadata only)
  async businesses() {
    const rows = (await this.d.adminPool.query<{ id: string; name: string; created_at: Date; owner_email: string | null; settings: Record<string, unknown> | null;
      members: number; last_activity: Date | null; apps: { slug: string; status: string; trialEndsAt: string | null }[] | null; stores: { app: string | null; kind: string; engine: string; status: string }[] | null }>(`
      SELECT t.id, COALESCE(t.display_name, t.legal_name) AS name, t.created_at, t.settings, u.email AS owner_email,
             (SELECT count(*)::int FROM memberships m WHERE m.tenant_id=t.id AND m.status='active') AS members,
             (SELECT max(s.created_at) FROM sessions s WHERE s.tenant_id=t.id) AS last_activity,
             (SELECT json_agg(json_build_object('slug', a.app_slug, 'status', a.status, 'trialEndsAt', a.trial_ends_at) ORDER BY a.app_slug) FROM app_subscriptions a WHERE a.tenant_id=t.id AND a.status <> 'cancelled') AS apps,
             (SELECT json_agg(json_build_object('app', ds.app_slug, 'kind', ds.kind, 'engine', ds.engine, 'status', ds.status)) FROM data_stores ds WHERE ds.tenant_id=t.id AND ds.status <> 'disconnected') AS stores
        FROM tenants t LEFT JOIN users u ON u.id = t.owner_user_id
       ORDER BY t.created_at DESC`)).rows;
    return rows.map((r) => this.shape(r));
  }
  private shape(r: { id: string; name: string; created_at: Date; owner_email: string | null; settings: Record<string, unknown> | null; members: number; last_activity: Date | null;
    apps: { slug: string; status: string; trialEndsAt: string | null }[] | null; stores: { app: string | null; kind: string; engine: string; status: string }[] | null }) {
    const stores = r.stores ?? [];
    const own = stores.find((s) => s.app === null && s.kind === 'byodb');
    return {
      id: r.id, name: r.name, createdAt: r.created_at, ownerEmail: r.owner_email, members: r.members, lastActivity: r.last_activity,
      apps: r.apps ?? [],
      // where the business's data is: its own database for everything, or per app (hosted on our server / their database / a Google Sheet)
      dataWhere: own ? `their own ${own.engine}` : stores.some((s) => s.kind === 'hosted') ? 'One database (per business)' : stores.length ? 'per app' : 'One platform database',
      stores: stores.map((s) => ({ app: s.app ?? 'whole business', where: s.kind === 'hosted' ? 'hosted' : s.engine === 'sheets' ? 'Google Sheet' : `own ${s.engine}`, status: s.status })),
      masterData: { customers: r.settings?.customersIn === 'app' ? 'app' : 'core', products: r.settings?.productsIn === 'app' ? 'app' : 'core' }
    };
  }
  async business(id: string) {
    const all = await this.businesses();
    const b = all.find((x) => x.id === id);
    if (!b) throw new AppError(404, 'not_found', 'No such business');
    const counts = this.d.countsOf ? await this.d.countsOf(id).catch(() => null) : null;
    return { ...b, counts };
  }

  // ------------------------------------------------------------------------------------------------ health (written by the host)
  /** health.json and the newest error digest, which a timer on the host writes into the platform folder every 5 minutes. */
  async health() {
    const dir = this.d.config.platformDir;
    const read = async (f: string) => readFile(path.join(dir, f), 'utf8').catch(() => null);
    const raw = await read('health.json');
    let health: unknown = null; let ageSec: number | null = null;
    if (raw) { try { health = JSON.parse(raw); const st = await stat(path.join(dir, 'health.json')); ageSec = Math.round((this.now() - st.mtimeMs) / 1000); } catch { health = null; } }
    const digest = await read('errors-latest.md');
    return { health, ageSec, stale: ageSec === null || ageSec > 15 * 60, digest };
  }

  // ------------------------------------------------------------------------------------------------ tester (N14)
  /** A report from the weekly tester (server command): new suggestions only; one the owner rejected never comes back. */
  async ingestTesterReport(r: { summary?: string; suggestions: { kind: 'bug' | 'ui' | 'idea'; app?: string; title: string; detail?: string; screenshot?: string; key?: string }[] }) {
    const reportId = randomUUID();
    await this.d.adminPool.query('INSERT INTO tester_reports (id, summary) VALUES ($1,$2)', [reportId, r.summary?.slice(0, 4000) ?? null]);
    let added = 0, skipped = 0;
    for (const s of r.suggestions) {
      const key = sha256(s.key ?? `${(s.app ?? '').toLowerCase()}|${s.kind}|${s.title.toLowerCase().replace(/\s+/g, ' ').trim()}`);
      const shot = s.screenshot && /^[A-Za-z0-9._-]{1,120}\.(png|jpe?g|webp)$/.test(s.screenshot) ? s.screenshot : null;
      const ins = await this.d.adminPool.query(`INSERT INTO tester_suggestions (id, report_id, key_hash, kind, app, title, detail, screenshot) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (key_hash) DO NOTHING`,
        [randomUUID(), reportId, key, s.kind, s.app ?? null, s.title.slice(0, 300), s.detail?.slice(0, 8000) ?? null, shot]);
      if (ins.rowCount) added++; else skipped++;
    }
    return { reportId, added, skipped };
  }
  async suggestions(status?: string) {
    const rows = (await this.d.adminPool.query(`SELECT s.id, s.kind, s.app, s.title, s.detail, s.screenshot, s.status, s.note, s.decided_at AS "decidedAt", s.created_at AS "createdAt", r.run_at AS "reportAt"
      FROM tester_suggestions s LEFT JOIN tester_reports r ON r.id = s.report_id ${status ? 'WHERE s.status = $1' : ''} ORDER BY s.created_at DESC LIMIT 500`, status ? [status] : [])).rows;
    const reports = (await this.d.adminPool.query(`SELECT id, run_at AS "runAt", summary FROM tester_reports ORDER BY run_at DESC LIMIT 20`)).rows;
    return { suggestions: rows, reports };
  }
  async decide(a: Admin, id: string, status: 'approved' | 'rejected' | 'added', note?: string) {
    const r = await this.d.adminPool.query(`UPDATE tester_suggestions SET status=$2, note=$3, decided_by=$4, decided_at=now() WHERE id=$1 RETURNING title`, [id, status, note?.slice(0, 1000) ?? null, a.userId]);
    if (!r.rowCount) throw new AppError(404, 'not_found', 'No such suggestion');
    await this.audit(a.userId, `tester.${status}`, a.ip, id);
    return { ok: true };
  }
  /** A tester screenshot (only files of the tester folder, by a plain file name). */
  async screenshot(name: string): Promise<Buffer> {
    if (!/^[A-Za-z0-9._-]{1,120}\.(png|jpe?g|webp)$/.test(name)) throw new AppError(400, 'bad_name', 'Not a screenshot name');
    const dir = path.join(this.d.config.platformDir, 'tester');
    const files = await readdir(dir).catch(() => [] as string[]);
    if (!files.includes(name)) throw new AppError(404, 'not_found', 'No such screenshot');
    return readFile(path.join(dir, name));
  }

  async auditLog(limit = 200) {
    return (await this.d.adminPool.query(`SELECT a.at, u.email, a.action, a.target, a.ip FROM platform_audit a LEFT JOIN users u ON u.id=a.admin_user_id ORDER BY a.at DESC LIMIT $1`, [limit])).rows;
  }
}

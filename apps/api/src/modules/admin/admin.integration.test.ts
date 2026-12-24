// Integration tests (N13): One Admin. Real core routes, vault and database; a fake Google answers OAuth and Drive.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPool, type Pool } from '@crm/db';
import { SecretVault, loadConfig } from '@crm/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { GOOGLE_SCOPE } from '../datastore/google.js';
import { AdminService } from './service.js';
import { totpAt } from './totp.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const ADMIN = `admin-${run}@t.example`;
const REDIRECT = 'https://one.example.com/api/v1/data-stores/google/callback';

// ---------------------------------------------------------------- fake Google (OAuth + Drive)
let pieces = 0;
type DFile = { id: string; name: string; createdTime: string; parents: string[]; trashed: boolean; bytes: number };
const drive: DFile[] = [];
let uploadMode: 'ok' | 'full' = 'ok';
let n = 0;
const fakeGoogle = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input); const method = init?.method ?? 'GET';
  const json = (status: number, data: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
  if (url === 'https://oauth2.googleapis.com/token') {
    const f = new URLSearchParams(String(init?.body));
    if (f.get('grant_type') === 'authorization_code') return json(200, { access_token: `at-${++n}`, expires_in: 3599, scope: GOOGLE_SCOPE, refresh_token: `rt-${f.get('code')}` });
    return json(200, { access_token: `at-${++n}`, expires_in: 3599, scope: GOOGLE_SCOPE });
  }
  if (url.startsWith('https://oauth2.googleapis.com/revoke')) return new Response('', { status: 200 });
  if (url.startsWith('https://www.googleapis.com/drive/v3/files?fields=id,webViewLink') && method === 'POST') {
    const fid = /Logs/.test(String(init?.body)) ? 'folder-logs' : 'folder-1';
    return json(200, { id: fid, webViewLink: `https://drive.google.com/drive/folders/${fid}` });
  }
  if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable') && method === 'POST') {
    if (uploadMode === 'full') return json(403, { error: { errors: [{ reason: 'storageQuotaExceeded' }] } });
    const meta = JSON.parse(String(init?.body)) as { name: string; parents: string[] };
    const id = `f-${++n}`;
    drive.push({ id, name: meta.name, parents: meta.parents, createdTime: new Date(Date.now() + n).toISOString(), trashed: false, bytes: 0 });
    return new Response('', { status: 200, headers: { location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${id}` } });
  }
  if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=') && method === 'PUT') {
    const id = new URL(url).searchParams.get('upload_id')!;
    // resumable pieces (Content-Range): 308 until the last byte arrives, then 200 with the id
    const f = drive.find((x) => x.id === id)!; f.bytes += (init!.body as Uint8Array).byteLength; pieces++;
    const r = /bytes (\d+)-(\d+)\/(\d+)/.exec(String((init!.headers as Record<string, string>)['content-range'] ?? ''));
    if (r && Number(r[2]) + 1 < Number(r[3])) return new Response('', { status: 308 });
    return json(200, { id });
  }
  if (url.startsWith('https://www.googleapis.com/drive/v3/files?') && method === 'GET') {
    return json(200, { files: drive.filter((f) => !f.trashed).map(({ id, name, createdTime }) => ({ id, name, createdTime })) });
  }
  const m = /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([^?]+)$/.exec(url);
  if (m && method === 'PATCH') { const f = drive.find((x) => x.id === decodeURIComponent(m[1]!)); if (f) f.trashed = true; return json(200, { id: m[1] }); }
  return json(404, { error: 'unexpected ' + url });
}) as typeof fetch;

let app: FastifyInstance; let ipApp: FastifyInstance; let admin: Pool; let pool: Pool; let dir: string;
before(async () => {
  if (!enabled) return;
  dir = await mkdtemp(path.join(os.tmpdir(), 'one-admin-'));
  const base = loadConfig();
  admin = createPool(base.DATABASE_ADMIN_URL!, 4);
  pool = createPool(base.DATABASE_URL, 2);
  const config = { ...base, PLATFORM_ADMIN_EMAILS: `${ADMIN}, someone-else@t.example`, PLATFORM_DIR: dir,
    GOOGLE_CLIENT_ID: 'client-123.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'secret-xyz', GOOGLE_REDIRECT_URL: REDIRECT };
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 4), adminPool: admin, otpSender: { async send() {} }, googleFetch: fakeGoogle });
  ipApp = await buildApp({ config: { ...config, PLATFORM_ADMIN_IPS: '203.0.113.9' }, pool: createPool(config.DATABASE_URL, 2), adminPool: admin, otpSender: { async send() {} }, googleFetch: fakeGoogle });
});
after(async () => { if (app) await app.close(); if (ipApp) await ipApp.close(); if (pool) await pool.end(); if (admin) await admin.end(); if (dir) await rm(dir, { recursive: true, force: true }); });

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, tok?: string, payload?: unknown, extra: Record<string, string> = {}, a: FastifyInstance = app) =>
  a.inject({ method, url, payload: payload as object, headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...extra } });
async function signup(email: string, business: string): Promise<Auth> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email, password: PW, fullName: 'X', businessName: business } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
let owner: Auth; let adminSession = ''; let secret = '';

test('ADMIN ACCESS: only listed e-mails; 2-step set-up (QR + backup codes); a session needs the code; wrong codes lock; idle end; IP allowlist; audit', { skip }, async () => {
  owner = await signup(ADMIN, `Admin Co ${run}`);
  const other = await signup(`plain-${run}@t.example`, `Plain Co ${run}`);
  // a normal subscriber: not an admin, every admin route refuses
  assert.deepEqual((await call('GET', '/v1/admin/me', other.accessToken)).json(), { admin: false });
  assert.equal((await call('POST', '/v1/admin/2fa/setup', other.accessToken)).json().error.code, 'not_admin');
  assert.equal((await call('GET', '/v1/admin/businesses', other.accessToken)).statusCode, 403);
  assert.equal((await call('GET', '/v1/admin/businesses')).statusCode, 401);
  // the admin, before 2-step: no admin pages
  assert.equal((await call('GET', '/v1/admin/me', owner.accessToken)).json().twoStep, 'off');
  const noSession = await call('GET', '/v1/admin/businesses', owner.accessToken);
  assert.deepEqual([noSession.statusCode, noSession.json().error.code], [403, 'admin_session_required']);
  assert.equal((await call('POST', '/v1/admin/session', owner.accessToken, { code: '123456' })).json().error.code, 'two_step_required');
  // set-up: secret + QR; a wrong first code does not turn it on; the right one gives 10 backup codes and a session
  const s = await call('POST', '/v1/admin/2fa/setup', owner.accessToken);
  assert.equal(s.statusCode, 200, s.body);
  secret = s.json().secret;
  assert.match(s.json().otpauthUri, /^otpauth:\/\/totp\//);
  assert.match(s.json().qrSvg, /^<svg/);
  assert.equal((await call('POST', '/v1/admin/2fa/enable', owner.accessToken, { code: totpAt(secret, Date.now() - 10 * 60_000) })).json().error.code, 'code_wrong');
  const en = await call('POST', '/v1/admin/2fa/enable', owner.accessToken, { code: totpAt(secret, Date.now()) });
  assert.equal(en.statusCode, 200, en.body);
  const backups = en.json().backupCodes as string[];
  assert.equal(backups.length, 10);
  adminSession = en.json().adminSession;
  assert.equal((await call('POST', '/v1/admin/2fa/setup', owner.accessToken)).json().error.code, 'two_step_on');
  const stored = (await admin.query('SELECT totp_enc, backup_codes FROM platform_admins pa JOIN users u ON u.id=pa.user_id WHERE u.email=$1', [ADMIN])).rows[0];
  assert.ok(!stored.totp_enc.includes(Buffer.from(secret)), 'secret stored in plaintext');
  assert.ok(!stored.backup_codes.includes(backups[0]), 'backup code stored in plaintext');
  // with the session the pages open; a session of another login does not
  assert.equal((await call('GET', '/v1/admin/businesses', owner.accessToken, undefined, { 'x-admin-session': adminSession })).statusCode, 200);
  assert.equal((await call('GET', '/v1/admin/businesses', other.accessToken, undefined, { 'x-admin-session': adminSession })).statusCode, 403);
  // a fresh session: the app's code; a backup code works once
  const s2 = await call('POST', '/v1/admin/session', owner.accessToken, { code: totpAt(secret, Date.now()) });
  assert.equal(s2.statusCode, 200, s2.body);
  assert.equal((await call('POST', '/v1/admin/session', owner.accessToken, { backupCode: backups[0] })).statusCode, 200);
  assert.equal((await call('POST', '/v1/admin/session', owner.accessToken, { backupCode: backups[0] })).json().error.code, 'code_wrong');
  // 5 wrong codes: locked for 15 minutes (even the right code waits)
  for (let i = 0; i < 3; i++) assert.equal((await call('POST', '/v1/admin/session', owner.accessToken, { code: '000000' })).json().error.code, 'code_wrong');
  const lock = await call('POST', '/v1/admin/session', owner.accessToken, { code: '000001' });
  assert.deepEqual([lock.statusCode, lock.json().error.code], [429, 'admin_locked']);
  assert.equal((await call('POST', '/v1/admin/session', owner.accessToken, { code: totpAt(secret, Date.now()) })).json().error.code, 'admin_locked');
  await admin.query(`UPDATE platform_admins SET locked_until=NULL, failed_attempts=0 WHERE user_id=(SELECT id FROM users WHERE email=$1)`, [ADMIN]);
  // 30 minutes without use: the session ends
  const idle = (await call('POST', '/v1/admin/session', owner.accessToken, { code: totpAt(secret, Date.now()) })).json().adminSession;
  await admin.query(`UPDATE platform_admin_sessions SET last_seen_at = now() - interval '31 minutes' WHERE user_id=(SELECT id FROM users WHERE email=$1) AND revoked_at IS NULL AND created_at > now() - interval '1 minute' AND last_seen_at = created_at`, [ADMIN]);
  const exp = await call('GET', '/v1/admin/health', owner.accessToken, undefined, { 'x-admin-session': idle });
  assert.deepEqual([exp.statusCode, exp.json().error.code], [403, 'admin_session_expired']);
  // logout closes it
  const lo = (await call('POST', '/v1/admin/session', owner.accessToken, { code: totpAt(secret, Date.now()) })).json().adminSession;
  assert.equal((await call('POST', '/v1/admin/logout', owner.accessToken, undefined, { 'x-admin-session': lo })).statusCode, 204);
  assert.equal((await call('GET', '/v1/admin/health', owner.accessToken, undefined, { 'x-admin-session': lo })).statusCode, 403);
  // IP allowlist (the visitor's address from Caddy's X-Forwarded-For)
  const ipNo = await call('GET', '/v1/admin/businesses', owner.accessToken, undefined, { 'x-admin-session': adminSession, 'x-forwarded-for': '198.51.100.7' }, ipApp);
  assert.deepEqual([ipNo.statusCode, ipNo.json().error.code], [403, 'admin_ip_not_allowed']);
  assert.equal((await call('GET', '/v1/admin/businesses', owner.accessToken, undefined, { 'x-admin-session': adminSession, 'x-forwarded-for': '203.0.113.9' }, ipApp)).statusCode, 200);
  // audit: what happened is written, without secrets
  const acts = (await admin.query(`SELECT action, detail::text AS d FROM platform_audit WHERE admin_user_id=(SELECT id FROM users WHERE email=$1)`, [ADMIN])).rows;
  for (const a of ['admin.2fa_setup_started', 'admin.2fa_enabled', 'admin.session_opened', 'admin.backup_code_used', 'admin.code_wrong', 'admin.locked', 'admin.session_closed']) assert.ok(acts.some((x) => x.action === a), a);
  assert.ok(!JSON.stringify(acts).includes(secret));
});

test('BUSINESSES: metadata and numbers only, never a customer\'s name or phone', { skip }, async () => {
  const sub = await signup(`biz-${run}@t.example`, `Sharma Paints ${run}`);
  await call('POST', '/v1/marketplace/apps/customers/subscribe', sub.accessToken, { withDependencies: true });
  const c = await call('POST', '/v1/customers', sub.accessToken, { businessName: `Secret Buyer ${run}`, whatsappNumber: '+919876501234' });
  assert.ok(c.statusCode < 300, c.body);
  const h = { 'x-admin-session': adminSession };
  const list = await call('GET', '/v1/admin/businesses', owner.accessToken, undefined, h);
  const row = list.json().data.find((b: { name: string }) => b.name === `Sharma Paints ${run}`);
  assert.ok(row, 'business listed');
  assert.equal(row.ownerEmail, `biz-${run}@t.example`);
  assert.ok(row.apps.some((a: { slug: string }) => a.slug === 'customers'));
  assert.equal(typeof row.members, 'number');
  const det = await call('GET', `/v1/admin/businesses/${sub.tenantId}`, owner.accessToken, undefined, h);
  assert.equal(det.statusCode, 200, det.body);
  assert.equal(det.json().counts.customers, 1);
  const all = list.body + det.body;
  assert.ok(!all.includes(`Secret Buyer ${run}`) && !all.includes('9876501234'), 'business data leaked into One Admin');
  assert.ok((await admin.query(`SELECT 1 FROM platform_audit WHERE action='admin.business_viewed' AND target=$1`, [sub.tenantId])).rowCount);
  // health: from the host's file (missing → "stale"), the digest copied next to it
  assert.equal((await call('GET', '/v1/admin/health', owner.accessToken, undefined, h)).json().stale, true);
  await writeFile(path.join(dir, 'health.json'), JSON.stringify({ disk: { usedPct: 51 }, containers: [{ name: 'crm-api', state: 'running', restarts: 0 }] }));
  await writeFile(path.join(dir, 'errors-latest.md'), '# Error digest\nAaj logs saaf hain');
  const hl = (await call('GET', '/v1/admin/health', owner.accessToken, undefined, h)).json();
  assert.deepEqual([hl.stale, hl.health.disk.usedPct, /saaf/.test(hl.digest)], [false, 51, true]);
});

test('DRIVE BACKUPS: connect (admin only), upload the newest encrypted daily set once, keep 14 of each kind, errors on the page', { skip }, async () => {
  const h = { 'x-admin-session': adminSession };
  assert.equal((await call('GET', '/v1/admin/backups', owner.accessToken, undefined, h)).json().connection, null);
  const st = await call('POST', '/v1/admin/backups/drive', owner.accessToken, undefined, h);
  assert.equal(st.statusCode, 200, st.body);
  const state = new URL(st.json().url).searchParams.get('state')!;
  const back = await call('GET', `/v1/data-stores/google/callback?state=${state}&code=c1`);
  assert.equal(back.headers.location, 'https://one.example.com/admin/backups?drive=connected');
  const row = (await admin.query(`SELECT secret_enc, folder_id, status FROM platform_drive WHERE id='backups'`)).rows[0];
  assert.deepEqual([row.folder_id, row.status], ['folder-1', 'connected']);
  assert.ok(!row.secret_enc.includes(Buffer.from('rt-c1')), 'refresh token in plaintext');
  // the state is single use
  assert.match(String((await call('GET', `/v1/data-stores/google/callback?state=${state}&code=c2`)).headers.location), /drive=error/);
  // 15 older daily sets already on Drive; the host prepared a new one
  for (let d = 1; d <= 15; d++) for (const k of ['backup', 'secrets']) drive.push({ id: `old-${k}-${d}`, name: `one-${k}-202611${String(d).padStart(2, '0')}.tar.gpg`, parents: ['folder-1'], createdTime: new Date(2026, 10, d).toISOString(), trashed: false, bytes: 5 });
  await mkdir(path.join(dir, 'offsite'), { recursive: true });
  const BIG = 20 * 1024 * 1024 + 5;   // a big backup goes up in 8 MB pieces, never read whole into memory (2026-12-24 worker OOM)
  await writeFile(path.join(dir, 'offsite', 'one-backup-20261220.tar.gpg'), Buffer.alloc(BIG, 7));
  await writeFile(path.join(dir, 'offsite', 'one-secrets-20261220.tar.gpg'), Buffer.alloc(99, 3));
  const r1 = await call('POST', '/v1/admin/backups/run', owner.accessToken, undefined, h);
  assert.equal(r1.json().uploaded, '20261220', r1.body);
  const up = drive.filter((f) => f.name.endsWith('20261220.tar.gpg'));
  assert.deepEqual(up.map((f) => [f.name, f.bytes, f.parents[0]]).sort(), [['one-backup-20261220.tar.gpg', BIG, 'folder-1'], ['one-secrets-20261220.tar.gpg', 99, 'folder-1']]);
  assert.ok(pieces >= 4, 'the big file went up in pieces');
  for (const k of ['backup', 'secrets']) {
    const live = drive.filter((f) => !f.trashed && f.name.startsWith(`one-${k}-`));
    assert.equal(live.length, 14, k);
    assert.ok(drive.find((f) => f.id === `old-${k}-1`)!.trashed && drive.find((f) => f.id === `old-${k}-2`)!.trashed);
  }
  // the same set is not sent twice; the button also asks the host for a fresh set (request file)
  assert.equal((await call('POST', '/v1/admin/backups/run', owner.accessToken, undefined, h)).json().uploaded, null);
  const status = (await call('GET', '/v1/admin/backups', owner.accessToken, undefined, h)).json();
  assert.equal(status.lastUpload.set, '20261220');
  assert.ok(status.requestedAt);
  assert.equal(status.connection.status, 'connected');
  // Drive full: the run fails, the page says why
  uploadMode = 'full';
  await writeFile(path.join(dir, 'offsite', 'one-backup-20261227.tar.gpg'), Buffer.alloc(10, 1));
  await writeFile(path.join(dir, 'offsite', 'one-secrets-20261227.tar.gpg'), Buffer.alloc(10, 1));
  assert.equal((await call('POST', '/v1/admin/backups/run', owner.accessToken, undefined, h)).json().error, 'drive_full');
  const s2 = (await call('GET', '/v1/admin/backups', owner.accessToken, undefined, h)).json();
  assert.deepEqual([s2.connection.status, /full/i.test(s2.connection.error), s2.runs[0].ok], ['error', true, false]);
  uploadMode = 'ok';
  assert.equal((await call('POST', '/v1/admin/backups/run', owner.accessToken, undefined, h)).json().uploaded, '20261227');
  assert.equal((await call('GET', '/v1/admin/backups', owner.accessToken, undefined, h)).json().connection.status, 'connected');
  // the one-time archive: the button asks the host (archive-request); the archive goes to the backups folder once and is
  // never counted in (or trashed by) the 14 daily sets
  assert.equal((await call('POST', '/v1/admin/backups/archive', owner.accessToken, undefined, h)).statusCode, 200);
  assert.ok((await readFile(path.join(dir, 'offsite', 'archive-request'), 'utf8')).length > 10);
  assert.ok((await call('GET', '/v1/admin/backups', owner.accessToken, undefined, h)).json().archive.requestedAt);
  await writeFile(path.join(dir, 'offsite', 'one-backup-archive-20261227.tar.gpg'), Buffer.alloc(4321, 2));
  // daily logs (cleaned + encrypted on the host): their own folder "One Logs (encrypted)", 90 days kept
  for (let d = 1; d <= 90; d++) {
    const day = new Date(Date.UTC(2026, 6, 1) + d * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '');
    drive.push({ id: `oldlog-${d}`, name: `one-logs-${day}.tar.gz.gpg`, parents: ['folder-logs'], createdTime: new Date(2026, 6, d).toISOString(), trashed: false, bytes: 3 });
  }
  await mkdir(path.join(dir, 'offsite', 'logs'), { recursive: true });
  for (const day of ['20261226', '20261227']) await writeFile(path.join(dir, 'offsite', 'logs', `one-logs-${day}.tar.gz.gpg`), Buffer.alloc(77, 5));
  const r3 = (await call('POST', '/v1/admin/backups/run', owner.accessToken, undefined, h)).json();
  assert.equal(r3.archive, 'one-backup-archive-20261227.tar.gpg', JSON.stringify(r3));
  assert.deepEqual(r3.logs, ['one-logs-20261226.tar.gz.gpg', 'one-logs-20261227.tar.gz.gpg']);
  const arch = drive.find((f) => f.name === 'one-backup-archive-20261227.tar.gpg')!;
  assert.deepEqual([arch.parents[0], arch.bytes, arch.trashed], ['folder-1', 4321, false]);
  const sentLogs = drive.filter((f) => f.name.startsWith('one-logs-202612'));
  assert.deepEqual(sentLogs.map((f) => f.parents[0]), ['folder-logs', 'folder-logs']);
  assert.equal(drive.filter((f) => !f.trashed && f.name.startsWith('one-logs-')).length, 90);
  assert.ok(drive.find((f) => f.id === 'oldlog-1')!.trashed && drive.find((f) => f.id === 'oldlog-2')!.trashed && !drive.find((f) => f.id === 'oldlog-3')!.trashed);
  assert.equal(drive.filter((f) => !f.trashed && /^one-backup-2/.test(f.name)).length, 14, 'the archive changed the daily count');
  assert.equal((await admin.query(`SELECT logs_folder_id FROM platform_drive WHERE id='backups'`)).rows[0].logs_folder_id, 'folder-logs');
  // nothing is sent twice
  const r4 = (await call('POST', '/v1/admin/backups/run', owner.accessToken, undefined, h)).json();
  assert.deepEqual([r4.archive, r4.logs], [null, []]);
  const s3 = (await call('GET', '/v1/admin/backups', owner.accessToken, undefined, h)).json();
  assert.equal(s3.schedule, 'daily');
  assert.equal(s3.keep, 14);
  assert.equal(s3.archive.lastUpload.set, 'one-backup-archive-20261227.tar.gpg');
  assert.deepEqual([s3.logs.lastUpload.set, s3.logs.keep, s3.logs.daysKept >= 2, s3.connection.logsFolderUrl], ['one-logs-20261227.tar.gz.gpg', 90, true, 'https://drive.google.com/drive/folders/folder-logs']);
  assert.deepEqual([...new Set(s3.runs.map((x: { kind: string }) => x.kind))].sort(), ['archive', 'backup', 'logs']);
  // a logs upload that fails shows on the page and does not stop the next day
  uploadMode = 'full';
  await writeFile(path.join(dir, 'offsite', 'logs', 'one-logs-20261228.tar.gz.gpg'), Buffer.alloc(10, 5));
  assert.equal((await call('POST', '/v1/admin/backups/run', owner.accessToken, undefined, h)).json().error, 'drive_full');
  assert.equal((await call('GET', '/v1/admin/backups', owner.accessToken, undefined, h)).json().logs.lastFailure.error, 'drive_full');
  uploadMode = 'ok';
  assert.deepEqual((await call('POST', '/v1/admin/backups/run', owner.accessToken, undefined, h)).json().logs, ['one-logs-20261228.tar.gz.gpg']);
  // a non-admin cannot ask for the archive
  const na = await signup(`notadmin-arch-${run}@t.example`, `NAA ${run}`);
  assert.equal((await call('POST', '/v1/admin/backups/archive', na.accessToken, undefined, h)).statusCode, 403);
  // a connect started by someone who is not (or no longer) an admin is refused at the callback
  const other = await signup(`notadmin-drive-${run}@t.example`, `NA ${run}`);
  const ownerUser = (await admin.query('SELECT id FROM users WHERE email=$1', [`notadmin-drive-${run}@t.example`])).rows[0].id;
  const st2 = await admin.query(`INSERT INTO oauth_states (id, tenant_id, user_id, provider, app_slug, expires_at, purpose) VALUES (gen_random_uuid(), $1, $2, 'google', NULL, now() + interval '5 minutes', 'admin_backup') RETURNING id`, [other.tenantId, ownerUser]);
  assert.match(String((await call('GET', `/v1/data-stores/google/callback?state=${st2.rows[0].id}&code=c3`)).headers.location), /admin\/backups\?drive=error&reason=not_admin/);
  // disconnect
  assert.equal((await call('DELETE', '/v1/admin/backups/drive', owner.accessToken, undefined, h)).statusCode, 204);
  assert.equal((await call('GET', '/v1/admin/backups', owner.accessToken, undefined, h)).json().connection, null);
});

test('TESTER: new suggestions only, approve / reject / added; a rejected one never comes back; screenshots by name only', { skip }, async () => {
  const svc = new AdminService({ adminPool: admin, vault: new SecretVault(loadConfig().MASTER_KEY), config: { emails: [], ips: [], platformDir: dir } });
  const r1 = await svc.ingestTesterReport({ summary: 'week 1', suggestions: [
    { kind: 'ui', app: 'leads', title: `Button breaks on phone ${run}`, detail: 'Two lines', screenshot: 'leads-1.png' },
    { kind: 'idea', app: 'marketing', title: `Show campaign cost ${run}` }] });
  assert.deepEqual([r1.added, r1.skipped], [2, 0]);
  const h = { 'x-admin-session': adminSession };
  const list = (await call('GET', '/v1/admin/tester?status=pending', owner.accessToken, undefined, h)).json();
  const ui = list.suggestions.find((s: { title: string }) => s.title === `Button breaks on phone ${run}`);
  const idea = list.suggestions.find((s: { title: string }) => s.title === `Show campaign cost ${run}`);
  assert.ok(ui && idea);
  assert.equal((await call('POST', `/v1/admin/tester/${ui.id}/decide`, owner.accessToken, { status: 'rejected', note: 'not now' }, h)).statusCode, 200);
  assert.equal((await call('POST', `/v1/admin/tester/${idea.id}/decide`, owner.accessToken, { status: 'approved' }, h)).statusCode, 200);
  const r2 = await svc.ingestTesterReport({ suggestions: [{ kind: 'ui', app: 'leads', title: `button  breaks on PHONE ${run}` }, { kind: 'bug', app: 'email', title: `Send later loses file ${run}` }] });
  assert.deepEqual([r2.added, r2.skipped], [1, 1]);
  const approved = (await call('GET', '/v1/admin/tester?status=approved', owner.accessToken, undefined, h)).json().suggestions;
  assert.deepEqual(approved.map((s: { title: string }) => s.title), [`Show campaign cost ${run}`]);
  assert.equal((await call('POST', `/v1/admin/tester/${idea.id}/decide`, owner.accessToken, { status: 'added' }, h)).statusCode, 200);
  // screenshots: only plain names from the tester folder
  await mkdir(path.join(dir, 'tester'), { recursive: true });
  await writeFile(path.join(dir, 'tester', 'leads-1.png'), Buffer.from([137, 80, 78, 71]));
  const shot = await call('GET', '/v1/admin/tester/screenshots/leads-1.png', owner.accessToken, undefined, h);
  assert.deepEqual([shot.statusCode, shot.headers['content-type']], [200, 'image/png']);
  assert.equal((await call('GET', '/v1/admin/tester/screenshots/..%2Fhealth.json', owner.accessToken, undefined, h)).statusCode, 400);
  assert.equal((await call('GET', '/v1/admin/tester/screenshots/leads-1.png', owner.accessToken)).statusCode, 403);
});

test('MIGRATION 028: platform tables exist and the per-request login (crm_app) cannot read them', { skip }, async () => {
  for (const t of ['platform_admins', 'platform_admin_sessions', 'platform_audit', 'platform_drive', 'platform_backup_runs', 'tester_reports', 'tester_suggestions'])
    assert.ok((await admin.query(`SELECT to_regclass($1) AS r`, [t])).rows[0].r, t);
  await assert.rejects(pool.query('SELECT * FROM platform_admins LIMIT 1'), /permission denied/);
  await assert.rejects(pool.query('SELECT * FROM platform_drive LIMIT 1'), /permission denied/);
  const c = (await admin.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname='oauth_states_purpose_check'`)).rows[0].d;
  assert.match(c, /admin_backup/);
});

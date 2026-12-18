// Integration tests (N11): feedback + suggestions from subscribers to the One team. Real core routes and database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { totpAt } from '../admin/totp.js';
import { composeMail } from '../identity/mailer.js';
import { similarity, mostLike } from './similar.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const ADMIN = `fbadmin-${run}@t.example`;
const PNG = 'data:image/png;base64,' + Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]).toString('base64');

const mails: { email: string; purpose: string; title?: string; status?: string }[] = [];
let app: FastifyInstance; let admin: Pool; let pool: Pool; let dir: string;
before(async () => {
  if (!enabled) return;
  dir = await mkdtemp(path.join(os.tmpdir(), 'one-feedback-'));
  const base = loadConfig();
  admin = createPool(base.DATABASE_ADMIN_URL!, 4);
  pool = createPool(base.DATABASE_URL, 2);
  app = await buildApp({ config: { ...base, PLATFORM_ADMIN_EMAILS: ADMIN, PLATFORM_DIR: dir, PUBLIC_APP_URL: 'https://one.example.com' }, pool: createPool(base.DATABASE_URL, 4), adminPool: admin,
    otpSender: { async send(to, _code, purpose, meta) { if (purpose === 'feedback_update') mails.push({ email: to.email!, purpose, title: meta?.title, status: meta?.status }); } } });
});
after(async () => { if (app) await app.close(); if (pool) await pool.end(); if (admin) await admin.end(); if (dir) await rm(dir, { recursive: true, force: true }); });

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, tok?: string, payload?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, payload: payload as object, headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...extra } });
async function signup(email: string, business: string): Promise<Auth> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email, password: PW, fullName: 'X', businessName: business } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
/** a team member (salesperson) in a business, with an e-mail login */
async function staff(owner: Auth, name: string): Promise<{ accessToken: string; userId: string }> {
  const roles = (await call('GET', '/v1/roles', owner.accessToken)).json();
  const sp = (roles.data ?? roles.roles ?? roles).find((r: { name: string }) => r.name === 'salesperson');
  const add = await call('POST', '/v1/team', owner.accessToken, { name, roleId: sp.id, method: 'ecode', pin: '4826' });
  assert.equal(add.statusCode, 201, add.body);
  const l = await call('POST', '/v1/auth/login', undefined, { identifier: add.json().member.employeeCode, pin: '4826' });
  assert.equal(l.statusCode, 200, l.body);
  return { accessToken: l.json().accessToken, userId: add.json().member.id };
}
let A: Auth; let B: Auth; let adm: Auth; let session = '';
const as = { get h() { return { 'x-admin-session': session }; } };

test('SUBMIT: types, the page without its query, app slug, browser, screenshot checks, text kept as plain text, rate limit', { skip }, async () => {
  A = await signup(`fb-a-${run}@t.example`, `FB Alpha ${run}`);
  B = await signup(`fb-b-${run}@t.example`, `FB Beta ${run}`);
  const r = await call('POST', '/v1/feedback', A.accessToken, { type: 'bug', title: '<script>alert(1)</script> Order\u0007 page breaks', detail: 'Steps: open orders', page: '/app/orders?token=secret#x', app: 'inventory', screenshot: PNG }, { 'user-agent': 'TestBrowser/1' });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json();
  assert.deepEqual([t.type, t.title, t.page, t.app, t.hasScreenshot, t.status], ['bug', '<script>alert(1)</script> Order page breaks', '/app/orders', 'inventory', true, 'new']);
  assert.equal((await admin.query('SELECT browser FROM feedback_tickets WHERE id=$1', [t.id])).rows[0].browser, 'TestBrowser/1');
  assert.equal((await readdir(path.join(dir, 'feedback'))).length, 1);
  const shot = await call('GET', `/v1/feedback/${t.id}/screenshot`, A.accessToken);
  assert.deepEqual([shot.statusCode, shot.headers['content-type']], [200, 'image/png']);
  // a mail about it escapes the title
  assert.ok(!composeMail('https://x', 'feedback_update', { title: t.title }).html.includes('<script>'));
  // wrong pictures, short title, bad type
  assert.equal((await call('POST', '/v1/feedback', A.accessToken, { type: 'idea', title: 'Pic', screenshot: 'data:image/png;base64,' + Buffer.from('hello').toString('base64') })).json().error.code, 'screenshot_type');
  assert.equal((await call('POST', '/v1/feedback', A.accessToken, { type: 'idea', title: 'Pic', screenshot: 'data:text/html;base64,PGI+' })).json().error.code, 'screenshot_type');
  const big = 'data:image/png;base64,' + Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(1_600_000)]).toString('base64');
  assert.equal((await call('POST', '/v1/feedback', A.accessToken, { type: 'idea', title: 'Big picture', screenshot: big })).json().error.code, 'screenshot_big');
  assert.equal((await call('POST', '/v1/feedback', A.accessToken, { type: 'idea', title: 'x' })).json().error.code, 'title_short');
  assert.equal((await call('POST', '/v1/feedback', A.accessToken, { type: 'praise', title: 'Nice app' })).statusCode, 400);
  assert.equal((await call('POST', '/v1/feedback', undefined, { type: 'idea', title: 'Anonymous' })).statusCode, 401);
  // 10 an hour per person
  const C = await signup(`fb-c-${run}@t.example`, `FB Gamma ${run}`);
  for (let i = 0; i < 10; i++) assert.equal((await call('POST', '/v1/feedback', C.accessToken, { type: 'question', title: `Question number ${i}` })).statusCode, 201);
  assert.deepEqual([(await call('POST', '/v1/feedback', C.accessToken, { type: 'question', title: 'One more question' })).statusCode], [429]);
});

test('SCOPE: a person sees their own tickets, the owner all of the business, another business none (404)', { skip }, async () => {
  const s = await staff(A, `FB Staff ${run}`);
  const mine = (await call('POST', '/v1/feedback', s.accessToken, { type: 'question', title: 'How do I add a lead source' })).json();
  assert.equal((await call('GET', '/v1/feedback', s.accessToken)).json().data.length, 1);
  assert.ok((await call('GET', '/v1/feedback', A.accessToken)).json().data.length >= 2);   // owner: the business's
  assert.equal((await call('GET', `/v1/feedback/${mine.id}`, A.accessToken)).statusCode, 200);
  assert.equal((await call('GET', `/v1/feedback/${mine.id}`, B.accessToken)).statusCode, 404);
  assert.equal((await call('POST', `/v1/feedback/${mine.id}/reply`, B.accessToken, { body: 'hi' })).statusCode, 404);
  assert.equal((await call('GET', `/v1/feedback/${mine.id}/screenshot`, B.accessToken)).statusCode, 404);
  const ownerTicket = (await call('GET', '/v1/feedback', A.accessToken)).json().data.find((t: { type: string }) => t.type === 'bug');
  assert.equal((await call('GET', `/v1/feedback/${ownerTicket.id}`, s.accessToken)).statusCode, 404);   // staff: not the owner's
  // the per-request database login cannot read the platform tables at all
  await assert.rejects(pool.query('SELECT * FROM feedback_tickets LIMIT 1'), /permission denied/);
});

test('ADMIN INBOX: non-admin 403, admin needs 2-step; reply reaches only the sender (bell + mail); internal note hidden; status', { skip }, async () => {
  adm = await signup(ADMIN, `FB Team ${run}`);
  assert.equal((await call('GET', '/v1/admin/feedback', A.accessToken)).statusCode, 403);
  assert.equal((await call('GET', '/v1/admin/feedback', adm.accessToken)).json().error.code, 'admin_session_required');
  const secret = (await call('POST', '/v1/admin/2fa/setup', adm.accessToken)).json().secret;
  session = (await call('POST', '/v1/admin/2fa/enable', adm.accessToken, { code: totpAt(secret, Date.now()) })).json().adminSession;
  const inbox = await call('GET', '/v1/admin/feedback?type=bug', adm.accessToken, undefined, as.h);
  assert.equal(inbox.statusCode, 200, inbox.body);
  const bug = inbox.json().data.find((t: { title: string }) => t.title.includes('Order page breaks'));
  assert.ok(bug && bug.business.startsWith('FB Alpha'));
  const det = (await call('GET', `/v1/admin/feedback/${bug.id}`, adm.accessToken, undefined, as.h)).json();
  assert.ok(det.errors, 'a bug shows the error summary block');
  assert.equal((await call('GET', `/v1/admin/feedback/${bug.id}/screenshot`, adm.accessToken, undefined, as.h)).statusCode, 200);
  await call('POST', `/v1/admin/feedback/${bug.id}/reply`, adm.accessToken, { body: 'Internal: looks like the date filter', internal: true }, as.h);
  const rep = await call('POST', `/v1/admin/feedback/${bug.id}/reply`, adm.accessToken, { body: 'Thanks, we are fixing it.' }, as.h);
  assert.equal(rep.json().status, 'seen');
  const seenBySender = (await call('GET', `/v1/feedback/${bug.id}`, A.accessToken)).json();
  assert.deepEqual(seenBySender.messages.map((m: { body: string }) => m.body), ['Thanks, we are fixing it.']);
  const bell = (await call('GET', '/v1/notifications', A.accessToken)).json().data;
  assert.ok(bell.some((n: { kind: string }) => n.kind === 'feedback.reply'));
  const staffBell = (await call('GET', '/v1/notifications', B.accessToken)).json().data;
  assert.ok(!staffBell.some((n: { kind: string }) => n.kind === 'feedback.reply'));
  assert.ok(mails.some((m) => m.email === `fb-a-${run}@t.example` && m.status === 'reply'));
  // the sender answers back
  assert.equal((await call('POST', `/v1/feedback/${bug.id}/reply`, A.accessToken, { body: 'It happens on Chrome too' })).json().messages.length, 2);
  assert.equal((await call('PATCH', `/v1/admin/feedback/${bug.id}`, adm.accessToken, { status: 'in_progress', priority: 'high' }, as.h)).json().status, 'in_progress');
  const audit = (await call('GET', '/v1/admin/audit', adm.accessToken, undefined, as.h)).json().data;
  assert.ok(audit.some((a: { action: string }) => a.action === 'feedback.update'));
});

test('BOARD, VOTES, ALIKE, MERGE, MOST ASKED, DONE: the same ask grows; askers hear when it is done; the board shows no one', { skip }, async () => {
  const s = (t: Auth, title: string, detail?: string) => call('POST', '/v1/feedback', t.accessToken, { type: 'idea', title, detail }).then((r) => r.json());
  const root = await s(A, 'Tally export of invoices', 'We need to send invoices to Tally for our CA');
  const dup = await s(B, 'Export invoices to Tally please');
  const other = await s(B, 'Dark mode for the app');
  assert.ok(similarity('Tally export of invoices', 'Export invoices to Tally please') > 0.45);
  assert.ok(similarity('Tally export of invoices', 'Dark mode for the app') < 0.2);
  assert.equal(mostLike('invoice tally', [{ id: '1', text: 'Tally export of invoices' }, { id: '2', text: 'Dark mode' }])[0]!.id, '1');
  // alike groups for the team
  const groups = (await call('GET', '/v1/admin/feedback/groups', adm.accessToken, undefined, as.h)).json().data;
  assert.ok(groups.some((g: { id: string }[]) => g.some((x) => x.id === root.id) && g.some((x) => x.id === dup.id) && !g.some((x) => x.id === other.id)));
  // the team puts it on the board; a third business finds it while typing and votes
  await call('PATCH', `/v1/admin/feedback/${root.id}`, adm.accessToken, { onBoard: true, boardTitle: 'Send invoices to Tally' }, as.h);
  const D = await signup(`fb-d-${run}@t.example`, `FB Delta ${run}`);
  const alike = (await call('GET', `/v1/feedback/similar?q=${encodeURIComponent('tally invoices export')}`, D.accessToken)).json().data;
  assert.equal(alike[0].id, root.id);
  assert.equal(alike[0].title, 'Send invoices to Tally');
  assert.equal((await call('POST', `/v1/feedback/${root.id}/vote`, D.accessToken)).json().votes, 1);
  assert.equal((await call('POST', `/v1/feedback/${dup.id}/vote`, D.accessToken)).statusCode, 404);       // not on the board
  const board = (await call('GET', '/v1/feedback/board', D.accessToken)).json().data;
  const item = board.find((x: { id: string }) => x.id === root.id);
  assert.deepEqual(Object.keys(item).sort(), ['id', 'status', 'title', 'voted', 'votes']);              // no asker, no business
  // B votes on its own duplicate after the board? merge it: B joins the root, votes move
  await admin.query('INSERT INTO feedback_votes (ticket_id, tenant_id, user_id) SELECT $1, tenant_id, user_id FROM feedback_tickets WHERE id=$2', [dup.id, other.id]);
  const merged = await call('POST', `/v1/admin/feedback/${dup.id}/merge`, adm.accessToken, { into: root.id }, as.h);
  assert.equal(merged.statusCode, 200, merged.body);
  assert.deepEqual([merged.json().merged.length, merged.json().businesses], [1, 3]);
  assert.equal((await call('POST', `/v1/admin/feedback/${root.id}/merge`, adm.accessToken, { into: dup.id }, as.h)).json().error.code, 'merged');
  assert.equal((await call('GET', `/v1/feedback/${dup.id}`, B.accessToken)).json().joined.title, 'Send invoices to Tally');
  // most asked: by businesses
  const top = (await call('GET', '/v1/admin/feedback/most-requested', adm.accessToken, undefined, as.h)).json().data;
  const t = top.find((x: { id: string }) => x.id === root.id);
  assert.deepEqual([t.businesses, t.people], [3, 3]);
  assert.ok(top.indexOf(t) <= top.findIndex((x: { id: string }) => x.id === other.id) || !top.some((x: { id: string }) => x.id === other.id));
  // "put it on the task list"
  await call('PATCH', `/v1/admin/feedback/${root.id}`, adm.accessToken, { taskStatus: 'approved' }, as.h);
  assert.ok((await call('GET', '/v1/admin/feedback?task=approved', adm.accessToken, undefined, as.h)).json().data.some((x: { id: string }) => x.id === root.id));
  // done: everyone who asked hears (sender A, merged sender B, voter D)
  mails.length = 0;
  await call('PATCH', `/v1/admin/feedback/${root.id}`, adm.accessToken, { status: 'done' }, as.h);
  for (const who of [A, B, D]) assert.ok((await call('GET', '/v1/notifications', who.accessToken)).json().data.some((n: { kind: string }) => n.kind === 'feedback.done'), who.tenantId);
  assert.deepEqual(new Set(mails.filter((m) => m.status === 'done').map((m) => m.email)), new Set([`fb-a-${run}@t.example`, `fb-b-${run}@t.example`, `fb-d-${run}@t.example`]));
  assert.equal((await call('PATCH', `/v1/admin/feedback/${dup.id}`, adm.accessToken, { status: 'done' }, as.h)).json().error.code, 'merged');
});

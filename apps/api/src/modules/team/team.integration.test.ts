// Integration tests: Team & roles (N1). One email / code = one user = one business; inactive = no sign-in + sessions revoked;
// employee code + PIN with lockout; roles and custom roles; nobody changes the owner; an app's own permission end to end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createPool, type Pool } from '@crm/db';
import type { FastifyInstance } from 'fastify';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';

const skip = inventoryTestsEnabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const CLIENT_ID = '1234567890-team.apps.googleusercontent.com';
const mail = (n: string) => `${n}-${run}@team.example`;

// fake Google tokeninfo: credential -> claims
const gTokens = new Map<string, Record<string, unknown>>();
const gToken = (o: Record<string, unknown>) => { const t = `eyJ.${randomUUID()}.sig`; gTokens.set(t, { aud: CLIENT_ID, iss: 'https://accounts.google.com', sub: String(Math.floor(Math.random() * 1e15)), email_verified: 'true', exp: String(Math.floor(Date.now() / 1000) + 3600), ...o }); return t; };
const googleFetch = (async (input: string | URL | Request) => {
  const claims = gTokens.get(new URL(String(input)).searchParams.get('id_token') ?? '');
  return claims ? new Response(JSON.stringify(claims), { status: 200, headers: { 'content-type': 'application/json' } }) : new Response('{}', { status: 400 });
}) as typeof fetch;
const mails: { email: string; link: string; purpose: string }[] = [];

let h: CoreWithInventory; let app: FastifyInstance; let admin: Pool;
before(async () => {
  if (!inventoryTestsEnabled) return;
  h = await coreWithInventory({ googleFetch, otpSender: { async send(to, code, purpose) { mails.push({ email: to.email ?? '', link: code, purpose }); } },
    config: { GOOGLE_CLIENT_ID: CLIENT_ID, PUBLIC_APP_URL: 'https://one.example.com' } });
  app = h.core; admin = h.admin;
});
after(async () => { if (h) await h.close(); });

type Tok = { accessToken: string; refreshToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, tok?: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: tok ? { authorization: `Bearer ${tok}` } : {} });
async function owner(n: string): Promise<Tok> {
  const r = await call('POST', '/v1/auth/signup', undefined, { email: mail(n), password: PW, fullName: `${n} Owner`, businessName: `Sharma ${n} Traders` });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
const roleId = async (tok: string, name: string) => ((await call('GET', '/v1/team', tok)).json().roles as { id: string; name: string }[]).find((r) => r.name === name)!.id;
const tokenOf = (url: string) => url.split('/join/')[1]!;
const login = (identifier: string, secret: { password?: string; pin?: string }) => call('POST', '/v1/auth/login', undefined, { identifier, ...secret });
/** an email member who accepted the invite with a password */
async function emailMember(o: Tok, n: string, role: string) {
  const r = await call('POST', '/v1/team', o.accessToken, { name: n, roleId: await roleId(o.accessToken, role), method: 'email', email: mail(n) });
  assert.equal(r.statusCode, 201, r.body);
  const acc = await call('POST', `/v1/team/join/${tokenOf(r.json().link.url)}`, undefined, { password: PW });
  assert.equal(acc.statusCode, 200, acc.body);
  return { id: r.json().member.id as string, tok: acc.json() as Tok };
}

test('MIGRATION: refuses (changes nothing) when a person belongs to two businesses; the database keeps one business per person', { skip }, async () => {
  const sql = readFileSync(fileURLToPath(new URL('../../../../../db/migrations/025_team_roles.sql', import.meta.url)), 'utf8');
  const check = sql.slice(sql.indexOf('DO $$'), sql.indexOf('END $$;') + 'END $$;'.length);
  const a = await owner('mig1'); const b = await owner('mig2');
  const ownerPool = createPool(process.env.DATABASE_OWNER_URL!, 1);
  const c = await ownerPool.connect();
  try {
    await c.query('BEGIN');
    await c.query('DROP INDEX memberships_one_business');
    const uid = (await c.query(`SELECT user_id FROM memberships WHERE tenant_id=$1`, [a.tenantId])).rows[0].user_id;
    await c.query(`INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name='admin'))`, [b.tenantId, uid]);
    await assert.rejects(c.query(check), /N1 migration stopped: 1 user\(s\) belong to more than one business/);
  } finally { await c.query('ROLLBACK').catch(() => {}); c.release(); await ownerPool.end(); }
  // the rule itself
  const uid = (await admin.query(`SELECT user_id FROM memberships WHERE tenant_id=$1`, [a.tenantId])).rows[0].user_id;
  await assert.rejects(admin.query(`INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name='admin'))`, [b.tenantId, uid]), /memberships_one_business/);
  // every business has a short code (prefix of employee codes)
  assert.equal((await admin.query(`SELECT count(*)::int AS n FROM tenants WHERE short_code IS NULL`)).rows[0].n, 0);
});

test('ONE EMAIL = ONE BUSINESS: invite, signup and Google refuse an email that already has an account', { skip }, async () => {
  const a = await owner('one1'); const b = await owner('one2');
  const sp = await roleId(b.accessToken, 'salesperson');
  const r = await call('POST', '/v1/team', b.accessToken, { name: 'Taken', roleId: sp, method: 'email', email: mail('one1') });
  assert.deepEqual([r.statusCode, r.json().error.code, r.json().error.message], [409, 'email_in_use', 'Ye email pehle se One par istemal ho rahi hai. Is member se doosri email maangein.']);
  const s = await call('POST', '/v1/auth/signup', undefined, { email: mail('one1'), password: PW, fullName: 'x', businessName: 'Second Business' });
  assert.deepEqual([s.statusCode, s.json().error.message], [409, 'Is email se aapka account pehle se hai. Apna business banane ke liye nayi email se sign up karein.']);
  // a member's email cannot start a business either (signup, or Google with a non-Gmail address)
  const m = await emailMember(b, 'one3', 'salesperson');
  assert.equal((await call('POST', '/v1/auth/signup', undefined, { email: mail('one3'), password: PW, fullName: 'x', businessName: 'Own Shop' })).statusCode, 409);
  const g = await call('POST', '/v1/auth/google', undefined, { credential: gToken({ email: mail('one3') }), businessName: 'Own Shop' });
  assert.deepEqual([g.statusCode, g.json().error.code], [409, 'account_exists']);
  assert.match(g.json().error.message, /nayi email se sign up/);
  // no workspace choice: login goes straight into the one business; the team list shows only this business
  const l = await login(mail('one3'), { password: PW });
  assert.equal(l.json().tenantId, b.tenantId);
  assert.equal(l.json().needsTenant, undefined);
  const list = (await call('GET', '/v1/team', b.accessToken)).json();
  assert.deepEqual(list.members.map((x: { email: string }) => x.email).sort(), [mail('one2'), mail('one3')].sort());
  assert.ok(!JSON.stringify(list).includes(a.tenantId));
  assert.equal(m.tok.tenantId, b.tenantId);
});

test('INVITE: single use, expires, Google with the same address accepts; a fresh link replaces the old one', { skip }, async () => {
  const o = await owner('inv1');
  mails.length = 0;
  const r = await call('POST', '/v1/team', o.accessToken, { name: 'Ravi', roleId: await roleId(o.accessToken, 'accounts'), method: 'email', email: mail('inv-ravi') });
  assert.equal(r.statusCode, 201);
  assert.equal(r.json().member.status, 'invited');
  assert.match(r.json().link.url, /^https:\/\/one\.example\.com\/join\/[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(mails.map((x) => [x.email, x.purpose]), [[mail('inv-ravi'), 'team_invite']]);
  // not accepted yet: cannot sign in, and the page says what it is for
  assert.equal((await login(mail('inv-ravi'), { password: PW })).statusCode, 401);
  const info = await call('GET', `/v1/team/join/${tokenOf(r.json().link.url)}`);
  assert.deepEqual([info.json().business, info.json().email, info.json().purpose], ['Sharma inv1 Traders', mail('inv-ravi'), 'accept']);
  // a new link: the old one stops working
  const again = await call('POST', `/v1/team/${r.json().member.id}/link`, o.accessToken, {});
  assert.equal((await call('GET', `/v1/team/join/${tokenOf(r.json().link.url)}`)).statusCode, 410);
  // Google with another address is refused; with the invited one it joins
  assert.equal((await call('POST', `/v1/team/join/${tokenOf(again.json().link.url)}`, undefined, { googleCredential: gToken({ email: mail('someone-else') }) })).json().error.code, 'google_other_email');
  const sub = String(Date.now());
  const ok = await call('POST', `/v1/team/join/${tokenOf(again.json().link.url)}`, undefined, { googleCredential: gToken({ email: mail('inv-ravi'), sub }) });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().tenantId, o.tenantId);
  assert.equal((await call('POST', `/v1/team/join/${tokenOf(again.json().link.url)}`, undefined, { password: PW })).statusCode, 410);   // single use
  // next time Google signs them in (the identity is linked)
  assert.equal((await call('POST', '/v1/auth/google', undefined, { credential: gToken({ email: mail('inv-ravi'), sub }) })).json().tenantId, o.tenantId);
  // an expired link
  const r2 = await call('POST', '/v1/team', o.accessToken, { name: 'Old', roleId: await roleId(o.accessToken, 'support'), method: 'email', email: mail('inv-old') });
  await admin.query(`UPDATE team_invites SET expires_at=now() - interval '1 minute' WHERE user_id=$1`, [r2.json().member.id]);
  assert.equal((await call('POST', `/v1/team/join/${tokenOf(r2.json().link.url)}`, undefined, { password: PW })).statusCode, 410);
});

test('INACTIVE: sign-in refused with the clear message, sessions revoked at once, history kept; active again with the same role', { skip }, async () => {
  const o = await owner('ina1');
  const m = await emailMember(o, 'ina-sita', 'sales_manager');
  assert.equal((await call('GET', '/v1/customers', m.tok.accessToken)).statusCode, 200);
  const d = await call('POST', `/v1/team/${m.id}/deactivate`, o.accessToken, {});
  assert.equal(d.json().status, 'inactive');
  assert.equal((await call('POST', '/v1/auth/refresh', undefined, { refreshToken: m.tok.refreshToken })).statusCode, 401);   // session gone
  const l = await login(mail('ina-sita'), { password: PW });
  assert.deepEqual([l.statusCode, l.json().error.code, l.json().error.message], [403, 'account_inactive', 'Aapka account is business me inactive hai. Apne owner se sampark karein.']);
  // still in the list (history), the email stays tied to this business
  assert.equal((await call('GET', '/v1/team', o.accessToken)).json().members.find((x: { id: string }) => x.id === m.id).status, 'inactive');
  assert.equal((await call('POST', '/v1/auth/signup', undefined, { email: mail('ina-sita'), password: PW, fullName: 'x', businessName: 'Elsewhere' })).statusCode, 409);
  const a = await call('POST', `/v1/team/${m.id}/activate`, o.accessToken, {});
  assert.deepEqual([a.json().status, a.json().role.name], ['active', 'sales_manager']);
  assert.equal((await login(mail('ina-sita'), { password: PW })).statusCode, 200);
  const acts = (await call('GET', '/v1/team/activity', o.accessToken)).json().data.map((x: { action: string }) => x.action);
  for (const x of ['team.member_added', 'team.invite_accepted', 'team.member_deactivated', 'team.member_activated']) assert.ok(acts.includes(x), x);
});

test('EMPLOYEE CODE + PIN: code made by One, PIN by the owner or by the staff member through a link; wrong method and enumeration', { skip }, async () => {
  const o = await owner('pin1');
  const sp = await roleId(o.accessToken, 'salesperson');
  const r = await call('POST', '/v1/team', o.accessToken, { name: 'Raju', roleId: sp, method: 'ecode', pin: '4321' });
  assert.equal(r.statusCode, 201, r.body);
  const code = r.json().member.employeeCode as string;
  assert.match(code, /^SHA\d*-01$/);
  assert.equal(r.json().link, null);
  const ok = await login(code, { pin: '4321' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().tenantId, o.tenantId);
  assert.equal((await login(code.toLowerCase(), { pin: '4321' })).statusCode, 200);   // codes are not case-sensitive
  // same answer for an unknown code and a wrong PIN
  const unknown = await login('ZZZ-99', { pin: '1234' }); const wrong = await login(code, { pin: '9999' });
  assert.deepEqual([unknown.statusCode, unknown.json().error], [401, { ...unknown.json().error }]);
  assert.deepEqual([wrong.statusCode, wrong.json().error.code, wrong.json().error.message], [unknown.statusCode, unknown.json().error.code, unknown.json().error.message]);
  // second member: no PIN yet -> a set-up link; the staff member chooses the PIN there
  const r2 = await call('POST', '/v1/team', o.accessToken, { name: 'Mohan', roleId: sp, method: 'ecode' });
  assert.match(r2.json().member.employeeCode, /-02$/);
  assert.equal(r2.json().link.purpose, 'set_pin');
  assert.equal((await login(r2.json().member.employeeCode, { pin: '1111' })).statusCode, 401);
  assert.equal((await call('POST', `/v1/team/join/${tokenOf(r2.json().link.url)}`, undefined, { pin: '12' })).statusCode, 400);
  assert.equal((await call('POST', `/v1/team/join/${tokenOf(r2.json().link.url)}`, undefined, { pin: '2468' })).statusCode, 200);
  assert.equal((await login(r2.json().member.employeeCode, { pin: '2468' })).statusCode, 200);
  // wrong method: an email person typing a code box and the other way round
  const e = await emailMember(o, 'pin-mail', 'salesperson');
  await call('PATCH', `/v1/team/${e.id}`, o.accessToken, { method: 'ecode' });
  const asEmail = await login(mail('pin-mail'), { password: PW });
  assert.deepEqual([asEmail.statusCode, asEmail.json().error.code], [400, 'use_employee_code']);
  const asCode = await login(code, { password: PW });   // a password into a code: it is a PIN login and fails as such
  assert.equal(asCode.statusCode, 401);
  await call('PATCH', `/v1/team/${r.json().member.id}`, o.accessToken, { method: 'email', email: mail('pin-raju') });
  const codeNow = await login(code, { pin: '4321' });
  assert.deepEqual([codeNow.statusCode, codeNow.json().error.code], [400, 'use_email']);
  // admin and owner always use email
  const bad = await call('POST', '/v1/team', o.accessToken, { name: 'Boss2', roleId: await roleId(o.accessToken, 'admin'), method: 'ecode' });
  assert.deepEqual([bad.statusCode, bad.json().error.code], [400, 'role_needs_email']);
});

test('LOCKOUT: 5 wrong PINs lock the code for 15 minutes and tell the owner; a PIN reset unlocks', { skip }, async () => {
  const o = await owner('lock1');
  const r = await call('POST', '/v1/team', o.accessToken, { name: 'Lucky', roleId: await roleId(o.accessToken, 'support'), method: 'ecode', pin: '5555' });
  const code = r.json().member.employeeCode;
  for (let i = 0; i < 5; i++) assert.equal((await login(code, { pin: '0000' })).statusCode, 401);
  const locked = await login(code, { pin: '5555' });   // even the right PIN while locked
  assert.deepEqual([locked.statusCode, locked.json().error.code], [429, 'pin_locked']);
  const bell = (await call('GET', '/v1/notifications', o.accessToken)).json();
  assert.ok(JSON.stringify(bell).includes(`${code} locked`), JSON.stringify(bell));
  const reset = await call('POST', `/v1/team/${r.json().member.id}/pin`, o.accessToken, { pin: '7777' });
  assert.equal(reset.json().member.locked, false);
  assert.equal((await login(code, { pin: '7777' })).statusCode, 200);
  assert.equal((await login(code, { pin: '5555' })).statusCode, 401);
});

test('RULES: team.manage needed; nobody changes the owner; owner cannot go inactive; admin cannot touch the owner nor hand out more than it has', { skip }, async () => {
  const o = await owner('rul1');
  const ownerId = (await call('GET', '/v1/team', o.accessToken)).json().members[0].id as string;
  const sp = await emailMember(o, 'rul-sp', 'salesperson');
  for (const [m, u] of [['GET', '/v1/team'], ['GET', '/v1/roles'], ['POST', '/v1/roles'], ['GET', '/v1/team/activity']] as const)
    assert.equal((await call(m, u, sp.tok.accessToken, m === 'POST' ? { name: 'x', permissions: [] } : undefined)).statusCode, 403, u);
  assert.equal((await call('POST', `/v1/team/${ownerId}/deactivate`, o.accessToken, {})).json().error.code, 'self_inactive');
  const adm = await emailMember(o, 'rul-admin', 'admin');
  assert.equal((await call('GET', '/v1/team', adm.tok.accessToken)).statusCode, 200);   // admin has team.manage
  for (const [m, u, b] of [['PATCH', `/v1/team/${ownerId}`, { roleId: await roleId(o.accessToken, 'admin') }], ['POST', `/v1/team/${ownerId}/deactivate`, {}], ['PATCH', `/v1/team/${ownerId}`, { method: 'ecode' }]] as const) {
    const r = await call(m, u, adm.tok.accessToken, b);
    assert.deepEqual([r.statusCode, r.json().error.code], [403, 'owner_protected'], u);
  }
  // the owner role cannot be given, and is not even listed
  assert.ok(!(await call('GET', '/v1/team', o.accessToken)).json().roles.some((r: { name: string }) => r.name === 'owner'));
  const ownerRole = (await admin.query(`SELECT id FROM roles WHERE tenant_id=$1 AND name='owner'`, [o.tenantId])).rows[0].id;
  assert.equal((await call('PATCH', `/v1/team/${sp.id}`, o.accessToken, { roleId: ownerRole })).json().error.code, 'owner_role');
  // admin (no billing.manage) cannot make or give a role with billing.manage
  const rich = await call('POST', '/v1/roles', o.accessToken, { name: 'Billing clerk', permissions: ['billing.manage', 'invoice.read'] });
  assert.equal(rich.statusCode, 201);
  assert.equal((await call('PATCH', `/v1/team/${sp.id}`, adm.tok.accessToken, { roleId: rich.json().id })).json().error.code, 'role_above_you');
  assert.equal((await call('POST', '/v1/roles', adm.tok.accessToken, { name: 'Sneaky', permissions: ['billing.manage'] })).json().error.code, 'role_above_you');
  // role change applies at the next refresh
  await call('PATCH', `/v1/team/${sp.id}`, o.accessToken, { roleId: await roleId(o.accessToken, 'read_only') });
  const ref = (await call('POST', '/v1/auth/refresh', undefined, { refreshToken: sp.tok.refreshToken })).json();
  assert.equal((await call('POST', '/v1/customers', ref.accessToken, { businessName: 'Nope' })).statusCode, 403);
});

test('ROLES: system roles listed and fixed; custom role made, edited and used; a role in use cannot be deleted', { skip }, async () => {
  const o = await owner('rol1');
  const r = (await call('GET', '/v1/roles', o.accessToken)).json();
  assert.ok(r.roles.some((x: { name: string; isSystem: boolean; editable: boolean }) => x.name === 'salesperson' && x.isSystem && !x.editable));
  assert.ok(r.catalog.some((g: { group: string }) => g.group === 'Customers'));
  const sys = r.roles.find((x: { name: string }) => x.name === 'support').id;
  assert.equal((await call('PATCH', `/v1/roles/${sys}`, o.accessToken, { permissions: ['customer.read'] })).json().error.code, 'system_role');
  assert.equal((await call('DELETE', `/v1/roles/${sys}`, o.accessToken)).json().error.code, 'system_role');
  assert.equal((await call('POST', '/v1/roles', o.accessToken, { name: 'Bad', permissions: ['made.up'] })).statusCode, 400);
  const c = await call('POST', '/v1/roles', o.accessToken, { name: 'Counter staff', permissions: ['customer.read'] });
  assert.equal(c.statusCode, 201, c.body);
  assert.equal((await call('POST', '/v1/roles', o.accessToken, { name: 'counter STAFF', permissions: [] })).json().error.code, 'role_exists');
  const m = await call('POST', '/v1/team', o.accessToken, { name: 'Counter', roleId: c.json().id, method: 'ecode', pin: '1357' });
  const tok = (await login(m.json().member.employeeCode, { pin: '1357' })).json();
  assert.equal((await call('GET', '/v1/customers', tok.accessToken)).statusCode, 200);
  assert.equal((await call('GET', '/v1/products', tok.accessToken)).statusCode, 403);    // permission not ticked
  await call('PATCH', `/v1/roles/${c.json().id}`, o.accessToken, { permissions: ['customer.read', 'product.read'] });
  const tok2 = (await call('POST', '/v1/auth/refresh', undefined, { refreshToken: tok.refreshToken })).json();
  assert.equal((await call('GET', '/v1/products', tok2.accessToken)).statusCode, 200);
  // a code member's role cannot get team.manage
  assert.equal((await call('PATCH', `/v1/roles/${c.json().id}`, o.accessToken, { permissions: ['team.manage'] })).json().error.code, 'role_needs_email');
  assert.equal((await call('DELETE', `/v1/roles/${c.json().id}`, o.accessToken)).json().error.code, 'role_in_use');
  await call('PATCH', `/v1/team/${m.json().member.id}`, o.accessToken, { roleId: await roleId(o.accessToken, 'support') });
  assert.equal((await call('DELETE', `/v1/roles/${c.json().id}`, o.accessToken)).statusCode, 204);
});

test('APP PERMISSION end to end: Inventory\'s own "Enter opening stock" shows under the app in Roles and is enforced by the app', { skip }, async () => {
  const o = await owner('app1');
  const cat = (await call('GET', '/v1/roles', o.accessToken)).json().catalog;
  const inv = cat.find((g: { app: string | null }) => g.app === 'inventory');
  assert.deepEqual(inv?.items, [{ key: 'inventory.opening_stock', label: 'Enter opening stock' }]);
  const p = (await call('POST', '/v1/products', o.accessToken, { sku: `TM-${run}`, name: 'Team Rice', basePrice: 50, taxRate: 5 })).json();
  const plain = await call('POST', '/v1/roles', o.accessToken, { name: 'Stock clerk', permissions: ['inventory.read', 'inventory.write', 'product.read'] });
  const withOpening = await call('POST', '/v1/roles', o.accessToken, { name: 'Stock lead', permissions: ['inventory.read', 'inventory.write', 'product.read', 'inventory.opening_stock'] });
  const m = await call('POST', '/v1/team', o.accessToken, { name: 'Clerk', roleId: plain.json().id, method: 'ecode', pin: '2222' });
  const t1 = (await login(m.json().member.employeeCode, { pin: '2222' })).json();
  const opening = (tok: string) => call('POST', '/v1/apps/inventory/stock/adjust', tok, { productId: p.id, qty: 5, type: 'opening', reason: 'opening count' });
  assert.equal((await opening(t1.accessToken)).statusCode, 403);
  assert.equal((await call('POST', '/v1/apps/inventory/stock/adjust', t1.accessToken, { productId: p.id, qty: 1, reason: 'found one' })).statusCode, 200);   // a normal adjustment still works
  await call('PATCH', `/v1/team/${m.json().member.id}`, o.accessToken, { roleId: withOpening.json().id });
  const t2 = (await call('POST', '/v1/auth/refresh', undefined, { refreshToken: t1.refreshToken })).json();
  assert.equal((await opening(t2.accessToken)).statusCode, 200);
  // the system inventory_manager role gets it by default (manifest roles); salesperson does not
  const im = await emailMember(o, 'app-im', 'inventory_manager');
  assert.ok(JSON.parse(Buffer.from(im.tok.accessToken.split('.')[1]!, 'base64url').toString()).perms.includes('inventory.opening_stock'));
  const s = await emailMember(o, 'app-sp', 'salesperson');
  assert.ok(!JSON.parse(Buffer.from(s.tok.accessToken.split('.')[1]!, 'base64url').toString()).perms.includes('inventory.opening_stock'));
  assert.ok((await call('GET', '/v1/me', o.accessToken)).json().short_code);
});

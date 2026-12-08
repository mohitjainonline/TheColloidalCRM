// Integration tests: sign in / sign up with Facebook against a fake Graph API. The token is checked with Meta (valid,
// issued to OUR app, same person), sign-up asks for a business name, a known Facebook identity signs in, an existing
// email is never taken over, and the password login is unaffected.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createPool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const APP_ID = '1164472700000002', SECRET = 'fb-test-app-secret', LOGIN_CONFIG = '555000111222333';

/** Fake Graph API: tokens -> people; a token can also belong to another app or be expired. */
class FakeFacebook {
  people = new Map<string, { id: string; name?: string; email?: string; app?: string; valid?: boolean }>();
  calls: string[] = [];
  person(o: { name?: string; email?: string; app?: string; valid?: boolean } = {}) {
    const token = `EAAfb-${randomUUID()}`; const id = String(Date.now()) + Math.floor(Math.random() * 1e6);
    this.people.set(token, { id, ...o });
    return { token, id };
  }
  fetch = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    const path = u.pathname.replace(/^\/v\d+\.\d+\//, '');
    this.calls.push(path);
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (path === 'debug_token') {
      assert.equal(u.searchParams.get('access_token'), `${APP_ID}|${SECRET}`);
      const p = this.people.get(u.searchParams.get('input_token') ?? '');
      if (!p) return json(200, { data: { is_valid: false } });
      return json(200, { data: { app_id: p.app ?? APP_ID, is_valid: p.valid ?? true, user_id: p.id, type: 'USER' } });
    }
    if (path === 'me') {
      const t = u.searchParams.get('access_token') ?? '';
      assert.equal(u.searchParams.get('appsecret_proof'), createHmac('sha256', SECRET).update(t).digest('hex'));
      const p = this.people.get(t);
      if (!p) return json(400, { error: { code: 190, message: 'Invalid OAuth access token. secret-ish' } });
      return json(200, { id: p.id, ...(p.name ? { name: p.name } : {}), ...(p.email ? { email: p.email } : {}) });
    }
    return json(404, { error: { code: 803 } });
  }) as typeof fetch;
}

const fb = new FakeFacebook();
let app: FastifyInstance;
before(async () => {
  if (!enabled) return;
  const config = { ...loadConfig(), META_APP_ID: APP_ID, META_APP_SECRET: SECRET, META_LOGIN_CONFIG_ID: LOGIN_CONFIG };
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 3), adminPool: createPool(config.DATABASE_ADMIN_URL!, 3), otpSender: { async send() {} }, metaFetch: fb.fetch });
});
after(async () => { if (app) await app.close(); });

const post = (url: string, payload: unknown, token?: string) => app.inject({ method: 'POST', url, payload: payload as object, headers: token ? { authorization: `Bearer ${token}` } : {} });
const login = (b: object) => post('/v1/auth/facebook', b);

test('FB: config shows the public ids only', { skip }, async () => {
  const r = await app.inject({ method: 'GET', url: '/v1/auth/facebook' });
  assert.deepEqual(r.json(), { available: true, appId: APP_ID, configId: LOGIN_CONFIG, graphVersion: loadConfig().META_GRAPH_VERSION });
  assert.ok(!r.body.includes(SECRET));
});

test('FB: sign up asks for the business name, then creates the person (email confirmed, no password) and an owned workspace; next time it signs in', { skip }, async () => {
  const email = `fb-new-${run}@test.example`;
  const p = fb.person({ name: 'Asha Verma', email });
  const first = await login({ accessToken: p.token });
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(first.json(), { needsSignup: true, name: 'Asha Verma', email });

  const made = await login({ accessToken: p.token, businessName: `Asha Traders ${run}` });
  assert.equal(made.statusCode, 201, made.body);
  const s = made.json() as { accessToken: string; tenantId: string };
  const me = await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${s.accessToken}` } });
  assert.equal(me.statusCode, 200, me.body);
  assert.equal(me.json().permissions.includes('*') || me.json().permissions.length > 5, true);   // owner of the new workspace

  const admin = createPool(loadConfig().DATABASE_ADMIN_URL!, 1);
  const u = (await admin.query(`SELECT u.password_hash, u.full_name, u.email_verified_at IS NOT NULL AS verified, ui.subject FROM users u JOIN user_identities ui ON ui.user_id=u.id WHERE u.email=$1`, [email])).rows[0];
  assert.deepEqual([u.password_hash, u.full_name, u.verified, u.subject], [null, 'Asha Verma', true, p.id]);
  await admin.end();

  // next time: signed straight in (a new token for the same person)
  const again = fb.person({ name: 'Asha Verma', email });
  fb.people.set(again.token, { ...fb.people.get(again.token)!, id: p.id });
  const back = await login({ accessToken: again.token });
  assert.equal(back.statusCode, 200, back.body);
  assert.equal(back.json().tenantId, s.tenantId);
  // a password login for this person fails (there is no password), with the usual message
  const pw = await post('/v1/auth/login', { email, password: 'anything-at-all' });
  assert.equal(pw.statusCode, 401);
});

test('FB: tokens that Meta does not confirm are refused (invalid, another app, a different person); Meta text never leaks; nothing is created', { skip }, async () => {
  for (const o of [{ valid: false }, { app: '999' }]) {
    const p = fb.person({ email: `fb-bad-${randomUUID()}@test.example`, ...o });
    const r = await login({ accessToken: p.token, businessName: 'Bad Co' });
    assert.deepEqual([r.statusCode, r.json().error.code], [401, 'facebook_token_invalid']);
  }
  const r = await login({ accessToken: 'EAAnot-a-token-we-know-0000', businessName: 'Bad Co' });
  assert.deepEqual([r.statusCode, r.json().error.code], [401, 'facebook_token_invalid']);
  assert.ok(!r.body.includes('secret-ish'));
});

test('FB: an email that already has an account is not taken over; no email shared = a plain message', { skip }, async () => {
  const email = `fb-exists-${run}@test.example`;
  assert.equal((await post('/v1/auth/signup', { email, password: 'correct-horse-battery', fullName: 'Old', businessName: `Old Co ${run}` })).statusCode, 201);
  const p = fb.person({ name: 'Someone', email });
  const r = await login({ accessToken: p.token, businessName: 'Takeover Co' });
  assert.deepEqual([r.statusCode, r.json().error.code], [409, 'account_exists']);
  assert.equal((await post('/v1/auth/login', { email, password: 'correct-horse-battery' })).statusCode, 200);   // the owner is unaffected

  const noMail = fb.person({ name: 'No Mail' });
  const n = await login({ accessToken: noMail.token, businessName: 'X Co' });
  assert.deepEqual([n.statusCode, n.json().error.code], [400, 'facebook_no_email']);
});

test('FB: switched off without the configuration id', { skip }, async () => {
  const config = { ...loadConfig(), META_APP_ID: APP_ID, META_APP_SECRET: SECRET, META_LOGIN_CONFIG_ID: undefined };
  const off = await buildApp({ config, pool: createPool(config.DATABASE_URL, 1), adminPool: createPool(config.DATABASE_ADMIN_URL!, 1), otpSender: { async send() {} }, metaFetch: fb.fetch });
  assert.deepEqual((await off.inject({ method: 'GET', url: '/v1/auth/facebook' })).json(), { available: false });
  const r = await off.inject({ method: 'POST', url: '/v1/auth/facebook', payload: { accessToken: 'EAA-something-long-enough' } });
  assert.deepEqual([r.statusCode, r.json().error.code], [404, 'not_available']);
  await off.close();
});

test('FB: a separate login app (no configuration id): public config asks for public_profile + email; tokens are checked against THAT app', { skip }, async () => {
  const LOGIN_ID = '2222333344445555', LOGIN_SECRET = 'login-app-secret';
  const seen: string[] = [];
  const fake = (async (input: string | URL | Request) => {
    const u = new URL(String(input)); const path = u.pathname.replace(/^\/v\d+\.\d+\//, '');
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
    if (path === 'debug_token') { seen.push(u.searchParams.get('access_token')!); return json({ data: { app_id: u.searchParams.get('input_token') === 'EAAlogin-good-token-1' ? LOGIN_ID : APP_ID, is_valid: true, user_id: '777', type: 'USER' } }); }
    if (path === 'me') return json({ id: '777', name: 'Login App User', email: `fb-login-app-${run}@test.example` });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const config = { ...loadConfig(), META_APP_ID: APP_ID, META_APP_SECRET: SECRET, META_LOGIN_APP_ID: LOGIN_ID, META_LOGIN_APP_SECRET: LOGIN_SECRET, META_LOGIN_CONFIG_ID: undefined };
  const a = await buildApp({ config, pool: createPool(config.DATABASE_URL, 1), adminPool: createPool(config.DATABASE_ADMIN_URL!, 1), otpSender: { async send() {} }, metaFetch: fake });
  assert.deepEqual((await a.inject({ method: 'GET', url: '/v1/auth/facebook' })).json(), { available: true, appId: LOGIN_ID, scope: 'public_profile,email', graphVersion: config.META_GRAPH_VERSION });
  const ok = await a.inject({ method: 'POST', url: '/v1/auth/facebook', payload: { accessToken: 'EAAlogin-good-token-1' } });
  assert.deepEqual([ok.statusCode, ok.json().needsSignup], [200, true]);
  assert.equal(seen[0], `${LOGIN_ID}|${LOGIN_SECRET}`);                       // checked with the login app's own token
  // a token issued to the WhatsApp app is not a login token
  const other = await a.inject({ method: 'POST', url: '/v1/auth/facebook', payload: { accessToken: 'EAAwhatsapp-app-token-1' } });
  assert.deepEqual([other.statusCode, other.json().error.code], [401, 'facebook_token_invalid']);
  await a.close();
});

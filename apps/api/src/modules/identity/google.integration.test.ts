// Integration tests: sign in / sign up with Google against a fake tokeninfo endpoint. The ID token must be Google's,
// for OUR client id, unexpired, with a verified email; sign-up asks for a business name; a known Google account signs
// in; an existing email is never taken over; Facebook and Google identities stay separate.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const CLIENT_ID = '1234567890-test.apps.googleusercontent.com';

/** Fake Google tokeninfo: credential -> claims. */
class FakeGoogle {
  tokens = new Map<string, Record<string, unknown>>();
  token(o: Record<string, unknown> = {}) {
    const t = `eyJ.${randomUUID()}.sig`;
    this.tokens.set(t, { aud: CLIENT_ID, iss: 'https://accounts.google.com', sub: String(Math.floor(Math.random() * 1e15)), email_verified: 'true', exp: String(Math.floor(Date.now() / 1000) + 3600), ...o });
    return t;
  }
  fetch = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    assert.equal(u.host, 'oauth2.googleapis.com');
    const claims = this.tokens.get(u.searchParams.get('id_token') ?? '');
    if (!claims) return new Response(JSON.stringify({ error: 'invalid_token', error_description: 'Invalid Value secret-ish' }), { status: 400 });
    return new Response(JSON.stringify(claims), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const g = new FakeGoogle();
let app: FastifyInstance;
before(async () => {
  if (!enabled) return;
  const config = { ...loadConfig(), GOOGLE_CLIENT_ID: CLIENT_ID };
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 3), adminPool: createPool(config.DATABASE_ADMIN_URL!, 3), otpSender: { async send() {} }, googleFetch: g.fetch });
});
after(async () => { if (app) await app.close(); });
const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url, payload: payload as object });

test('Google: config gives the client id only', { skip }, async () => {
  assert.deepEqual((await app.inject({ method: 'GET', url: '/v1/auth/google' })).json(), { available: true, clientId: CLIENT_ID });
});

test('Google: sign up in two steps, then sign in; no password, email confirmed', { skip }, async () => {
  const email = `g-new-${run}@test.example`;
  const sub = String(Date.now());
  const first = await post('/v1/auth/google', { credential: g.token({ sub, email, name: 'Ravi Kumar' }) });
  assert.deepEqual(first.json(), { needsSignup: true, name: 'Ravi Kumar', email });
  const made = await post('/v1/auth/google', { credential: g.token({ sub, email, name: 'Ravi Kumar' }), businessName: `Ravi Traders ${run}` });
  assert.equal(made.statusCode, 201, made.body);
  const again = await post('/v1/auth/google', { credential: g.token({ sub, email }) });
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(again.json().tenantId, made.json().tenantId);
  const admin = createPool(loadConfig().DATABASE_ADMIN_URL!, 1);
  const u = (await admin.query(`SELECT u.password_hash, u.email_verified_at IS NOT NULL AS verified, ui.provider FROM users u JOIN user_identities ui ON ui.user_id=u.id WHERE u.email=$1`, [email])).rows;
  assert.deepEqual(u, [{ password_hash: null, verified: true, provider: 'google' }]);
  await admin.end();
});

test('Google: refused tokens (another client, not Google, expired, unknown) and unverified email; Google text never leaks', { skip }, async () => {
  for (const o of [{ aud: 'someone-else.apps.googleusercontent.com' }, { iss: 'https://evil.example' }, { exp: String(Math.floor(Date.now() / 1000) - 10) }]) {
    const r = await post('/v1/auth/google', { credential: g.token({ email: `g-bad-${randomUUID()}@test.example`, ...o }), businessName: 'Bad Co' });
    assert.deepEqual([r.statusCode, r.json().error.code], [401, 'google_token_invalid'], JSON.stringify(o));
  }
  const unknown = await post('/v1/auth/google', { credential: 'eyJ.not-issued-by-google.sig', businessName: 'Bad Co' });
  assert.deepEqual([unknown.statusCode, unknown.json().error.code], [401, 'google_token_invalid']);
  assert.ok(!unknown.body.includes('secret-ish'));
  const unverified = await post('/v1/auth/google', { credential: g.token({ email: `g-unv-${run}@test.example`, email_verified: 'false' }), businessName: 'X Co' });
  assert.deepEqual([unverified.statusCode, unverified.json().error.code], [400, 'google_no_email']);
});

test('Google: an existing email is not taken over', { skip }, async () => {
  const email = `g-exists-${run}@test.example`;
  assert.equal((await post('/v1/auth/signup', { email, password: 'correct-horse-battery', fullName: 'Old', businessName: `Old G ${run}` })).statusCode, 201);
  const r = await post('/v1/auth/google', { credential: g.token({ email }), businessName: 'Takeover Co' });
  assert.deepEqual([r.statusCode, r.json().error.code], [409, 'account_exists']);
});

test('Google: a Gmail address Google owns is linked to the existing account; one Google account per user; password still works', { skip }, async () => {
  const email = `g-link-${run}@gmail.com`, sub = `9${Date.now()}`;
  assert.equal((await post('/v1/auth/signup', { email, password: 'correct-horse-battery', fullName: 'Has Password', businessName: `Link G ${run}` })).statusCode, 201);
  const r = await post('/v1/auth/google', { credential: g.token({ sub, email }) });
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(r.json().accessToken);
  // next time: signed in by the linked identity; the password still works
  assert.ok((await post('/v1/auth/google', { credential: g.token({ sub, email }) })).json().accessToken);
  assert.equal((await post('/v1/auth/login', { email, password: 'correct-horse-battery' })).statusCode, 200);
  // another Google account with the same address cannot take the link
  const other = await post('/v1/auth/google', { credential: g.token({ sub: `8${Date.now()}`, email }) });
  assert.deepEqual([other.statusCode, other.json().error.code], [409, 'account_exists']);
});

test('Google: a company address is linked only when Google says the account belongs to that domain (hd)', { skip }, async () => {
  const domain = `acme-${run}.example`;
  const boss = `boss@${domain}`, clerk = `clerk@${domain}`;
  for (const email of [boss, clerk]) assert.equal((await post('/v1/auth/signup', { email, password: 'correct-horse-battery', fullName: 'Acme', businessName: `Acme ${email} ${run}` })).statusCode, 201);
  assert.equal((await post('/v1/auth/google', { credential: g.token({ email: boss, hd: domain }) })).statusCode, 200);
  const noHd = await post('/v1/auth/google', { credential: g.token({ email: clerk }) });                         // a personal Google account using that address
  assert.deepEqual([noHd.statusCode, noHd.json().error.code], [409, 'account_exists']);
  const wrongHd = await post('/v1/auth/google', { credential: g.token({ email: clerk, hd: 'other.example' }) });
  assert.equal(wrongHd.statusCode, 409);
});

test('Google: switched off without a client id', { skip }, async () => {
  const config = { ...loadConfig(), GOOGLE_CLIENT_ID: undefined };
  const off = await buildApp({ config, pool: createPool(config.DATABASE_URL, 1), adminPool: createPool(config.DATABASE_ADMIN_URL!, 1), otpSender: { async send() {} }, googleFetch: g.fetch });
  assert.deepEqual((await off.inject({ method: 'GET', url: '/v1/auth/google' })).json(), { available: false });
  assert.equal((await off.inject({ method: 'POST', url: '/v1/auth/google', payload: { credential: 'eyJ.something-long-enough.sig' } })).statusCode, 404);
  await off.close();
});

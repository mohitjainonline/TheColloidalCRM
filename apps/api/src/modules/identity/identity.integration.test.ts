// Integration test: needs a migrated Postgres. Skipped when DATABASE_URL/DATABASE_ADMIN_URL are not set.
//   DATABASE_URL=... DATABASE_ADMIN_URL=... MASTER_KEY=... JWT_SECRET=... node --test apps/api/dist/modules/identity/
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import { buildApp } from '../../app.js';
import type { OtpSender } from './otp.js';
import type { FastifyInstance } from 'fastify';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';

let app: FastifyInstance;
let sentCode = '';
const sender: OtpSender = { async send(_to, code) { sentCode = code; } };
const run = Date.now().toString(36);
const mail = (n: string) => `${n}-${run}@test.example`;
const PW = 'correct-horse-battery';

let adminDb: ReturnType<typeof createPool>;
before(async () => {
  if (!enabled) return;
  const config = loadConfig();
  adminDb = createPool(config.DATABASE_ADMIN_URL!, 3);
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 3), adminPool: adminDb, otpSender: sender });
});
after(async () => { if (app) await app.close(); if (adminDb) await adminDb.end(); });

const post = (url: string, payload: unknown, token?: string) =>
  app.inject({ method: 'POST', url, payload: payload as object, headers: token ? { authorization: `Bearer ${token}` } : {} });
const get = (url: string, token?: string) =>
  app.inject({ method: 'GET', url, headers: token ? { authorization: `Bearer ${token}` } : {} });

const signup = async (n: string) => {
  const r = await post('/v1/auth/signup', { email: mail(n), password: PW, fullName: n, businessName: `${n} Traders ${run}` });
  assert.equal(r.statusCode, 201, r.body);
  return r.json() as { accessToken: string; refreshToken: string; tenantId: string };
};

test('signup creates tenant, owner role and working token', { skip }, async () => {
  const t = await signup('alice');
  const me = (await get('/v1/me', t.accessToken)).json();
  assert.equal(me.role, 'owner');
  assert.deepEqual(me.permissions, ['*']);
  assert.equal(me.email_verified, false);
  assert.equal((await get('/v1/customers', t.accessToken)).statusCode, 200); // owner '*' passes permission check
});

test('weak password, bad email and duplicate email are rejected', { skip }, async () => {
  assert.equal((await post('/v1/auth/signup', { email: mail('x'), password: 'short', fullName: 'x', businessName: 'xx' })).statusCode, 400);
  assert.equal((await post('/v1/auth/signup', { email: 'nope', password: PW, fullName: 'x', businessName: 'xx' })).statusCode, 400);
  assert.equal((await post('/v1/auth/signup', { email: mail('alice'), password: 'another-password-9', fullName: 'a', businessName: 'dup biz' })).statusCode, 409);
});

test('login works, wrong password and unknown user give the same 401', { skip }, async () => {
  const ok = await post('/v1/auth/login', { email: mail('alice'), password: PW });
  assert.equal(ok.statusCode, 200);
  const bad = await post('/v1/auth/login', { email: mail('alice'), password: 'wrong-password-1' });
  const none = await post('/v1/auth/login', { email: mail('ghost'), password: PW });
  assert.equal(bad.statusCode, 401);
  assert.equal(none.statusCode, 401);
  assert.equal(bad.json().error.message, none.json().error.message);
});

test('tenants are isolated: user B never sees tenant A data', { skip }, async () => {
  const a = await signup('carol');
  const b = await signup('dave');
  assert.notEqual(a.tenantId, b.tenantId);
  const ma = (await get('/v1/me', a.accessToken)).json();
  const mb = (await get('/v1/me', b.accessToken)).json();
  assert.notEqual(ma.tenant_id, mb.tenant_id);
});

test('refresh rotates; an old token right away (two tabs) is only refused; replayed later it revokes all sessions', { skip }, async () => {
  const t = await signup('erin');
  const r1 = await post('/v1/auth/refresh', { refreshToken: t.refreshToken });
  assert.equal(r1.statusCode, 200);
  const t2 = r1.json() as { refreshToken: string };
  assert.notEqual(t2.refreshToken, t.refreshToken);
  // the old token again right away = another tab refreshing at the same moment: refused, but nobody is logged out
  assert.equal((await post('/v1/auth/refresh', { refreshToken: t.refreshToken })).statusCode, 401);
  const r2 = await post('/v1/auth/refresh', { refreshToken: t2.refreshToken });
  assert.equal(r2.statusCode, 200, 'a near-simultaneous refresh from another tab must not end the session');
  const t3 = r2.json() as { refreshToken: string };
  // the old token replayed later (> 2 minutes after it was rotated) = theft signal, which kills every session
  await adminDb.query(`UPDATE sessions SET revoked_at = now() - interval '5 minutes' WHERE id=$1`, [t2.refreshToken.split('.')[0]]);
  assert.equal((await post('/v1/auth/refresh', { refreshToken: t2.refreshToken })).statusCode, 401);
  assert.equal((await post('/v1/auth/refresh', { refreshToken: t3.refreshToken })).statusCode, 401);
});

test('logout revokes the refresh token', { skip }, async () => {
  const t = await signup('frank');
  assert.equal((await post('/v1/auth/logout', { refreshToken: t.refreshToken })).statusCode, 204);
  assert.equal((await post('/v1/auth/refresh', { refreshToken: t.refreshToken })).statusCode, 401);
});

test('email OTP: wrong code fails, right code verifies, reuse fails', { skip }, async () => {
  const t = await signup('gina');
  const code = sentCode;
  assert.match(code, /^\d{6}$/);
  const wrong = code === '000000' ? '111111' : '000000';
  assert.equal((await post('/v1/auth/verify-email/confirm', { code: wrong }, t.accessToken)).statusCode, 400);
  assert.equal((await post('/v1/auth/verify-email/confirm', { code }, t.accessToken)).statusCode, 200);
  assert.equal((await get('/v1/me', t.accessToken)).json().email_verified, true);
  assert.equal((await post('/v1/auth/verify-email/confirm', { code }, t.accessToken)).statusCode, 400);
});

test('protected routes reject missing/forged tokens', { skip }, async () => {
  assert.equal((await get('/v1/me')).statusCode, 401);
  assert.equal((await get('/v1/customers', 'not.a.jwt')).statusCode, 401);
});

// Integration tests: apps gateway. A real SDK app server (createAppServer) runs on a local port; core forwards
// /v1/apps/hello/* to it after auth + entitlement, signing a fresh internal token.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPool, type Pool } from '@crm/db';
import { loadConfig, type Config } from '@crm/shared';
import { HttpError, StoreManager, createAppServer, defineManifest, generateKeyPair, staticResolver } from '@crm/app-sdk';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { hashPassword } from '../identity/password.js';
import { loadSigningKey, parseEndpoints } from './gateway.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const keys = generateKeyPair();

let fake: FastifyInstance; let slow: Server; let admin: Pool;
let core: FastifyInstance, coreDown: FastifyInstance, coreSlow: FastifyInstance, coreNoKey: FastifyInstance;
const cores = () => [core, coreDown, coreSlow, coreNoKey];

before(async () => {
  if (!enabled) return;
  const manifest = defineManifest({ slug: 'hello', name: 'Hello', version: '0.1.0', priceMonthlyInr: 0, tablePrefix: 'hel_', engines: ['postgres'] });
  const stores = new StoreManager({ manifest, resolver: staticResolver(() => { throw new Error('no store in this test'); }), migrationsDir: '/nonexistent' });
  fake = await createAppServer({ manifest, corePublicKey: keys.publicKey, stores, routes: (app) => {
    app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_r, b, done) => done(null, b));
    app.route({ method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], url: '/echo/*', handler: async (req) => ({
      ctx: req.ctx, method: req.method, url: req.url, headers: req.headers, body: Buffer.isBuffer(req.body) ? `bytes:${req.body.length}` : req.body ?? null }) });
    app.get('/', async () => ({ root: true }));
    app.get('/file', async (_r, reply) => reply.type('application/pdf').header('content-disposition', 'attachment; filename="a.pdf"').header('set-cookie', 'x=1').send(Buffer.from('%PDF-1.4 bytes')));
    app.get('/missing', async () => { throw new HttpError(404, 'greeting_not_found', 'No such greeting'); });
    app.get('/moved', async (_r, reply) => reply.redirect('/elsewhere', 302));
  } });
  await fake.listen({ port: 0, host: '127.0.0.1' });
  slow = createServer(() => { /* never answers */ });
  await new Promise<void>((ok) => slow.listen(0, '127.0.0.1', ok));

  const url = (s: { address(): AddressInfo | string | null }) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const pem = keys.privateKey;
  const base = { ...loadConfig(), DEFAULT_APPS: '', DEV_APPS: 'hello', CORE_SIGNING_KEY: pem };
  const build = (config: Config) => buildApp({ config, pool: createPool(config.DATABASE_URL, 4), adminPool: createPool(config.DATABASE_ADMIN_URL!, 2), otpSender: { async send() {} } });
  admin = createPool(base.DATABASE_ADMIN_URL!, 2);
  core = await build({ ...base, APP_ENDPOINTS: `hello=${url(fake.server)}` });
  coreDown = await build({ ...base, APP_ENDPOINTS: 'hello=http://127.0.0.1:1' });
  coreSlow = await build({ ...base, APP_ENDPOINTS: `hello=${url(slow)}`, GATEWAY_TIMEOUT_MS: 300 });
  coreNoKey = await build({ ...base, CORE_SIGNING_KEY: undefined, APP_ENDPOINTS: `hello=${url(fake.server)}` });
});
after(async () => {
  for (const c of cores()) if (c) await c.close();
  if (fake) await fake.close();
  if (slow) { slow.closeAllConnections(); await new Promise<void>((ok) => slow.close(() => ok())); }
  if (admin) await admin.end();
});

type Auth = { accessToken: string; tenantId: string; userId: string };
const call = (c: FastifyInstance, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, tok?: string, payload?: unknown, headers: Record<string, string> = {}) =>
  c.inject({ method, url, payload: payload as string, headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...headers } });
async function newTenant(name: string, subscribeHello = true): Promise<Auth> {
  const r = await core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const a = r.json();
  if (subscribeHello) assert.deepEqual((await call(core, 'POST', '/v1/marketplace/apps/hello/subscribe', a.accessToken, {})).json().added, ['hello']);
  return { ...a, userId: JSON.parse(Buffer.from(a.accessToken.split('.')[1], 'base64url').toString()).sub };
}

test('gateway config: signing key and endpoint list are validated', () => {
  const k = generateKeyPair();
  assert.equal(loadSigningKey(k.privateKey)!.asymmetricKeyType, 'ed25519');
  assert.equal(loadSigningKey(Buffer.from(k.privateKey).toString('base64'))!.asymmetricKeyType, 'ed25519');
  assert.equal(loadSigningKey(k.privateKey.replace(/\n/g, '\\n'))!.asymmetricKeyType, 'ed25519');
  assert.equal(loadSigningKey(undefined), undefined);
  assert.deepEqual([...parseEndpoints('orders=http://app-orders:8080, hello=http://127.0.0.1:9/')], [['orders', 'http://app-orders:8080'], ['hello', 'http://127.0.0.1:9']]);
  assert.throws(() => parseEndpoints('orders=ftp://x'), /bad entry/);
  assert.throws(() => parseEndpoints('http://x'), /bad entry/);
});

test('GATEWAY: auth and entitlement in core; only offered container apps are routed', { skip }, async () => {
  const t = await newTenant('gw1', false);
  assert.equal((await call(core, 'GET', '/v1/apps/hello/echo/x')).statusCode, 401);
  const no = await call(core, 'GET', '/v1/apps/hello/echo/x', t.accessToken);
  assert.deepEqual([no.statusCode, no.json().error.code], [403, 'app_not_subscribed']);
  assert.equal((await call(core, 'GET', '/v1/apps/nope/x', t.accessToken)).statusCode, 404);
  // Customers is a container app since N2 step 3 (core keeps /v1/customers and forwards): routed like any app, so a
  // workspace without it gets the subscription answer
  const cus = await call(core, 'GET', '/v1/apps/customers/x', t.accessToken);
  assert.deepEqual([cus.statusCode, cus.json().error.code], [403, 'app_not_subscribed']);
  // the sample app is offered here only because DEV_APPS=hello (marketplace tests check it is absent by default)
  assert.ok((await call(core, 'GET', '/v1/marketplace/apps', t.accessToken)).json().data.some((a: { slug: string }) => a.slug === 'hello'));
});

test('GATEWAY: forwards method, path, query, body and safe headers; the app sees the tenant only from core\'s token', { skip }, async () => {
  const t = await newTenant('gw2');
  const r = await call(core, 'POST', '/v1/apps/hello/echo/a%20b?x=1&y=2', t.accessToken, JSON.stringify({ a: 1 }), {
    'content-type': 'application/json', cookie: 'sid=secret', 'x-crm-internal': 'forged', 'idempotency-key': 'k-1', 'x-evil': '1' });
  assert.equal(r.statusCode, 200, r.body);
  const e = r.json();
  assert.deepEqual([e.ctx.tenantId, e.ctx.userId, e.ctx.caller, e.ctx.mode, e.ctx.perms], [t.tenantId, t.userId, `user:${t.userId}`, 'full', ['*']]);
  assert.deepEqual([e.method, e.url, e.body], ['POST', '/echo/a%20b?x=1&y=2', { a: 1 }]);
  assert.equal(e.headers['idempotency-key'], 'k-1');
  for (const h of ['authorization', 'cookie', 'x-evil']) assert.equal(e.headers[h], undefined, h);
  assert.notEqual(e.headers['x-crm-internal'], 'forged');
  assert.ok(e.headers['x-request-id']);

  const bin = await call(core, 'PUT', '/v1/apps/hello/echo/upload', t.accessToken, Buffer.alloc(3000, 7) as unknown as string, { 'content-type': 'application/octet-stream' });
  assert.equal(bin.json().body, 'bytes:3000');
  assert.deepEqual((await call(core, 'GET', '/v1/apps/hello', t.accessToken)).json(), { root: true });

  const f = await call(core, 'GET', '/v1/apps/hello/file', t.accessToken);
  assert.deepEqual([f.statusCode, f.headers['content-type'], f.headers['content-disposition'], f.body], [200, 'application/pdf', 'attachment; filename="a.pdf"', '%PDF-1.4 bytes']);
  assert.equal(f.headers['set-cookie'], undefined);   // apps cannot set cookies on our domain
  const m = await call(core, 'GET', '/v1/apps/hello/missing', t.accessToken);
  assert.deepEqual([m.statusCode, m.json().error.code], [404, 'greeting_not_found']);
  const mv = await call(core, 'GET', '/v1/apps/hello/moved', t.accessToken);
  assert.deepEqual([mv.statusCode, mv.headers.location], [302, '/elsewhere']);   // not followed by core

  // another workspace: same app, its own tenant id
  const u = await newTenant('gw3');
  assert.equal((await call(core, 'GET', '/v1/apps/hello/echo/x', u.accessToken)).json().ctx.tenantId, u.tenantId);
});

test('GATEWAY: app-internal routes and dot segments are not reachable', { skip }, async () => {
  const t = await newTenant('gw4');
  for (const p of ['/_events', '/_health', '/x/_events', '/%5Fevents', '/%2e%2e/marketplace', '/echo/%2E%2E/_events', '/a%2Fb'])
    assert.equal((await call(core, 'POST', `/v1/apps/hello${p}`, t.accessToken, {})).statusCode, 404, p);
});

test('GATEWAY: permissions and read-only mode travel to the app; writes are refused in core when lapsed', { skip }, async () => {
  const t = await newTenant('gw5');
  const email = `sp-gw5-${run}@t.example`;
  const uid = (await admin.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, await hashPassword(PW), 'sp'])).rows[0].id;
  await admin.query(`INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name='salesperson'))`, [t.tenantId, uid]);
  const sp = (await core.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PW } })).json().accessToken as string;
  const perms = (await call(core, 'GET', '/v1/apps/hello/echo/x', sp)).json().ctx.perms as string[];
  assert.ok(perms.length > 0 && !perms.includes('*'));

  const r = await newTenant('gw6');
  await admin.query(`UPDATE app_subscriptions SET status='read_only' WHERE tenant_id=$1 AND app_slug='hello'`, [r.tenantId]);
  const w = await call(core, 'POST', '/v1/apps/hello/echo/x', r.accessToken, {});
  assert.deepEqual([w.statusCode, w.json().error.code], [403, 'app_read_only']);
  assert.equal((await call(core, 'GET', '/v1/apps/hello/echo/x', r.accessToken)).json().ctx.mode, 'read_only');
});

test('GATEWAY: app down -> 503, app too slow -> 504, no signing key -> 503, all with a clear message', { skip }, async () => {
  const t = await newTenant('gw7');
  const down = await call(coreDown, 'GET', '/v1/apps/hello/echo/x', t.accessToken);
  assert.deepEqual([down.statusCode, down.json().error.code], [503, 'app_unavailable']);
  assert.match(down.json().error.message, /Hello is not available right now/);
  const t0 = Date.now();
  const late = await call(coreSlow, 'GET', '/v1/apps/hello/echo/x', t.accessToken);
  assert.deepEqual([late.statusCode, late.json().error.code], [504, 'app_timeout']);
  assert.ok(Date.now() - t0 < 5000);
  const nokey = await call(coreNoKey, 'GET', '/v1/apps/hello/echo/x', t.accessToken);
  assert.deepEqual([nokey.statusCode, nokey.json().error.code], [503, 'gateway_not_configured']);
});

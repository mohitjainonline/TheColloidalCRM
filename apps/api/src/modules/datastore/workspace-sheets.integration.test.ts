// D-Any phase 2: a Google Sheet for the WHOLE workspace. Same consent as an app's sheet (the subscriber's own Google
// account, drive.file), keyed on the workspace: every app that runs on Sheets keeps its tabs in that one spreadsheet; an
// app that cannot run on Sheets falls back (hosted, or refused when hosting is off). Disconnecting needs confirmation and
// revokes Google's access. A fake Google answers OAuth, Sheets and revoke calls; core's routes, vault and state are real.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import { generateKeyPair, signToken } from '@crm/app-sdk';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { GOOGLE_SCOPE } from './google.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const helloKeys = generateKeyPair(), stockKeys = generateKeyPair(), coreKeys = generateKeyPair();
const REDIRECT = 'https://one.example.com/api/v1/data-stores/google/callback';

const calls: string[] = [];
let n = 0;
const fakeGoogle = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input); calls.push(url);
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (url === 'https://oauth2.googleapis.com/token') {
    const f = new URLSearchParams(String(init?.body ?? ''));
    if (f.get('grant_type') === 'authorization_code') return json(200, { access_token: `at-${++n}`, expires_in: 3599, scope: GOOGLE_SCOPE, refresh_token: `rt-${f.get('code')}` });
    return json(200, { access_token: `at-r-${++n}`, expires_in: 3599, scope: GOOGLE_SCOPE });
  }
  if (url === 'https://sheets.googleapis.com/v4/spreadsheets') return json(200, { spreadsheetId: `wsheet-${n}`, spreadsheetUrl: `https://docs.google.com/spreadsheets/d/wsheet-${n}/edit` });
  if (url.startsWith('https://oauth2.googleapis.com/revoke')) return new Response('', { status: 200 });
  return json(404, { error: 'unexpected call ' + url });
}) as typeof fetch;

let app: FastifyInstance; let legacy: FastifyInstance; let admin: Pool;
before(async () => {
  if (!enabled) return;
  const base = loadConfig();
  admin = createPool(base.DATABASE_ADMIN_URL!, 4);
  const config = { ...base, DEV_APPS: 'hello,demo-stock', CORE_SIGNING_KEY: coreKeys.privateKey, MASTER_DATA_IN_NEW: 'app' as const,
    APP_PUBLIC_KEYS: `hello=${Buffer.from(helloKeys.publicKey).toString('base64')},demo-stock=${Buffer.from(stockKeys.publicKey).toString('base64')}`,
    GOOGLE_CLIENT_ID: 'client-123.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'secret-xyz', GOOGLE_REDIRECT_URL: REDIRECT };
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 4), adminPool: admin, otpSender: { async send() {} }, googleFetch: fakeGoogle });
  legacy = await buildApp({ config: { ...config, MASTER_DATA_IN_NEW: 'core' as const }, pool: createPool(config.DATABASE_URL, 2), adminPool: admin, otpSender: { async send() {} }, googleFetch: fakeGoogle });
});
after(async () => { if (app) await app.close(); if (legacy) await legacy.close(); if (admin) await admin.end(); });

type Auth = { accessToken: string; tenantId: string };
const call = (a: FastifyInstance, method: 'GET' | 'POST' | 'DELETE', url: string, tok?: string, payload?: unknown) =>
  a.inject({ method, url, payload: payload as object, headers: tok ? { authorization: `Bearer ${tok}` } : {} });
async function newTenant(a: FastifyInstance, name: string): Promise<Auth> {
  const r = await a.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: 'correct-horse-battery', fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json() as Auth;
  for (const slug of ['hello', 'demo-stock']) await call(a, 'POST', `/v1/marketplace/apps/${slug}/subscribe`, t.accessToken, {});
  return t;
}
const storeOf = (t: Auth, slug: 'hello' | 'demo-stock') => app.inject({ method: 'GET', url: `/internal/datastores/${slug}`,
  headers: { authorization: `Bearer ${signToken((slug === 'hello' ? helloKeys : stockKeys).privateKey, { iss: `app:${slug}`, sub: `app:${slug}`, aud: 'core', tid: t.tenantId })}` } });

test('WORKSPACE SHEET: consent keyed on the workspace; Sheets apps use the one spreadsheet, others fall back; disconnect needs confirmation and revokes', { skip }, async () => {
  const t = await newTenant(app, 'wsg');
  const info0 = (await call(app, 'GET', '/v1/data-store', t.accessToken)).json();
  assert.deepEqual([info0.googleSheetsAvailable, info0.sheetsMaxRowsPerTab, info0.store], [true, 20000, null]);
  const s = await call(app, 'POST', '/v1/data-store/google', t.accessToken, {});
  assert.equal(s.statusCode, 200, s.body);
  const url = new URL(s.json().url);
  assert.equal(url.searchParams.get('scope'), GOOGLE_SCOPE);
  const state = url.searchParams.get('state')!;
  assert.equal((await admin.query('SELECT app_slug, purpose FROM oauth_states WHERE id=$1', [state])).rows[0].app_slug, null);
  const back = await call(app, 'GET', `/v1/data-stores/google/callback?state=${state}&code=wcode-${run}`);
  assert.equal(back.statusCode, 302);
  assert.equal(back.headers.location, 'https://one.example.com/app/settings?sheet=connected&scope=workspace#data');
  // the state is single-use
  assert.match(String((await call(app, 'GET', `/v1/data-stores/google/callback?state=${state}&code=again`)).headers.location), /sheet=error/);

  const info = (await call(app, 'GET', '/v1/data-store', t.accessToken)).json();
  assert.deepEqual([info.store.engine, info.store.host, info.store.status], ['sheets', 'sheets.googleapis.com', 'connected']);
  const row = (await admin.query(`SELECT secret_enc FROM data_stores WHERE tenant_id=$1 AND app_slug IS NULL AND kind='byodb'`, [t.tenantId])).rows[0];
  assert.ok(!row.secret_enc.toString('latin1').includes(`rt-wcode-${run}`));   // sealed in the vault
  assert.equal((await call(app, 'POST', '/v1/data-store/google', t.accessToken, {})).json().error.code, 'datastore_exists');
  assert.equal((await call(app, 'POST', '/v1/data-store/check', t.accessToken)).json().ok, true);

  // an app that runs on Sheets gets the workspace spreadsheet (access token only); one that cannot is refused (no hosting here)
  const h = await storeOf(t, 'hello');
  assert.equal(h.statusCode, 200, h.body);
  const cfg = h.json();
  assert.deepEqual([cfg.engine, cfg.scope, cfg.connection.spreadsheetId], ['sheets', 'workspace', info.store.database_name]);
  assert.ok(!h.body.includes('rt-'));
  const ds = await storeOf(t, 'demo-stock');
  assert.deepEqual([ds.statusCode, ds.json().error.code], [409, 'engine_not_supported']);

  // disconnect: guarded, then Google forgets the grant; the spreadsheet stays in their Drive
  assert.equal((await call(app, 'DELETE', '/v1/data-store', t.accessToken)).json().error.code, 'disconnect_needs_confirmation');
  const before = calls.filter((c) => c.startsWith('https://oauth2.googleapis.com/revoke')).length;
  assert.equal((await call(app, 'DELETE', '/v1/data-store?confirm=start_empty', t.accessToken)).statusCode, 204);
  assert.equal(calls.filter((c) => c.startsWith('https://oauth2.googleapis.com/revoke')).length, before + 1);
  assert.equal((await call(app, 'GET', '/v1/data-store', t.accessToken)).json().store, null);
});

test('WORKSPACE SHEET: refused while customers and products are still in core', { skip }, async () => {
  const t = await newTenant(legacy, 'wsgold');
  const r = await call(legacy, 'POST', '/v1/data-store/google', t.accessToken, {});
  assert.deepEqual([r.statusCode, r.json().error.code], [409, 'master_data_in_core']);
});

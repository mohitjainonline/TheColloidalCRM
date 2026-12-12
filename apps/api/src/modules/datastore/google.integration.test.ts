// Integration tests (P22): Google Sheets as an app's store. A fake Google answers OAuth, Sheets and revoke calls; core's
// routes, the vault, the single-use state and the store resolution for the app are real.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import { generateKeyPair, signToken } from '@crm/app-sdk';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { hashPassword } from '../identity/password.js';
import { GOOGLE_SCOPE } from './google.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const appKeys = generateKeyPair(), coreKeys = generateKeyPair();
const REDIRECT = 'https://one.example.com/api/v1/data-stores/google/callback';

// ---------------------------------------------------------------- fake Google
const calls: { url: string; body: string }[] = [];
let tokenMode: 'ok' | 'invalid_grant' | 'no_refresh' = 'ok';
let sheetsMode: 'ok' | 'disabled' | 'other' = 'ok';
let n = 0;
const fakeGoogle = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input); const body = String(init?.body ?? '');
  calls.push({ url, body });
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (url === 'https://oauth2.googleapis.com/token') {
    const f = new URLSearchParams(body);
    if (tokenMode === 'invalid_grant') return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
    if (f.get('grant_type') === 'authorization_code') return json(200, { access_token: `at-code-${++n}`, expires_in: 3599, scope: GOOGLE_SCOPE, token_type: 'Bearer', ...(tokenMode === 'no_refresh' ? {} : { refresh_token: `rt-${f.get('code')}` }) });
    return json(200, { access_token: `at-refresh-${++n}`, expires_in: 3599, scope: GOOGLE_SCOPE, token_type: 'Bearer' });
  }
  if (url === 'https://sheets.googleapis.com/v4/spreadsheets' && sheetsMode === 'disabled') return json(403, { error: { code: 403, status: 'PERMISSION_DENIED', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED' }] } });
  if (url === 'https://sheets.googleapis.com/v4/spreadsheets' && sheetsMode === 'other') return json(500, { error: { code: 500, status: 'INTERNAL' } });
  if (url === 'https://sheets.googleapis.com/v4/spreadsheets') return json(200, { spreadsheetId: `sheet-${n}`, spreadsheetUrl: `https://docs.google.com/spreadsheets/d/sheet-${n}/edit` });
  if (url.startsWith('https://oauth2.googleapis.com/revoke')) return new Response('', { status: 200 });
  return json(404, { error: 'unexpected call ' + url });
}) as typeof fetch;

let app: FastifyInstance; let admin: Pool; let off: FastifyInstance;
before(async () => {
  if (!enabled) return;
  const base = loadConfig();
  admin = createPool(base.DATABASE_ADMIN_URL!, 4);
  const config = { ...base, DEV_APPS: 'hello,demo-stock', CORE_SIGNING_KEY: coreKeys.privateKey, APP_PUBLIC_KEYS: `hello=${Buffer.from(appKeys.publicKey).toString('base64')}`,
    GOOGLE_CLIENT_ID: 'client-123.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'secret-xyz', GOOGLE_REDIRECT_URL: REDIRECT };
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 6), adminPool: admin, otpSender: { async send() {} }, googleFetch: fakeGoogle });
  off = await buildApp({ config: { ...config, GOOGLE_CLIENT_ID: undefined }, pool: createPool(config.DATABASE_URL, 2), adminPool: admin, otpSender: { async send() {} }, googleFetch: fakeGoogle });
});
after(async () => { if (app) await app.close(); if (off) await off.close(); if (admin) await admin.end(); });

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, tok?: string, payload?: unknown, a: FastifyInstance = app) =>
  a.inject({ method, url, payload: payload as object, headers: tok ? { authorization: `Bearer ${tok}` } : {} });
async function newTenant(name: string): Promise<Auth> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json() as Auth;
  await call('POST', '/v1/marketplace/apps/hello/subscribe', t.accessToken, {});
  return t;
}
/** what the hello app container sees when it asks core for its store */
const storeOf = (t: Auth) => app.inject({ method: 'GET', url: '/internal/datastores/hello',
  headers: { authorization: `Bearer ${signToken(appKeys.privateKey, { iss: 'app:hello', sub: 'app:hello', aud: 'core', tid: t.tenantId })}` } });
async function connect(t: Auth, code = `code-${t.tenantId.slice(0, 8)}`) {
  const s = await call('POST', '/v1/data-stores/apps/hello/google', t.accessToken, {});
  assert.equal(s.statusCode, 200, s.body);
  const url = new URL(s.json().url);
  return { url, state: url.searchParams.get('state')!, back: await call('GET', `/v1/data-stores/google/callback?state=${url.searchParams.get('state')}&code=${code}`) };
}

test('GOOGLE SHEET: consent asks only drive.file with offline access; the callback makes the spreadsheet and keeps the token in the vault', { skip }, async () => {
  const t = await newTenant('gs1');
  const { url, state, back } = await connect(t);
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.deepEqual(['scope', 'access_type', 'prompt', 'redirect_uri', 'response_type', 'client_id'].map((k) => url.searchParams.get(k)),
    [GOOGLE_SCOPE, 'offline', 'consent', REDIRECT, 'code', 'client-123.apps.googleusercontent.com']);
  assert.equal(back.statusCode, 302);
  assert.equal(back.headers.location, 'https://one.example.com/app/apps?sheet=connected&app=hello');
  const row = (await admin.query(`SELECT engine, host, database_name, secret_enc, status, app_slug FROM data_stores WHERE tenant_id=$1 AND app_slug='hello'`, [t.tenantId])).rows[0];
  assert.deepEqual([row.engine, row.host, row.status, row.app_slug], ['sheets', 'sheets.googleapis.com', 'connected', 'hello']);
  assert.match(row.database_name, /^sheet-\d+$/);
  assert.ok(!row.secret_enc.includes(Buffer.from('rt-code-')), 'refresh token stored in plaintext');
  const created = calls.filter((c) => c.url === 'https://sheets.googleapis.com/v4/spreadsheets').at(-1)!;
  const sheet = JSON.parse(created.body);
  assert.match(sheet.properties.title, /^One – Hello – gs1 Co /);
  assert.equal(sheet.sheets[0].properties.title, '_meta');
  // the state is single use
  const again = await call('GET', `/v1/data-stores/google/callback?state=${state}&code=x`);
  assert.equal(again.headers.location, 'https://one.example.com/app/apps?sheet=error&reason=oauth_state_invalid');
  assert.equal((await call('GET', '/v1/data-stores', t.accessToken)).json().apps[0].engine, 'sheets');
});

test('GOOGLE SHEET: the app gets the spreadsheet and a short-lived access token (never the refresh token), refreshed by core and cached', { skip }, async () => {
  const t = await newTenant('gs2');
  await connect(t);
  const before = calls.length;
  const s1 = await storeOf(t);
  assert.equal(s1.statusCode, 200, s1.body);
  const cfg = s1.json();
  assert.deepEqual([cfg.engine, cfg.scope], ['sheets', 'app']);
  assert.match(cfg.connection.spreadsheetId, /^sheet-\d+$/);
  assert.match(cfg.connection.accessToken, /^at-refresh-/);
  assert.ok(cfg.connection.expiresAt > Date.now() + 50 * 60_000);
  assert.ok(!s1.body.includes('rt-'), 'refresh token reached the app');
  const refresh = calls.slice(before).find((c) => c.url === 'https://oauth2.googleapis.com/token')!;
  assert.deepEqual([new URLSearchParams(refresh.body).get('grant_type'), new URLSearchParams(refresh.body).get('refresh_token')], ['refresh_token', `rt-code-${t.tenantId.slice(0, 8)}`]);
  const s2 = (await storeOf(t)).json();
  assert.equal(s2.connection.accessToken, cfg.connection.accessToken);                      // cached: no second call to Google
  assert.equal(calls.slice(before).filter((c) => c.url.endsWith('/token')).length, 1);
});

test('GOOGLE SHEET: access removed at Google -> the store shows an error and the app gets 503; disconnect revokes; the sheet stays theirs', { skip }, async () => {
  const t = await newTenant('gs3');
  await connect(t);
  tokenMode = 'invalid_grant';
  try {
    const r = await storeOf(t);
    assert.deepEqual([r.statusCode, r.json().error.code], [503, 'datastore_unavailable']);
    const row = (await admin.query(`SELECT status, last_error FROM data_stores WHERE tenant_id=$1 AND app_slug='hello'`, [t.tenantId])).rows[0];
    assert.deepEqual([row.status, row.last_error], ['error', 'Google access was removed. Connect the Google Sheet again.']);
  } finally { tokenMode = 'ok'; }
  const del = await call('DELETE', '/v1/data-stores/apps/hello', t.accessToken);
  assert.equal(del.statusCode, 204);
  const revoke = calls.filter((c) => c.url.startsWith('https://oauth2.googleapis.com/revoke')).at(-1)!;
  assert.equal(new URL(revoke.url).searchParams.get('token'), `rt-code-${t.tenantId.slice(0, 8)}`);
  assert.equal((await admin.query(`SELECT secret_enc FROM data_stores WHERE tenant_id=$1 AND app_slug='hello'`, [t.tenantId])).rows[0].secret_enc, null);
});

test('GOOGLE SHEET rules: only apps that support Sheets, only admins, one store per app, a stale or foreign state is refused, Google not set up -> hidden', { skip }, async () => {
  const t = await newTenant('gs4');
  // every product app runs on a Sheet since R8; a (developer) app that declares only databases is refused
  const inv = await call('POST', '/v1/data-stores/apps/demo-stock/google', t.accessToken, {});
  assert.deepEqual([inv.statusCode, inv.json().error.code], [422, 'engine_not_supported']);
  const email = `sp-gs4-${run}@t.example`;
  const u = (await admin.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, await hashPassword(PW), 'sp'])).rows[0];
  await admin.query(`INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name='salesperson'))`, [t.tenantId, u.id]);
  const sp = (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PW } })).json().accessToken;
  assert.equal((await call('POST', '/v1/data-stores/apps/hello/google', sp, {})).statusCode, 403);

  const first = await connect(t);
  assert.equal(first.back.headers.location, 'https://one.example.com/app/apps?sheet=connected&app=hello');
  assert.equal((await call('POST', '/v1/data-stores/apps/hello/google', t.accessToken, {})).json().error.code, 'datastore_exists');

  const u2 = await newTenant('gs5');
  const s = new URL((await call('POST', '/v1/data-stores/apps/hello/google', u2.accessToken, {})).json().url).searchParams.get('state')!;
  await admin.query(`UPDATE oauth_states SET expires_at = now() - interval '1 second' WHERE id=$1`, [s]);
  assert.equal((await call('GET', `/v1/data-stores/google/callback?state=${s}&code=c`)).headers.location, 'https://one.example.com/app/apps?sheet=error&reason=oauth_state_invalid');
  assert.equal((await call('GET', `/v1/data-stores/google/callback?state=${s}&error=access_denied`)).headers.location, 'https://one.example.com/app/apps?sheet=error&reason=access_denied');

  tokenMode = 'no_refresh';
  try { assert.equal((await connect(u2)).back.headers.location, 'https://one.example.com/app/apps?sheet=error&reason=google_no_refresh_token'); }
  finally { tokenMode = 'ok'; }

  // Sheets API not enabled in the Google Cloud project -> a clear reason, not a generic failure; nothing saved
  sheetsMode = 'disabled';
  try { assert.equal((await connect(u2)).back.headers.location, 'https://one.example.com/app/apps?sheet=error&reason=google_sheets_api_disabled'); }
  finally { sheetsMode = 'ok'; }
  sheetsMode = 'other';
  try { assert.equal((await connect(u2)).back.headers.location, 'https://one.example.com/app/apps?sheet=error&reason=google_sheet_failed'); }
  finally { sheetsMode = 'ok'; }
  assert.equal((await admin.query(`SELECT 1 FROM data_stores WHERE tenant_id=$1`, [u2.tenantId])).rowCount, 0);

  assert.equal((await call('GET', '/v1/data-stores', t.accessToken, undefined, off)).json().googleSheetsAvailable, false);
  assert.equal((await call('POST', '/v1/data-stores/apps/hello/google', t.accessToken, {}, off)).json().error.code, 'google_not_configured');
});

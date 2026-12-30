// Integration tests (N4): core's doors for the Leads app — the webhook link and the public form are handed to the app
// for the right business only; the team list for apps (scope core:team_read); Facebook Pages connected in Facebook's
// window (signed state, Page tokens only in the vault, Page subscribed to leadgen); Meta's leadgen webhook read with the
// Page token and handed to the app. The Leads app and Meta are stand-ins (the app itself has its own tests).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import { generateKeyPair, signToken } from '@crm/app-sdk';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { signState } from './routes.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const coreKeys = generateKeyPair(), leadsKeys = generateKeyPair(), custKeys = generateKeyPair();
const APP_ID = '123456789012', LEADS_CONFIG = '998877665544', SECRET = 'meta-app-secret-for-tests';

const appCalls: { op: string; body: Record<string, unknown> }[] = [];
let appAnswer: (op: string, body: Record<string, unknown>) => { status: number; json: unknown } = () => ({ status: 200, json: { ok: true } });
const appFetch = (async (input: string | URL, init?: RequestInit) => {
  const u = new URL(String(input));
  const op = u.pathname.replace('/_api/', '');
  const raw = init?.body instanceof Uint8Array ? Buffer.from(init.body).toString() : String(init?.body ?? '{}');
  const body = JSON.parse(raw || '{}');
  appCalls.push({ op, body });
  const a = appAnswer(op, body);
  return new Response(JSON.stringify(a.json), { status: a.status, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
const metaCalls: { url: string; method: string }[] = [];
const metaFetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input); const method = init?.method ?? 'GET';
  metaCalls.push({ url, method });
  const j = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
  if (url.includes('/oauth/access_token') && url.includes('code=good-code')) return j({ access_token: 'USER-SHORT' });
  if (url.includes('/oauth/access_token') && url.includes('fb_exchange_token=USER-SHORT')) return j({ access_token: 'USER-LONG' });
  if (url.includes('/oauth/access_token')) return j({ error: { code: 100, message: 'bad code' } }, 400);
  if (url.includes('/me/accounts') && url.includes('USER-LONG')) return j({ data: [{ id: '111222333', name: 'Colloidal Paints', access_token: 'PAGE-TOKEN-1' }] });
  if (url.includes('/111222333/subscribed_apps')) return j({ success: true });
  if (url.includes('/55566677788?fields=') && url.includes('PAGE-TOKEN-1')) return j({ created_time: '2026-12-16T09:00:00+0000', field_data: [{ name: 'full_name', values: ['Neha Arora'] }, { name: 'phone_number', values: ['+919811100040'] }] });
  return j({ error: { code: 803, message: 'unknown' } }, 404);
}) as typeof fetch;

let app: FastifyInstance; let admin: Pool; let masterKey = '';
before(async () => {
  if (!enabled) return;
  const base = loadConfig();
  masterKey = base.MASTER_KEY;
  admin = createPool(base.DATABASE_ADMIN_URL!, 3);
  const config = { ...base, CORE_SIGNING_KEY: coreKeys.privateKey, APP_PUBLIC_KEYS: `leads=${Buffer.from(leadsKeys.publicKey).toString('base64')},customers=${Buffer.from(custKeys.publicKey).toString('base64')}`,
    META_APP_ID: APP_ID, META_APP_SECRET: SECRET, META_LEADS_CONFIG_ID: LEADS_CONFIG, PUBLIC_APP_URL: 'https://one.example.com' };
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 3), adminPool: admin, otpSender: { async send() {} }, appFetch, metaFetch });
});
after(async () => { if (app) await app.close(); if (admin) await admin.end(); });

async function business(name: string) {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: `${name} Owner`, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json() as { accessToken: string; tenantId: string };
  const uid = (await admin.query<{ user_id: string }>('SELECT user_id FROM memberships WHERE tenant_id=$1', [t.tenantId])).rows[0]!.user_id;
  return { ...t, uid };
}
const asApp = (key: Parameters<typeof signToken>[0], slug: string, tid: string, uid?: string) => ({ authorization: `Bearer ${signToken(key, { iss: `app:${slug}`, sub: `app:${slug}`, aud: 'core', tid, ...(uid ? { uid } : {}) })}` });

test('LEADS DOORS: the webhook link and the public form reach the Leads app of that business only, raw body kept, HTML locked down', { skip }, async () => {
  const b = await business('ldoor');
  appCalls.length = 0;
  const SRC = '0190d6a0-0000-7000-8000-000000000001', FORM = '0190d6a0-0000-7000-8000-000000000002';
  appAnswer = (op) => op === 'hook' ? { status: 200, json: { received: 1, leads: [{ number: 'LD-00001', duplicate: false }] } } : { status: 200, json: { ok: true } };
  const raw = '{"name":"Ravi","phone":"9811100001"}';
  const r = await app.inject({ method: 'POST', url: `/public/leads/${b.tenantId}/hook/${SRC}?token=tok-123`, payload: raw, headers: { 'content-type': 'application/json', 'x-one-signature': 't=1,v1=abc' } });
  assert.equal(r.statusCode, 201, r.body);
  assert.equal(r.json().leads[0].number, 'LD-00001');
  assert.deepEqual([appCalls[0]!.op, appCalls[0]!.body.sourceId, appCalls[0]!.body.token, appCalls[0]!.body.body, appCalls[0]!.body.signature], ['hook', SRC, 'tok-123', raw, 't=1,v1=abc']);
  const form = await app.inject({ method: 'POST', url: `/public/leads/${b.tenantId}/hook/${SRC}`, payload: 'name=A&phone=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(appCalls.at(-1)!.body.body, 'name=A&phone=1'); assert.equal(form.statusCode, 201);
  // GET (Exotel Passthru, JustDial): the query (without the token) is the request; a provider-shaped source answers 200
  appAnswer = () => ({ status: 200, json: { received: 1, leads: [{ number: 'LD-00002', duplicate: false }], code: 200 } });
  const get = await app.inject({ method: 'GET', url: `/public/leads/${b.tenantId}/hook/${SRC}?token=tok-9&CallSid=c1&CallFrom=09876543210` });
  assert.equal(get.statusCode, 200, get.body);
  assert.equal(get.json().code, undefined);
  assert.deepEqual([appCalls.at(-1)!.body.token, appCalls.at(-1)!.body.body, appCalls.at(-1)!.body.query], ['tok-9', '', { CallSid: 'c1', CallFrom: '09876543210' }]);
  appAnswer = (op) => op === 'hook' ? { status: 200, json: { received: 1, leads: [{ number: 'LD-00001', duplicate: false }] } } : { status: 200, json: { ok: true } };
  // unknown business / not a uuid: 404, the app is not asked
  const n = appCalls.length;
  assert.equal((await app.inject({ method: 'POST', url: `/public/leads/0190d6a0-0000-7000-8000-00000000dead/hook/${SRC}?token=x`, payload: raw, headers: { 'content-type': 'application/json' } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: `/public/leads/nope/hook/${SRC}`, payload: raw, headers: { 'content-type': 'application/json' } })).statusCode, 404);
  assert.equal(appCalls.length, n);
  // the app's answer keeps its status (a wrong token)
  appAnswer = () => ({ status: 404, json: { error: { code: 'not_found', message: 'Unknown webhook link' } } });
  assert.equal((await app.inject({ method: 'POST', url: `/public/leads/${b.tenantId}/hook/${SRC}?token=bad`, payload: raw, headers: { 'content-type': 'application/json' } })).statusCode, 404);

  // the public form: the page as HTML (no script allowed), entries parsed from the form post (several values kept)
  appAnswer = (op) => op === 'form_page' ? { status: 200, json: { html: '<!doctype html><form>ok</form>' } } : { status: 200, json: { html: '<p>Thank you</p>' } };
  const page = await app.inject({ method: 'GET', url: `/public/leads/${b.tenantId}/form/${FORM}` });
  assert.equal(page.statusCode, 200);
  assert.match(String(page.headers['content-type']), /text\/html/);
  assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);
  assert.equal(appCalls.at(-1)!.body.action, `https://one.example.com/api/public/leads/${b.tenantId}/form/${FORM}`);
  assert.doesNotMatch(String(page.headers['content-security-policy']), /script-src/);
  // conditional fields: only the app's one fixed script, by its hash; anything that is not a sha256 hash is ignored
  const HASH = `sha256-${'A'.repeat(43)}=`;
  appAnswer = (op) => op === 'form_page' ? { status: 200, json: { html: '<!doctype html><form>ok</form><script>x</script>', scriptHash: HASH } } : { status: 200, json: { html: '<p>Thank you</p>' } };
  const withJs = await app.inject({ method: 'GET', url: `/public/leads/${b.tenantId}/form/${FORM}` });
  assert.match(String(withJs.headers['content-security-policy']), new RegExp(`script-src '${HASH.replace(/[+/=]/g, '\\$&')}';`));
  assert.doesNotMatch(String(withJs.headers['content-security-policy']), /script-src[^;]*unsafe/);
  appAnswer = (op) => op === 'form_page' ? { status: 200, json: { html: '<form>ok</form>', scriptHash: "'unsafe-inline'" } } : { status: 200, json: { html: '<p>Thank you</p>' } };
  assert.doesNotMatch(String((await app.inject({ method: 'GET', url: `/public/leads/${b.tenantId}/form/${FORM}` })).headers['content-security-policy']), /script-src/);
  const sent = await app.inject({ method: 'POST', url: `/public/leads/${b.tenantId}/form/${FORM}`, payload: 'name=Neha&phone=9811100002&needs=Primer&needs=Paint&website=', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(sent.statusCode, 200);
  assert.deepEqual(appCalls.at(-1)!.body.fields, { name: 'Neha', phone: '9811100002', needs: ['Primer', 'Paint'], website: '' });
  appAnswer = () => ({ status: 400, json: { error: { code: 'field_required', message: 'Site type is required' } } });
  const bad = await app.inject({ method: 'POST', url: `/public/leads/${b.tenantId}/form/${FORM}`, payload: 'name=X', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.body, /Site type is required/);

  // a call started from a lead's page: the provider's status callback (JSON) reaches call_status with the per-call secret
  const SESS = '0190d6a0-0000-7000-8000-000000000003';
  appAnswer = (op) => op === 'call_status' ? { status: 200, json: { ok: true, outcome: 'connected', code: 200 } } : { status: 200, json: {} };
  const cb = '{"CallSid":"exo-1","Status":"completed","ConversationDuration":42}';
  const st = await app.inject({ method: 'POST', url: `/public/leads/${b.tenantId}/call/${SESS}?k=secret-1`, payload: cb, headers: { 'content-type': 'application/json' } });
  assert.deepEqual([st.statusCode, st.json()], [200, { ok: true }]);
  assert.deepEqual([appCalls.at(-1)!.op, appCalls.at(-1)!.body.sessionId, appCalls.at(-1)!.body.key, appCalls.at(-1)!.body.body, appCalls.at(-1)!.body.contentType], ['call_status', SESS, 'secret-1', cb, 'application/json']);
  appAnswer = () => ({ status: 404, json: { error: { code: 'not_found', message: 'Unknown call' } } });
  assert.equal((await app.inject({ method: 'POST', url: `/public/leads/${b.tenantId}/call/${SESS}?k=wrong`, payload: cb, headers: { 'content-type': 'application/json' } })).statusCode, 404);
  const m = appCalls.length;
  assert.equal((await app.inject({ method: 'POST', url: `/public/leads/${b.tenantId}/call/not-a-uuid?k=x`, payload: cb, headers: { 'content-type': 'application/json' } })).statusCode, 404);
  assert.equal(appCalls.length, m);
});

test('TEAM FOR APPS: the business\'s active members with reporting line and teams, for apps with core:team_read only', { skip }, async () => {
  const b = await business('lteam');
  const r = await app.inject({ method: 'GET', url: '/internal/core/team', headers: asApp(leadsKeys.privateKey, 'leads', b.tenantId) });
  assert.equal(r.statusCode, 200, r.body);
  const me = r.json().members.find((m: { userId: string }) => m.userId === b.uid);
  assert.deepEqual([me.role, me.active, me.reportsTo, me.teamIds], ['owner', true, null, []]);
  assert.deepEqual(r.json().teams, []);
  assert.equal((await app.inject({ method: 'GET', url: '/internal/core/team', headers: asApp(custKeys.privateKey, 'customers', b.tenantId) })).json().error.code, 'forbidden_scope');
});

test('FACEBOOK LEAD ADS: connect in Facebook\'s window (signed state), Page token only in the vault, Page subscribed; leadgen webhook read with it and handed over', { skip }, async () => {
  const b = await business('lfb');
  const cu = await app.inject({ method: 'GET', url: '/internal/core/facebook-pages/connect-url', headers: asApp(leadsKeys.privateKey, 'leads', b.tenantId, b.uid) });
  const url = new URL(cu.json().url);
  assert.deepEqual([url.hostname, url.searchParams.get('client_id'), url.searchParams.get('config_id'), url.searchParams.get('redirect_uri')],
    ['www.facebook.com', APP_ID, LEADS_CONFIG, 'https://one.example.com/api/v1/leads/facebook/callback']);
  // a made-up or old state goes nowhere; a cancelled window says so
  const forged = await app.inject({ method: 'GET', url: `/v1/leads/facebook/callback?code=good-code&state=${encodeURIComponent('eyJ0IjoieCJ9.bad')}` });
  assert.equal(forged.headers.location, 'https://one.example.com/app/x/leads/sources/fb-expired');
  const state = signState(masterKey, b.tenantId, b.uid);
  assert.equal((await app.inject({ method: 'GET', url: `/v1/leads/facebook/callback?error=access_denied&state=${encodeURIComponent(state)}` })).headers.location, 'https://one.example.com/app/x/leads/sources/fb-cancelled');
  const ok = await app.inject({ method: 'GET', url: `/v1/leads/facebook/callback?code=good-code&state=${encodeURIComponent(state)}` });
  assert.equal(ok.headers.location, 'https://one.example.com/app/x/leads/sources/fb-ok');
  const row = (await admin.query<{ id: string; secret_enc: Buffer; label: string; status: string }>(`SELECT id, secret_enc, label, status FROM connections WHERE tenant_id=$1 AND provider='facebook_page' AND external_account_id='111222333'`, [b.tenantId])).rows[0]!;
  assert.deepEqual([row.label, row.status], ['Colloidal Paints', 'connected']);
  assert.ok(!row.secret_enc.toString('latin1').includes('PAGE-TOKEN-1'), 'Page token stored in plaintext');
  assert.ok(metaCalls.some((c) => c.method === 'POST' && c.url.includes('/111222333/subscribed_apps?subscribed_fields=leadgen')));
  const list = await app.inject({ method: 'GET', url: '/internal/core/facebook-pages', headers: asApp(leadsKeys.privateKey, 'leads', b.tenantId) });
  assert.deepEqual(list.json().data.map((p: { pageId: string }) => p.pageId), ['111222333']);
  // another business cannot take the same Page
  const other = await business('lfb2');
  await app.inject({ method: 'GET', url: `/v1/leads/facebook/callback?code=good-code&state=${encodeURIComponent(signState(masterKey, other.tenantId, other.uid))}` });
  assert.equal((await admin.query(`SELECT 1 FROM connections WHERE tenant_id=$1 AND provider='facebook_page'`, [other.tenantId])).rowCount, 0);

  // Meta's leadgen webhook (signed with the app secret): read with the Page token, handed to the Leads app
  appCalls.length = 0;
  appAnswer = () => ({ status: 200, json: { status: 'created', number: 'LD-00007' } });
  const hook = JSON.stringify({ object: 'page', entry: [{ id: '111222333', time: 1, changes: [{ field: 'leadgen', value: { leadgen_id: '55566677788', page_id: '111222333', form_id: '444', created_time: 1 } }, { field: 'leadgen', value: { leadgen_id: '1', page_id: '999999999', form_id: '1' } }] }] });
  const sig = `sha256=${createHmac('sha256', SECRET).update(hook).digest('hex')}`;
  assert.equal((await app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: hook, headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' } })).statusCode, 401);
  const w = await app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: hook, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig } });
  assert.equal(w.statusCode, 200, w.body);
  assert.deepEqual(w.json().leadgen, { handled: 1, ignored: 1 });
  const fl = appCalls.find((c) => c.op === 'facebook_lead')!;
  assert.deepEqual([fl.body.pageId, fl.body.pageName, fl.body.leadgenId, (fl.body.fieldData as { name: string }[])[0]!.name], ['111222333', 'Colloidal Paints', '55566677788', 'full_name']);

  // disconnect: Meta told to stop (best effort), the token is gone
  const del = await app.inject({ method: 'DELETE', url: '/internal/core/facebook-pages/111222333', headers: asApp(leadsKeys.privateKey, 'leads', b.tenantId, b.uid) });
  assert.equal(del.statusCode, 200, del.body);
  assert.ok(metaCalls.some((c) => c.method === 'DELETE' && c.url.includes('/111222333/subscribed_apps')));
  const gone = (await admin.query<{ status: string; secret_enc: Buffer | null }>(`SELECT status, secret_enc FROM connections WHERE id=$1`, [row.id])).rows[0]!;
  assert.deepEqual([gone.status, gone.secret_enc], ['disconnected', null]);
});

// N12 One Team app (core): the APK update check; phones register with consent and get a device key; call tracking is
// off until an admin turns it on; call log sync is idempotent per person + phone + call id; numbers are matched to a lead
// the person sees (Leads app stand-in) or a customer they see (core's customers, with a timeline note), else kept in the
// Calls list (private numbers too); whose calls someone sees follows "Kya dikhe" → Phone calls; a lead from an unknown
// number; recordings go to the business's own Google Drive (fake Drive; One keeps only the file id) and are linked to the
// lead's call; consent off / phone removed stop the sync; push through a fake Firebase reaches exactly the people who see
// the notification in the bell and drops tokens Firebase no longer knows; businesses never mix.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import { buildApp } from '../../app.js';
import { hashPassword } from '../identity/password.js';
import { notify, pushesSettled } from '../notifications/routes.js';
import { normPhone, sniffAudio, type LeadsCalls } from './routes.js';
import { parseServiceAccount } from './push.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const REDIRECT = 'https://one.example.com/api/v1/data-stores/google/callback';

// ---------------------------------------------------------------- a fake Google (OAuth + Drive)
const drive = new Map<string, { name: string; parents: string[]; mime: string; data: Buffer }>();
const folders = new Map<string, string>();
let n = 0;
const fakeGoogle = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (url === 'https://oauth2.googleapis.com/token') {
    const f = new URLSearchParams(String(init?.body));
    return json(200, { access_token: `at-${++n}`, expires_in: 3599, scope: 'https://www.googleapis.com/auth/drive.file', ...(f.get('grant_type') === 'authorization_code' ? { refresh_token: `rt-${f.get('code')}` } : {}) });
  }
  if (url.startsWith('https://oauth2.googleapis.com/revoke')) return new Response('', { status: 200 });
  if (url.startsWith('https://www.googleapis.com/drive/v3/files?fields=id') && init?.method === 'POST') {
    const b = JSON.parse(String(init.body)); const id = `folder-${++n}`; folders.set(id, b.name);
    return json(200, { id, webViewLink: `https://drive.google.com/drive/folders/${id}` });
  }
  if (url === 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id') {
    const raw = Buffer.from(init!.body as Buffer); const boundary = /boundary=(.+)$/.exec(String((init!.headers as Record<string, string>)['content-type']))![1]!;
    const parts = raw.toString('latin1').split(`--${boundary}`);
    const meta = JSON.parse(parts[1]!.split('\r\n\r\n')[1]!.trim());
    const media = parts[2]!.slice(parts[2]!.indexOf('\r\n\r\n') + 4, -2);
    const id = `file-${++n}`; drive.set(id, { name: meta.name, parents: meta.parents ?? [], mime: meta.mimeType, data: Buffer.from(media, 'latin1') });
    return json(200, { id });
  }
  const m = /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([^?]+)\?alt=media$/.exec(url);
  if (m) { const f = drive.get(decodeURIComponent(m[1]!)); return f ? new Response(new Uint8Array(f.data), { status: 200 }) : json(404, {}); }
  return json(404, { error: 'unexpected call ' + url });
}) as typeof fetch;

// ---------------------------------------------------------------- a fake Firebase (token + messages:send)
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SA = JSON.stringify({ type: 'service_account', project_id: 'one-team-test', client_email: 'push@one-team-test.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
const pushed: { token: string; title: string; link?: string }[] = [];
const goneTokens = new Set<string>();
const fakeFcm = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (url === 'https://oauth2.googleapis.com/token') {
    const f = new URLSearchParams(String(init?.body));
    assert.equal(f.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    assert.equal(f.get('assertion')!.split('.').length, 3);
    return json(200, { access_token: 'fcm-at', expires_in: 3600 });
  }
  if (url === 'https://fcm.googleapis.com/v1/projects/one-team-test/messages:send') {
    assert.equal((init!.headers as Record<string, string>).authorization, 'Bearer fcm-at');
    const m = JSON.parse(String(init!.body)).message;
    if (goneTokens.has(m.token)) return json(404, { error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } });
    pushed.push({ token: m.token, title: m.notification.title, link: m.data.link });
    return json(200, { name: 'projects/one-team-test/messages/1' });
  }
  return json(404, {});
}) as typeof fetch;

// ---------------------------------------------------------------- the Leads app's ops as a stand-in
const leadsOf = new Map<string, { id: string; name: string; owner: string }>();   // phone -> lead
const leadCalls: { uid: string; refs: string[] }[] = []; const recLinks: { leadId: string; activityId: string; url: string }[] = []; const created: { uid: string; phone: string }[] = [];
const fakeLeads: LeadsCalls = {
  available: async () => true,
  log: async (_t, uid, calls) => {
    leadCalls.push({ uid, refs: calls.map((c) => c.ref) });
    return calls.map((c) => {
      const l = c.leadId ? { id: c.leadId, name: 'New lead', owner: uid } : leadsOf.get(c.phone);
      return l && l.owner === uid ? { ref: c.ref, leadId: l.id, leadName: l.name, activityId: randomUUID() } : { ref: c.ref, leadId: null, leadName: null, activityId: null };
    });
  },
  recording: async (_t, _u, r) => { recLinks.push(r); },
  create: async (_t, uid, lead) => { created.push({ uid, phone: lead.phone }); return { id: randomUUID(), number: 'L-1' }; }
};

let app: FastifyInstance; let admin: Pool;
before(async () => {
  if (!enabled) return;
  const config = { ...loadConfig(), STORAGE_LOCAL_PATH: `/tmp/crm-mobile-test-${run}`, GOOGLE_CLIENT_ID: 'client-123.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'secret-xyz', GOOGLE_REDIRECT_URL: REDIRECT,
    FCM_SERVICE_ACCOUNT_JSON: Buffer.from(SA).toString('base64'), MOBILE_APK_VERSION: '1.2.0', MOBILE_APK_VERSION_CODE: 12, MOBILE_APK_MIN_VERSION_CODE: 5,
    MOBILE_APK_URL: 'https://thecolloidal.com/download/one-team-1.2.0.apk', MOBILE_APK_SHA256: 'a'.repeat(64), MOBILE_ANDROID_CERT_SHA256: Array(32).fill('ab').join(':') };
  admin = createPool(config.DATABASE_ADMIN_URL!, 2);
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 4), adminPool: admin, otpSender: { async send() {} }, googleFetch: fakeGoogle, fcmFetch: fakeFcm, mobileLeads: fakeLeads });
});
after(async () => { if (app) await app.close(); if (admin) await admin.end(); });

const digits = (k: number) => Array.from({ length: k }, () => Math.floor(Math.random() * 10)).join('').replace(/^0/, '7');
const call = (tok: string | null, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method, url, payload: payload as never, headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...headers } });
const dev = (key: string, method: 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method, url, payload: payload as never, headers: { 'x-one-device': key, ...headers } });
async function signup(name: string) {
  return (await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } })).json() as { accessToken: string; tenantId: string; user: { id: string } };
}
async function member(tenantId: string, role: string, name: string) {
  const email = `${name}-${run}@t.example`;
  const u = (await admin.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, await hashPassword(PW), name])).rows[0];
  await admin.query(`INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name=$3))`, [tenantId, u.id, role]);
  return { id: u.id as string, token: (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PW } })).json().accessToken as string };
}
const consent = (o: Partial<{ callLog: boolean; recordings: boolean; push: boolean }> = {}) => ({ callLog: true, recordings: true, push: true, lang: 'hi', ...o });
async function register(tok: string, deviceId: string, extra: Record<string, unknown> = {}) {
  const r = await call(tok, 'POST', '/v1/mobile/devices', { deviceId, platform: 'android', appVersion: '1.0.0', model: 'Test phone', consent: consent(), ...extra });
  assert.equal(r.statusCode, 201, r.body);
  return r.json() as { deviceKey: string; calls: { enabled: boolean; callLog: boolean; recordings: boolean }; pushAvailable: boolean };
}

test('phone numbers and audio types', () => {
  assert.deepEqual([normPhone('98765 43210'), normPhone('+91 98765-43210'), normPhone('09876543210'), normPhone('919876543210'), normPhone(''), normPhone('Private'), normPhone(null)],
    ['+919876543210', '+919876543210', '+919876543210', '+919876543210', null, null, null]);
  assert.equal(sniffAudio(Buffer.concat([Buffer.from('ID3'), Buffer.alloc(20)])), 'audio/mpeg');
  assert.equal(sniffAudio(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypM4A '), Buffer.alloc(20)])), 'audio/mp4');
  assert.equal(sniffAudio(Buffer.from('#!AMR\n....')), 'audio/amr');
  assert.equal(sniffAudio(Buffer.from('%PDF-1.4 not audio')), null);
  assert.equal(parseServiceAccount('{"nope":1}'), null);
  assert.equal(parseServiceAccount(SA)!.project_id, 'one-team-test');
});

test('MOBILE: update check, consent + device key, call tracking switch, idempotent sync, lead / customer / unknown matching, scope, lead from a number, recordings in Drive, consent off, removal, isolation', { skip }, async () => {
  // ---- update check (public; the Play build never gets a download)
  let u = (await call(null, 'GET', '/v1/mobile/update?versionCode=3')).json();
  assert.deepEqual([u.available, u.mandatory, u.latest.version, u.latest.versionCode, u.latest.url], [true, true, '1.2.0', 12, 'https://thecolloidal.com/download/one-team-1.2.0.apk']);
  u = (await call(null, 'GET', '/v1/mobile/update?versionCode=12')).json();
  assert.deepEqual([u.available, u.mandatory], [false, false]);
  assert.equal((await call(null, 'GET', '/v1/mobile/update?versionCode=3&flavor=play')).json().available, false);

  const al = (await call(null, 'GET', '/.well-known/assetlinks.json')).json();
  assert.deepEqual([al[0].target.package_name, al[0].target.sha256_cert_fingerprints], ['com.thecolloidal.oneteam', [Array(32).fill('AB').join(':')]]);

  const o = await signup('mob-a'); const T = o.tenantId;
  const priya = await member(T, 'salesperson', 'mob-priya'); const ravi = await member(T, 'salesperson', 'mob-ravi'); const mgr = await member(T, 'sales_manager', 'mob-mgr');

  // ---- a phone registers (consent per feature, Hindi); tracking is off until an admin turns it on
  const pd = `dev-priya-${run}`;
  let reg = await register(priya.token, pd, { fcmToken: `fcm-priya-${run}-xxxxxxxxxxxxxxxx` });
  assert.match(reg.deviceKey, /^odk_/);
  assert.deepEqual([reg.calls.enabled, reg.calls.callLog, reg.pushAvailable], [false, false, true]);
  const stored = (await admin.query('SELECT key_hash, consent FROM mobile_devices WHERE tenant_id=$1 AND device_id=$2', [T, pd])).rows[0];
  assert.notEqual(stored.key_hash, reg.deviceKey); assert.equal(stored.consent.lang, 'hi');
  const sample = [{ callId: '1', number: '9800000000', type: 'out', at: new Date().toISOString(), durationSec: 5 }];
  assert.equal((await dev(reg.deviceKey, 'POST', '/v1/mobile/calls/sync', { calls: sample })).json().error.code, 'calls_off');
  assert.equal((await dev('odk_' + 'x'.repeat(48), 'POST', '/v1/mobile/calls/sync', { calls: sample })).statusCode, 401);
  // only calls.settings may switch it; recordings can be on only with tracking on
  assert.equal((await call(priya.token, 'PUT', '/v1/mobile/settings', { enabled: true, recordings: true, wifiOnly: true, unknownCalls: true })).statusCode, 403);
  const set = (await call(o.accessToken, 'PUT', '/v1/mobile/settings', { enabled: true, recordings: true, wifiOnly: false, unknownCalls: true })).json();
  assert.deepEqual(set, { enabled: true, recordings: true, wifiOnly: false, unknownCalls: true });
  reg = await register(priya.token, pd, { fcmToken: `fcm-priya-${run}-xxxxxxxxxxxxxxxx` });   // again: a new key, the old one stops working
  assert.deepEqual([reg.calls.callLog, reg.calls.recordings], [true, true]);
  assert.equal((await admin.query(`SELECT count(*)::int n FROM audit_log WHERE tenant_id=$1 AND action IN ('calls.settings','mobile.device_register')`, [T])).rows[0].n, 3);

  // ---- data: a lead of Priya's, a customer of Priya's (core), an unknown number, a private number
  const leadPhone = '+91' + digits(10), custPhone = '+91' + digits(10), unknownPhone = '+91' + digits(10);
  leadsOf.set(leadPhone, { id: randomUUID(), name: 'Mehta Paints', owner: priya.id });
  const cust = (await call(o.accessToken, 'POST', '/v1/customers', { businessName: 'Sharma Stores', whatsappNumber: custPhone, assignedUserId: priya.id })).json();
  assert.ok(cust.id, JSON.stringify(cust));
  const t0 = Date.now() - 3_600_000;
  const calls = [
    { callId: '101', number: leadPhone.slice(3), type: 'out', at: new Date(t0).toISOString(), durationSec: 185 },
    { callId: '102', number: custPhone, type: 'in', at: new Date(t0 + 60_000).toISOString(), durationSec: 40 },
    { callId: '103', number: unknownPhone.slice(1), type: 'missed', at: new Date(t0 + 120_000).toISOString(), durationSec: 0 },
    { callId: '104', number: null, type: 'in', at: new Date(t0 + 180_000).toISOString(), durationSec: 12 }];
  const s1 = await dev(reg.deviceKey, 'POST', '/v1/mobile/calls/sync', { calls });
  assert.equal(s1.statusCode, 200, s1.body);
  const r1 = s1.json() as { accepted: number; duplicates: number; results: { callId: string; id: string; match: string; leadId: string | null; customerId: string | null; wantsRecording: boolean }[] };
  assert.deepEqual([r1.accepted, r1.duplicates], [4, 0]);
  const by = Object.fromEntries(r1.results.map((r) => [r.callId, r]));
  assert.deepEqual([by['101']!.match, by['101']!.leadId, by['101']!.wantsRecording], ['lead', leadsOf.get(leadPhone)!.id, true]);
  assert.deepEqual([by['102']!.match, by['102']!.customerId, by['102']!.wantsRecording], ['customer', cust.id, true]);
  assert.deepEqual([by['103']!.match, by['103']!.wantsRecording], ['unknown', false]);   // missed: no recording to look for
  assert.equal(by['104']!.match, 'private');
  assert.equal(leadCalls.length, 1); assert.equal(leadCalls[0]!.refs.length, 3);   // one call to the Leads app, numbers only
  const note = (await admin.query(`SELECT type, body, created_by FROM customer_notes WHERE customer_id=$1`, [cust.id])).rows;
  assert.deepEqual(note.map((x) => [x.type, x.body, x.created_by]), [['call', '📞 Incoming call, 40s (phone)', priya.id]]);

  // ---- the same calls again (a retry, the next periodic sync): nothing new anywhere
  const s2 = (await dev(reg.deviceKey, 'POST', '/v1/mobile/calls/sync', { calls })).json();
  assert.deepEqual([s2.accepted, s2.duplicates, s2.results.every((r: { duplicate: boolean }) => r.duplicate)], [0, 4, true]);
  assert.equal(leadCalls.length, 1);
  assert.equal((await admin.query('SELECT count(*)::int n FROM calls WHERE tenant_id=$1', [T])).rows[0].n, 4);
  assert.equal((await admin.query('SELECT count(*)::int n FROM customer_notes WHERE customer_id=$1', [cust.id])).rows[0].n, 1);

  // ---- Ravi's phone: Priya's customer is not his (scope): the same number stays unknown for him
  const rk = (await register(ravi.token, `dev-ravi-${run}`, { fcmToken: `fcm-ravi-${run}-xxxxxxxxxxxxxxxxx` })).deviceKey;
  const s3 = (await dev(rk, 'POST', '/v1/mobile/calls/sync', { calls: [{ callId: '101', number: custPhone, type: 'out', at: new Date(t0).toISOString(), durationSec: 30 }] })).json();
  assert.deepEqual([s3.accepted, s3.results[0].match], [1, 'unknown']);   // same phone call id, another person: a call of its own

  // ---- whose calls: own always; a manager (calls.read, sees everyone) all; Ravi only his
  const list = async (tok: string, q = '') => (await call(tok, 'GET', `/v1/calls${q}`)).json() as { data: { id: string; userId: string; match: string; phone: string | null; recordingUrl: string | null }[] };
  assert.equal((await list(priya.token)).data.length, 4);
  assert.equal((await list(ravi.token)).data.length, 1);
  assert.equal((await list(mgr.token)).data.length, 5);
  assert.equal((await list(o.accessToken)).data.length, 5);
  assert.deepEqual((await list(o.accessToken, '?match=unknown')).data.map((x) => x.phone).sort(), [unknownPhone, custPhone].sort());
  assert.equal((await list(priya.token, `?customerId=${cust.id}`)).data.length, 1);

  // ---- a lead from an unknown number (Leads app, the person's rights); matched calls cannot
  assert.equal((await call(priya.token, 'POST', `/v1/calls/${by['101']!.id}/lead`, {})).json().error.code, 'call_matched');
  assert.equal((await call(ravi.token, 'POST', `/v1/calls/${by['103']!.id}/lead`, {})).statusCode, 404);   // not his call
  const mk = await call(priya.token, 'POST', `/v1/calls/${by['103']!.id}/lead`, { name: 'Caller from IndiaMART' });
  assert.equal(mk.statusCode, 200, mk.body);
  assert.deepEqual(created.at(-1), { uid: priya.id, phone: unknownPhone });
  assert.equal((await list(priya.token, '?match=unknown')).data.length, 0);

  // ---- recordings: Drive not connected yet → a plain refusal; connect; upload goes to the business's Drive folder
  const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(2048, 7)]);
  const upload = (key: string, id: string, body: Buffer, type = 'application/octet-stream') => dev(key, 'POST', `/v1/mobile/calls/${id}/recording`, body, { 'content-type': type, 'x-file-name': 'Call recording Mehta_240101.mp3' });
  assert.equal((await upload(reg.deviceKey, by['101']!.id, mp3)).json().error.code, 'drive_not_connected');
  const g = (await call(o.accessToken, 'POST', '/v1/mobile/drive/google', {})).json();
  const st = new URL(g.url).searchParams.get('state');
  assert.equal((await app.inject({ method: 'GET', url: `/v1/data-stores/google/callback?state=${st}&code=code-mob` })).statusCode, 302);
  assert.equal((await upload(reg.deviceKey, by['101']!.id, Buffer.from('%PDF-1.4 '.repeat(64)))).statusCode, 415);
  assert.equal((await upload(rk, by['101']!.id, mp3)).statusCode, 404);   // another person's phone: not its call
  const up = await upload(reg.deviceKey, by['101']!.id, mp3);
  assert.equal(up.statusCode, 201, up.body);
  const { fileId, url } = up.json();
  const f = drive.get(fileId)!;
  assert.equal(f.mime, 'audio/mpeg'); assert.ok(f.data.equals(mp3));
  assert.equal(folders.get(f.parents[0]!), `One – Call recordings – mob-a Co ${run}`);
  assert.equal(url, `https://drive.google.com/file/d/${fileId}/view`);
  assert.deepEqual([recLinks.length, recLinks[0]!.leadId, recLinks[0]!.url], [1, leadsOf.get(leadPhone)!.id, url]);
  assert.equal((await upload(reg.deviceKey, by['101']!.id, mp3)).json().duplicate, true);   // once only
  assert.equal(drive.size, 1);
  // a second recording uses the same folder; the customer's note gets the link
  assert.equal((await upload(reg.deviceKey, by['102']!.id, mp3, 'audio/mpeg')).statusCode, 201);
  assert.equal([...folders.values()].filter((x) => x.startsWith('One – Call recordings')).length, 1);
  assert.match((await admin.query(`SELECT body FROM customer_notes WHERE customer_id=$1`, [cust.id])).rows[0].body, /Recording: https:\/\/drive\.google\.com\/file\/d\//);
  // play it in One: from Drive, for people who see the call
  const play = await call(mgr.token, 'GET', `/v1/calls/${by['101']!.id}/recording`);
  assert.equal(play.statusCode, 200); assert.ok(play.rawPayload.equals(mp3)); assert.equal(play.headers['content-type'], 'audio/mpeg');
  assert.equal((await call(ravi.token, 'GET', `/v1/calls/${by['101']!.id}/recording`)).statusCode, 404);
  assert.equal((await list(priya.token)).data.find((x) => x.id === by['101']!.id)!.recordingUrl, url);

  // ---- consent off on the phone ("turn off any time"): sync refused; the admin's recordings switch off: uploads refused
  const pc = await dev(reg.deviceKey, 'PATCH', '/v1/mobile/device', { consent: consent({ callLog: false }) });
  assert.deepEqual([pc.statusCode, pc.json().calls.callLog], [200, false]);
  assert.equal((await dev(reg.deviceKey, 'POST', '/v1/mobile/calls/sync', { calls })).json().error.code, 'consent_off');
  await dev(reg.deviceKey, 'PATCH', '/v1/mobile/device', { consent: consent() });
  await call(o.accessToken, 'PUT', '/v1/mobile/settings', { enabled: true, recordings: false, wifiOnly: true, unknownCalls: true });
  assert.equal((await upload(reg.deviceKey, by['104']!.id, mp3)).json().error.code, 'recordings_off');

  // ---- the Play build: never call log or recordings, whatever it sends
  const play1 = await register(mgr.token, `dev-mgr-play-${run}`, { flavor: 'play' });
  assert.deepEqual([play1.calls.callLog, play1.calls.recordings], [false, false]);

  // ---- removed phone (sign out in the app): its key stops working; from the web too
  assert.equal((await dev(rk, 'DELETE', '/v1/mobile/device')).json().removed, true);
  assert.equal((await dev(rk, 'POST', '/v1/mobile/calls/sync', { calls })).statusCode, 401);
  assert.equal((await call(mgr.token, 'DELETE', `/v1/mobile/devices/dev-mgr-play-${run}`)).json().removed, true);
  assert.equal((await call(mgr.token, 'DELETE', `/v1/mobile/devices/dev-mgr-play-${run}`)).statusCode, 404);

  // ---- another business sees none of it
  const b = await signup('mob-b');
  assert.equal((await call(b.accessToken, 'GET', '/v1/calls')).json().data.length, 0);
  assert.equal((await call(b.accessToken, 'GET', `/v1/calls/${by['101']!.id}/recording`)).statusCode, 404);
  assert.equal((await call(b.accessToken, 'GET', '/v1/mobile/config')).json().devices.length, 0);
  assert.equal((await call(o.accessToken, 'GET', '/v1/mobile/devices')).json().data.length, 1);   // Priya's phone (Ravi's and the manager's removed)
});

test('PUSH: a notification reaches the phones of exactly the people who see it; unknown tokens are dropped; no phone, no push', { skip }, async () => {
  const o = await signup('push-a'); const T = o.tenantId;
  const priya = await member(T, 'salesperson', 'push-priya'); const ravi = await member(T, 'salesperson', 'push-ravi');
  const tok = (who: string) => `fcm-${who}-${run}-xxxxxxxxxxxxxxxxxxxx`;
  await register(o.accessToken, `dev-o-${run}`, { fcmToken: tok('owner') });
  await register(priya.token, `dev-p-${run}`, { fcmToken: tok('priya') });
  await register(ravi.token, `dev-r-${run}`, { fcmToken: tok('ravi') });
  // a notification about Priya's customer: Priya and the owner (sees every customer); not Ravi
  pushed.length = 0;
  await notify(admin, T, 'core', { kind: 'leads.assigned', title: 'New lead: Mehta Paints', body: 'Given to you', link: '/app/x/leads/l/1', perm: 'customer.read', allPerm: 'customer.all', userId: priya.id });
  await pushesSettled();
  assert.deepEqual(pushed.map((p) => p.token).sort(), [tok('owner'), tok('priya')].sort());
  assert.deepEqual([pushed[0]!.title, pushed[0]!.link], ['New lead: Mehta Paints', '/app/x/leads/l/1']);
  // 'self': that one person only
  pushed.length = 0;
  await notify(admin, T, 'core', { kind: 'feedback.reply', title: 'Reply to your feedback', perm: 'self', userId: ravi.id });
  await pushesSettled();
  assert.deepEqual(pushed.map((p) => p.token), [tok('ravi')]);
  // a token Firebase no longer knows is removed (the app sends a new one next start)
  goneTokens.add(tok('priya')); pushed.length = 0;
  await notify(admin, T, 'core', { kind: 'leads.followup', title: 'Follow-up due', perm: 'customer.read', allPerm: 'customer.all', userId: priya.id });
  await pushesSettled();
  assert.deepEqual(pushed.map((p) => p.token), [tok('owner')]);
  assert.equal((await admin.query('SELECT fcm_token FROM mobile_devices WHERE tenant_id=$1 AND user_id=$2', [T, priya.id])).rows[0].fcm_token, null);
  // the bell itself is unchanged: the notification is there for Priya
  assert.ok((await call(priya.token, 'GET', '/v1/notifications')).json().data.some((x: { title: string }) => x.title === 'Follow-up due'));
  // a business without phones: notify works, nothing is pushed
  const b = await signup('push-b'); pushed.length = 0;
  await notify(admin, b.tenantId, 'core', { kind: 'x.y', title: 'Hello', perm: 'customer.read' });
  await pushesSettled();
  assert.equal(pushed.length, 0);
});

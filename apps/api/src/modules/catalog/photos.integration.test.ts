// Product photos in the workspace's own Google Drive: nothing before Drive is connected; the connect flow (Google's link,
// the callback, the folder made in their Drive); uploads go to that folder (One keeps no file); the signed public address
// reads the photo from Drive (any change → 404); main photo; delete moves it to the Drive trash; access removed at Google
// = a plain message; refusing in Google's window returns to Products; disconnect; workspaces isolated.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { createPool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import { buildApp } from '../../app.js';
import { imageInfo, mediaKey, signMedia, verifyMedia } from './photos.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const REDIRECT = 'https://one.example.com/api/v1/data-stores/google/callback';
// ---------------------------------------------------------------- a fake Google Drive
const drive = new Map<string, { name: string; parents: string[]; mime: string; data: Buffer; trashed: boolean }>();
const folders = new Map<string, string>();
let tokenMode: 'ok' | 'invalid_grant' = 'ok';
let n = 0; const revoked: string[] = [];
const fakeGoogle = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  const auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? '');
  if (url === 'https://oauth2.googleapis.com/token') {
    const f = new URLSearchParams(String(init?.body));
    if (tokenMode === 'invalid_grant') return json(400, { error: 'invalid_grant' });
    if (f.get('grant_type') === 'authorization_code') return json(200, { access_token: `at-${++n}`, expires_in: 3599, scope: 'https://www.googleapis.com/auth/drive.file', refresh_token: `rt-${f.get('code')}` });
    return json(200, { access_token: `at-${++n}`, expires_in: 3599, scope: 'https://www.googleapis.com/auth/drive.file' });
  }
  if (url.startsWith('https://oauth2.googleapis.com/revoke')) { revoked.push(new URL(url).searchParams.get('token') ?? ''); return new Response('', { status: 200 }); }
  if (!auth.startsWith('Bearer at-')) return json(401, { error: 'no token' });
  if (url === 'https://www.googleapis.com/drive/v3/files?fields=id,webViewLink' && init?.method === 'POST') {
    const b = JSON.parse(String(init.body)); const id = `folder-${++n}`; folders.set(id, b.name);
    assert.equal(b.mimeType, 'application/vnd.google-apps.folder');
    return json(200, { id, webViewLink: `https://drive.google.com/drive/folders/${id}` });
  }
  if (url === 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id') {
    const raw = Buffer.from(init!.body as Buffer); const boundary = /boundary=(.+)$/.exec(String((init!.headers as Record<string, string>)['content-type']))![1]!;
    const parts = raw.toString('latin1').split(`--${boundary}`);
    const meta = JSON.parse(parts[1]!.split('\r\n\r\n')[1]!.trim());
    const media = parts[2]!.slice(parts[2]!.indexOf('\r\n\r\n') + 4, -2);
    const id = `file-${++n}`; drive.set(id, { name: meta.name, parents: meta.parents ?? [], mime: meta.mimeType, data: Buffer.from(media, 'latin1'), trashed: false });
    return json(200, { id });
  }
  const m = /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([^?]+)(\?alt=media)?$/.exec(url);
  if (m) {
    const f = drive.get(decodeURIComponent(m[1]!));
    if (!f) return json(404, { error: 'not found' });
    if (init?.method === 'PATCH') { f.trashed = JSON.parse(String(init.body)).trashed; return json(200, {}); }
    if (f.trashed) return json(404, { error: 'trashed' });
    return new Response(new Uint8Array(f.data), { status: 200, headers: { 'content-type': f.mime } });
  }
  return json(404, { error: 'unexpected call ' + url });
}) as typeof fetch;

let app: FastifyInstance;
before(async () => {
  if (!enabled) return;
  const config = { ...loadConfig(), STORAGE_LOCAL_PATH: `/tmp/crm-photos-test-${run}`, GOOGLE_CLIENT_ID: 'client-123.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'secret-xyz', GOOGLE_REDIRECT_URL: REDIRECT };
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 4), adminPool: createPool(config.DATABASE_ADMIN_URL!, 2), otpSender: { async send() {} }, googleFetch: fakeGoogle });
});
after(async () => { if (app) await app.close(); });

/** A real (tiny) PNG of w x h: one grey pixel row repeated, compressed. */
function png(w: number, h: number): Buffer {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t: string, d: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  const raw = Buffer.alloc((w + 1) * h, 0x80); for (let y = 0; y < h; y++) raw[y * (w + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
/** The start of a JPEG with a baseline frame header of w x h (enough for the size check). */
function jpegHead(w: number, h: number): Buffer {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'binary'), sof, Buffer.from([0xff, 0xd9])]);
}

test('image sizes from the bytes; signed media addresses', () => {
  assert.deepEqual(imageInfo(png(640, 520)), { kind: 'png', width: 640, height: 520 });
  assert.deepEqual(imageInfo(jpegHead(800, 600)), { kind: 'jpeg', width: 800, height: 600 });
  assert.equal(imageInfo(Buffer.from('GIF89a........')), null);
  const key = mediaKey(Buffer.alloc(32, 3).toString('base64'));
  const t = signMedia(key, '0193aaaa-bbbb-7ccc-8ddd-eeeeffff0000', '0193aaaa-bbbb-7ccc-8ddd-eeeeffff0001');
  assert.deepEqual(verifyMedia(key, `${t}.jpg`), { tenantId: '0193aaaa-bbbb-7ccc-8ddd-eeeeffff0000', fileId: '0193aaaa-bbbb-7ccc-8ddd-eeeeffff0001' });
  assert.equal(verifyMedia(key, t.slice(0, 10) + (t[10] === 'A' ? 'B' : 'A') + t.slice(11)), null);
});

test('PHOTOS in the workspace\'s Google Drive: connect, upload to its folder, public address from Drive, main, trash, access removed, deny, disconnect, isolation', { skip }, async () => {
  const signup = async (n: string) => (await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${n}-${run}@t.example`, password: 'correct-horse-battery', fullName: n, businessName: `${n} Co ${run}` } })).json() as { accessToken: string };
  const a = await signup('ph-a'), b = await signup('ph-b');
  const call = (tok: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${tok}`, ...headers } });
  await call(a.accessToken, 'POST', '/v1/marketplace/apps/products/subscribe', {});
  const p = (await call(a.accessToken, 'POST', '/v1/products', { sku: `PH-${run}`, name: 'Photo Rice', basePrice: 100, taxRate: 5 })).json();
  assert.ok(p.id, JSON.stringify(p));
  assert.deepEqual(p.photos, []);
  const up = (body: Buffer, type = 'image/png', tok = a.accessToken, id = p.id) => call(tok, 'POST', `/v1/products/${id}/photos`, body, { 'content-type': type });

  // nothing before Google Drive is connected (One keeps no photos itself)
  assert.equal((await up(png(600, 600))).json().error.code, 'drive_not_connected');
  assert.deepEqual((await call(a.accessToken, 'GET', '/v1/products/photo-storage')).json(), { available: true, connected: false, folderUrl: null, folderName: null, error: null });
  // connect: Google's consent address, then Google sends the browser back with a code
  const connectOnce = async (tok: string, code: string) => {
    const g = (await call(tok, 'POST', '/v1/products/photo-storage/google', {})).json();
    const u = new URL(g.url);
    assert.equal(u.host, 'accounts.google.com');
    assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.file');
    return app.inject({ method: 'GET', url: `/v1/data-stores/google/callback?state=${u.searchParams.get('state')}&code=${code}` });
  };
  // refused in Google's window: back to Products with the reason
  const g0 = new URL((await call(a.accessToken, 'POST', '/v1/products/photo-storage/google', {})).json().url);
  const denied = await app.inject({ method: 'GET', url: `/v1/data-stores/google/callback?state=${g0.searchParams.get('state')}&error=access_denied` });
  assert.equal(denied.headers.location, 'https://one.example.com/app/products?drive=error&reason=access_denied');
  const back = await connectOnce(a.accessToken, 'code-a');
  assert.equal(back.statusCode, 302);
  assert.equal(back.headers.location, 'https://one.example.com/app/products?drive=connected');
  const st = (await call(a.accessToken, 'GET', '/v1/products/photo-storage')).json();
  assert.deepEqual([st.connected, st.folderName], [true, `One – Product photos – ph-a Co ${run}`]);
  const folderId = [...folders].find(([, name]) => name === st.folderName)![0];

  // refused: too small, not an image, WebP, someone else's product
  assert.equal((await up(png(300, 300))).json().error.code, 'photo_too_small');
  assert.equal((await up(Buffer.from('not an image at all, just text'), 'application/octet-stream')).json().error.code, 'photo_type');
  assert.equal((await up(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(20)]), 'image/webp')).statusCode, 415);
  assert.equal((await up(png(600, 600), 'image/png', b.accessToken)).statusCode, 404);

  const one = await up(png(600, 600));
  assert.equal(one.statusCode, 201, one.body);
  // it is in their Drive folder, named after the product; One's storage folder has nothing
  const inDrive = [...drive.values()].find((f) => f.data.equals(png(600, 600)))!;
  assert.deepEqual([inDrive.parents, inDrive.name, inDrive.mime], [[folderId], `PH-${run} Photo Rice.png`, 'image/png']);
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(`/tmp/crm-photos-test-${run}`), false);
  assert.match(one.json().url, /^https:\/\/one\.thecolloidal\.com\/api\/v1\/media\/[A-Za-z0-9_-]{64}\.png$/);
  const two = (await up(jpegHead(1000, 800), 'image/jpeg')).json();
  // the public address serves the photo, no login; a changed one does not
  const path1 = new URL(one.json().url).pathname.replace(/^\/api/, '');
  const img = await app.inject({ method: 'GET', url: path1 });
  assert.equal(img.statusCode, 200);
  assert.equal(img.headers['content-type'], 'image/png');
  assert.ok(img.rawPayload.equals(png(600, 600)));
  const bad = path1.replace(/\/([A-Za-z0-9_-])/, (_m, c) => `/${c === 'A' ? 'B' : 'A'}`);
  assert.equal((await app.inject({ method: 'GET', url: bad })).statusCode, 404);

  // products carry their photos, main first; make the second the main one
  assert.deepEqual((await call(a.accessToken, 'GET', `/v1/products/${p.id}`)).json().photos, [one.json().url, two.url]);
  const main = await call(a.accessToken, 'POST', `/v1/products/${p.id}/photos/${two.id}/main`);
  assert.deepEqual(main.json().data.map((x: { id: string; main: boolean }) => [x.id, x.main]), [[two.id, true], [one.json().id, false]]);
  assert.equal((await call(a.accessToken, 'GET', '/v1/products?limit=5')).json().data.find((x: { id: string }) => x.id === p.id).photos[0], two.url);

  // another workspace cannot list or delete them
  assert.equal((await call(b.accessToken, 'GET', `/v1/products/${p.id}/photos`)).json().data.length, 0);
  assert.equal((await call(b.accessToken, 'DELETE', `/v1/products/${p.id}/photos/${two.id}`)).statusCode, 404);
  // delete: gone from the product and from the public address; in their Drive it is in the trash (restorable)
  assert.equal((await call(a.accessToken, 'DELETE', `/v1/products/${p.id}/photos/${one.json().id}`)).statusCode, 204);
  assert.equal((await app.inject({ method: 'GET', url: path1 })).statusCode, 404);
  assert.equal(inDrive.trashed, true);
  assert.deepEqual((await call(a.accessToken, 'GET', `/v1/products/${p.id}`)).json().photos, [two.url]);
  // at most 10
  for (let k = 0; k < 9; k++) assert.equal((await up(png(500, 500 + k))).statusCode, 201);
  assert.equal((await up(png(500, 600))).json().error.code, 'too_many_photos');

  // Google access removed (revoked in their Google account): a plain message, the connection marked
  const p2 = (await call(a.accessToken, 'POST', '/v1/products', { sku: `PH2-${run}`, name: 'Second', basePrice: 10, taxRate: 0 })).json();
  tokenMode = 'invalid_grant';
  // (the access token is kept a while: make the next call refresh it)
  await call(a.accessToken, 'DELETE', '/v1/products/photo-storage');
  assert.equal(revoked.at(-1), 'rt-code-a');
  assert.equal((await up(png(600, 600), 'image/png', a.accessToken, p2.id)).json().error.code, 'drive_not_connected');
  tokenMode = 'ok';
  assert.equal((await connectOnce(a.accessToken, 'code-a2')).headers.location, 'https://one.example.com/app/products?drive=connected');
  tokenMode = 'invalid_grant';
  const removed = await up(png(600, 600), 'image/png', a.accessToken, p2.id);
  assert.equal(removed.json().error.code, 'drive_access_removed');
  assert.match((await call(a.accessToken, 'GET', '/v1/products/photo-storage')).json().error, /access was removed/);
  tokenMode = 'ok';
  // the other workspace has no Drive connected: still refused there
  const p3 = (await call(b.accessToken, 'POST', '/v1/products', { sku: `PH3-${run}`, name: 'Other', basePrice: 10, taxRate: 0 })).json();
  assert.equal((await up(png(600, 600), 'image/png', b.accessToken, p3.id)).json().error.code, 'drive_not_connected');
});

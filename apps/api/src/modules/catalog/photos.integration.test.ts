// Product photos: upload (JPEG / PNG checked by their bytes, at least 500 x 500, at most 5 MB and 10 per product), the signed
// public address (any change → 404), main photo, delete; products carry `photos` for people and apps; workspaces isolated.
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
let app: FastifyInstance;
before(async () => {
  if (!enabled) return;
  const config = { ...loadConfig(), STORAGE_LOCAL_PATH: `/tmp/crm-photos-test-${run}` };
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 4), adminPool: createPool(config.DATABASE_ADMIN_URL!, 2), otpSender: { async send() {} } });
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

test('PHOTOS: upload, list, public address, main, delete; checks; products carry photos; isolation', { skip }, async () => {
  const signup = async (n: string) => (await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${n}-${run}@t.example`, password: 'correct-horse-battery', fullName: n, businessName: `${n} Co ${run}` } })).json() as { accessToken: string };
  const a = await signup('ph-a'), b = await signup('ph-b');
  const call = (tok: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${tok}`, ...headers } });
  await call(a.accessToken, 'POST', '/v1/marketplace/apps/products/subscribe', {});
  const p = (await call(a.accessToken, 'POST', '/v1/products', { sku: `PH-${run}`, name: 'Photo Rice', basePrice: 100, taxRate: 5 })).json();
  assert.ok(p.id, JSON.stringify(p));
  assert.deepEqual(p.photos, []);
  const up = (body: Buffer, type = 'image/png', tok = a.accessToken, id = p.id) => call(tok, 'POST', `/v1/products/${id}/photos`, body, { 'content-type': type });

  // refused: too small, not an image, WebP, someone else's product
  assert.equal((await up(png(300, 300))).json().error.code, 'photo_too_small');
  assert.equal((await up(Buffer.from('not an image at all, just text'), 'application/octet-stream')).json().error.code, 'photo_type');
  assert.equal((await up(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(20)]), 'image/webp')).statusCode, 415);
  assert.equal((await up(png(600, 600), 'image/png', b.accessToken)).statusCode, 404);

  const one = await up(png(600, 600));
  assert.equal(one.statusCode, 201, one.body);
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
  // delete: gone from the product and from the public address
  assert.equal((await call(a.accessToken, 'DELETE', `/v1/products/${p.id}/photos/${one.json().id}`)).statusCode, 204);
  assert.equal((await app.inject({ method: 'GET', url: path1 })).statusCode, 404);
  assert.deepEqual((await call(a.accessToken, 'GET', `/v1/products/${p.id}`)).json().photos, [two.url]);
  // at most 10
  for (let n = 0; n < 9; n++) assert.equal((await up(png(500, 500 + n))).statusCode, 201);
  assert.equal((await up(png(500, 600))).json().error.code, 'too_many_photos');
});

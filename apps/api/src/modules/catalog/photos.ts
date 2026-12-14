import { createHash, createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool } from '@crm/db';
import { AppError, badRequest } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { audit } from '../common/helpers.js';
import type { DrivePhotos } from './drive.js';
import type { ProductsPlace } from '../apps-clients/products.js';

/**
 * Product photos (2026-12-10, for the WhatsApp catalog). A photo is uploaded as the raw image body (JPEG or PNG: what
 * Meta's catalog takes, checked by its bytes, at most 5 MB, at most 10 per product) and kept in the workspace's OWN
 * Google Drive (owner's decision, 2026-12-11; see ./drive.ts): One stores no photo, only its Drive file id. It is shown at
 * a signed address, /v1/media/<token> (token = workspace + file id + HMAC, key derived from MASTER_KEY), which fetches it
 * from that Drive with the workspace's access and passes it on without keeping it. The address cannot be guessed or
 * changed; it is public on purpose (Meta fetches catalog images from it). The first photo (sort order) is the main one.
 */
export const MAX_PHOTOS = 10;
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const MIN_PHOTO_SIDE = 500;                       // the catalog wants images of at least 500 x 500
const TYPES: Record<string, { mime: string; ext: string }> = { jpeg: { mime: 'image/jpeg', ext: 'jpg' }, png: { mime: 'image/png', ext: 'png' } };

export function mediaKey(masterKeyBase64: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(masterKeyBase64, 'base64'), Buffer.alloc(0), 'one:media:v1', 32));
}
const hex = (u: string) => Buffer.from(u.replace(/-/g, ''), 'hex');
const uuidOf = (b: Buffer) => { const h = b.toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };
export function signMedia(key: Buffer, tenantId: string, fileId: string): string {
  const ids = Buffer.concat([hex(tenantId), hex(fileId)]);
  return Buffer.concat([ids, createHmac('sha256', key).update(ids).digest().subarray(0, 16)]).toString('base64url');
}
export function verifyMedia(key: Buffer, token: string): { tenantId: string; fileId: string } | null {
  const t = token.replace(/\.(jpg|png)$/, '');
  if (!/^[A-Za-z0-9_-]{64}$/.test(t)) return null;
  const raw = Buffer.from(t, 'base64url');
  if (raw.length !== 48) return null;
  const ids = raw.subarray(0, 32);
  if (!timingSafeEqual(raw.subarray(32), createHmac('sha256', key).update(ids).digest().subarray(0, 16))) return null;
  return { tenantId: uuidOf(ids.subarray(0, 16)), fileId: uuidOf(ids.subarray(16)) };
}

/** Kind and size of an image from its first bytes (no image library): JPEG, PNG or WebP, else null. */
export function imageInfo(b: Buffer): { kind: 'jpeg' | 'png' | 'webp'; width: number; height: number } | null {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('ascii', 12, 16) === 'IHDR') return { kind: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length > 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const f = b.toString('ascii', 12, 16);
    if (f === 'VP8 ') return { kind: 'webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (f === 'VP8L') { const v = b.readUInt32LE(21); return { kind: 'webp', width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1 }; }
    if (f === 'VP8X') return { kind: 'webp', width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    return null;
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    // walk the JPEG segments to the frame header (SOF0..SOF15 except DHT/JPG/DAC)
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1]!;
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      const len = b.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { kind: 'jpeg', height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      i += 2 + len;
    }
  }
  return null;
}

export interface PhotoDeps { pool: DataPool; key: Buffer; publicUrl: string; drive: DrivePhotos; googleStart?: (tenantId: string, userId: string) => Promise<{ url: string }>;
  /** N2 step 2: for a workspace whose products are in the Products app, which photos a product has is kept there (the image stays in Drive) */
  place?: ProductsPlace }
/** The address of a photo (for people's screens and for Meta's catalog). */
export const photoUrl = (d: Pick<PhotoDeps, 'key' | 'publicUrl'>, tenantId: string, fileId: string, mime = 'image/jpeg') =>
  `${d.publicUrl.replace(/\/$/, '')}/api/v1/media/${signMedia(d.key, tenantId, fileId)}.${mime === 'image/png' ? 'png' : 'jpg'}`;

const uuid = z.string().uuid();

/** A product row as the service reads it (photo_files) -> as people and apps see it (photos: addresses, main first). */
export function withPhotos<T extends { photo_files?: { id: string; mime: string }[] }>(d: Pick<PhotoDeps, 'key' | 'publicUrl'> | undefined, tenantId: string, row: T) {
  const { photo_files, ...rest } = row;
  return { ...rest, photos: d ? (photo_files ?? []).map((f) => photoUrl(d, tenantId, f.id, f.mime)) : [] };
}

export async function productPhotoRoutes(app: FastifyInstance, d: PhotoDeps): Promise<void> {
  const inApp = async (tid: string) => !!d.place && (await d.place.inApp(tid));
  const appList = (files: { id: string; mime: string }[]) => (tid: string) => files.map((f, n) => ({ id: f.id, url: photoUrl(d, tid, f.id, f.mime), main: n === 0 }));
  const list = async (tid: string, productId: string, uid?: string) => (await inApp(tid))
    ? appList((await d.place!.op<{ data: { id: string; mime: string }[] }>(tid, 'photos', { productId }, uid)).data)(tid)
    : coreList(tid, productId);
  const coreList = (tid: string, productId: string) => withTenant(d.pool, tid, async (c) => (await c.query<{ id: string; mime_type: string; sort_order: number; filename: string }>(
    `SELECT f.id, f.mime_type, pf.sort_order, f.filename FROM product_files pf JOIN files f ON f.id = pf.file_id WHERE pf.product_id=$1 ORDER BY pf.sort_order, f.created_at, f.id`, [productId])).rows
    .map((r, n) => ({ id: r.id, url: photoUrl(d, tid, r.id, r.mime_type), main: n === 0 })));
  const needProduct = async (c: { query: (s: string, v: unknown[]) => Promise<{ rowCount: number | null }> }, id: string) => {
    if (!(await c.query('SELECT 1 FROM products WHERE id=$1 AND deleted_at IS NULL', [id])).rowCount) throw new AppError(404, 'not_found', 'Product not found');
  };
  const changed = (c: { query: (s: string, v: unknown[]) => Promise<unknown> }, tid: string, productId: string) =>
    c.query(`INSERT INTO outbox_events (tenant_id, event_type, entity_id, payload) VALUES ($1,'product.updated',$2,$3)`, [tid, productId, JSON.stringify({ productId, fields: ['photos'] })]);

  await app.register(async (scope) => {
    for (const mime of ['image/jpeg', 'image/png', 'application/octet-stream'])
      scope.addContentTypeParser(mime, { parseAs: 'buffer', bodyLimit: MAX_PHOTO_BYTES + 1024 }, (_req, body, done) => done(null, body));

    scope.get('/v1/products/:id/photos', { preHandler: requirePerm('product.read') }, async (req) => {
      const { id } = z.object({ id: uuid }).parse(req.params);
      return { data: await list(req.user.tid, id, req.user.sub) };
    });

    scope.post('/v1/products/:id/photos', { preHandler: requirePerm('product.write'), bodyLimit: MAX_PHOTO_BYTES + 1024 }, async (req, reply) => {
      const { id } = z.object({ id: uuid }).parse(req.params);
      const body = req.body;
      if (!Buffer.isBuffer(body) || !body.length) throw badRequest('Send the photo itself as the request body (JPEG or PNG).');
      if (body.length > MAX_PHOTO_BYTES) throw new AppError(413, 'photo_too_large', 'The photo is larger than 5 MB.');
      const info = imageInfo(body);
      if (!info || info.kind === 'webp') throw new AppError(415, 'photo_type', 'Use a JPEG or PNG photo (WhatsApp catalogs take only these).');
      if (info.width < MIN_PHOTO_SIDE || info.height < MIN_PHOTO_SIDE)
        throw new AppError(422, 'photo_too_small', `The photo is ${info.width} x ${info.height}. WhatsApp catalogs need at least ${MIN_PHOTO_SIDE} x ${MIN_PHOTO_SIDE} pixels.`);
      const tid = req.user.tid;
      const fileId = randomUUID();
      const t = TYPES[info.kind as 'jpeg' | 'png']!;
      const sha = createHash('sha256').update(body).digest('hex');
      if (await inApp(tid)) {
        // the Products app checks the product and the room, then keeps which photo it is; the image goes to Drive from here
        const chk = await d.place!.op<{ sku: string; name: string; count: number; max: number }>(tid, 'photo_check', { productId: id }, req.user.sub);
        if (chk.count >= chk.max) throw new AppError(409, 'too_many_photos', `At most ${MAX_PHOTOS} photos per product.`);
        const driveId = await d.drive.upload(tid, body, t.mime, `${`${chk.sku} ${chk.name}`.replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 120)}.${t.ext}`);
        try { await d.place!.op(tid, 'photo_add', { productId: id, fileId, driveId, mime: t.mime, size: body.length, sha256: sha }, req.user.sub); }
        catch (e) { await d.drive.trash(tid, driveId); throw e; }
        return reply.code(201).send({ id: fileId, url: photoUrl(d, tid, fileId, t.mime), width: info.width, height: info.height });
      }
      // checked before uploading: the product exists here and has room
      const pname = await withTenant(d.pool, tid, async (c) => {
        await needProduct(c, id);
        const n = (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM product_files WHERE product_id=$1', [id])).rows[0]!.n;
        if (n >= MAX_PHOTOS) throw new AppError(409, 'too_many_photos', `At most ${MAX_PHOTOS} photos per product.`);
        return (await c.query<{ sku: string; name: string }>('SELECT sku, name FROM products WHERE id=$1', [id])).rows[0]!;
      });
      const driveId = await d.drive.upload(tid, body, t.mime, `${`${pname.sku} ${pname.name}`.replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 120)}.${t.ext}`);
      try {
        await withTenant(d.pool, tid, async (c) => {
          await needProduct(c, id);
          const n = (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM product_files WHERE product_id=$1', [id])).rows[0]!.n;
          if (n >= MAX_PHOTOS) throw new AppError(409, 'too_many_photos', `At most ${MAX_PHOTOS} photos per product.`);
          await c.query(`INSERT INTO files (id, tenant_id, storage_key, filename, mime_type, size_bytes, sha256, purpose, scan_status, created_by)
                         VALUES ($1,$2,$3,$4,$5,$6,$7,'product_image','skipped',$8)`,
            [fileId, tid, `gdrive:${driveId}`, `${id}.${t.ext}`, t.mime, body.length, sha, req.user.sub]);
          await c.query('INSERT INTO product_files (product_id, file_id, tenant_id, sort_order) VALUES ($1,$2,$3,$4)', [id, fileId, tid, n]);
          await audit(c, tid, req.user.sub, 'product.photo_add', 'product', id, { fileId, driveId, width: info.width, height: info.height });
          await changed(c, tid, id);
        });
      } catch (e) { await d.drive.trash(tid, driveId); throw e; }
      return reply.code(201).send({ id: fileId, url: photoUrl(d, tid, fileId, t.mime), width: info.width, height: info.height });
    });

    scope.delete('/v1/products/:id/photos/:fileId', { preHandler: requirePerm('product.write') }, async (req, reply) => {
      const { id, fileId } = z.object({ id: uuid, fileId: uuid }).parse(req.params);
      const tid = req.user.tid;
      if (await inApp(tid)) {
        const r = await d.place!.op<{ driveId: string }>(tid, 'photo_remove', { productId: id, fileId }, req.user.sub);
        await d.drive.trash(tid, r.driveId);
        return reply.code(204).send();
      }
      const key = await withTenant(d.pool, tid, async (c) => {
        const r = (await c.query<{ storage_key: string }>(
          `DELETE FROM product_files pf USING files f WHERE pf.product_id=$1 AND pf.file_id=$2 AND f.id=pf.file_id RETURNING f.storage_key`, [id, fileId])).rows[0];
        if (!r) throw new AppError(404, 'not_found', 'Photo not found');
        await c.query('DELETE FROM files WHERE id=$1', [fileId]);
        await audit(c, tid, req.user.sub, 'product.photo_remove', 'product', id, { fileId });
        await changed(c, tid, id);
        return r.storage_key;
      });
      if (key.startsWith('gdrive:')) await d.drive.trash(tid, key.slice(7));   // to the Drive trash: the owner can restore it there
      return reply.code(204).send();
    });

    // this photo becomes the main one (first); the others keep their order
    scope.post('/v1/products/:id/photos/:fileId/main', { preHandler: requirePerm('product.write') }, async (req) => {
      const { id, fileId } = z.object({ id: uuid, fileId: uuid }).parse(req.params);
      const tid = req.user.tid;
      if (await inApp(tid)) return { data: appList((await d.place!.op<{ data: { id: string; mime: string }[] }>(tid, 'photo_main', { productId: id, fileId }, req.user.sub)).data)(tid) };
      await withTenant(d.pool, tid, async (c) => {
        const ids = (await c.query<{ file_id: string }>('SELECT file_id FROM product_files WHERE product_id=$1 ORDER BY sort_order, file_id', [id])).rows.map((r) => r.file_id);
        if (!ids.includes(fileId)) throw new AppError(404, 'not_found', 'Photo not found');
        const order = [fileId, ...ids.filter((x) => x !== fileId)];
        for (const [n, f] of order.entries()) await c.query('UPDATE product_files SET sort_order=$3 WHERE product_id=$1 AND file_id=$2', [id, f, n]);
        await changed(c, tid, id);
      });
      return { data: await list(tid, id) };
    });
  });

  // where photos are kept: the workspace's own Google Drive
  app.get('/v1/products/photo-storage', { preHandler: requirePerm('product.read') }, async (req) => d.drive.status(req.user.tid));
  app.post('/v1/products/photo-storage/google', { preHandler: requirePerm('product.write') }, async (req) => {
    if (!d.drive.available || !d.googleStart) throw new AppError(503, 'google_not_configured', 'Google Drive is not available on this server yet.');
    return d.googleStart(req.user.tid, req.user.sub);
  });
  app.delete('/v1/products/photo-storage', { preHandler: requirePerm('product.write') }, async (req, reply) => {
    if (!(await d.drive.disconnect(req.user.tid, req.user.sub))) throw new AppError(404, 'not_found', 'Google Drive is not connected.');
    return reply.code(204).send();
  });

  // the photo itself, at its signed address (no login: Meta and customers' phones fetch it)
  app.get('/v1/media/:token', { config: { rateLimit: { max: 2000, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { token } = z.object({ token: z.string().max(80) }).parse(req.params);
    const v = verifyMedia(d.key, token);
    if (!v) throw new AppError(404, 'not_found', 'Not found');
    const f = (await inApp(v.tenantId).catch(() => false))
      ? await d.place!.op<{ driveId: string; mime: string }>(v.tenantId, 'photo_file', { fileId: v.fileId }).then((r) => ({ storage_key: `gdrive:${r.driveId}`, mime_type: r.mime }), () => undefined)
      : await withTenant(d.pool, v.tenantId, async (c) => (await c.query<{ storage_key: string; mime_type: string }>(
        `SELECT storage_key, mime_type FROM files WHERE id=$1 AND purpose='product_image'`, [v.fileId])).rows[0]).catch(() => undefined);
    if (!f) throw new AppError(404, 'not_found', 'Not found');
    if (!f.storage_key.startsWith('gdrive:')) throw new AppError(404, 'not_found', 'Not found');
    const data = await d.drive.download(v.tenantId, f.storage_key.slice(7)).catch(() => null);   // passed on, never kept
    if (!data) throw new AppError(404, 'not_found', 'Not found');
    return reply.type(f.mime_type).header('cache-control', 'public, max-age=86400, immutable').header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'").send(data);
  });
}

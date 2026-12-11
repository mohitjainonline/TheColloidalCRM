import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool } from '@crm/db';
import { requirePerm } from '../identity/guards.js';
import { createProduct, createProductSchema, deleteProduct, getProduct, listProducts, patchProductSchema, updateProduct } from './service.js';
import { withPhotos, type PhotoDeps } from './photos.js';

const uuid = z.string().uuid();

/** Products for people (the rules and events live in ./service.ts). */
export async function catalogRoutes(app: FastifyInstance, pool: DataPool, photos?: Pick<PhotoDeps, 'key' | 'publicUrl'>): Promise<void> {
  const out = <T extends object>(tid: string, r: T) => withPhotos(photos, tid, r as T & { photo_files?: { id: string; mime: string }[] });
  const listQ = z.object({
    q: z.string().max(100).optional(), active: z.enum(['true', 'false']).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0)
  });

  app.get('/v1/products', { preHandler: requirePerm('product.read') }, async (req) => {
    const q = listQ.parse(req.query);
    return { data: (await withTenant(pool, req.user.tid, (c) => listProducts(c, { ...q, active: q.active === undefined ? undefined : q.active === 'true' }))).map((r) => out(req.user.tid, r)) };
  });

  app.get('/v1/products/:id', { preHandler: requirePerm('product.read') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return out(req.user.tid, await withTenant(pool, req.user.tid, (c) => getProduct(c, id)));
  });

  app.post('/v1/products', { preHandler: requirePerm('product.write') }, async (req, reply) => {
    const b = createProductSchema.parse(req.body);
    return reply.status(201).send(out(req.user.tid, await withTenant(pool, req.user.tid, (c) => createProduct(c, req.user.tid, b, { userId: req.user.sub }))));
  });

  app.patch('/v1/products/:id', { preHandler: requirePerm('product.write') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = patchProductSchema.parse(req.body);
    return out(req.user.tid, await withTenant(pool, req.user.tid, (c) => updateProduct(c, req.user.tid, id, b, { userId: req.user.sub })));
  });

  app.delete('/v1/products/:id', { preHandler: requirePerm('product.write') }, async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    await withTenant(pool, req.user.tid, (c) => deleteProduct(c, req.user.tid, id, { userId: req.user.sub }));
    return reply.status(204).send();
  });
}

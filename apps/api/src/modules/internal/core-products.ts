import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool } from '@crm/db';
import { AppError } from '@crm/shared';
import { createProduct, createProductSchema, getProduct, listProducts, patchProductSchema, updateProduct } from '../catalog/service.js';
import { withPhotos, type PhotoDeps } from '../catalog/photos.js';
import { quoteLine } from '../pricing/service.js';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import { appBySlug } from '../marketplace/registry.js';
import type { AppCaller } from './auth.js';
import type { ProductsPlace } from '../apps-clients/products.js';

/**
 * Products and prices for apps in their own containers (Products stays in core as master data, decided 2026-11-28).
 *   GET    /internal/core/products        ?q=&active=&ids=a,b&skus=x,y&limit=&offset=     scope core:products_read
 *   GET    /internal/core/products/:id                                                    scope core:products_read
 *   POST   /internal/core/products        same body as the user API                       scope core:products_write
 *   PATCH  /internal/core/products/:id                                                    scope core:products_write
 *   POST   /internal/core/pricing/quote   { customerId, lines: [{ productId, qty }] }     scope core:pricing_read
 * The workspace needs the Products app (writes: not read-only). Stock columns are not included: stock belongs to Inventory.
 * A quote is THE price for that customer (negotiated price, customer list, group list, base), worked out by core's engine;
 * apps must price order lines with it and never trust a price sent by a browser or a message. No delete for apps.
 */
export const PRODUCTS_READ = 'core:products_read';
export const PRODUCTS_WRITE = 'core:products_write';
export const PRICING_READ = 'core:pricing_read';

const uuid = z.string().uuid();
const csv = <T extends z.ZodTypeAny>(item: T) => z.string().max(4000).optional().transform((v) => (v ? v.split(',').filter(Boolean) : undefined)).pipe(z.array(item).max(100).optional());
const listQ = z.object({
  q: z.string().max(100).optional(), active: z.enum(['true', 'false']).optional().transform((v) => (v === undefined ? undefined : v === 'true')),
  ids: csv(uuid), skus: csv(z.string().min(1).max(64)),
  limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0)
});
const quoteBody = z.object({ customerId: uuid, lines: z.array(z.object({ productId: uuid, qty: z.coerce.number().positive().max(999_999_999) })).min(1).max(200) }).strict();

export async function coreProductRoutes(app: FastifyInstance, d: { data: DataPool; gate: EntitlementGate; caller: (req: FastifyRequest) => Promise<AppCaller>; photos?: Pick<PhotoDeps, 'key' | 'publicUrl'>; place?: ProductsPlace }): Promise<void> {
  // N2 step 2: a workspace whose products are in the Products app gets the same answers from there
  const inApp = async (tid: string) => !!d.place && (await d.place.inApp(tid));
  type Row = { photo_files?: { id: string; mime: string }[] };
  const out = <T extends object>(tid: string, r: T) => withPhotos(d.photos, tid, r as T & { photo_files?: { id: string; mime: string }[] });
  const allowed = async (req: FastifyRequest, scope: string, write: boolean): Promise<AppCaller> => {
    const caller = await d.caller(req);
    if (!(appBySlug(caller.slug)?.permissions ?? []).includes(scope)) throw new AppError(403, 'forbidden_scope', `${caller.slug} may not do this (needs ${scope})`);
    const access = await d.gate.access(caller.tenantId, 'products');
    if (!access) throw new AppError(403, 'app_not_subscribed', 'This workspace does not have the Products app');
    if (access === 'read_only' && write) throw new AppError(403, 'app_read_only', 'Products is read-only until its subscription is renewed');
    return caller;
  };

  app.get('/internal/core/products', async (req) => {
    const c = await allowed(req, PRODUCTS_READ, false);
    const q = listQ.parse(req.query);
    const rows = (await inApp(c.tenantId)) ? (await d.place!.op<{ data: Row[] }>(c.tenantId, 'list', q, c.userId)).data : await withTenant(d.data, c.tenantId, (db) => listProducts(db, q));
    return { data: rows.map((r) => out(c.tenantId, r)) };
  });

  // P18: product names as a customer writes them ("blue widget large", a SKU): best matches first, with how sure we are (0..1)
  app.get('/internal/core/products/match', async (req) => {
    const c = await allowed(req, PRODUCTS_READ, false);
    const q = z.object({ q: z.string().trim().min(1).max(200), limit: z.coerce.number().int().min(1).max(10).default(3) }).parse(req.query);
    if (await inApp(c.tenantId)) return d.place!.op(c.tenantId, 'match', q, c.userId);
    return { data: await withTenant(d.data, c.tenantId, async (db) => (await db.query<{ id: string; sku: string; name: string; sim: number; exact: boolean }>(
      `SELECT id, sku, name, GREATEST(similarity(name,$1), similarity(sku,$1))::float AS sim, (lower(sku)=lower($1) OR lower(name)=lower($1)) AS exact
         FROM products WHERE deleted_at IS NULL AND is_active AND (lower(sku)=lower($1) OR similarity(name,$1) > 0.2)
        ORDER BY exact DESC, sim DESC LIMIT $2`, [q.q, q.limit])).rows) };
  });

  app.get('/internal/core/products/:id', async (req) => {
    const c = await allowed(req, PRODUCTS_READ, false);
    const { id } = z.object({ id: uuid }).parse(req.params);
    return out(c.tenantId, (await inApp(c.tenantId)) ? await d.place!.op<Row>(c.tenantId, 'get', { id }, c.userId) : await withTenant(d.data, c.tenantId, (db) => getProduct(db, id)));
  });

  app.post('/internal/core/products', async (req, reply) => {
    const c = await allowed(req, PRODUCTS_WRITE, true);
    const b = createProductSchema.parse(req.body);
    return reply.status(201).send(out(c.tenantId, (await inApp(c.tenantId))
      ? await d.place!.op<Row>(c.tenantId, 'create', { input: b, app: c.slug }, c.userId)
      : await withTenant(d.data, c.tenantId, (db) => createProduct(db, c.tenantId, b, { userId: c.userId ?? null, app: c.slug }))));
  });

  app.patch('/internal/core/products/:id', async (req) => {
    const c = await allowed(req, PRODUCTS_WRITE, true);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = patchProductSchema.parse(req.body);
    return out(c.tenantId, (await inApp(c.tenantId))
      ? await d.place!.op<Row>(c.tenantId, 'update', { id, patch: b, app: c.slug }, c.userId)
      : await withTenant(d.data, c.tenantId, (db) => updateProduct(db, c.tenantId, id, b, { userId: c.userId ?? null, app: c.slug })));
  });

  // one call for a whole order: each line priced by the engine for that customer (or rejected with the reason)
  app.post('/internal/core/pricing/quote', async (req) => {
    const c = await allowed(req, PRICING_READ, false);
    const b = quoteBody.parse(req.body);
    if (await inApp(c.tenantId)) return d.place!.op(c.tenantId, 'quote', b);
    return { lines: await withTenant(d.data, c.tenantId, async (db) => {
      const out = [];
      for (const l of b.lines) out.push({ productId: l.productId, qty: l.qty, ...(await quoteLine(db, b.customerId, l.productId, l.qty)) });
      return out;
    }) };
  });
}

import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { StoreManager, createAppServer, type CoreClient, type KeyInput, type Records, type StoreManagerOptions, type StoreResolver, moveFingerprint, moveImport } from '@crm/app-sdk';
import { schema } from './schema.js';
import { MOVABLE, manifest } from './manifest.js';
import {
  addCustomerPrice, addListItem, addPhoto, assignList, countProducts, createPriceList, createProduct, createProductSchema, customerPriceBody, customerPrices, deleteProduct,
  getProduct, listItemBody, listProducts, mainPhoto, matchProducts, patchProductSchema, photoCheck, photoFile, photos, priceListBody, priceListItems, priceLists, quoteLine,
  removePhoto, updateProduct, type Actor
} from './service.js';

/** The app's stores: tables (or Sheet tabs) come from the records schema, so any engine works. */
export function buildStores(resolver: StoreResolver, maxStores?: number, more: Partial<StoreManagerOptions> = {}): StoreManager {
  return new StoreManager({ manifest, schema, resolver, migrationsDir: '/nonexistent', maxStores, ...more });
}

const uuid = z.string().uuid();
const listQ = z.object({
  q: z.string().max(100).optional(), active: z.boolean().optional(),
  ids: z.array(uuid).max(100).optional(), skus: z.array(z.string().min(1).max(64)).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0)
}).strict();
const lines = z.array(z.object({ productId: uuid, qty: z.coerce.number().positive().max(999_999_999) })).min(1).max(200);

/** Today's date where the business is (its time zone), as YYYY-MM-DD: price lists and special prices have dates. */
export function todayIn(timezone: string | null | undefined, now = new Date()): string {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now); }
  catch { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now); }
}

/**
 * Products (N2 step 2). Only operations (POST /_api/<name>): core keeps the public addresses, checks people's rights
 * and the workspace's subscription, signs each call with the operation's scope and, for a person, their user id and
 * permissions; this app keeps the data and the rules. Signed photo addresses and the Google Drive connection stay in core.
 */
export function buildProductsApp(o: { corePublicKey: KeyInput; stores: StoreManager; core: CoreClient; logger?: boolean }) {
  const { core } = o;
  const actor = (req: FastifyRequest): Actor => ({ userId: req.ctx.userId ?? null, ...(typeof (req.body as { app?: unknown })?.app === 'string' ? { app: (req.body as { app: string }).app } : {}) });
  const store = (req: FastifyRequest) => req.store();
  const read = async <T>(req: FastifyRequest, fn: (rec: Records) => Promise<T>) => (await store(req)).records(({ rec }) => fn(rec));
  const body = <T extends z.ZodTypeAny>(req: FastifyRequest, s: T): z.infer<T> => s.parse(req.body ?? {});

  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores: o.stores, logger: o.logger,
    routes: () => {},
    api: {
      // N2 step 4: core's move of this workspace's data (same ids and times, no events); then both sides compare
      move_fingerprint: async (req) => ({ tables: await moveFingerprint(await req.store(), schema, MOVABLE, z.object({ tables: z.array(z.string()).max(20) }).parse(req.body ?? {}).tables) }),
      move_import: async (req) => moveImport(await req.store(), schema, MOVABLE, z.object({ clear: z.array(z.string()).max(20).optional(), rows: z.record(z.string(), z.array(z.record(z.string(), z.any())).max(1000)).optional() }).parse(req.body ?? {})),
      list: async (req) => ({ data: await read(req, (rec) => listProducts(rec, body(req, listQ))) }),
      get: async (req) => read(req, (rec) => getProduct(rec, body(req, z.object({ id: uuid })).id)),
      match: async (req) => { const b = body(req, z.object({ q: z.string().trim().min(1).max(200), limit: z.coerce.number().int().min(1).max(10).default(3) })); return { data: await read(req, (rec) => matchProducts(rec, b.q, b.limit)) }; },
      count: async (req) => ({ products: await read(req, countProducts) }),
      create: async (req) => { const b = body(req, z.object({ input: createProductSchema, app: z.string().optional() })); return (await store(req)).records((t) => createProduct(t, b.input, actor(req))); },
      update: async (req) => { const b = body(req, z.object({ id: uuid, patch: patchProductSchema, app: z.string().optional() })); return (await store(req)).records((t) => updateProduct(t, b.id, b.patch, actor(req))); },
      delete: async (req) => { const b = body(req, z.object({ id: uuid })); await (await store(req)).records((t) => deleteProduct(t, b.id, actor(req))); return { deleted: true }; },

      // a whole order at once: each line priced for that customer (or the reason it cannot be sold)
      quote: async (req) => {
        const b = body(req, z.object({ customerId: uuid, lines }));
        const tid = req.ctx.tenantId;
        const [cust, ws] = await Promise.all([core.customers.get(tid, b.customerId), core.workspace.get(tid)]);
        // customers in the Customers app (N2 step 3) answer with their own and their group's price list: one place for them
        const fromApp = cust as typeof cust & { group_price_list_id?: string | null };
        const c = { customerId: cust.id, groupId: cust.group_id ?? null, today: todayIn(ws.timezone),
          ...('group_price_list_id' in fromApp ? { lists: { customer: cust.price_list_id ?? null, group: fromApp.group_price_list_id ?? null } } : {}) };
        return { lines: await read(req, async (rec) => { const out = []; for (const l of b.lines) out.push({ productId: l.productId, qty: l.qty, ...(await quoteLine(rec, c, l.productId, l.qty)) }); return out; }) };
      },
      price_lists: async (req) => ({ data: await read(req, priceLists) }),
      price_list_create: async (req) => { const b = body(req, priceListBody); return read(req, (rec) => createPriceList(rec, b, actor(req))); },
      price_list_items: async (req) => { const b = body(req, z.object({ id: uuid })); return { data: await read(req, (rec) => priceListItems(rec, b.id)) }; },
      price_list_item_add: async (req) => { const b = body(req, z.object({ id: uuid, item: listItemBody })); return read(req, (rec) => addListItem(rec, b.id, b.item, actor(req))); },
      customer_price_add: async (req) => { const b = body(req, customerPriceBody); return read(req, (rec) => addCustomerPrice(rec, b, actor(req))); },
      customer_prices: async (req) => { const b = body(req, z.object({ customerId: uuid })); return { data: await read(req, (rec) => customerPrices(rec, b.customerId)) }; },
      assign_list: async (req) => {
        const b = body(req, z.object({ subjectType: z.enum(['customer', 'group']), subjectId: uuid, priceListId: uuid.nullable() }));
        return read(req, (rec) => assignList(rec, b.subjectType, b.subjectId, b.priceListId, actor(req)));
      },

      photos: async (req) => ({ data: await read(req, (rec) => photos(rec, body(req, z.object({ productId: uuid })).productId)) }),
      photo_check: async (req) => read(req, (rec) => photoCheck(rec, body(req, z.object({ productId: uuid })).productId)),
      photo_file: async (req) => read(req, (rec) => photoFile(rec, body(req, z.object({ fileId: uuid })).fileId)),
      photo_add: async (req) => {
        const b = body(req, z.object({ productId: uuid, fileId: uuid, driveId: z.string().min(1).max(200), mime: z.enum(['image/jpeg', 'image/png']), size: z.number().int().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/) }));
        return (await store(req)).records((t) => addPhoto(t, b, actor(req)));
      },
      photo_remove: async (req) => { const b = body(req, z.object({ productId: uuid, fileId: uuid })); return (await store(req)).records((t) => removePhoto(t, b.productId, b.fileId, actor(req))); },
      photo_main: async (req) => { const b = body(req, z.object({ productId: uuid, fileId: uuid })); return { data: await (await store(req)).records((t) => mainPhoto(t, b.productId, b.fileId)) }; }
    }
  });
}

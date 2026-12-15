import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { StoreManager, createAppServer, type KeyInput, type Records, type StoreManagerOptions, type StoreResolver, moveFingerprint, moveImport } from '@crm/app-sdk';
import { schema } from './schema.js';
import { MOVABLE, manifest } from './manifest.js';
import {
  countCustomers, createCustomer, createCustomerSchema, createGroup, deleteCustomer, getCustomer, groupBody, groupPatch, listCustomers, listGroups, matchCustomers,
  patchCustomerSchema, updateCustomer, updateGroup, type Actor, type Scope
} from './service.js';

/** The app's stores: tables (or Sheet tabs) come from the records schema, so any engine works. */
export function buildStores(resolver: StoreResolver, maxStores?: number, more: Partial<StoreManagerOptions> = {}): StoreManager {
  return new StoreManager({ manifest, schema, resolver, migrationsDir: '/nonexistent', maxStores, ...more });
}

const uuid = z.string().uuid();
const listQ = z.object({
  q: z.string().max(100).optional(), groupId: uuid.optional(), ids: z.array(uuid).max(100).optional(),
  whatsapp: z.string().regex(/^\+[1-9]\d{7,14}$/).optional(), assignedTo: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0)
}).strict();

/**
 * Customers (N2 step 3). Only operations (POST /_api/<name>): core keeps the public addresses, checks people's rights
 * (customer.read / customer.write / pricing.write), the workspace's subscription and that an assigned person is a member
 * and a price list exists (Products app); it signs each call with the operation's scope and, for a person, their user
 * id and permissions. This app keeps the data, the rules and the role scope: without customer.all a person sees and
 * changes only their own customers (another's: 404).
 */
export function buildCustomersApp(o: { corePublicKey: KeyInput; stores: StoreManager; logger?: boolean }) {
  const scope = (req: FastifyRequest): Scope => ({ userId: req.ctx.userId ?? null, perms: req.ctx.perms ?? [], ...(req.ctx.vis ? { vis: req.ctx.vis } : {}) });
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
      list: async (req) => ({ data: await read(req, (rec) => listCustomers(rec, body(req, listQ), scope(req))) }),
      get: async (req) => read(req, (rec) => getCustomer(rec, body(req, z.object({ id: uuid })).id, scope(req))),
      match: async (req) => {
        const b = body(req, z.object({ q: z.string().trim().min(1).max(100), assignedTo: uuid.optional(), limit: z.coerce.number().int().min(1).max(10).default(4) }));
        return { data: await read(req, (rec) => matchCustomers(rec, b.q, { assignedTo: b.assignedTo, limit: b.limit }, scope(req))) };
      },
      count: async (req) => ({ customers: await read(req, (rec) => countCustomers(rec, scope(req))) }),
      create: async (req) => { const b = body(req, z.object({ input: createCustomerSchema, app: z.string().optional() })); return (await store(req)).records((t) => createCustomer(t, b.input, actor(req))); },
      update: async (req) => { const b = body(req, z.object({ id: uuid, patch: patchCustomerSchema, app: z.string().optional() })); return (await store(req)).records((t) => updateCustomer(t, b.id, b.patch, actor(req), scope(req))); },
      delete: async (req) => { const b = body(req, z.object({ id: uuid })); await (await store(req)).records((t) => deleteCustomer(t, b.id, actor(req), scope(req))); return { deleted: true }; },
      groups: async (req) => ({ data: await read(req, listGroups) }),
      group_create: async (req) => { const b = body(req, groupBody); return read(req, (rec) => createGroup(rec, b, actor(req))); },
      group_update: async (req) => { const b = body(req, z.object({ id: uuid, patch: groupPatch })); return read(req, (rec) => updateGroup(rec, b.id, b.patch, actor(req))); }
    }
  });
}

import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { HttpError } from '../errors.js';
import type { AppManifest } from '../manifest.js';
import { contextFromClaims, type TenantContext } from '../auth/context.js';
import { verifyToken, type KeyInput } from '../auth/tokens.js';
import { consumeOnce, consumeOnceRecords, type EventHandler, type RecordsEventHandler } from '../events/consumer.js';
import type { StoreManager, TenantStore } from '../store/manager.js';

declare module 'fastify' {
  interface FastifyRequest {
    ctx: TenantContext;
    /** This tenant's store for this app (migrated on first use). */
    store(): Promise<TenantStore>;
  }
}

export const INTERNAL_HEADER = 'x-crm-internal';
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const eventBody = z.object({
  eventId: z.string().min(1).max(64),
  tenantId: z.string().min(1),
  type: z.string().regex(/^[a-z][a-z_]*\.[a-z][a-z_]*$/),
  source: z.string().min(1),
  payload: z.unknown()
});

export interface AppServerOptions {
  manifest: Readonly<AppManifest>;
  corePublicKey: KeyInput;
  stores: StoreManager;
  routes: (app: FastifyInstance) => void | Promise<void>;
  events?: Record<string, EventHandler>;
  /** Event handlers of a records app (portable): used instead of `events` when the app has a records schema. */
  recordEvents?: Record<string, RecordsEventHandler>;
  /** Internal operations listed in manifest.provides, called by other apps through core: POST /_api/<name>. */
  api?: Record<string, (req: FastifyRequest) => Promise<unknown>>;
  /** Folder with the app's UI bundle (manifest ui.bundle, e.g. /ui/app.js), served at GET /ui/*. The shell shows it in a sandboxed frame. */
  uiDir?: string;
  logger?: boolean;
}

/**
 * The HTTP shell every app container runs:
 *  - GET /_health (no auth)
 *  - every other request must carry a core-signed token for THIS app (aud = slug); req.ctx comes only from it
 *  - read_only entitlement blocks writes
 *  - POST /_events receives events from core's bus, deduped per store
 *  - errors become { error: { code, message } }
 */
export async function createAppServer(o: AppServerOptions): Promise<FastifyInstance> {
  const { manifest } = o;
  // headers up to 64 KB: core's token can carry who a person sees (N1b, packed user ids; ~11 KB for 500 people)
  const app = Fastify({ logger: o.logger ?? false, bodyLimit: 5 * 1024 * 1024, http: { maxHeaderSize: 64 * 1024 } });

  app.decorateRequest('ctx', null as unknown as TenantContext);
  app.decorateRequest('store', function (this: FastifyRequest) { return o.stores.forTenant(this.ctx.tenantId); });

  // the process is up; stores: how many open stores are reachable vs. failing fast (breaker open), never which ones
  app.get('/_health', async () => {
    const st = await o.stores.health();
    const failing = st.filter((s) => s.health.state !== 'closed').length;
    return { ok: true, app: manifest.slug, version: manifest.version, stores: { open: st.length, failing } };
  });

  app.addHook('onRequest', async (req) => {
    const path = req.url.split('?')[0];
    if (path === '/_health') return;
    const h = req.headers[INTERNAL_HEADER];
    if (typeof h !== 'string') throw new HttpError(401, 'unauthenticated', 'Missing internal token.');
    try { req.ctx = contextFromClaims(verifyToken(o.corePublicKey, h, { aud: manifest.slug, iss: 'core' })); }
    catch { throw new HttpError(401, 'unauthenticated', 'Invalid internal token.'); }
    if (req.ctx.mode === 'read_only' && !READ_METHODS.has(req.method) && path !== '/_events' && !path?.startsWith('/_api/') && !path?.startsWith('/_store/'))
      throw new HttpError(403, 'app_read_only', `${manifest.name} is read-only until the subscription is renewed. Your data is safe.`);
  });

  app.post('/_events', async (req, reply) => {
    if (req.ctx.caller !== 'core') throw new HttpError(403, 'forbidden', 'Only the platform delivers events.');
    const e = eventBody.parse(req.body);
    if (e.tenantId !== req.ctx.tenantId) throw new HttpError(403, 'forbidden', 'Event belongs to another workspace.');
    if (!manifest.events.consumes.includes(e.type)) return reply.code(202).send({ status: 'ignored' });
    const recHandler = o.recordEvents?.[e.type];
    if (recHandler) return { status: await consumeOnceRecords(await req.store(), { ...e, payload: e.payload ?? null }, recHandler) };
    const handler = o.events?.[e.type];
    if (!handler) return reply.code(202).send({ status: 'ignored' });
    return { status: await consumeOnce(await req.store(), { ...e, payload: e.payload ?? null }, handler) };
  });

  // R9: core moves this workspace's data to another store (copy + verify in the background), then says it switched
  const onlyCore = (req: FastifyRequest) => { if (req.ctx.caller !== 'core') throw new HttpError(403, 'forbidden', 'Only the platform moves data.'); };
  app.post('/_store/move', async (req, reply) => {
    onlyCore(req);
    const { moveId } = z.object({ moveId: z.string().uuid() }).parse(req.body);
    return reply.code(202).send(o.stores.startMove(req.ctx.tenantId, moveId));
  });
  app.get('/_store/move/:moveId', async (req) => {
    onlyCore(req);
    const st = o.stores.moveStatus((req.params as { moveId: string }).moveId);
    if ('tenantId' in st && st.tenantId !== req.ctx.tenantId) return { state: 'unknown' };
    const { tenantId: _t, ...rest } = st as { tenantId?: string };
    return rest;
  });
  app.post('/_store/switched', async (req) => { onlyCore(req); o.stores.switched(req.ctx.tenantId); return { ok: true }; });

  // other apps or core: the token names the caller and carries exactly the scope of this operation
  app.post('/_api/:name', async (req) => {
    const { name } = req.params as { name: string };
    const op = manifest.provides.find((p) => p.name === name);
    const handler = o.api?.[name];
    if (!op || !handler) throw new HttpError(404, 'not_found', 'No such operation');
    // other apps (through core's internal API), or core itself for the modules still inside it; never a person directly
    if (!req.ctx.caller.startsWith('app:') && req.ctx.caller !== 'core') throw new HttpError(403, 'forbidden', 'Only the platform and other apps call this.');
    if (!req.ctx.scopes.includes(op.scope)) throw new HttpError(403, 'forbidden_scope', `Needs ${op.scope}`);
    if (req.ctx.mode === 'read_only' && op.write) throw new HttpError(403, 'app_read_only', `${manifest.name} is read-only until the subscription is renewed.`);
    return handler(req);
  });

  if (o.uiDir) {
    const root = resolve(o.uiDir);
    const TYPES: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
    app.get('/ui/*', async (req, reply) => {
      const file = resolve(root, (req.params as { '*': string })['*']);
      const type = TYPES[extname(file)];
      if (!type || !file.startsWith(root + sep)) throw new HttpError(404, 'not_found', 'Not found');
      const body = await readFile(file).catch(() => { throw new HttpError(404, 'not_found', 'Not found'); });
      return reply.type(type).header('cache-control', 'no-cache').send(body);
    });
  }

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    if (err instanceof ZodError) return reply.code(400).send({ error: { code: 'invalid_input', message: 'Some fields are invalid.', details: err.issues } });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return reply.code(status).send({ error: { code: 'bad_request', message: (err as Error).message } });
    req.log.error(err);
    return reply.code(500).send({ error: { code: 'internal', message: 'Something went wrong.' } });
  });

  await o.routes(app);
  return app;
}

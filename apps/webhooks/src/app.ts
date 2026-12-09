import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, StoreManager, createAppServer, requirePerm, uuidv7, type CoreClient, type KeyInput, type Records, type RecordsEventHandler, type Row, type StoreManagerOptions, type StoreResolver } from '@crm/app-sdk';
import { EVENT_TYPES, manifest } from './manifest.js';
import { schema } from './schema.js';
import { assertPublicUrl, defaultLookup, httpsSend, type Lookup, type Send } from './safety.js';

/** The app's stores: tables (or Sheet tabs) come from the records schema, so any engine works (R4). */
export function buildStores(resolver: StoreResolver, maxStores?: number, more: Partial<StoreManagerOptions> = {}): StoreManager {
  return new StoreManager({ manifest, schema, resolver, migrationsDir: '/nonexistent', maxStores, ...more });
}

export const BACKOFF_SECONDS = [60, 300, 1800, 7200, 43200]; // after attempt 1..5; a 6th failure gives up
export const MAX_ATTEMPTS = BACKOFF_SECONDS.length + 1;
export const PAYLOAD_TTL_MS = 72 * 3600_000;                   // P29: a delivery not done in 72 hours is given up
export const LOG_TTL_MS = 30 * 24 * 3600_000;                  // finished deliveries are kept 30 days (without payload)
export const PURGED = { purged: true };                         // what stays in `payload` once a delivery is finished
export const AUTO_DISABLE_AFTER = 30;                         // consecutive failed deliveries
const MAX_ENDPOINTS = 10;
const LEASE_MS = 2 * 60_000;
const PUBLIC = ['id', 'url', 'description', 'events', 'active', 'consecutive_failures', 'last_success_at', 'last_failure_at', 'created_at'] as const;

export const newSecret = () => `whsec_${randomBytes(24).toString('hex')}`;
/** x-crm-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with the endpoint's secret> (Stripe-style). */
export function sign(secret: string, body: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

const uuid = z.string().uuid();
const events = z.array(z.enum(['*', ...EVENT_TYPES])).min(1).max(10).transform((a) => (a.includes('*') ? ['*'] : [...new Set(a)]));
const createBody = z.object({ url: z.string().trim().min(8).max(500), description: z.string().trim().max(200).optional(), events: events.default(['*']) }).strict();
const patchBody = z.object({ url: z.string().trim().min(8).max(500).optional(), description: z.string().trim().max(200).nullable().optional(), events: events.optional(), active: z.boolean().optional() })
  .strict().refine((v) => Object.keys(v).length > 0, 'Nothing to update');
const pick = (r: Row) => Object.fromEntries(PUBLIC.map((k) => [k, r[k] ?? null]));
const subscribed = (r: Row, type: string) => { const ev = r.events as string[]; return Array.isArray(ev) && (ev.includes('*') || ev.includes(type)); };
const needEndpoint = async (rec: Records, id: string, forUpdate = false) => {
  const ep = await rec.get('endpoints', id, { forUpdate });
  if (!ep) throw new HttpError(404, 'not_found', 'Endpoint not found');
  return ep;
};

/**
 * Connect other tools (P19). Every public event of the workspace (orders, invoices and payments from the Inventory app,
 * unknown WhatsApp contacts, customers and products from core) arrives here from core's event bus; each active endpoint
 * subscribed to it gets one delivery. Deliveries are signed with the endpoint's own secret, sent only to public https
 * addresses, retried with backoff, and a dead endpoint switches itself off. Core's worker calls `deliver` regularly.
 */
export function buildWebhooksApp(o: { corePublicKey: KeyInput; stores: StoreManager; core: CoreClient; send?: Send; lookup?: Lookup; timeoutMs?: number; tidyEveryMs?: number; logger?: boolean }) {
  const { core, stores } = o;
  const send = o.send ?? httpsSend;
  const lookup = o.lookup ?? defaultLookup;
  const checkUrl = async (u: string) => { try { return (await assertPublicUrl(u, lookup)).toString(); } catch (e) { throw new HttpError(400, 'bad_request', (e as Error).message); } };

  // opened secrets are kept in memory for a few minutes only (never written, never logged)
  const secrets = new Map<string, { value: string; at: number }>();
  const secretOf = async (tenantId: string, endpointId: string, sealed: string) => {
    const k = `${tenantId}:${endpointId}:${sealed.length}:${sealed.slice(-16)}`;
    const hit = secrets.get(k);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.value;
    const value = await core.vault.open(tenantId, `wh:${endpointId}`, sealed);
    secrets.set(k, { value, at: Date.now() });
    if (secrets.size > 2000) secrets.delete(secrets.keys().next().value!);
    return value;
  };

  // one handler for every public event: a pending delivery per matching active endpoint, once per event
  const enqueue: RecordsEventHandler = async ({ rec }, e) => {
    const { entityId, ...payload } = (e.payload && typeof e.payload === 'object' ? e.payload : {}) as Record<string, unknown>;
    const entity = (entityId ?? payload.orderId ?? payload.invoiceId ?? payload.paymentId ?? payload.conversationId ?? null) as string | null;
    const envelope = { id: e.eventId, type: e.type, created_at: new Date().toISOString(), data: { entity_id: entity, ...payload } };
    const eps = (await rec.find('endpoints', { active: true })).filter((ep) => subscribed(ep, e.type));   // at most 10 per workspace
    const now = new Date();
    for (const ep of eps) {
      await rec.insertIfAbsent('deliveries', { id: uuidv7(), endpoint_id: ep.id as string, event_id: e.eventId, event_type: e.type, payload: envelope,
        status: 'pending', attempts: 0, next_attempt_at: now, created_at: now });
    }
  };

  /**
   * Sends what is due for one workspace. Rows are leased (attempts+1, next try pushed out) in a short transaction, then sent
   * outside of it, so a slow receiver never holds a lock and a crash only means a retry after the lease.
   */
  const deliver = async (tenantId: string, opts: { endpointId?: string; limit?: number } = {}) => {
    const store = await stores.forTenant(tenantId);
    const now = Date.now();
    const leased = await store.records(async ({ rec }) => {
      const due = await rec.claim('deliveries', { status: 'pending', next_attempt_at: { lte: new Date(now) }, ...(opts.endpointId ? { endpoint_id: opts.endpointId } : {}) },
        { orderBy: [['next_attempt_at', 'asc']], limit: Math.min(100, Math.max(1, opts.limit ?? 20)) });
      if (!due.length) return [];
      await rec.update('deliveries', { id: { in: due.map((r) => r.id) } }, { attempts: { inc: 1 }, next_attempt_at: new Date(now + LEASE_MS) });
      const eps = new Map((await rec.find('endpoints', { id: { in: [...new Set(due.map((r) => r.endpoint_id))] } })).map((ep) => [ep.id as string, ep]));
      return due.map((d) => {
        const ep = eps.get(d.endpoint_id as string);
        return { id: d.id as string, endpoint_id: d.endpoint_id as string, payload: d.payload, event_type: d.event_type as string, attempts: (d.attempts as number) + 1,
          url: (ep?.url ?? null) as string | null, active: (ep?.active ?? null) as boolean | null, secret_sealed: (ep?.secret_sealed ?? null) as string | null };
      });
    });

    let delivered = 0, failed = 0;
    await Promise.all(leased.map(async (r) => {
      let status: number | null = null, error: string | null = null;
      if (!r.url || !r.active || !r.secret_sealed) error = 'endpoint disabled or removed';
      else {
        try {
          const secret = await secretOf(tenantId, r.endpoint_id, r.secret_sealed);
          const body = JSON.stringify(r.payload);
          status = (await send(r.url, {
            'content-type': 'application/json', 'user-agent': 'One-Webhooks/1 (The Colloidal)',
            'x-crm-event': r.event_type, 'x-crm-delivery': r.id, 'x-crm-signature': sign(secret, body)
          }, body, o.timeoutMs ?? 8000)).status;
          if (status < 200 || status >= 300) error = `HTTP ${status}`;
        } catch (e) {
          error = (e as Error).message === 'timeout' ? 'timeout' : /blocked address/.test((e as Error).message) ? 'blocked address' : 'connection failed'; // never echo raw errors
        }
      }
      const ok = error === null;
      const terminal = ok || !r.url || !r.active || r.attempts >= MAX_ATTEMPTS;
      const at = new Date();
      await store.records(async ({ rec }) => {
        // finished: the payload (business data) is not kept (P29); the log keeps type, status and times
        await rec.update('deliveries', { id: r.id }, { response_status: status, error, status: ok ? 'delivered' : terminal ? 'failed' : 'pending', delivered_at: ok ? at : null, ...(terminal ? { payload: PURGED } : {}),
          next_attempt_at: new Date(at.getTime() + 1000 * (BACKOFF_SECONDS[Math.min(r.attempts, BACKOFF_SECONDS.length) - 1] ?? 43200)) });
        if (!r.url) return;
        if (ok) { await rec.update('endpoints', { id: r.endpoint_id }, { consecutive_failures: 0, last_success_at: at }); return; }
        const ep = await rec.get('endpoints', r.endpoint_id, { forUpdate: true });
        if (!ep) return;
        const fails = (ep.consecutive_failures as number) + 1;
        await rec.update('endpoints', { id: r.endpoint_id }, { consecutive_failures: fails, last_failure_at: at, active: (ep.active as boolean) && fails < AUTO_DISABLE_AFTER });
      });
      if (ok) delivered++; else failed++;
    }));
    await tidy(tenantId, store).catch(() => {});
    return { delivered, failed };
  };

  /**
   * P29, once an hour per workspace: a delivery still pending after 72 hours is given up (its payload removed), and
   * finished deliveries older than 30 days are deleted. Finished ones lose their payload at once (above).
   */
  const tidied = new Map<string, number>();
  const tidy = async (tenantId: string, store: Awaited<ReturnType<typeof stores.forTenant>>) => {
    const now = Date.now();
    if ((tidied.get(tenantId) ?? 0) > now - (o.tidyEveryMs ?? 3600_000)) return;
    tidied.set(tenantId, now);
    if (tidied.size > 5000) tidied.delete(tidied.keys().next().value!);
    await store.records(async ({ rec }) => {
      await rec.update('deliveries', { status: 'pending', created_at: { lt: new Date(now - PAYLOAD_TTL_MS) } }, { status: 'failed', error: 'expired', payload: PURGED });
      await rec.delete('deliveries', { status: { in: ['delivered', 'failed'] }, created_at: { lt: new Date(now - LOG_TTL_MS) } });
    });
  };

  const guard = (req: FastifyRequest) => requirePerm(req.ctx, 'integration.manage');

  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores, logger: o.logger,
    recordEvents: Object.fromEntries(EVENT_TYPES.map((t) => [t, enqueue])),
    api: {
      deliver: async (req) => {
        if (req.ctx.caller !== 'core') throw new HttpError(403, 'forbidden', 'Only the platform asks for this.');
        const b = z.object({ endpointId: uuid.optional(), limit: z.number().int().min(1).max(100).optional() }).parse(req.body ?? {});
        return deliver(req.ctx.tenantId, b);
      },
      counts: async (req) => (await req.store()).records(async ({ rec }) => ({ endpoints: await rec.count('endpoints', { active: true }) }))
    },
    routes: (app) => {
      app.get('/events', async (req) => { guard(req); return { events: EVENT_TYPES }; });

      app.post('/endpoints', async (req, reply) => {
        guard(req);
        const b = createBody.parse(req.body);
        const url = await checkUrl(b.url);
        const id = randomUUID(); const secret = newSecret();
        const store = await req.store();
        if ((await store.records(({ rec }) => rec.count('endpoints'))) >= MAX_ENDPOINTS) throw new HttpError(400, 'bad_request', `At most ${MAX_ENDPOINTS} webhook endpoints`);
        const sealed = await core.vault.seal(req.ctx.tenantId, `wh:${id}`, secret);
        const now = new Date();
        const row = await store.records(async ({ rec }) => {
          await rec.insert('endpoints', { id, url, description: b.description ?? null, events: b.events, secret_sealed: sealed, active: true, consecutive_failures: 0,
            last_success_at: null, last_failure_at: null, created_by: req.ctx.userId ?? null, created_at: now, updated_at: now });
          return (await rec.get('endpoints', id))!;
        });
        return reply.code(201).send({ ...pick(row), secret, secretNote: 'Copy the signing secret now: it is shown only once.' });
      });

      app.get('/endpoints', async (req) => {
        guard(req);
        return { data: await (await req.store()).records(async ({ rec }) => {
          const eps = await rec.find('endpoints', {}, { orderBy: [['created_at', 'desc']] });
          return Promise.all(eps.map(async (ep) => ({ ...pick(ep), pending: await rec.count('deliveries', { endpoint_id: ep.id as string, status: 'pending' }) })));
        }) };
      });

      app.patch('/endpoints/:id', async (req) => {
        guard(req);
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = patchBody.parse(req.body);
        const url = b.url ? await checkUrl(b.url) : undefined;
        return pick(await (await req.store()).records(async ({ rec }) => {
          await needEndpoint(rec, id, true);
          await rec.update('endpoints', { id }, {
            ...(url ? { url } : {}), ...(b.description !== undefined ? { description: b.description } : {}), ...(b.events ? { events: b.events } : {}),
            ...(b.active !== undefined ? { active: b.active } : {}), ...(b.active === true ? { consecutive_failures: 0 } : {}), updated_at: new Date()
          });
          return (await rec.get('endpoints', id))!;
        }));
      });

      app.post('/endpoints/:id/rotate-secret', async (req) => {
        guard(req);
        const { id } = z.object({ id: uuid }).parse(req.params);
        const store = await req.store();
        await store.records(({ rec }) => needEndpoint(rec, id));
        const secret = newSecret();
        const sealed = await core.vault.seal(req.ctx.tenantId, `wh:${id}`, secret);
        await store.records(({ rec }) => rec.update('endpoints', { id }, { secret_sealed: sealed, updated_at: new Date() }));
        return { secret, secretNote: 'Copy the new signing secret now: it is shown only once. The old one no longer works.' };
      });

      app.delete('/endpoints/:id', async (req, reply) => {
        guard(req);
        const { id } = z.object({ id: uuid }).parse(req.params);
        // its deliveries go with it (every engine: no foreign keys in a portable store)
        await (await req.store()).records(async ({ rec }) => { await needEndpoint(rec, id, true); await rec.delete('deliveries', { endpoint_id: id }); await rec.delete('endpoints', { id }); });
        return reply.code(204).send();
      });

      // a signed "ping": delivered within a few seconds, the result shows up in the delivery log
      app.post('/endpoints/:id/test', async (req, reply) => {
        guard(req);
        const { id } = z.object({ id: uuid }).parse(req.params);
        const deliveryId = await (await req.store()).records(async ({ rec }) => {
          await needEndpoint(rec, id);
          const evId = randomUUID(); const did = uuidv7(); const now = new Date();
          await rec.insert('deliveries', { id: did, endpoint_id: id, event_id: evId, event_type: 'ping', status: 'pending', attempts: 0, next_attempt_at: now, created_at: now,
            payload: { id: evId, type: 'ping', created_at: now.toISOString(), data: { message: 'Test delivery from One by The Colloidal' } } });
          return did;
        });
        return reply.code(202).send({ queued: true, deliveryId });
      });

      app.get('/endpoints/:id/deliveries', async (req) => {
        guard(req);
        const { id } = z.object({ id: uuid }).parse(req.params);
        const cols = ['id', 'event_type', 'status', 'attempts', 'response_status', 'error', 'next_attempt_at', 'created_at', 'delivered_at'] as const;
        return { data: (await (await req.store()).records(({ rec }) => rec.find('deliveries', { endpoint_id: id }, { orderBy: [['created_at', 'desc']], limit: 50 })))
          .map((d) => Object.fromEntries(cols.map((k) => [k, d[k] ?? null]))) };
      });
    }
  });
}

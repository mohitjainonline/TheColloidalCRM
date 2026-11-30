import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, StoreManager, createAppServer, requirePerm, uuidv7, type CoreClient, type EventHandler, type KeyInput, type StoreResolver } from '@crm/app-sdk';
import { EVENT_TYPES, manifest } from './manifest.js';
import { assertPublicUrl, defaultLookup, httpsSend, type Lookup, type Send } from './safety.js';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

export function buildStores(resolver: StoreResolver, maxStores?: number): StoreManager {
  return new StoreManager({ manifest, resolver, migrationsDir: MIGRATIONS_DIR, maxStores });
}

export const BACKOFF_SECONDS = [60, 300, 1800, 7200, 43200]; // after attempt 1..5; a 6th failure gives up
export const MAX_ATTEMPTS = BACKOFF_SECONDS.length + 1;
export const AUTO_DISABLE_AFTER = 30;                         // consecutive failed deliveries
const MAX_ENDPOINTS = 10;
const LEASE_MS = 2 * 60_000;
const PUBLIC = 'id, url, description, events, active, consecutive_failures, last_success_at, last_failure_at, created_at';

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
const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);

/**
 * Connect other tools (P19). Every public event of the workspace (orders, invoices and payments from the Inventory app,
 * unknown WhatsApp contacts, customers and products from core) arrives here from core's event bus; each active endpoint
 * subscribed to it gets one delivery. Deliveries are signed with the endpoint's own secret, sent only to public https
 * addresses, retried with backoff, and a dead endpoint switches itself off. Core's worker calls `deliver` regularly.
 */
export function buildWebhooksApp(o: { corePublicKey: KeyInput; stores: StoreManager; core: CoreClient; send?: Send; lookup?: Lookup; timeoutMs?: number; logger?: boolean }) {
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
  const enqueue: EventHandler = async ({ db }, e) => {
    const { entityId, ...payload } = (e.payload && typeof e.payload === 'object' ? e.payload : {}) as Record<string, unknown>;
    const entity = (entityId ?? payload.orderId ?? payload.invoiceId ?? payload.paymentId ?? payload.conversationId ?? null) as string | null;
    const envelope = { id: e.eventId, type: e.type, created_at: new Date().toISOString(), data: { entity_id: entity, ...payload } };
    const eps = await db.query<{ id: string }>(`SELECT id FROM wh_endpoints WHERE active AND (events ? '*' OR events ? $1)`, [e.type]);
    const now = new Date();
    for (const ep of eps) {
      await db.execute(`INSERT INTO wh_deliveries (id, endpoint_id, event_id, event_type, payload, next_attempt_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$6)
                        ON CONFLICT (endpoint_id, event_id) DO NOTHING`, [uuidv7(), ep.id, e.eventId, e.type, JSON.stringify(envelope), now]);
    }
  };

  /**
   * Sends what is due for one workspace. Rows are leased (attempts+1, next try pushed out) in a short transaction, then sent
   * outside of it, so a slow receiver never holds a lock and a crash only means a retry after the lease.
   */
  const deliver = async (tenantId: string, opts: { endpointId?: string; limit?: number } = {}) => {
    const store = await stores.forTenant(tenantId);
    const now = Date.now();
    const leased = await store.tx(async ({ db }) => {
      const due = await db.query<{ id: string }>(
        `SELECT id FROM wh_deliveries WHERE status = 'pending' AND next_attempt_at <= $1 AND ($2::uuid IS NULL OR endpoint_id = $2)
          ORDER BY next_attempt_at LIMIT ${Math.min(100, Math.max(1, opts.limit ?? 20))} FOR UPDATE SKIP LOCKED`, [new Date(now), opts.endpointId ?? null]);
      if (!due.length) return [];
      const ids = due.map((r) => r.id);
      await db.execute(`UPDATE wh_deliveries SET attempts = attempts + 1, next_attempt_at = $2 WHERE id = ANY($1::uuid[])`, [ids, new Date(now + LEASE_MS)]);
      return db.query<{ id: string; endpoint_id: string; payload: unknown; event_type: string; attempts: number; url: string | null; active: boolean | null; secret_sealed: string | null }>(
        `SELECT d.id, d.endpoint_id, d.payload, d.event_type, d.attempts, e.url, e.active, e.secret_sealed
           FROM wh_deliveries d LEFT JOIN wh_endpoints e ON e.id = d.endpoint_id WHERE d.id = ANY($1::uuid[])`, [ids]);
    });

    let delivered = 0, failed = 0;
    await Promise.all(leased.map(async (r) => {
      let status: number | null = null, error: string | null = null;
      if (!r.url || !r.active || !r.secret_sealed) error = 'endpoint disabled or removed';
      else {
        try {
          const secret = await secretOf(tenantId, r.endpoint_id, r.secret_sealed);
          const body = JSON.stringify(json(r.payload));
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
      await store.tx(async ({ db }) => {
        await db.execute(
          `UPDATE wh_deliveries SET response_status = $2, error = $3, status = CASE WHEN $4 THEN 'delivered' WHEN $5 THEN 'failed' ELSE 'pending' END,
                  delivered_at = CASE WHEN $4 THEN $6::timestamptz END, next_attempt_at = $7 WHERE id = $1`,
          [r.id, status, error, ok, terminal, at, new Date(at.getTime() + 1000 * (BACKOFF_SECONDS[Math.min(r.attempts, BACKOFF_SECONDS.length) - 1] ?? 43200))]);
        if (r.url) await db.execute(ok
          ? `UPDATE wh_endpoints SET consecutive_failures = 0, last_success_at = $2 WHERE id = $1`
          : `UPDATE wh_endpoints SET consecutive_failures = consecutive_failures + 1, last_failure_at = $2, active = active AND consecutive_failures + 1 < ${AUTO_DISABLE_AFTER} WHERE id = $1`,
          [r.endpoint_id, at]);
      });
      if (ok) delivered++; else failed++;
    }));
    return { delivered, failed };
  };

  const endpointRow = (r: Record<string, unknown>) => ({ ...r, events: json(r.events) });
  const guard = (req: FastifyRequest) => requirePerm(req.ctx, 'integration.manage');

  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores, logger: o.logger,
    events: Object.fromEntries(EVENT_TYPES.map((t) => [t, enqueue])),
    api: {
      deliver: async (req) => {
        if (req.ctx.caller !== 'core') throw new HttpError(403, 'forbidden', 'Only the platform asks for this.');
        const b = z.object({ endpointId: uuid.optional(), limit: z.number().int().min(1).max(100).optional() }).parse(req.body ?? {});
        return deliver(req.ctx.tenantId, b);
      },
      counts: async (req) => (await req.store()).tx(async ({ db }) => ({
        endpoints: Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM wh_endpoints WHERE active'))[0]!.n)
      }))
    },
    routes: (app) => {
      app.get('/events', async (req) => { guard(req); return { events: EVENT_TYPES }; });

      app.post('/endpoints', async (req, reply) => {
        guard(req);
        const b = createBody.parse(req.body);
        const url = await checkUrl(b.url);
        const id = randomUUID(); const secret = newSecret();
        const store = await req.store();
        const count = Number((await store.tx(({ db }) => db.query<{ n: string }>('SELECT count(*) AS n FROM wh_endpoints')))[0]!.n);
        if (count >= MAX_ENDPOINTS) throw new HttpError(400, 'bad_request', `At most ${MAX_ENDPOINTS} webhook endpoints`);
        const sealed = await core.vault.seal(req.ctx.tenantId, `wh:${id}`, secret);
        const now = new Date();
        const row = await store.tx(async ({ db }) => {
          await db.execute(`INSERT INTO wh_endpoints (id, url, description, events, secret_sealed, created_by, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)`,
            [id, url, b.description ?? null, JSON.stringify(b.events), sealed, req.ctx.userId ?? null, now]);
          return (await db.query<Record<string, unknown>>(`SELECT ${PUBLIC} FROM wh_endpoints WHERE id = $1`, [id]))[0]!;
        });
        return reply.code(201).send({ ...endpointRow(row), secret, secretNote: 'Copy the signing secret now: it is shown only once.' });
      });

      app.get('/endpoints', async (req) => {
        guard(req);
        return { data: (await (await req.store()).tx(({ db }) => db.query<Record<string, unknown>>(
          `SELECT ${PUBLIC}, (SELECT count(*)::int FROM wh_deliveries w WHERE w.endpoint_id = e.id AND w.status = 'pending') AS pending
             FROM wh_endpoints e ORDER BY created_at DESC`))).map(endpointRow) };
      });

      app.patch('/endpoints/:id', async (req) => {
        guard(req);
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = patchBody.parse(req.body);
        const url = b.url ? await checkUrl(b.url) : undefined;
        const row = await (await req.store()).tx(async ({ db }) => {
          const n = await db.execute(
            `UPDATE wh_endpoints SET url = COALESCE($2, url), description = CASE WHEN $3::boolean THEN $4 ELSE description END, events = COALESCE($5::jsonb, events),
                    active = COALESCE($6, active), consecutive_failures = CASE WHEN $6 IS TRUE THEN 0 ELSE consecutive_failures END, updated_at = $7
              WHERE id = $1`,
            [id, url ?? null, b.description !== undefined, b.description ?? null, b.events ? JSON.stringify(b.events) : null, b.active ?? null, new Date()]);
          return n ? (await db.query<Record<string, unknown>>(`SELECT ${PUBLIC} FROM wh_endpoints WHERE id = $1`, [id]))[0] : undefined;
        });
        if (!row) throw new HttpError(404, 'not_found', 'Endpoint not found');
        return endpointRow(row);
      });

      app.post('/endpoints/:id/rotate-secret', async (req) => {
        guard(req);
        const { id } = z.object({ id: uuid }).parse(req.params);
        const store = await req.store();
        if (!(await store.tx(({ db }) => db.query('SELECT 1 AS x FROM wh_endpoints WHERE id = $1', [id]))).length) throw new HttpError(404, 'not_found', 'Endpoint not found');
        const secret = newSecret();
        const sealed = await core.vault.seal(req.ctx.tenantId, `wh:${id}`, secret);
        await store.tx(({ db }) => db.execute('UPDATE wh_endpoints SET secret_sealed = $2, updated_at = $3 WHERE id = $1', [id, sealed, new Date()]));
        return { secret, secretNote: 'Copy the new signing secret now: it is shown only once. The old one no longer works.' };
      });

      app.delete('/endpoints/:id', async (req, reply) => {
        guard(req);
        const { id } = z.object({ id: uuid }).parse(req.params);
        if (!(await (await req.store()).tx(({ db }) => db.execute('DELETE FROM wh_endpoints WHERE id = $1', [id])))) throw new HttpError(404, 'not_found', 'Endpoint not found');
        return reply.code(204).send();
      });

      // a signed "ping": delivered within a few seconds, the result shows up in the delivery log
      app.post('/endpoints/:id/test', async (req, reply) => {
        guard(req);
        const { id } = z.object({ id: uuid }).parse(req.params);
        const deliveryId = await (await req.store()).tx(async ({ db }) => {
          if (!(await db.query('SELECT 1 AS x FROM wh_endpoints WHERE id = $1', [id])).length) throw new HttpError(404, 'not_found', 'Endpoint not found');
          const evId = randomUUID(); const did = uuidv7(); const now = new Date();
          await db.execute(`INSERT INTO wh_deliveries (id, endpoint_id, event_id, event_type, payload, next_attempt_at, created_at) VALUES ($1,$2,$3,'ping',$4,$5,$5)`,
            [did, id, evId, JSON.stringify({ id: evId, type: 'ping', created_at: now.toISOString(), data: { message: 'Test delivery from One by The Colloidal' } }), now]);
          return did;
        });
        return reply.code(202).send({ queued: true, deliveryId });
      });

      app.get('/endpoints/:id/deliveries', async (req) => {
        guard(req);
        const { id } = z.object({ id: uuid }).parse(req.params);
        return { data: await (await req.store()).tx(({ db }) => db.query(
          `SELECT id, event_type, status, attempts, response_status, error, next_attempt_at, created_at, delivered_at
             FROM wh_deliveries WHERE endpoint_id = $1 ORDER BY created_at DESC LIMIT 50`, [id])) };
      });
    }
  });
}

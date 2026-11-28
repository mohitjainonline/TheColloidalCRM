import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type Pool } from '@crm/db';
import { SecretVault, badRequest, notFound } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { audit } from '../common/helpers.js';
import { EVENT_TYPES, newSecret } from './delivery.js';
import { assertPublicUrl, defaultLookup, type Lookup } from './safety.js';

const uuid = z.string().uuid();
const MAX_ENDPOINTS = 10;
const PUBLIC = 'id, url, description, events, active, consecutive_failures, last_success_at, last_failure_at, created_at';

const events = z.array(z.enum(['*', ...EVENT_TYPES])).min(1).max(10).transform((a) => (a.includes('*') ? ['*'] : [...new Set(a)]));
const createBody = z.object({ url: z.string().trim().min(8).max(500), description: z.string().trim().max(200).optional(), events: events.default(['*']) }).strict();
const patchBody = z.object({ url: z.string().trim().min(8).max(500).optional(), description: z.string().trim().max(200).nullable().optional(), events: events.optional(), active: z.boolean().optional() })
  .strict().refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export async function webhookRoutes(app: FastifyInstance, d: { pool: Pool; vault: SecretVault; lookup?: Lookup }): Promise<void> {
  const lookup = d.lookup ?? defaultLookup;
  const checkUrl = async (u: string) => { try { return (await assertPublicUrl(u, lookup)).toString(); } catch (e) { throw badRequest((e as Error).message); } };
  const guard = requirePerm('integration.manage');

  app.get('/v1/webhooks/events', { preHandler: guard }, async () => ({ events: EVENT_TYPES }));

  app.post('/v1/webhooks/endpoints', { preHandler: guard }, async (req, reply) => {
    const b = createBody.parse(req.body);
    const url = await checkUrl(b.url);
    const id = randomUUID(); const secret = newSecret();
    const row = await withTenant(d.pool, req.user.tid, async (c) => {
      if (Number((await c.query('SELECT count(*) FROM webhook_endpoints')).rows[0].count) >= MAX_ENDPOINTS) throw badRequest(`At most ${MAX_ENDPOINTS} webhook endpoints`);
      const { data, keyVersion } = d.vault.encrypt(secret, `${req.user.tid}:${id}`);
      const r = (await c.query(
        `INSERT INTO webhook_endpoints (id, tenant_id, url, description, events, secret_enc, key_version, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${PUBLIC}`,
        [id, req.user.tid, url, b.description ?? null, b.events, data, keyVersion, req.user.sub])).rows[0];
      await audit(c, req.user.tid, req.user.sub, 'webhook.create', 'webhook_endpoint', id, { url, events: b.events });
      return r;
    });
    return reply.status(201).send({ ...row, secret, secretNote: 'Copy the signing secret now: it is shown only once.' });
  });

  app.get('/v1/webhooks/endpoints', { preHandler: guard }, async (req) => ({
    data: await withTenant(d.pool, req.user.tid, async (c) => (await c.query(
      `SELECT ${PUBLIC}, (SELECT count(*)::int FROM webhook_deliveries w WHERE w.endpoint_id=e.id AND w.status='pending') AS pending
         FROM webhook_endpoints e ORDER BY created_at DESC`)).rows)
  }));

  app.patch('/v1/webhooks/endpoints/:id', { preHandler: guard }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = patchBody.parse(req.body);
    const url = b.url ? await checkUrl(b.url) : undefined;
    return withTenant(d.pool, req.user.tid, async (c) => {
      const r = (await c.query(
        `UPDATE webhook_endpoints SET url=COALESCE($2,url), description=CASE WHEN $3::boolean THEN $4 ELSE description END, events=COALESCE($5,events),
                active=COALESCE($6,active), consecutive_failures=CASE WHEN $6 IS TRUE THEN 0 ELSE consecutive_failures END
          WHERE id=$1 RETURNING ${PUBLIC}`,
        [id, url ?? null, b.description !== undefined, b.description ?? null, b.events ?? null, b.active ?? null])).rows[0];
      if (!r) throw notFound('Endpoint not found');
      await audit(c, req.user.tid, req.user.sub, 'webhook.update', 'webhook_endpoint', id, { ...b });
      return r;
    });
  });

  app.post('/v1/webhooks/endpoints/:id/rotate-secret', { preHandler: guard }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const secret = newSecret();
    await withTenant(d.pool, req.user.tid, async (c) => {
      const { data, keyVersion } = d.vault.encrypt(secret, `${req.user.tid}:${id}`);
      if (!(await c.query('UPDATE webhook_endpoints SET secret_enc=$2, key_version=$3 WHERE id=$1 RETURNING id', [id, data, keyVersion])).rowCount) throw notFound('Endpoint not found');
      await audit(c, req.user.tid, req.user.sub, 'webhook.rotate_secret', 'webhook_endpoint', id);
    });
    return { secret, secretNote: 'Copy the new signing secret now: it is shown only once. The old one no longer works.' };
  });

  app.delete('/v1/webhooks/endpoints/:id', { preHandler: guard }, async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    await withTenant(d.pool, req.user.tid, async (c) => {
      if (!(await c.query('DELETE FROM webhook_endpoints WHERE id=$1 RETURNING id', [id])).rowCount) throw notFound('Endpoint not found');
      await audit(c, req.user.tid, req.user.sub, 'webhook.delete', 'webhook_endpoint', id);
    });
    return reply.status(204).send();
  });

  // queue a signed "ping"; the worker delivers it within a few seconds and the result shows up in the delivery log
  app.post('/v1/webhooks/endpoints/:id/test', { preHandler: guard }, async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const delivery = await withTenant(d.pool, req.user.tid, async (c) => {
      if (!(await c.query('SELECT 1 FROM webhook_endpoints WHERE id=$1', [id])).rowCount) throw notFound('Endpoint not found');
      const evId = randomUUID();
      return (await c.query(
        `INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event_id, event_type, payload) VALUES ($1,$2,$3,'ping',$4) RETURNING id`,
        [req.user.tid, id, evId, JSON.stringify({ id: evId, type: 'ping', created_at: new Date().toISOString(), data: { message: 'Test delivery from One by The Colloidal' } })])).rows[0];
    });
    return reply.status(202).send({ queued: true, deliveryId: delivery.id });
  });

  app.get('/v1/webhooks/endpoints/:id/deliveries', { preHandler: guard }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return { data: await withTenant(d.pool, req.user.tid, async (c) => (await c.query(
      `SELECT id, event_type, status, attempts, response_status, error, next_attempt_at, created_at, delivered_at
         FROM webhook_deliveries WHERE endpoint_id=$1 ORDER BY created_at DESC LIMIT 50`, [id])).rows) };
  });
}

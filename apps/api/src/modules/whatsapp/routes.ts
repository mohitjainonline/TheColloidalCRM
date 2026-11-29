import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import { AppError, SecretVault, hasPermission, notFound } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { audit } from '../common/helpers.js';
import { parseMetaWebhook, verifyMetaSignature, type WhatsAppSender } from './meta.js';
import { applyStatus, ingestInbound } from './service.js';
import type { Inventory } from '../apps-clients/inventory.js';
import { flushQueued } from './outbound.js';

export interface WhatsappDeps {
  pool: Pool; data: DataPool; adminPool: Pool; vault: SecretVault; gate?: EntitlementGate; inventory: Pick<Inventory, 'createOrder' | 'recentOrders'>;
  sender?: WhatsAppSender;
  appSecret?: string;        // META_APP_SECRET (signature check)
  verifyToken?: string;      // META_WEBHOOK_VERIFY_TOKEN (subscription handshake)
}

const uuid = z.string().uuid();
const safeEq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function whatsappRoutes(app: FastifyInstance, d: WhatsappDeps): Promise<void> {
  // ====================================================================== Meta webhook (public, signature protected)
  await app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body)); // signature is over the RAW body

    // Subscription handshake
    scope.get('/webhooks/whatsapp', async (req, reply) => {
      const q = req.query as Record<string, string | undefined>;
      if (!d.verifyToken) throw new AppError(404, 'not_found', 'WhatsApp is not configured');
      if (q['hub.mode'] === 'subscribe' && typeof q['hub.verify_token'] === 'string' && safeEq(q['hub.verify_token'], d.verifyToken) && q['hub.challenge']) {
        return reply.type('text/plain').send(String(q['hub.challenge']));
      }
      throw new AppError(403, 'forbidden', 'Verification failed');
    });

    scope.post('/webhooks/whatsapp', async (req, reply) => {
      if (!d.appSecret) throw new AppError(404, 'not_found', 'WhatsApp is not configured');
      const raw = typeof req.body === 'string' ? req.body : '';
      if (!verifyMetaSignature(raw, req.headers['x-hub-signature-256'], d.appSecret)) throw new AppError(401, 'invalid_signature', 'Signature verification failed');

      let body: unknown;
      try { body = JSON.parse(raw); } catch { throw new AppError(400, 'bad_payload', 'Invalid JSON'); }
      const { messages, statuses } = parseMetaWebhook(body);

      const tenants = new Set<string>();
      const results: string[] = [];
      for (const m of messages) {
        const r = await ingestInbound({ pool: d.data, adminPool: d.adminPool, gate: d.gate, inventory: d.inventory }, m);
        results.push(r.result);
        if (r.tenantId) tenants.add(r.tenantId);
      }
      for (const s of statuses) await applyStatus({ pool: d.data, adminPool: d.adminPool, gate: d.gate, inventory: d.inventory }, s);

      // fast path: send queued replies now; failures are retried by the worker, never surfaced to Meta
      if (tenants.size) await flushQueued({ adminPool: d.adminPool, pool: d.data, vault: d.vault, sender: d.sender, gate: d.gate }, { tenantIds: [...tenants] }).catch((e) => req.log.error(e));
      return reply.status(200).send({ received: true, results });
    });
  });

  // ====================================================================== connect a number
  // Manual/system-user-token connect. The guided Meta Embedded Signup flow (needs the platform's Meta app) is a later addition.
  app.post('/v1/whatsapp/accounts', { preHandler: requirePerm('integration.manage') }, async (req, reply) => {
    const b = z.object({
      phoneNumberId: z.string().regex(/^\d{5,20}$/), wabaId: z.string().regex(/^\d{5,20}$/),
      displayPhone: z.string().max(30).optional(), accessToken: z.string().min(10).max(1000)
    }).strict().parse(req.body);
    const connId = randomUUID();
    const row = await withTenant(d.pool, req.user.tid, async (c) => {
      const { data, keyVersion } = d.vault.encrypt(JSON.stringify({ accessToken: b.accessToken }), `${req.user.tid}:${connId}`);
      await c.query(`INSERT INTO connections (id, tenant_id, kind, provider, status, secret_enc, key_version, config, external_account_id, created_by)
                     VALUES ($1,$2,'whatsapp','meta_whatsapp','connected',$3,$4,$5,$6,$7)`,
        [connId, req.user.tid, data, keyVersion, JSON.stringify({ wabaId: b.wabaId }), b.wabaId, req.user.sub]);
      // phone_number_id is globally unique: a number can belong to one tenant only (a duplicate => 409, nothing else leaks)
      const r = (await c.query(`INSERT INTO wa_accounts (tenant_id, connection_id, waba_id, phone_number_id, display_phone) VALUES ($1,$2,$3,$4,$5)
                                RETURNING id, waba_id, phone_number_id, display_phone, webhook_subscribed`,
        [req.user.tid, connId, b.wabaId, b.phoneNumberId, b.displayPhone ?? null])).rows[0];
      await audit(c, req.user.tid, req.user.sub, 'whatsapp.connect', 'wa_account', r.id, { phoneNumberId: b.phoneNumberId });
      return { ...r, connectionId: connId, status: 'connected' };
    });
    return reply.status(201).send(row);
  });

  app.get('/v1/whatsapp/accounts', { preHandler: requirePerm('integration.manage') }, async (req) => ({
    data: await withTenant(d.pool, req.user.tid, async (c) => (await c.query(
      `SELECT wa.id, wa.waba_id, wa.phone_number_id, wa.display_phone, wa.webhook_subscribed, cn.status, cn.id AS connection_id
         FROM wa_accounts wa JOIN connections cn ON cn.id=wa.connection_id ORDER BY wa.id`)).rows)
  }));

  app.delete('/v1/whatsapp/accounts/:id', { preHandler: requirePerm('integration.manage') }, async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    await withTenant(d.pool, req.user.tid, async (c) => {
      const r = await c.query(
        `UPDATE connections SET secret_enc=NULL, status='disconnected', disconnected_at=now()
          WHERE id=(SELECT connection_id FROM wa_accounts WHERE id=$1) AND status<>'disconnected' RETURNING id`, [id]);
      if (!r.rowCount) throw notFound('Account not found');
      await audit(c, req.user.tid, req.user.sub, 'whatsapp.disconnect', 'wa_account', id);
    });
    return reply.status(204).send();
  });

  // ====================================================================== staff inbox
  const scoped = (perms: string[]) => !hasPermission(perms, 'customer.all');

  app.get('/v1/conversations', { preHandler: requirePerm('comms.read') }, async (req) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
    return { data: await withTenant(d.data, req.user.tid, async (c) => (await c.query(
      `SELECT cv.id, cv.contact_address, cv.customer_id, cu.business_name, cv.last_message_at, (cv.window_expires_at > now()) AS window_open
         FROM conversations cv LEFT JOIN customers cu ON cu.id = cv.customer_id
        WHERE (NOT $3 OR cu.assigned_user_id = $4)
        ORDER BY cv.last_message_at DESC NULLS LAST LIMIT $1 OFFSET $2`, [q.limit, q.offset, scoped(req.user.perms), req.user.sub])).rows) };
  });

  const visibleConv = async (c: import('pg').PoolClient, req: { user: { perms: string[]; sub: string } }, id: string) => {
    const r = await c.query<{ id: string; window_open: boolean }>(
      `SELECT cv.id, (cv.window_expires_at > now()) AS window_open FROM conversations cv LEFT JOIN customers cu ON cu.id=cv.customer_id
        WHERE cv.id=$1 AND (NOT $2 OR cu.assigned_user_id=$3)`, [id, scoped(req.user.perms), req.user.sub]);
    if (!r.rowCount) throw notFound('Conversation not found');
    return r.rows[0]!;
  };

  app.get('/v1/conversations/:id/messages', { preHandler: requirePerm('comms.read') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return { data: await withTenant(d.data, req.user.tid, async (c) => {
      await visibleConv(c, req, id);
      return (await c.query('SELECT id, direction, type, body, status, error, created_at FROM messages WHERE conversation_id=$1 ORDER BY created_at, id LIMIT 200', [id])).rows;
    }) };
  });

  app.post('/v1/conversations/:id/messages', { preHandler: requirePerm('comms.send') }, async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { text } = z.object({ text: z.string().trim().min(1).max(1000) }).strict().parse(req.body);
    const msg = await withTenant(d.data, req.user.tid, async (c) => {
      const conv = await visibleConv(c, req, id);
      if (!conv.window_open) throw new AppError(422, 'outside_24h_window', 'The 24-hour window is closed; an approved template is required (not available yet)');
      const m = (await c.query(
        `INSERT INTO messages (tenant_id, conversation_id, direction, type, body, status, sent_by, created_at) VALUES ($1,$2,'out','text',$3,'queued',$4, clock_timestamp()) RETURNING id`,
        [req.user.tid, id, text, req.user.sub])).rows[0];
      await audit(c, req.user.tid, req.user.sub, 'whatsapp.message.send', 'conversation', id);
      return m;
    });
    await flushQueued({ adminPool: d.adminPool, pool: d.data, vault: d.vault, sender: d.sender, gate: d.gate }, { tenantIds: [req.user.tid] }).catch((e) => req.log.error(e));
    const status = (await withTenant(d.data, req.user.tid, (c) => c.query('SELECT status, error FROM messages WHERE id=$1', [msg.id]))).rows[0];
    return reply.status(202).send({ id: msg.id, ...status });
  });
}

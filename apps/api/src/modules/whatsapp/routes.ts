import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type Pool } from '@crm/db';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import { AppError, SecretVault, notFound } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { audit } from '../common/helpers.js';
import { callAppOp, type AppOpDeps } from '../apps-clients/app-op.js';
import { parseMetaWebhook, verifyMetaSignature, type InboundMessage, type StatusUpdate } from './meta.js';

/**
 * WhatsApp in core (P17): only what must be platform-wide.
 *  - Meta's webhook: ONE address for the whole platform, signed with the platform's Meta app secret. Core checks the
 *    signature, finds the workspace that owns each business number (wa_accounts) and whether it has the WhatsApp app,
 *    then forwards that workspace's messages and receipts to the app (`inbound`). Conversations, the bot and sending are the app's.
 *  - Connecting a number: the number -> workspace registry and the access token (core's vault).
 */
export interface WhatsappDeps extends AppOpDeps {
  pool: Pool; adminPool: Pool; vault: SecretVault; gate: EntitlementGate;
  appSecret?: string;        // META_APP_SECRET (signature check)
  verifyToken?: string;      // META_WEBHOOK_VERIFY_TOKEN (subscription handshake)
}

const uuid = z.string().uuid();
const safeEq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Which workspace owns this business number? Only CONNECTED numbers route messages (disconnect = stop processing). */
async function routeAccount(adminPool: Pool, phoneNumberId: string) {
  return (await adminPool.query<{ id: string; tenant_id: string }>(
    `SELECT wa.id, wa.tenant_id FROM wa_accounts wa JOIN connections c ON c.id = wa.connection_id
      WHERE wa.phone_number_id=$1 AND c.status='connected'`, [phoneNumberId])).rows[0];
}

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

      // group by workspace, keeping the order of the messages
      const results: string[] = new Array(messages.length).fill('');
      const per = new Map<string, { messages: (InboundMessage & { waAccountId: string; at: number })[]; statuses: StatusUpdate[] }>();
      const bucket = (tid: string) => { let b = per.get(tid); if (!b) per.set(tid, b = { messages: [], statuses: [] }); return b; };
      const usable = new Map<string, boolean>();
      const appOn = async (tid: string) => { if (!usable.has(tid)) usable.set(tid, await d.gate.has(tid, 'whatsapp')); return usable.get(tid)!; };
      for (const [at, m] of messages.entries()) {
        const acc = await routeAccount(d.adminPool, m.phoneNumberId);
        if (!acc) { results[at] = 'ignored_unknown_number'; continue; }
        if (!(await appOn(acc.tenant_id))) { results[at] = 'ignored_app_off'; continue; }   // the app was switched off: messages are not processed
        bucket(acc.tenant_id).messages.push({ ...m, waAccountId: acc.id, at });
      }
      for (const s of statuses) {
        const acc = await routeAccount(d.adminPool, s.phoneNumberId);
        if (acc && (await appOn(acc.tenant_id))) bucket(acc.tenant_id).statuses.push(s);
      }
      for (const [tid, b] of per) {
        // one workspace failing (its database down, the app restarting) must not lose the others: Meta retries the whole delivery
        const out = await callAppOp<{ results: string[] }>(d, 'whatsapp', 'inbound', tid, {
          messages: b.messages.map(({ at: _at, phoneNumberId: _p, ...m }) => m), statuses: b.statuses.map(({ phoneNumberId: _p, ...s }) => s) });
        b.messages.forEach((m, n) => { results[m.at] = out.results[n] ?? 'handled'; });
      }
      return reply.status(200).send({ received: true, results });
    });
  });

  // ====================================================================== connect a number (registry + vault)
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
}

/** Core's worker: asks the WhatsApp app of each workspace with a connected number to send what is still queued (retries). */
export async function pokeWhatsAppFlush(d: AppOpDeps & { adminPool: Pool }): Promise<number> {
  const tenants = (await d.adminPool.query<{ tenant_id: string }>(
    `SELECT DISTINCT wa.tenant_id FROM wa_accounts wa JOIN connections cn ON cn.id = wa.connection_id WHERE cn.status = 'connected'`)).rows.map((r) => r.tenant_id);
  let sent = 0;
  for (const tid of tenants) {
    try { if (await d.gate.has(tid, 'whatsapp')) sent += (await callAppOp<{ sent: number }>(d, 'whatsapp', 'flush', tid, {})).sent; }
    catch { /* that workspace's app or database is not reachable: the next tick tries again */ }
  }
  return sent;
}

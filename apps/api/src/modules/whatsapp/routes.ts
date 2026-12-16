import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type Pool } from '@crm/db';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import { AppError, SecretVault, notFound } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { audit } from '../common/helpers.js';
import { callAppOp, type AppOpDeps } from '../apps-clients/app-op.js';
import { deliver } from '../inbound/buffer.js';
import { parseMetaWebhook, verifyMetaSignature, type InboundMessage, type StatusUpdate, type TemplateEvent } from './meta.js';
import { MetaError, newPin, type MetaGraph } from './embedded-signup.js';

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
  meta?: MetaGraph;          // Embedded Signup (P33): META_APP_ID + META_APP_SECRET + META_ES_CONFIG_ID
  /** N4: Meta's "leadgen" changes (object "page") on the same webhook address go to the Leads app (Facebook / Instagram lead ads) */
  leadgen?: (body: unknown) => Promise<unknown>;
}

const uuid = z.string().uuid();
const safeEq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Which workspace owns this business number? Only CONNECTED numbers route messages (disconnect = stop processing). */
async function routeAccount(adminPool: Pool, phoneNumberId: string) {
  return (await adminPool.query<{ id: string; tenant_id: string }>(
    `SELECT wa.id, wa.tenant_id FROM wa_accounts wa JOIN connections c ON c.id = wa.connection_id
      WHERE wa.phone_number_id=$1 AND c.status='connected'`, [phoneNumberId])).rows[0];
}

/** Which workspaces have a connected number in this WhatsApp Business Account (template changes are per account)? */
async function routeWaba(adminPool: Pool, wabaId: string): Promise<string[]> {
  return (await adminPool.query<{ tenant_id: string }>(
    `SELECT DISTINCT wa.tenant_id FROM wa_accounts wa JOIN connections c ON c.id = wa.connection_id WHERE wa.waba_id=$1 AND c.status='connected'`, [wabaId])).rows.map((r) => r.tenant_id);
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
      // N4: Facebook / Instagram lead ads come to the same address (object "page", field "leadgen")
      if ((body as { object?: unknown })?.object === 'page') {
        const r = d.leadgen ? await d.leadgen(body) : { handled: 0 };
        return reply.status(200).send({ received: true, leadgen: r });
      }
      const { messages, statuses, templates } = parseMetaWebhook(body);

      // group by workspace, keeping the order of the messages
      const results: string[] = new Array(messages.length).fill('');
      const per = new Map<string, { messages: (InboundMessage & { waAccountId: string; at: number })[]; statuses: StatusUpdate[]; templates: TemplateEvent[] }>();
      const bucket = (tid: string) => { let b = per.get(tid); if (!b) per.set(tid, b = { messages: [], statuses: [], templates: [] }); return b; };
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
      for (const t of templates) {
        for (const tid of await routeWaba(d.adminPool, t.wabaId)) if (await appOn(tid)) bucket(tid).templates.push(t);
      }
      for (const [tid, b] of per) {
        // one workspace failing (its database down, the app restarting) must not hold up the others or lose its messages:
        // core keeps them (encrypted) and hands them over in order when the app can take them (P28)
        const r = await deliver<{ results: string[] }>(d, tid, 'whatsapp', 'inbound', {
          messages: b.messages.map(({ at: _at, phoneNumberId: _p, ...m }) => m), statuses: b.statuses.map(({ phoneNumberId: _p, ...s }) => s),
          ...(b.templates.length ? { templates: b.templates } : {}) });
        b.messages.forEach((m, n) => { results[m.at] = r.buffered ? 'buffered' : r.out.results[n] ?? 'handled'; });
      }
      return reply.status(200).send({ received: true, results });
    });
  });

  /** Stores a connected number: the token (and PIN) in the vault, the number -> workspace registry. A number belongs to one workspace only. */
  /** The subscriber's catalog after the popup: chosen one if reachable, else a new one in their business; commerce on for the number. */
  const setUpCatalog = async (tid: string, token: string, b: { phoneNumberId: string; businessId?: string; catalogIds?: string[] }):
    Promise<{ catalogId: string | null; name: string | null; made: boolean; commerce: boolean; problem: string | null }> => {
    const m = d.meta!;
    let found: { id: string; name: string } | null = null;
    for (const id of b.catalogIds ?? []) { found = await m.catalog(token, id); if (found) break; }
    let made = false; let problem: string | null = null;
    if (!found && b.businessId) {
      const ws = (await d.adminPool.query<{ name: string }>('SELECT COALESCE(display_name, legal_name) AS name FROM tenants WHERE id=$1', [tid])).rows[0]?.name ?? 'Shop';
      try { const id = await m.createCatalog(token, b.businessId, `One – ${ws}`); found = { id, name: `One – ${ws}` }; made = true; }
      catch { problem = 'catalog_not_created'; }
    } else if (!found) problem = (b.catalogIds ?? []).length ? 'catalog_not_reachable' : 'no_catalog';
    let commerce = false;
    if (found) { try { await m.enableCommerce(token, b.phoneNumberId); commerce = true; } catch { /* shown on the catalog page */ } }
    return { catalogId: found?.id ?? null, name: found?.name ?? null, made, commerce, problem };
  };

  const saveAccount = async (tid: string, uid: string, a: { phoneNumberId: string; wabaId: string; displayPhone?: string | null; secret: Record<string, string>; via: 'manual' | 'embedded_signup'; subscribed: boolean; extra?: Record<string, unknown> }) => {
    const connId = randomUUID();
    return withTenant(d.pool, tid, async (c) => {
      const { data, keyVersion } = d.vault.encrypt(JSON.stringify(a.secret), `${tid}:${connId}`);
      await c.query(`INSERT INTO connections (id, tenant_id, kind, provider, status, secret_enc, key_version, config, external_account_id, created_by)
                     VALUES ($1,$2,'whatsapp','meta_whatsapp','connected',$3,$4,$5,$6,$7)`,
        [connId, tid, data, keyVersion, JSON.stringify({ wabaId: a.wabaId, via: a.via, ...(a.extra ?? {}) }), a.wabaId, uid]);
      // phone_number_id is globally unique: a number can belong to one tenant only (a duplicate => 409, nothing else leaks)
      const r = (await c.query(`INSERT INTO wa_accounts (tenant_id, connection_id, waba_id, phone_number_id, display_phone, webhook_subscribed) VALUES ($1,$2,$3,$4,$5,$6)
                                RETURNING id, waba_id, phone_number_id, display_phone, webhook_subscribed`,
        [tid, connId, a.wabaId, a.phoneNumberId, a.displayPhone ?? null, a.subscribed])).rows[0];
      await audit(c, tid, uid, 'whatsapp.connect', 'wa_account', r.id, { phoneNumberId: a.phoneNumberId, via: a.via });
      return { ...r, connectionId: connId, status: 'connected' };
    });
  };
  /** Is this number already connected to a workspace (any)? Checked before touching Meta, so nothing changes there for a duplicate. */
  const numberTaken = async (phoneNumberId: string) => (await d.adminPool.query(
    `SELECT 1 FROM wa_accounts wa JOIN connections c ON c.id = wa.connection_id WHERE wa.phone_number_id=$1 AND c.status='connected'`, [phoneNumberId])).rowCount! > 0;

  // ====================================================================== Embedded Signup (P33): "Connect with Facebook"
  // What the browser needs to open Facebook's popup (public values only; the app secret never leaves the server)
  app.get('/v1/whatsapp/embedded-signup', { preHandler: requirePerm('integration.manage') }, async () => d.meta?.publicConfig() ?? { available: false });

  // The popup finished: the browser sends Facebook's one-time code and the account + number the person picked.
  // The ids come from the browser, so they are checked with the business's own token before anything is saved.
  app.post('/v1/whatsapp/embedded-signup', { preHandler: requirePerm('integration.manage') }, async (req, reply) => {
    if (!d.meta?.available) throw new AppError(404, 'not_available', 'Connecting with Facebook is not set up on this server yet. Use the manual form.');
    const b = z.object({ code: z.string().min(10).max(2000), wabaId: z.string().regex(/^\d{5,20}$/), phoneNumberId: z.string().regex(/^\d{5,20}$/),
      // also from the popup (when the configuration asks for catalogs): the subscriber's business portfolio and the catalog(s) they chose
      businessId: z.string().regex(/^\d{5,25}$/).optional(), catalogIds: z.array(z.string().regex(/^\d{5,25}$/)).max(10).optional() }).strict().parse(req.body);
    if (await numberTaken(b.phoneNumberId)) throw new AppError(409, 'number_taken', 'This WhatsApp number is already connected to a workspace.');
    const token = await d.meta.exchangeCode(b.code);
    const num = (await d.meta.phoneNumbers(token, b.wabaId).catch(() => [])).find((p) => p.id === b.phoneNumberId);
    if (!num) throw new AppError(403, 'number_not_granted', 'Facebook did not give access to this number. Please connect again and pick the number in the popup.');
    // our app receives the account's messages; then the number is turned on for the Cloud API
    try { await d.meta.subscribe(token, b.wabaId); }
    catch { throw new AppError(502, 'meta_subscribe_failed', 'Meta did not let us receive messages for this account. Please try again.'); }
    const pin = newPin();
    let registered = true;
    try { await d.meta.register(token, b.phoneNumberId, pin); }
    catch (e) { if (!(e instanceof MetaError)) throw e; registered = false; }   // e.g. already registered with its own PIN: messages still work
    // the catalog, done for the subscriber: the one chosen in the popup, else a new one in their business; then the catalog
    // icon and cart are switched on for this number. Best effort: the number works without it, and the catalog page shows what is missing.
    const catalog = await setUpCatalog(req.user.tid, token, b);
    const row = await saveAccount(req.user.tid, req.user.sub, { phoneNumberId: b.phoneNumberId, wabaId: b.wabaId, displayPhone: num.display_phone_number ?? null,
      secret: registered ? { accessToken: token, pin } : { accessToken: token }, via: 'embedded_signup', subscribed: true,
      extra: { ...(b.businessId ? { businessId: b.businessId } : {}), ...(catalog.catalogId ? { catalogId: catalog.catalogId, catalogName: catalog.name, catalogMade: catalog.made, commerceEnabled: catalog.commerce } : {}), ...(catalog.problem ? { catalogProblem: catalog.problem } : {}) } });
    // first sync of the products into it (the WhatsApp app does it; a failure is shown on its catalog page)
    if (catalog.catalogId) void callAppOp(d, 'whatsapp', 'catalog_sync', req.user.tid, {}).catch(() => {});
    return reply.status(201).send({ ...row, verifiedName: num.verified_name ?? null, registered, catalog,
      ...(registered ? {} : { note: 'Connected. Meta did not turn the number on for the Cloud API from here; if messages do not arrive, open WhatsApp Manager and finish the number\'s setup there.' }) });
  });

  // ====================================================================== connect a number by hand (system user token)
  app.post('/v1/whatsapp/accounts', { preHandler: requirePerm('integration.manage') }, async (req, reply) => {
    const b = z.object({
      phoneNumberId: z.string().regex(/^\d{5,20}$/), wabaId: z.string().regex(/^\d{5,20}$/),
      displayPhone: z.string().max(30).optional(), accessToken: z.string().min(10).max(1000)
    }).strict().parse(req.body);
    const row = await saveAccount(req.user.tid, req.user.sub, { phoneNumberId: b.phoneNumberId, wabaId: b.wabaId, displayPhone: b.displayPhone, secret: { accessToken: b.accessToken }, via: 'manual', subscribed: false });
    return reply.status(201).send(row);
  });

  app.get('/v1/whatsapp/accounts', { preHandler: requirePerm('integration.manage') }, async (req) => ({
    data: await withTenant(d.pool, req.user.tid, async (c) => (await c.query(
      `SELECT wa.id, wa.waba_id, wa.phone_number_id, wa.display_phone, wa.webhook_subscribed, cn.status, cn.id AS connection_id
         FROM wa_accounts wa JOIN connections cn ON cn.id=wa.connection_id ORDER BY wa.id`)).rows)
  }));

  app.delete('/v1/whatsapp/accounts/:id', { preHandler: requirePerm('integration.manage') }, async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const gone = await withTenant(d.pool, req.user.tid, async (c) => {
      const before = (await c.query<{ id: string; secret_enc: Buffer | null; key_version: number; config: { wabaId?: string; via?: string } }>(
        `SELECT cn.id, cn.secret_enc, cn.key_version, cn.config FROM connections cn WHERE cn.id=(SELECT connection_id FROM wa_accounts WHERE id=$1) AND cn.status<>'disconnected' FOR UPDATE`, [id])).rows[0];
      if (!before) throw notFound('Account not found');
      await c.query(`UPDATE connections SET secret_enc=NULL, status='disconnected', disconnected_at=now() WHERE id=$1`, [before.id]);
      await c.query(`UPDATE wa_accounts SET active=false WHERE connection_id=$1`, [before.id]);   // the number can be connected again
      await audit(c, req.user.tid, req.user.sub, 'whatsapp.disconnect', 'wa_account', id);
      return before;
    });
    // connected with Facebook: also stop Meta sending this account's messages to us (best effort; our side is already off)
    if (gone.config?.via === 'embedded_signup' && gone.config.wabaId && gone.secret_enc && d.meta) {
      try {
        const { accessToken } = JSON.parse(d.vault.decrypt(gone.secret_enc, gone.key_version, `${req.user.tid}:${gone.id}`)) as { accessToken: string };
        const others = (await d.adminPool.query(`SELECT 1 FROM wa_accounts wa JOIN connections c ON c.id=wa.connection_id WHERE wa.waba_id=$1 AND c.status='connected'`, [gone.config.wabaId])).rowCount;
        if (!others) await d.meta.unsubscribe(accessToken, gone.config.wabaId);
      } catch { /* Meta unreachable or the token was revoked: nothing reaches the workspace anyway (routing needs a connected number) */ }
    }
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

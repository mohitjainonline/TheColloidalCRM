import { fileURLToPath } from 'node:url';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, StoreManager, createAppServer, requirePerm, uuidv7, type CoreClient, type Db, type KeyInput, type StoreResolver, type TenantContext } from '@crm/app-sdk';
import { manifest } from './manifest.js';
import { emptyState, runBot, type BotState } from './bot.js';
import { MetaGraphSender, PermanentSendError, TransientSendError, type WhatsAppSender } from './meta.js';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
export const UI_DIR = fileURLToPath(new URL('../ui', import.meta.url));

export function buildStores(resolver: StoreResolver, maxStores?: number): StoreManager {
  return new StoreManager({ manifest, resolver, migrationsDir: MIGRATIONS_DIR, maxStores });
}

const uuid = z.string().uuid();
const MAX_ATTEMPTS = 5;
const WINDOW_MS = 24 * 3_600_000;
const can = (ctx: TenantContext, perm: string) => ctx.perms.includes('*') || ctx.perms.includes(perm);
const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found`);

/** Timestamps that never go backwards within this process, so a reply always sorts after the message it answers. */
let lastTs = 0;
const tick = () => { lastTs = Math.max(Date.now(), lastTs + 1); return new Date(lastTs); };

const inboundBody = z.object({
  messages: z.array(z.object({ id: z.string().min(1).max(200), from: z.string().regex(/^\d{6,20}$/), waAccountId: uuid, profileName: z.string().max(200).optional(), type: z.string().max(40), text: z.string().max(5000).optional() })).max(100).default([]),
  statuses: z.array(z.object({ id: z.string().min(1).max(200), status: z.enum(['sent', 'delivered', 'read', 'failed']), errorTitle: z.string().max(300).optional() })).max(500).default([])
});
type Inbound = z.infer<typeof inboundBody>['messages'][number];

/**
 * The WhatsApp Business app. Meta calls ONE address for the platform; core checks Meta's signature, finds the workspace
 * that owns the business number and forwards that workspace's messages and delivery receipts here (`inbound`). This app
 * keeps the conversations, messages and consents, runs the ordering bot and sends replies with the workspace's own access
 * token (from core's vault). Core's worker calls `flush` regularly so a temporarily failed send is retried.
 */
export function buildWhatsAppApp(o: { corePublicKey: KeyInput; stores: StoreManager; core: CoreClient; sender?: WhatsAppSender; graphVersion?: string; logger?: boolean }) {
  const { core, stores } = o;
  const sender = o.sender ?? new MetaGraphSender(o.graphVersion ?? process.env.META_GRAPH_VERSION ?? 'v21.0');

  const queue = (db: Db, conversationId: string, body: string, force = false, sentBy: string | null = null) =>
    db.execute(`INSERT INTO wa_messages (id, conversation_id, direction, type, body, status, force_send, sent_by, created_at) VALUES ($1, $2, 'out', 'text', $3, 'queued', $4, $5, $6)`,
      [uuidv7(), conversationId, body, force, sentBy, tick()]);

  /** One inbound message: dedupe → known customer? → store → (consent | bot) → queue replies. One transaction per message. */
  const ingest = async (tenantId: string, m: Inbound, currency: () => Promise<string>): Promise<string> => {
    const store = await stores.forTenant(tenantId);
    return store.tx(async ({ db, publish }) => {
      // Meta re-delivers: the same message id is processed once (a parallel duplicate waits here, then sees it was done)
      if (!(await db.execute('INSERT INTO wa_processed (message_id, received_at) VALUES ($1, $2) ON CONFLICT DO NOTHING', [m.id, new Date()]))) return 'duplicate';
      const phone = `+${m.from}`;
      const customer = (await core.customers.list(tenantId, { whatsapp: phone, limit: 1 }))[0];
      const now = tick();
      const conv = (await db.query<{ id: string; state: BotState | string | null }>(
        `INSERT INTO wa_conversations (id, wa_account_id, contact_address, customer_id, customer_name, window_expires_at, last_message_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
         ON CONFLICT (wa_account_id, contact_address) DO UPDATE SET window_expires_at = EXCLUDED.window_expires_at, last_message_at = EXCLUDED.last_message_at,
           customer_id = COALESCE(EXCLUDED.customer_id, wa_conversations.customer_id), customer_name = COALESCE(EXCLUDED.customer_name, wa_conversations.customer_name)
         RETURNING id, state`,
        [uuidv7(), m.waAccountId, phone, customer?.id ?? null, customer?.business_name ?? null, new Date(now.getTime() + WINDOW_MS), now]))[0]!;
      await db.execute(`INSERT INTO wa_messages (id, conversation_id, direction, type, body, provider_message_id, status, created_at) VALUES ($1, $2, 'in', $3, $4, $5, 'delivered', $6)`,
        [uuidv7(), conv.id, m.type, m.text ?? null, m.id, now]);

      // unknown sender: never create a customer or reveal anything; hand over to the team
      if (!customer) {
        await queue(db, conv.id, 'Thanks for contacting us. This number is not registered yet, our team will get in touch with you shortly.', true);
        await publish('whatsapp.unknown_contact', { phone, name: m.profileName ?? null, conversationId: conv.id });
        return 'unknown_contact';
      }

      // consent: the customer wrote to us first (opt-in recorded once); STOP / START respected
      const text = (m.text ?? '').trim();
      const word = text.toLowerCase();
      const last = (await db.query<{ status: string }>('SELECT status FROM wa_consents WHERE customer_id = $1 ORDER BY recorded_at DESC, id DESC LIMIT 1', [customer.id]))[0];
      const setConsent = (status: 'opted_in' | 'opted_out', source: string) =>
        db.execute('INSERT INTO wa_consents (id, customer_id, status, source, recorded_at) VALUES ($1, $2, $3, $4, $5)', [uuidv7(), customer.id, status, source, tick()]);
      if (['stop', 'unsubscribe', 'opt out', 'optout'].includes(word)) {
        await setConsent('opted_out', 'whatsapp_keyword');
        await queue(db, conv.id, 'You have been unsubscribed and will not receive further messages. Reply START to subscribe again.', true);
        return 'opted_out';
      }
      if (word === 'start' || word === 'subscribe') {
        await setConsent('opted_in', 'whatsapp_keyword');
        await queue(db, conv.id, 'Welcome back! Send "menu" to see what you can do.');
        return 'opted_in';
      }
      if (!last) await setConsent('opted_in', 'inbound_message');
      if (last?.status === 'opted_out') return 'ignored_opted_out';   // opted out: stay silent until START

      if (m.type !== 'text' || !text) {
        await queue(db, conv.id, 'I can only read text messages for now. Send "menu" to see what you can do.');
        return 'unsupported_type';
      }
      const saved = typeof conv.state === 'string' ? JSON.parse(conv.state) as BotState : conv.state;
      const out = await runBot({ core, tenantId, currency: await currency(), customer, state: saved?.cart ? saved : emptyState(), text, messageId: m.id });
      for (const r of out.replies) await queue(db, conv.id, r);
      await db.execute('UPDATE wa_conversations SET state = $2 WHERE id = $1', [conv.id, JSON.stringify(out.state)]);
      return out.orderId ? 'order_created' : 'handled';
    });
  };

  /** Delivery receipts only move forward (queued < sent < delivered < read); failures are recorded. */
  const applyStatus = async (tenantId: string, s: z.infer<typeof inboundBody>['statuses'][number]) => {
    const store = await stores.forTenant(tenantId);
    await store.tx(async ({ db }) => {
      if (s.status === 'failed') {
        await db.execute(`UPDATE wa_messages SET status = 'failed', error = $2 WHERE provider_message_id = $1 AND direction = 'out' AND status IN ('queued','sent')`, [s.id, s.errorTitle ?? 'delivery_failed']);
        return;
      }
      await db.execute(`UPDATE wa_messages SET status = $2 WHERE provider_message_id = $1 AND direction = 'out'
          AND array_position(ARRAY['queued','sent','delivered','read'], status) < array_position(ARRAY['queued','sent','delivered','read'], $2::text)`, [s.id, s.status]);
    });
  };

  /**
   * Sends this workspace's queued messages. Rows are claimed with FOR UPDATE SKIP LOCKED, so the fast path (right after a
   * message) and the retry path (core's worker) never send the same message twice. Policy is checked at send time:
   * number still connected, 24-hour window, customer opt-out. (Messages outside the window need an approved template,
   * which is not built yet, so they are refused, not faked.)
   */
  const flush = async (tenantId: string, limit = 50): Promise<number> => {
    const accounts = new Map((await core.connections.list(tenantId, 'whatsapp')).map((c) => [String(c.config.waAccountId), { token: c.secrets.accessToken, phoneNumberId: String(c.config.phoneNumberId) }]));
    const store = await stores.forTenant(tenantId);
    return store.tx(async ({ db }) => {
      const rows = await db.query<{ id: string; body: string; attempts: number; force_send: boolean; contact_address: string; window_expires_at: Date | string | null; customer_id: string | null; wa_account_id: string }>(
        `SELECT m.id, m.body, m.attempts, m.force_send, c.contact_address, c.window_expires_at, c.customer_id, c.wa_account_id
           FROM wa_messages m JOIN wa_conversations c ON c.id = m.conversation_id
          WHERE m.direction = 'out' AND m.status = 'queued' ORDER BY m.created_at LIMIT ${Math.min(200, Math.max(1, limit))} FOR UPDATE OF m SKIP LOCKED`);
      let sent = 0;
      for (const m of rows) {
        const fail = (reason: string) => db.execute(`UPDATE wa_messages SET status = 'failed', error = $2 WHERE id = $1`, [m.id, reason]);
        const acc = accounts.get(m.wa_account_id);
        if (!acc?.token) { await fail('connection_disconnected'); continue; }
        if (!m.window_expires_at || new Date(m.window_expires_at).getTime() < Date.now()) { await fail('outside_24h_window_template_required'); continue; }
        if (m.customer_id && !m.force_send) {
          const consent = (await db.query<{ status: string }>('SELECT status FROM wa_consents WHERE customer_id = $1 ORDER BY recorded_at DESC, id DESC LIMIT 1', [m.customer_id]))[0];
          if (consent?.status === 'opted_out') { await fail('customer_opted_out'); continue; }
        }
        try {
          const r = await sender.sendText({ accessToken: acc.token, phoneNumberId: acc.phoneNumberId, to: m.contact_address.replace(/^\+/, ''), body: m.body });
          await db.execute(`UPDATE wa_messages SET status = 'sent', provider_message_id = $2, error = NULL, attempts = attempts + 1 WHERE id = $1`, [m.id, r.messageId]);
          sent++;
        } catch (e) {
          if (e instanceof TransientSendError && m.attempts + 1 < MAX_ATTEMPTS) {
            await db.execute('UPDATE wa_messages SET attempts = attempts + 1, error = $2 WHERE id = $1', [m.id, e.message]);   // stays queued: retried later
          } else {
            await db.execute(`UPDATE wa_messages SET status = 'failed', attempts = attempts + 1, error = $2 WHERE id = $1`,
              [m.id, e instanceof PermanentSendError || e instanceof TransientSendError ? e.message : 'send_error']);
          }
        }
      }
      return sent;
    });
  };

  /** Customers this person may see (null = all): without customer.all, only those assigned to them. */
  const visibleCustomers = async (ctx: TenantContext): Promise<Set<string> | null> => {
    if (!ctx.userId || can(ctx, 'customer.all')) return null;
    const ids = new Set<string>();
    for (let offset = 0; offset < 2000; offset += 100) {
      const batch = await core.customers.list(ctx.tenantId, { assignedTo: ctx.userId, limit: 100, offset });
      batch.forEach((c) => ids.add(c.id));
      if (batch.length < 100) break;
    }
    return ids;
  };
  const conversationFor = async (req: FastifyRequest) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const store = await req.store();
    const conv = (await store.tx(({ db }) => db.query<{ id: string; customer_id: string | null; window_expires_at: Date | string | null }>(
      'SELECT id, customer_id, window_expires_at FROM wa_conversations WHERE id = $1', [id])))[0];
    if (!conv) throw notFound('Conversation');
    const vis = await visibleCustomers(req.ctx);
    if (vis && (!conv.customer_id || !vis.has(conv.customer_id))) throw notFound('Conversation');
    return { store, conv, open: !!conv.window_expires_at && new Date(conv.window_expires_at).getTime() > Date.now() };
  };

  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores, logger: o.logger, uiDir: UI_DIR,
    api: {
      // this workspace's part of Meta's webhook, already checked by core (signature, number -> workspace, app on)
      inbound: async (req) => {
        if (req.ctx.caller !== 'core') throw new HttpError(403, 'forbidden', 'Only the platform forwards WhatsApp messages.');
        const b = inboundBody.parse(req.body ?? {});
        const tid = req.ctx.tenantId;
        let cur: string | undefined;
        const currency = async () => (cur ??= (await core.workspace.get(tid)).currency);
        const results: string[] = [];
        for (const m of b.messages) results.push(await ingest(tid, m, currency));
        for (const s of b.statuses) await applyStatus(tid, s);
        // fast path: send the replies now; a failure is retried by the regular flush, never reported to Meta
        if (b.messages.length) await flush(tid).catch((e) => req.log.error({ err: e }, 'whatsapp send failed'));
        return { results };
      },
      // core's worker: retry what is still queued
      flush: async (req) => {
        if (req.ctx.caller !== 'core') throw new HttpError(403, 'forbidden', 'Only the platform asks for this.');
        return { sent: await flush(req.ctx.tenantId) };
      }
    },
    routes: (app) => {
      // the team's inbox
      app.get('/conversations', async (req) => {
        requirePerm(req.ctx, 'comms.read');
        const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
        const vis = await visibleCustomers(req.ctx);
        const rows = await (await req.store()).tx(({ db }) => db.query<{ customer_id: string | null; window_expires_at: Date | string | null }>(
          `SELECT id, contact_address, customer_id, customer_name AS business_name, last_message_at, window_expires_at FROM wa_conversations
            ORDER BY last_message_at DESC NULLS LAST LIMIT ${vis ? 500 : q.limit} OFFSET ${vis ? 0 : q.offset}`));
        const mine = vis ? rows.filter((r) => r.customer_id && vis.has(r.customer_id)).slice(q.offset, q.offset + q.limit) : rows;
        return { data: mine.map(({ window_expires_at, ...r }) => ({ ...r, window_open: !!window_expires_at && new Date(window_expires_at).getTime() > Date.now() })) };
      });
      app.get('/conversations/:id/messages', async (req) => {
        requirePerm(req.ctx, 'comms.read');
        const { store, conv } = await conversationFor(req);
        return { data: await store.tx(({ db }) => db.query('SELECT id, direction, type, body, status, error, created_at FROM wa_messages WHERE conversation_id = $1 ORDER BY created_at, id LIMIT 200', [conv.id])) };
      });
      app.post('/conversations/:id/messages', async (req, reply) => {
        requirePerm(req.ctx, 'comms.send');
        const { text } = z.object({ text: z.string().trim().min(1).max(1000) }).strict().parse(req.body);
        const { store, conv, open } = await conversationFor(req);
        if (!open) throw new HttpError(422, 'outside_24h_window', 'The 24-hour window is closed; an approved template is required (not available yet)');
        const id = uuidv7();
        await store.tx(({ db }) => db.execute(`INSERT INTO wa_messages (id, conversation_id, direction, type, body, status, sent_by, created_at) VALUES ($1, $2, 'out', 'text', $3, 'queued', $4, $5)`,
          [id, conv.id, text, req.ctx.userId ?? null, tick()]));
        await flush(req.ctx.tenantId).catch((e) => req.log.error({ err: e }, 'whatsapp send failed'));
        const row = (await store.tx(({ db }) => db.query<{ status: string; error: string | null }>('SELECT status, error FROM wa_messages WHERE id = $1', [id])))[0]!;
        return reply.code(202).send({ id, ...row });
      });
      app.get('/status', async (req) => {
        requirePerm(req.ctx, 'comms.read');
        const conns = await core.connections.list(req.ctx.tenantId, 'whatsapp');
        return { connected: conns.length > 0, numbers: conns.map((c) => ({ displayPhone: c.config.displayPhone ?? null })) };
      });
    }
  });
}

import { fileURLToPath } from 'node:url';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, StoreManager, createAppServer, requirePerm, seesUser, uuidv7, type CoreClient, type KeyInput, type Records, type StoreManagerOptions, type StoreResolver, type TenantContext, type RecordsEventHandler } from '@crm/app-sdk';
import { manifest } from './manifest.js';
import { schema } from './schema.js';
import { emptyState, placeOrder, runBot, type BotState } from './bot.js';
import { MetaCatalogApi, catalogModule, type CatalogApi } from './catalog.js';
import { MetaGraphSender, PermanentSendError, TransientSendError, type TemplateMessage, type WhatsAppSender } from './meta.js';
import { MetaTemplateApi, type TemplateApi } from './templates.js';
import { templatesModule } from './template-routes.js';
import { leadChat, numberConsent, setNumberConsent } from './lead-chat.js';

export const UI_DIR = fileURLToPath(new URL('../ui', import.meta.url));

/** The app's stores: tables (or Sheet tabs) come from the records schema, so any engine works (R7). */
export function buildStores(resolver: StoreResolver, maxStores?: number, more: Partial<StoreManagerOptions> = {}): StoreManager {
  return new StoreManager({ manifest, schema, resolver, migrationsDir: '/nonexistent', maxStores, ...more });
}
const RANK: Record<string, number> = { queued: 0, sent: 1, delivered: 2, read: 3 };
const ms = (v: unknown) => (v ? new Date(v as Date).getTime() : null);
/** The customer's latest consent (append-only rows; the latest counts). */
const latestConsent = async (rec: Records, customerId: string) =>
  (await rec.find('consents', { customer_id: customerId }, { orderBy: [['recorded_at', 'desc'], ['id', 'desc']], limit: 1 }))[0]?.status as string | undefined;

const uuid = z.string().uuid();
const MAX_ATTEMPTS = 5;
const WINDOW_MS = 24 * 3_600_000;
const can = (ctx: TenantContext, perm: string) => ctx.perms.includes('*') || ctx.perms.includes(perm);
const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found`);

/** Timestamps that never go backwards within this process, so a reply always sorts after the message it answers. */
let lastTs = 0;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const tick = () => { lastTs = Math.max(Date.now(), lastTs + 1); return new Date(lastTs); };

const inboundBody = z.object({
  messages: z.array(z.object({ id: z.string().min(1).max(200), from: z.string().regex(/^\d{6,20}$/), waAccountId: uuid, profileName: z.string().max(200).optional(), type: z.string().max(40), text: z.string().max(5000).optional(),
    // a cart from the WhatsApp catalog: retailer ids are our product ids
    order: z.object({ catalogId: z.string().max(40), items: z.array(z.object({ retailerId: z.string().max(100), quantity: z.number().int().min(0).max(100000) })).max(100), text: z.string().max(1000).optional() }).optional() })).max(100).default([]),
  statuses: z.array(z.object({ id: z.string().min(1).max(200), status: z.enum(['sent', 'delivered', 'read', 'failed']), errorTitle: z.string().max(300).optional() })).max(500).default([]),
  // template changes from Meta (status / quality / category), for this workspace's WhatsApp Business Account (P40)
  templates: z.array(z.object({ wabaId: z.string().max(40), field: z.enum(['status', 'quality', 'category']), templateId: z.string().regex(/^\d{1,30}$/), name: z.string().max(512).optional(),
    language: z.string().max(20).optional(), event: z.string().max(40).optional(), reason: z.string().max(80).nullable().optional(), detail: z.string().max(500).nullable().optional(),
    quality: z.string().max(20).optional(), category: z.string().max(40).optional() })).max(200).default([])
});
type Inbound = z.infer<typeof inboundBody>['messages'][number];

/**
 * The WhatsApp Business app. Meta calls ONE address for the platform; core checks Meta's signature, finds the workspace
 * that owns the business number and forwards that workspace's messages and delivery receipts here (`inbound`). This app
 * keeps the conversations, messages and consents, runs the ordering bot and sends replies with the workspace's own access
 * token (from core's vault). Core's worker calls `flush` regularly so a temporarily failed send is retried.
 */
export function buildWhatsAppApp(o: { corePublicKey: KeyInput; stores: StoreManager; core: CoreClient; sender?: WhatsAppSender; catalogApi?: CatalogApi; templateApi?: TemplateApi; graphVersion?: string; logger?: boolean }) {
  const { core, stores } = o;
  const sender = o.sender ?? new MetaGraphSender(o.graphVersion ?? process.env.META_GRAPH_VERSION ?? 'v21.0');

  const queue = (rec: Records, conversationId: string, body: string, force = false, sentBy: string | null = null) =>
    rec.insert('messages', { id: uuidv7(), conversation_id: conversationId, direction: 'out', type: 'text', body, status: 'queued', provider_message_id: null, error: null,
      attempts: 0, force_send: force, sent_by: sentBy, created_at: tick() });

  /**
   * The bell: a new message tells the team (one notification per chat, counted). Who sees it is the inbox rule: people
   * with comms.read who see every customer, or the person the customer is assigned to. Never fails the message.
   */
  const tellTeam = async (tenantId: string, m: Inbound, convId: string, customer: { id: string; business_name?: string | null; assigned_user_id?: string | null } | undefined) => {
    const who = customer?.business_name || `+${m.from}`;
    const preview = m.type === 'text' && m.text ? m.text.replace(/\s+/g, ' ').slice(0, 140) : `(${m.type})`;
    try { await core.notifications.notify(tenantId, {
      kind: 'whatsapp.message', groupKey: `conv:${convId}`, link: `/app/x/whatsapp/c/${convId}`,
      title: customer ? `WhatsApp: ${who}` : `WhatsApp: new number ${who}`, body: preview,
      perm: 'comms.read', allPerm: 'customer.all', ...(customer?.assigned_user_id ? { userId: customer.assigned_user_id } : {})
    }); } catch { /* the bell is a convenience: a failure here never affects the message */ }
  };

  /** One inbound message: dedupe → known customer? → store → (consent | bot) → queue replies. One transaction per message. */
  const ingest = async (tenantId: string, m: Inbound, currency: () => Promise<string>): Promise<string> => {
    let seenConv: { id: string; customer: Parameters<typeof tellTeam>[3] } | null = null;
    const result = await ingestTx(tenantId, m, currency, (id, customer) => { seenConv = { id, customer }; });
    const s = seenConv as { id: string; customer: Parameters<typeof tellTeam>[3] } | null;
    if (s && result !== 'duplicate') await tellTeam(tenantId, m, s.id, s.customer);
    return result;
  };
  const ingestTx = async (tenantId: string, m: Inbound, currency: () => Promise<string>, seen: (convId: string, customer: Parameters<typeof tellTeam>[3]) => void): Promise<string> => {
    const store = await stores.forTenant(tenantId);
    const phone = `+${m.from}`;
    const customer = (await core.customers.list(tenantId, { whatsapp: phone, limit: 1 }))[0];   // asked before the transaction
    return store.records(async ({ rec: db, publish }) => {
      // Meta re-delivers: the same message id is processed once (a parallel duplicate waits here, then sees it was done)
      if (!(await db.insertIfAbsent('processed', { message_id: m.id, received_at: new Date() }))) return 'duplicate';
      // one conversation per business number and customer number, also when two messages arrive at once
      await db.lock(`wa-conv:${m.waAccountId}:${phone}`);
      const now = tick();
      const window = new Date(now.getTime() + WINDOW_MS);
      let conv = (await db.find('conversations', { wa_account_id: m.waAccountId, contact_address: phone }, { limit: 1, forUpdate: true }))[0];
      if (conv) {
        await db.update('conversations', { id: conv.id as string }, { window_expires_at: window, last_message_at: now,
          ...(customer ? { customer_id: customer.id, customer_name: customer.business_name ?? null } : {}) });
      } else {
        conv = { id: uuidv7(), wa_account_id: m.waAccountId, contact_address: phone, customer_id: customer?.id ?? null, customer_name: customer?.business_name ?? null,
          state: {}, window_expires_at: window, last_message_at: now, created_at: now };
        await db.insert('conversations', conv);
      }
      const convId = conv.id as string;
      seen(convId, customer);
      await db.insert('messages', { id: uuidv7(), conversation_id: convId, direction: 'in', type: m.type, body: m.text ?? null, provider_message_id: m.id, status: 'delivered',
        error: null, attempts: 0, force_send: false, sent_by: null, created_at: now });

      // unknown sender: never create a customer or reveal anything; hand over to the team
      if (!customer) {
        // STOP / START from a number that is not a customer (e.g. a lead): kept per number (lead page messages respect it)
        const w = (m.text ?? '').trim().toLowerCase();
        if (['stop', 'unsubscribe', 'opt out', 'optout'].includes(w)) {
          await setNumberConsent(db, phone, 'opted_out', tick());
          await queue(db, convId, 'You have been unsubscribed and will not receive further messages. Reply START to subscribe again.', true);
          return 'opted_out';
        }
        if (w === 'start' || w === 'subscribe') await setNumberConsent(db, phone, 'opted_in', tick());
        // a lead's chat: the team is talking to them, so no "not registered" auto-reply
        if (conv.lead_id) { await publish('whatsapp.unknown_contact', { phone, name: m.profileName ?? null, conversationId: convId }); return 'lead_message'; }
        await queue(db, convId, 'Thanks for contacting us. This number is not registered yet, our team will get in touch with you shortly.', true);
        await publish('whatsapp.unknown_contact', { phone, name: m.profileName ?? null, conversationId: convId });
        return 'unknown_contact';
      }

      // N10: the Helpdesk hears every message of a known customer (a keyword ticket, their open ticket, a rating answer)
      if (m.text) await publish('whatsapp.message_in', { customerId: customer.id, customerName: customer.business_name ?? null, phone, text: m.text.slice(0, 4000), messageId: m.id, conversationId: convId });
      // consent: the customer wrote to us first (opt-in recorded once); STOP / START respected
      const text = (m.text ?? '').trim();
      const word = text.toLowerCase();
      const last = await latestConsent(db, customer.id);
      const setConsent = (status: 'opted_in' | 'opted_out', source: string) =>
        db.insert('consents', { id: uuidv7(), customer_id: customer.id, status, source, recorded_at: tick() });
      if (['stop', 'unsubscribe', 'opt out', 'optout'].includes(word)) {
        await setConsent('opted_out', 'whatsapp_keyword');
        await queue(db, convId, 'You have been unsubscribed and will not receive further messages. Reply START to subscribe again.', true);
        return 'opted_out';
      }
      if (word === 'start' || word === 'subscribe') {
        await setConsent('opted_in', 'whatsapp_keyword');
        await queue(db, convId, 'Welcome back! Send "menu" to see what you can do.');
        return 'opted_in';
      }
      if (!last) await setConsent('opted_in', 'inbound_message');
      if (last === 'opted_out') return 'ignored_opted_out';   // opted out: stay silent until START

      // a cart sent from the WhatsApp catalog: placed like "confirm" (the customer's own prices, GST, stock, credit)
      if (m.type === 'order' && m.order) {
        const lines = m.order.items.filter((x) => UUID_RE.test(x.retailerId) && x.quantity > 0).map((x) => ({ productId: x.retailerId, qty: x.quantity }));
        const ignored = m.order.items.length - lines.length;
        if (!lines.length) { await queue(db, convId, 'We could not read the items in your cart. Please try again or send "menu".'); return 'order_unreadable'; }
        const r = await placeOrder({ core, tenantId, currency: await currency(), customerId: customer.id, messageId: m.id, lines });
        await queue(db, convId, ignored ? `${r.reply}\n(${ignored} item${ignored > 1 ? 's' : ''} in your cart could not be found and ${ignored > 1 ? 'were' : 'was'} left out.)` : r.reply);
        return r.orderId ? 'order_created' : 'order_refused';
      }
      if (m.type !== 'text' || !text) {
        await queue(db, convId, 'I can only read text messages for now. Send "menu" to see what you can do.');
        return 'unsupported_type';
      }
      const saved = (typeof conv.state === 'string' ? JSON.parse(conv.state) : conv.state) as BotState | null;
      const out = await runBot({ core, tenantId, currency: await currency(), customer, state: saved?.cart ? saved : emptyState(), text, messageId: m.id });
      for (const r of out.replies) await queue(db, convId, r);
      await db.update('conversations', { id: convId }, { state: out.state as unknown as Record<string, unknown> });
      return out.orderId ? 'order_created' : 'handled';
    });
  };

  /** Delivery receipts only move forward (queued < sent < delivered < read); failures are recorded. */
  const applyStatus = async (tenantId: string, s: z.infer<typeof inboundBody>['statuses'][number]) => {
    const store = await stores.forTenant(tenantId);
    await store.records(async ({ rec }) => {
      if (s.status === 'failed') {
        await rec.update('messages', { provider_message_id: s.id, direction: 'out', status: { in: ['queued', 'sent'] } }, { status: 'failed', error: s.errorTitle ?? 'delivery_failed' });
        return;
      }
      const earlier = Object.keys(RANK).filter((k) => RANK[k]! < RANK[s.status]!);   // only forward: queued < sent < delivered < read
      await rec.update('messages', { provider_message_id: s.id, direction: 'out', status: { in: earlier } }, { status: s.status });
    });
  };

  /**
   * Sends this workspace's queued messages. Rows are claimed with FOR UPDATE SKIP LOCKED, so the fast path (right after a
   * message) and the retry path (core's worker) never send the same message twice. Policy is checked at send time:
   * number still connected, 24-hour window (approved templates excepted, P40), customer opt-out.
   */
  const flush = async (tenantId: string, limit = 50): Promise<number> => {
    const accounts = new Map((await core.connections.list(tenantId, 'whatsapp')).map((c) => [String(c.config.waAccountId), { token: c.secrets.accessToken, phoneNumberId: String(c.config.phoneNumberId) }]));
    const store = await stores.forTenant(tenantId);
    return store.records(async ({ rec: db }) => {
      const queued = await db.claim('messages', { direction: 'out', status: 'queued' }, { orderBy: [['created_at', 'asc']], limit: Math.min(200, Math.max(1, limit)) });
      const convs = queued.length ? new Map((await db.find('conversations', { id: { in: [...new Set(queued.map((q) => q.conversation_id))] } })).map((c) => [c.id as string, c])) : new Map();
      const rows = queued.flatMap((q) => {
        const c = convs.get(q.conversation_id as string);
        const template = (typeof q.template === 'string' ? JSON.parse(q.template) : q.template) as (TemplateMessage & { category?: string }) | null;
        return c ? [{ id: q.id as string, body: q.body as string, attempts: q.attempts as number, force_send: q.force_send as boolean, contact_address: c.contact_address as string, template: q.type === 'template' ? template : null,
          window_expires_at: c.window_expires_at as Date | null, customer_id: c.customer_id as string | null, wa_account_id: c.wa_account_id as string }] : [];
      });
      let sent = 0;
      for (const m of rows) {
        const fail = (reason: string) => db.update('messages', { id: m.id }, { status: 'failed', error: reason });
        const acc = accounts.get(m.wa_account_id);
        if (!acc?.token) { await fail('connection_disconnected'); continue; }
        // an approved template may go outside the 24-hour window (WhatsApp's rule); anything else may not
        if (!m.template && (!m.window_expires_at || new Date(m.window_expires_at).getTime() < Date.now())) { await fail('outside_24h_window_template_required'); continue; }
        if (m.template && !sender.sendTemplate) { await fail('template_send_unavailable'); continue; }
        if (m.customer_id && !m.force_send) {
          if ((await latestConsent(db, m.customer_id)) === 'opted_out') { await fail('customer_opted_out'); continue; }
        }
        if (!m.force_send && (await numberConsent(db, m.contact_address)) === 'opted_out') { await fail('customer_opted_out'); continue; }
        try {
          const to = m.contact_address.replace(/^\+/, '');
          const r = m.template
            ? await sender.sendTemplate!({ accessToken: acc.token, phoneNumberId: acc.phoneNumberId, to, template: { name: m.template.name, language: m.template.language, components: m.template.components ?? [] } })
            : await sender.sendText({ accessToken: acc.token, phoneNumberId: acc.phoneNumberId, to, body: m.body });
          await db.update('messages', { id: m.id }, { status: 'sent', provider_message_id: r.messageId, error: null, attempts: { inc: 1 } });
          sent++;
        } catch (e) {
          if (e instanceof TransientSendError && m.attempts + 1 < MAX_ATTEMPTS) {
            await db.update('messages', { id: m.id }, { attempts: { inc: 1 }, error: e.message });   // stays queued: retried later
          } else {
            await db.update('messages', { id: m.id }, { status: 'failed', attempts: { inc: 1 }, error: e instanceof PermanentSendError || e instanceof TransientSendError ? e.message : 'send_error' });
          }
        }
      }
      return sent;
    });
  };

  /** Customers this person may see (null = all; N1b: own / team / chain / all, asked of core for that person). */
  const visibleCustomers = async (ctx: TenantContext): Promise<Set<string> | null> => {
    if (seesUser(ctx, null)) return null;
    const ids = new Set<string>();
    for (let offset = 0; offset < 2000; offset += 100) {
      const batch = await core.customers.list(ctx.tenantId, { limit: 100, offset }, { asUser: ctx.userId });
      batch.forEach((c) => { if (seesUser(ctx, c.assigned_user_id)) ids.add(c.id); });   // core scoped it; checked here too
      if (batch.length < 100) break;
    }
    return ids;
  };
  const conversationFor = async (req: FastifyRequest) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const store = await req.store();
    const c = await store.records(({ rec }) => rec.get('conversations', id));
    if (!c) throw notFound('Conversation');
    const conv = { id: c.id as string, customer_id: c.customer_id as string | null, window_expires_at: c.window_expires_at as Date | null, contact_address: c.contact_address as string, customer_name: (c.customer_name as string | null) ?? null, lead_name: (c.lead_name as string | null) ?? null };
    const vis = await visibleCustomers(req.ctx);
    if (vis && (!conv.customer_id || !vis.has(conv.customer_id))) throw notFound('Conversation');
    return { store, conv, open: !!conv.window_expires_at && new Date(conv.window_expires_at).getTime() > Date.now() };
  };

  // the workspace's message templates (P40): made, approved and sent from One, in the subscriber's own WhatsApp account
  const templates = templatesModule({ core, stores, api: o.templateApi ?? new MetaTemplateApi(o.graphVersion ?? process.env.META_GRAPH_VERSION ?? 'v21.0'),
    canSee: async (ctx, customerId) => { const v = await visibleCustomers(ctx); return !v || v.has(customerId); },
    sendNow: (tid) => flush(tid), tick });

  // a lead's chat from the lead's page (Leads app): by number, WhatsApp's rules kept here
  const leads = leadChat({ core, stores, sendNow: (tid) => flush(tid), tick, customerConsent: latestConsent });

  // the workspace's products in its WhatsApp catalog
  const catalog = catalogModule({ core, stores, api: o.catalogApi ?? new MetaCatalogApi(o.graphVersion ?? process.env.META_GRAPH_VERSION ?? 'v21.0') });
  // a product changed in the CRM: mark it, and send it to the catalog after this event is recorded (a missed one is caught by "Sync now")
  const productChanged: RecordsEventHandler = async ({ rec }, e) => {
    const productId = String((e.payload as { productId?: string } | null)?.productId ?? '');
    if (!UUID_RE.test(productId)) return;
    setImmediate(() => { void catalog.onProductEvent(e.tenantId, productId); });
  };

  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores, logger: o.logger, uiDir: UI_DIR,
    recordEvents: { 'product.created': productChanged, 'product.updated': productChanged, 'product.deleted': productChanged },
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
        await templates.applyEvents(tid, b.templates);
        // fast path: send the replies now; a failure is retried by the regular flush, never reported to Meta
        if (b.messages.length) await flush(tid).catch((e) => req.log.error({ err: e }, 'whatsapp send failed'));
        return { results };
      },
      // core, right after the subscriber connected with Facebook (catalog chosen or made): first sync of their products
      catalog_sync: async (req) => {
        if (req.ctx.caller !== 'core') throw new HttpError(403, 'forbidden', 'Only the platform asks for this.');
        const tid = req.ctx.tenantId;
        setImmediate(() => { void catalog.sync(tid).catch(() => { /* shown on the catalog page */ }); });
        return { started: true };
      },
      // another app sends a text to a customer (e.g. Online payments: a UPI payment request). Same rules as the team's reply:
      // only inside the 24-hour window of that customer's latest conversation, never to a customer who wrote STOP
      send_text: async (req) => {
        const b = z.object({ customerId: uuid, text: z.string().trim().min(1).max(1000) }).strict().parse(req.body);
        const store = await req.store();
        const conv = (await store.records(({ rec }) => rec.find('conversations', { customer_id: b.customerId }, { orderBy: [['last_message_at', 'desc']], limit: 1 })))[0];
        if (!conv) throw new HttpError(422, 'no_conversation', 'This customer has not written on WhatsApp yet.');
        if (!conv.window_expires_at || new Date(conv.window_expires_at as Date).getTime() < Date.now())
          throw new HttpError(422, 'outside_24h_window', 'More than 24 hours since the customer wrote: send an approved template instead (WhatsApp templates).');
        if ((await store.records(({ rec }) => latestConsent(rec, b.customerId))) === 'opted_out') throw new HttpError(422, 'customer_opted_out', 'This customer asked for no messages (STOP).');
        const id = uuidv7();
        await store.records(({ rec }) => rec.insert('messages', { id, conversation_id: conv.id as string, direction: 'out', type: 'text', body: b.text, status: 'queued', provider_message_id: null,
          error: null, attempts: 0, force_send: false, sent_by: req.ctx.userId ?? null, created_at: tick() }));
        await flush(req.ctx.tenantId).catch((e) => req.log.error({ err: e }, 'whatsapp send failed'));
        const row = (await store.records(({ rec }) => rec.get('messages', id)))!;
        return { id, status: row.status, error: row.error ?? null };
      },
      // the Leads app (for a lead the person sees): the lead's chat, and sending to the lead's number
      lead_thread: async (req) => leads.thread(req.ctx.tenantId, req.body),
      lead_send: async (req) => {
        if (req.ctx.userId && !can(req.ctx, 'comms.send')) throw new HttpError(403, 'forbidden', 'Needs permission comms.send to send WhatsApp messages');
        return leads.send(req.ctx.tenantId, req.body, req.ctx.userId ?? null);
      },
      // the Helpdesk app (N10, for a ticket the person sees — checked there): the customer's chat, sending, approved templates.
      // Same WhatsApp rules as for leads (24-hour window, STOP, offers only to those who wrote); the chat is not marked.
      ticket_thread: async (req) => {
        const b = z.object({ phone: z.string().regex(/^\+\d{8,15}$/), ticketId: uuid, ticketTitle: z.string().trim().min(1).max(200) }).strict().parse(req.body);
        return leads.thread(req.ctx.tenantId, { phone: b.phone, leadId: b.ticketId, leadName: b.ticketTitle }, { mark: false });
      },
      ticket_send: async (req) => {
        if (req.ctx.userId && !can(req.ctx, 'comms.send')) throw new HttpError(403, 'forbidden', 'Needs permission comms.send to send WhatsApp messages');
        const b = z.object({ phone: z.string().regex(/^\+\d{8,15}$/), ticketId: uuid, ticketTitle: z.string().trim().min(1).max(200), text: z.string().trim().min(1).max(1000).optional(),
          templateId: z.string().regex(/^\d{1,30}$/).optional(), values: z.record(z.string().max(40), z.string().max(1000)).default({}), fill: z.record(z.string().max(40), z.string().max(300)).optional() }).strict().parse(req.body);
        return leads.send(req.ctx.tenantId, { phone: b.phone, leadId: b.ticketId, leadName: b.ticketTitle, ...(b.text ? { text: b.text } : {}), ...(b.templateId ? { templateId: b.templateId } : {}), values: b.values },
          req.ctx.userId ?? null, { mark: false, ...(b.fill ? { fill: b.fill } : {}) });
      },
      ticket_templates: async (req) => {
        const conns = (await core.connections.list(req.ctx.tenantId, 'whatsapp').catch(() => [])).filter((c) => c.secrets.accessToken && c.config.waAccountId);
        return { connected: conns.length > 0, data: conns.length ? await templates.approved(req.ctx.tenantId) : [] };
      },
      // ---- the Marketing app (N5): approved templates, one campaign message, statuses / replies, an AI-drafted template
      mkt_templates: async (req) => {
        const conns = (await core.connections.list(req.ctx.tenantId, 'whatsapp').catch(() => [])).filter((c) => c.secrets.accessToken && c.config.waAccountId);
        return { connected: conns.length > 0, data: conns.length ? await templates.approved(req.ctx.tenantId) : [] };
      },
      mkt_template_create: async (req) => templates.createTemplate(req.ctx.tenantId, req.body),
      // one approved template to one recipient of a campaign: a customer (One fills the CRM values) or a lead (by number).
      // WhatsApp's rules stay here: STOP, offers (MARKETING) only to those who wrote, an approved template only.
      mkt_send: async (req) => {
        const b = z.object({ kind: z.enum(['customer', 'lead']), templateId: z.string().regex(/^\d{1,30}$/), customerId: uuid.optional(),
          lead: z.object({ phone: z.string().regex(/^\+\d{8,15}$/), leadId: uuid, leadName: z.string().trim().min(1).max(200) }).optional(),
          values: z.record(z.string().max(40), z.string().max(1000)).default({}) }).strict().parse(req.body);
        if (b.kind === 'customer') {
          if (!b.customerId) throw new HttpError(400, 'invalid_input', 'customerId is required');
          return templates.sendTemplate(req.ctx, b.templateId, { customerId: b.customerId, values: b.values }, (e) => req.log.error({ err: e }, 'whatsapp send failed'));
        }
        if (!b.lead) throw new HttpError(400, 'invalid_input', 'lead is required');
        return leads.send(req.ctx.tenantId, { ...b.lead, templateId: b.templateId, values: b.values }, req.ctx.userId ?? null);
      },
      // where campaign messages are now: queued / sent / delivered / read / failed, and whether the person wrote back after it
      mkt_status: async (req) => {
        const { ids } = z.object({ ids: z.array(uuid).min(1).max(500) }).strict().parse(req.body);
        return (await req.store()).records(async ({ rec }) => {
          const msgs = await rec.find('messages', { id: { in: ids } });
          const convIds = [...new Set(msgs.map((m) => m.conversation_id as string))];
          const ins = convIds.length ? await rec.find('messages', { conversation_id: { in: convIds }, direction: 'in' }) : [];
          return { data: msgs.map((m) => {
            const after = ins.filter((x) => x.conversation_id === m.conversation_id && new Date(x.created_at as Date).getTime() > new Date(m.created_at as Date).getTime())
              .sort((x, y) => new Date(x.created_at as Date).getTime() - new Date(y.created_at as Date).getTime())[0];
            return { id: m.id, status: m.status, error: m.error ?? null, repliedAt: after?.created_at ?? null, reply: after ? String(after.body ?? '').slice(0, 300) : null };
          }) };
        });
      },
      // core's worker: retry what is still queued
      flush: async (req) => {
        if (req.ctx.caller !== 'core') throw new HttpError(403, 'forbidden', 'Only the platform asks for this.');
        return { sent: await flush(req.ctx.tenantId) };
      }
    },
    routes: (app) => {
      catalog.routes(app);
      templates.routes(app);
      // the team's inbox
      app.get('/conversations', async (req) => {
        requirePerm(req.ctx, 'comms.read');
        const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
        const vis = await visibleCustomers(req.ctx);
        const rows = (await (await req.store()).records(({ rec }) => rec.find('conversations', {}, { orderBy: [['last_message_at', 'desc']], limit: vis ? 500 : q.limit, offset: vis ? 0 : q.offset })))
          .map((r) => ({ id: r.id, contact_address: r.contact_address, customer_id: r.customer_id as string | null, business_name: r.customer_name ?? null, lead_name: (r.lead_name as string | null) ?? null, last_message_at: r.last_message_at ?? null, window_expires_at: r.window_expires_at as Date | null }));
        const mine = vis ? rows.filter((r) => r.customer_id && vis.has(r.customer_id)).slice(q.offset, q.offset + q.limit) : rows;
        return { data: mine.map(({ window_expires_at, ...r }) => ({ ...r, window_open: !!window_expires_at && new Date(window_expires_at).getTime() > Date.now() })) };
      });
      app.get('/conversations/:id/messages', async (req) => {
        requirePerm(req.ctx, 'comms.read');
        const { store, conv } = await conversationFor(req);
        const cols = ['id', 'direction', 'type', 'body', 'status', 'error', 'created_at'] as const;
        return { data: (await store.records(({ rec }) => rec.find('messages', { conversation_id: conv.id }, { orderBy: [['created_at', 'asc'], ['id', 'asc']], limit: 200 })))
          .map((m) => Object.fromEntries(cols.map((k) => [k, m[k] ?? null]))) };
      });
      // N10: "Make ticket" from a chat (the Helpdesk app; the person's rights go along)
      app.post('/conversations/:id/ticket', async (req) => {
        requirePerm(req.ctx, 'comms.read');
        const { store, conv } = await conversationFor(req);
        const last = (await store.records(({ rec }) => rec.find('messages', { conversation_id: conv.id, direction: 'in' }, { orderBy: [['created_at', 'desc']], limit: 5 })));
        const text = last.map((x) => String(x.body ?? '')).filter(Boolean).reverse().join('\n').slice(0, 4000);
        return core.call<{ ticket: { id: string; number: string }; existing: boolean }>('helpdesk', '/from_whatsapp', { tenantId: req.ctx.tenantId, method: 'POST', userId: req.ctx.userId ?? undefined,
          body: { phone: conv.contact_address, customerId: (conv.customer_id as string) ?? null, name: (conv.customer_name as string) ?? (conv.lead_name as string) ?? null, text, messageId: (last[0]?.provider_message_id as string) ?? null } })
          .catch((e: unknown) => { const msg = e instanceof Error ? e.message : ''; if (/app_not_subscribed/.test(msg)) throw new HttpError(409, 'no_helpdesk_app', 'Add the Helpdesk app first (App Store → Helpdesk).'); throw e; });
      });
      app.post('/conversations/:id/messages', async (req, reply) => {
        requirePerm(req.ctx, 'comms.send');
        const { text } = z.object({ text: z.string().trim().min(1).max(1000) }).strict().parse(req.body);
        const { store, conv, open } = await conversationFor(req);
        if (!open) throw new HttpError(422, 'outside_24h_window', 'More than 24 hours since the customer wrote: send an approved template instead (WhatsApp templates).');
        const id = uuidv7();
        await store.records(({ rec }) => rec.insert('messages', { id, conversation_id: conv.id, direction: 'out', type: 'text', body: text, status: 'queued', provider_message_id: null,
          error: null, attempts: 0, force_send: false, sent_by: req.ctx.userId ?? null, created_at: tick() }));
        await flush(req.ctx.tenantId).catch((e) => req.log.error({ err: e }, 'whatsapp send failed'));
        const row = (await store.records(({ rec }) => rec.get('messages', id)))!;
        return reply.code(202).send({ id, status: row.status, error: row.error ?? null });
      });
      app.get('/status', async (req) => {
        requirePerm(req.ctx, 'comms.read');
        const conns = await core.connections.list(req.ctx.tenantId, 'whatsapp');
        return { connected: conns.length > 0, numbers: conns.map((c) => ({ displayPhone: c.config.displayPhone ?? null })) };
      });
    }
  });
}

import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, StoreManager, createAppServer, switchOn, uuidv7, visibleUsers, type CoreClient, type CoreTeam, type KeyInput, type Records, type RecordsTx, type Row, type StoreManagerOptions, type StoreResolver, type TenantContext } from '@crm/app-sdk';
import { manifest } from './manifest.js';
import { schema } from './schema.js';
import {
  BUILTIN_FORM_FIELDS, PRIORITIES, STATUSES, addActivity, arr, audit, can, categories, categoriesBody, createTicket, fieldBody, formBody, getTicket, isBad, listFields, listTickets, need,
  normEmail, normPhone, obj, openTicketOf, overLimit, parseRating, ruleBody, saveCategories, saveField, saveForm, saveSettings, seesTicket, settings, settingsBody, shape, slaOf,
  ticketInput, ticketPatch, updateTicket, type Ctx, type Settings, type TeamInfo
} from './service.js';
import { formPage, thanksPage } from './form-page.js';

export function buildStores(resolver: StoreResolver, maxStores?: number, more: Partial<StoreManagerOptions> = {}): StoreManager {
  return new StoreManager({ manifest, schema, resolver, migrationsDir: '/nonexistent', maxStores, ...more });
}

const uuid = z.string().uuid();
const TEAM_TTL_MS = 60_000;
const FORM_PER_MINUTE = 20;
const RATING_WINDOW_MS = 3 * 86400_000;           // a rating answer counts within 3 days of asking
const NPS_PER_DAY = 50;                           // at most this many NPS questions a day per business (gentle on WhatsApp quality)

export interface HelpdeskAppOptions { corePublicKey: KeyInput; stores: StoreManager; core: CoreClient; now?: () => Date; logger?: boolean; publicUrl?: string }
type Store = Awaited<ReturnType<FastifyRequest['store']>>;

/**
 * Helpdesk (N10). People reach the routes through core's gateway (their permissions and "Kya dikhe" → Helpdesk signed
 * in). The WhatsApp app hands over every message of a known customer (`whatsapp.message_in`): a keyword opens a ticket,
 * a message from a customer with an open ticket goes on its timeline, an answer to a rating question is recorded. The
 * Inventory app's `order.status_changed` (delivered) queues a rating question. The worker's tick every minute sends the
 * queued rating questions, marks late tickets and tells the person above the owner, closes long-solved tickets and asks
 * the NPS question when that is switched on.
 */
export function buildHelpdeskApp(o: HelpdeskAppOptions) {
  const { core, stores } = o;
  const now = o.now ?? (() => new Date());
  const publicUrl = (o.publicUrl ?? process.env.PUBLIC_APP_URL ?? 'https://one.thecolloidal.com').replace(/\/$/, '');

  // ------------------------------------------------------------ the business's team (routing, escalation, names)
  const teams = new Map<string, { at: number; t: CoreTeam }>();
  const teamOf = async (tid: string): Promise<CoreTeam> => {
    const hit = teams.get(tid);
    if (hit && Date.now() - hit.at < TEAM_TTL_MS) return hit.t;
    const t = await core.team.list(tid).catch(() => ({ members: [], teams: [] }) as CoreTeam);
    teams.set(tid, { at: Date.now(), t });
    return t;
  };
  const info = (t: CoreTeam): TeamInfo => ({ members: t.members.map((m) => ({ userId: m.userId, reportsTo: m.reportsTo, teamIds: m.teamIds, active: m.active })), teams: t.teams.map((x) => ({ id: x.id, name: x.name, leadUserId: x.leadUserId })) });

  const ctxOf = (req: FastifyRequest): Ctx => ({ userId: req.ctx.userId ?? null, perms: req.ctx.perms ?? [], ...(req.ctx.vis ? { vis: req.ctx.vis } : {}), ...(req.ctx.vsw ? { vsw: req.ctx.vsw } : {}) });
  const person = (req: FastifyRequest) => { if (!req.ctx.userId) throw new HttpError(403, 'forbidden', 'A person must ask'); return ctxOf(req); };
  const read = async <T>(req: FastifyRequest, fn: (rec: Records) => Promise<T>) => (await req.store()).records(({ rec }) => fn(rec));
  const APP: Ctx = { userId: null, perms: [] };
  const businessName = async (tid: string) => { const w = await core.workspace.get(tid).catch(() => null) as { displayName?: string | null; legalName?: string; name?: string } | null; return w?.displayName ?? w?.name ?? w?.legalName ?? ''; };

  /** The bell for the ticket's owner (or the business's helpdesk managers when nobody has it). */
  const tellNew = async (tid: string, tk: Record<string, unknown>, assignedTo: string | null, why: string) => {
    await core.notifications.notify(tid, { kind: 'ticket', title: `New ticket: ${String(tk.title).slice(0, 60)}`, body: `${tk.number} · ${why}`.slice(0, 140), link: `/app/x/helpdesk/t/${tk.id}`, perm: 'helpdesk.read',
      ...(assignedTo ? { userId: assignedTo, allPerm: 'helpdesk.manage' } : { allPerm: 'helpdesk.manage' }), groupKey: assignedTo ? `ticket-new:${assignedTo}` : 'ticket-new:unassigned' }).catch(() => {});
  };
  /** A ticket in from a channel (WhatsApp, email, form, a bad rating): saved, routed, the owner told. */
  const ingest = async (tid: string, store: Store, inc: Parameters<typeof createTicket>[1], why: string, c: Ctx = APP, app?: string) => {
    const team = info(await teamOf(tid));
    const r = await store.records((t) => createTicket(t, inc, c, team, now(), { app: app ?? inc.source }));
    if (!r.existing && r.assignedTo !== c.userId) await tellNew(tid, r.ticket, r.assignedTo, why);
    return r;
  };

  /** Another app, for the person (their rights go along); an app the business has not added = "not connected". */
  const appCall = async <T>(tid: string, userId: string | null | undefined, slug: string, op: string, body: unknown, strict = false): Promise<T> =>
    core.call<T>(slug, op, { tenantId: tid, method: 'POST', userId: userId ?? undefined, body }).catch((e: unknown) => {
      const m = e instanceof Error ? e.message : '';
      const code = (e as { code?: string }).code;
      const st = (e as { status?: number }).status;
      const missing = code === 'app_not_subscribed' || (st === 404 && /No such app|has no operation/.test(m));
      if (!strict) return (missing ? { connected: false, app: false } : { connected: false, error: m.slice(0, 200) }) as T;
      if (missing) throw new HttpError(409, `${slug}_not_added`, slug === 'whatsapp' ? 'Add the WhatsApp Business app and connect your number first.' : slug === 'email' ? 'Add the Email app and connect your mailbox first.' : 'Add the AI assistant app and connect your AI first.');
      throw new HttpError(st && st >= 400 && st < 500 ? st : 502, code ?? `${slug}_refused`, m.replace(/^.*?: /, '').slice(0, 300) || 'Could not send');
    });

  // ------------------------------------------------------------ feedback: queued, then asked by the tick on WhatsApp
  const queueRating = async (rec: Records, f: { kind: 'ticket' | 'order' | 'nps' | 'review'; ticketId?: string | null; orderId?: string | null; orderNo?: string | null; customerId?: string | null; customerName?: string | null; phone: string }) => {
    // one question per ticket / order (an order delivered twice, a ticket solved twice is asked once)
    if (f.ticketId && (await rec.find('feedback', { ticket_id: f.ticketId, kind: f.kind }, { limit: 1 })).length) return false;
    if (f.orderId && (await rec.find('feedback', { order_id: f.orderId, kind: f.kind }, { limit: 1 })).length) return false;
    await rec.insert('feedback', { id: uuidv7(), kind: f.kind, ticket_id: f.ticketId ?? null, order_id: f.orderId ?? null, order_no: f.orderNo ?? null, customer_id: f.customerId ?? null, customer_name: f.customerName ?? null,
      phone: f.phone, status: 'pending', rating: null, comment: null, error: null, followup_ticket_id: null, asked_at: now(), answered_at: null });
    return true;
  };
  /** The queued questions (and review links) go out on WhatsApp: a rating template the business chose; the review link as a text. */
  const sendPending = async (tid: string, store: Store): Promise<number> => {
    const set = await store.records(({ rec }) => settings(rec));
    const pending = await store.records(({ rec }) => rec.find('feedback', { status: 'pending' }, { orderBy: [['asked_at', 'asc']], limit: 50 }));
    if (!pending.length) return 0;
    const biz = await businessName(tid);
    let sent = 0;
    for (const f of pending) {
      const tpl = f.kind === 'nps' ? set.npsTemplateId : set.csatTemplateId;
      if (f.kind === 'review') {
        if (!set.reviewEnabled || !set.reviewLink) { await store.records(({ rec }) => rec.update('feedback', { id: f.id as string }, { status: 'failed', error: 'review_off' })); continue; }
        const r = await appCall<{ status?: string; error?: string | null; connected?: boolean }>(tid, null, 'whatsapp', '/ticket_send', { phone: f.phone, ticketId: (f.ticket_id as string) ?? f.id, ticketTitle: 'Feedback',
          text: `Thank you for the kind words! If you have a minute, a review helps us a lot: ${set.reviewLink}` });
        await store.records(({ rec }) => rec.update('feedback', { id: f.id as string }, r.status && !r.error ? { status: 'answered', answered_at: now() } : { status: 'failed', error: String(r.error ?? 'not_sent').slice(0, 200) }));
        continue;
      }
      if (!tpl) { await store.records(({ rec }) => rec.update('feedback', { id: f.id as string }, { status: 'failed', error: 'no_template' })); continue; }
      const tk = f.ticket_id ? await store.records(({ rec }) => rec.get('tickets', f.ticket_id as string)) : null;
      const r = await appCall<{ status?: string; error?: string | null; connected?: boolean }>(tid, null, 'whatsapp', '/ticket_send', {
        phone: f.phone, ticketId: (f.ticket_id as string) ?? (f.id as string), ticketTitle: f.kind === 'order' ? `Order ${f.order_no ?? ''}`.trim() : f.kind === 'nps' ? 'NPS' : String(tk?.title ?? 'Ticket').slice(0, 200), templateId: tpl,
        fill: { 'customer.name': String(f.customer_name ?? tk?.customer_name ?? ''), 'order.number': String(f.order_no ?? tk?.order_no ?? ''), 'ticket.number': String(tk?.number ?? ''), 'business.name': biz } });
      const ok = !!r.status && !r.error && r.status !== 'failed';
      await store.records(({ rec }) => rec.update('feedback', { id: f.id as string }, ok ? { status: 'asked', asked_at: now() } : { status: 'failed', error: String(r.error ?? (r.connected === false ? 'whatsapp_not_connected' : 'not_sent')).slice(0, 200) }));
      if (ok) sent++;
    }
    return sent;
  };

  /** A customer's WhatsApp message: an answer to a rating question, a keyword (new ticket), or a message on their open ticket. */
  const onMessage = async (t: RecordsTx, p: Record<string, unknown>) => {
    const phone = normPhone(p.phone);
    const text = String(p.text ?? '').trim();
    if (!phone || !text) return;
    const customerId = typeof p.customerId === 'string' ? p.customerId : null;
    const name = typeof p.customerName === 'string' ? p.customerName : null;
    const set = await settings(t.rec);
    const at = now();
    // 1. a rating question asked in the last 3 days: the answer is recorded (a bad one opens a ticket)
    const asked = (await t.rec.find('feedback', { phone, status: 'asked' }, { orderBy: [['asked_at', 'desc']], limit: 3 })).find((f) => at.getTime() - new Date(f.asked_at as string).getTime() < RATING_WINDOW_MS);
    if (asked) {
      const nps = asked.kind === 'nps';
      const r = parseRating(text, nps);
      if (r) {
        await t.rec.update('feedback', { id: asked.id as string }, { status: 'answered', rating: r.rating, comment: r.comment, answered_at: at });
        if (asked.ticket_id) await t.rec.insert('activities', { id: uuidv7(), ticket_id: asked.ticket_id as string, kind: 'feedback', body: r.comment, detail: { rating: r.rating, nps } as Row[string], by_user: null, at });
        if (isBad(r.rating, nps)) {
          const team = info(await teamOf(t.tenantId));
          const made = await createTicket(t, { source: 'feedback', sourceRef: `fb:${asked.id}`, data: { title: `${nps ? 'Low NPS' : 'Bad rating'} (${r.rating}${nps ? '/10' : '/5'})${asked.order_no ? ` — order ${asked.order_no}` : ''}`,
            description: r.comment ?? 'The customer gave a low rating.', customerId: (asked.customer_id as string) ?? customerId, customerName: (asked.customer_name as string) ?? name, phone, orderId: (asked.order_id as string) ?? null,
            orderNo: (asked.order_no as string) ?? null, category: set.badRatingCategory, priority: 'high' } }, APP, team, at, { app: 'feedback' });
          await t.rec.update('feedback', { id: asked.id as string }, { followup_ticket_id: made.ticket.id as string });
          if (!made.existing) await tellNew(t.tenantId, made.ticket, made.assignedTo, 'Low rating from the customer');
        } else if (!nps && r.rating >= 4 && set.reviewEnabled && set.reviewLink) {
          await queueRating(t.rec, { kind: 'review', ticketId: null, customerId: (asked.customer_id as string) ?? customerId, customerName: (asked.customer_name as string) ?? name, phone });
        }
        return;
      }
    }
    // 2. the customer already has an open ticket: the message goes on its timeline (a "waiting" ticket is theirs to answer → open)
    const open = await openTicketOf(t.rec, { customerId, phone }, at);
    if (open) {
      await t.rec.insert('activities', { id: uuidv7(), ticket_id: open.id as string, kind: 'customer', body: text.slice(0, 4000), detail: { channel: p.channel === 'external' ? 'external' : 'whatsapp', messageId: p.messageId ?? null } as Row[string], by_user: null, at });
      await t.rec.update('tickets', { id: open.id as string }, { last_activity_at: at, updated_at: at, ...(open.status === 'waiting' ? { status: 'open' } : {}) });
      return;
    }
    // 3. a keyword the business chose ("complaint", "shikayat"…): a new ticket
    const word = set.whatsappKeywords.find((k) => text.toLowerCase().includes(k));
    if (!word) return;
    const team = info(await teamOf(t.tenantId));
    const ext = p.channel === 'external';
    const made = await createTicket(t, { source: ext ? 'channel' : 'whatsapp', sourceRef: typeof p.messageId === 'string' ? `${ext ? 'ch' : 'wa'}:${p.messageId}` : null, data: { title: text.replace(/\s+/g, ' ').slice(0, 80), description: text.slice(0, 4000), customerId, customerName: name, phone } }, APP, team, at, { app: ext ? 'channel' : 'whatsapp' });
    if (!made.existing) await tellNew(t.tenantId, made.ticket, made.assignedTo, `${ext ? String(p.channelName ?? 'Chat') : 'WhatsApp'}: "${word}"`);
  };

  // ------------------------------------------------------------ the worker's tick
  const tick = async (tid: string, store: Store) => {
    const out = { asked: 0, breached: 0, escalated: 0, closed: 0, nps: 0, expired: 0 };
    const t = now();
    const set = await store.records(({ rec }) => settings(rec));
    const team = await teamOf(tid);
    // SLA: an open ticket past its due moment is marked late once; the person above the owner is told once
    const open = (await store.records(({ rec }) => rec.find('tickets', { deleted_at: null }))).filter((x) => x.status !== 'resolved' && x.status !== 'closed');
    for (const x of open) {
      const s = slaOf(x, t);
      if (s.state !== 'breached') continue;
      if (!x.sla_breached) { await store.records(({ rec }) => rec.update('tickets', { id: x.id as string }, { sla_breached: true })); out.breached++; }
      if (!x.escalated_at) {
        const boss = team.members.find((m) => m.userId === x.assigned_user_id)?.reportsTo ?? null;
        if (x.assigned_user_id) await core.notifications.notify(tid, { kind: 'ticket_late', title: `Late: ${String(x.title).slice(0, 60)}`, body: `${x.number} · ${s.what === 'first_reply' ? 'first reply' : 'solve'} time passed`, link: `/app/x/helpdesk/t/${x.id}`, perm: 'helpdesk.read', userId: x.assigned_user_id as string, allPerm: 'helpdesk.manage' }).catch(() => {});
        await core.notifications.notify(tid, { kind: 'ticket_escalation', title: `Ticket late: ${String(x.title).slice(0, 60)}`, body: `${x.number} · ${s.what === 'first_reply' ? 'no first reply' : 'not solved'} in time${boss ? '' : ' · nobody above the owner'}`, link: `/app/x/helpdesk/t/${x.id}`, perm: 'helpdesk.read',
          ...(boss ? { userId: boss, allPerm: 'helpdesk.manage' } : { allPerm: 'helpdesk.manage' }) }).catch(() => {});
        await store.records(async ({ rec }) => {
          await rec.update('tickets', { id: x.id as string }, { escalated_at: t });
          await rec.insert('activities', { id: uuidv7(), ticket_id: x.id as string, kind: 'escalated', body: null, detail: { to: boss, what: s.what } as Row[string], by_user: null, at: t });
        });
        out.escalated++;
      }
    }
    // solved long ago → closed
    for (const x of await store.records(({ rec }) => rec.find('tickets', { status: 'resolved', deleted_at: null }))) {
      if (x.resolved_at && t.getTime() - new Date(x.resolved_at as string).getTime() >= set.closeAfterDays * 86400_000) {
        await store.records(async ({ rec }) => { await rec.update('tickets', { id: x.id as string }, { status: 'closed', closed_at: t, updated_at: t }); await rec.insert('activities', { id: uuidv7(), ticket_id: x.id as string, kind: 'status', body: null, detail: { from: 'resolved', to: 'closed', auto: true } as Row[string], by_user: null, at: t }); });
        out.closed++;
      }
    }
    // unanswered rating questions expire after 3 days
    for (const f of await store.records(({ rec }) => rec.find('feedback', { status: 'asked' }))) {
      if (t.getTime() - new Date(f.asked_at as string).getTime() >= RATING_WINDOW_MS) { await store.records(({ rec }) => rec.update('feedback', { id: f.id as string }, { status: 'expired' })); out.expired++; }
    }
    // NPS (when switched on, with a template): once a day, customers with a WhatsApp number not asked within the period
    if (set.npsEnabled && set.npsTemplateId) {
      const day = t.toISOString().slice(0, 10);
      const last = await store.records(async ({ rec }) => obj((await rec.get('settings', 'nps:run'))?.value).day as string | undefined);
      if (last !== day) {
        const custs = (await core.customers.list(tid, { limit: 500 }).catch(() => [])).filter((x) => x.whatsapp_number);
        const since = t.getTime() - set.npsEveryDays * 86400_000;
        let n = 0;
        for (const c of custs) {
          if (n >= NPS_PER_DAY) break;
          const prev = await store.records(({ rec }) => rec.find('feedback', { customer_id: c.id, kind: 'nps' }, { orderBy: [['asked_at', 'desc']], limit: 1 }));
          if (prev[0] && new Date(prev[0].asked_at as string).getTime() > since) continue;
          await store.records(({ rec }) => queueRating(rec, { kind: 'nps', customerId: c.id, customerName: c.business_name, phone: c.whatsapp_number! }));
          n++;
        }
        out.nps = n;
        await store.records(async ({ rec }) => { if (await rec.get('settings', 'nps:run')) await rec.update('settings', { key: 'nps:run' }, { value: { day } }); else await rec.insert('settings', { key: 'nps:run', value: { day } }); });
      }
    }
    out.asked = await sendPending(tid, store);
    return out;
  };

  // ------------------------------------------------------------ AI help (the AI app, the person's own key and scope)
  const ai = (req: FastifyRequest, body: Record<string, unknown>) => {
    const c = person(req);
    if (!can(c, 'ai.use')) throw new HttpError(403, 'forbidden', 'Needs permission ai.use');
    return appCall<Record<string, unknown>>(req.ctx.tenantId, c.userId, 'ai', '/helpdesk_assist', body, true);
  };
  const logReply = async (req: FastifyRequest, id: string, kind: string, body: string, detail: Record<string, unknown>, c: Ctx) =>
    (await req.store()).records((t) => addActivity(t, id, { kind, body, detail: { ...detail, direction: 'out' } }, c, now(), true));

  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores, logger: o.logger, uiDir: new URL('../ui', import.meta.url).pathname,
    events: {},
    recordEvents: {
      'whatsapp.message_in': async (t, e) => onMessage(t, obj(e.payload)),
      // N9b: a message from the business's own messaging tool (External channel), same shape
      'channel.message_in': async (t, e) => onMessage(t, obj(e.payload)),
      // an order delivered: a rating question queued (when switched on); the tick sends it
      'order.status_changed': async (t, e) => {
        const p = obj(e.payload);
        if (p.to !== 'delivered' || typeof p.customerId !== 'string') return;
        const set = await settings(t.rec);
        if (!set.csatOrder) return;
        const c = await core.customers.get(t.tenantId, p.customerId).catch(() => null);
        const phone = normPhone(c?.whatsapp_number);
        if (!c || !phone) return;
        await queueRating(t.rec, { kind: 'order', orderId: typeof p.orderId === 'string' ? p.orderId : null, orderNo: typeof p.orderNo === 'string' ? p.orderNo : null, customerId: c.id, customerName: c.business_name, phone });
      }
    },
    routes: (app) => {
      // ---------------------------------------------------- what the screens need
      app.get('/meta', async (req) => {
        const c = person(req); need(c, 'helpdesk.read');
        const t = await teamOf(req.ctx.tenantId);
        const v = visibleUsers(c, 'helpdesk');
        const all = c.perms.includes('*');
        return read(req, async (rec) => ({
          categories: (await categories(rec)).map((x) => ({ key: x.key, label: x.label, firstReplyHours: x.first_reply_hours, solveHours: x.solve_hours, teamId: x.team_id ?? null })),
          fields: await listFields(rec), settings: can(c, 'helpdesk.manage') ? await settings(rec) : null, statuses: STATUSES, priorities: PRIORITIES,
          people: t.members.filter((m) => m.active && (!v || v.has(m.userId))).map((m) => ({ id: m.userId, name: m.name, role: m.role, teamIds: m.teamIds })),
          teams: t.teams, builtinFormFields: BUILTIN_FORM_FIELDS,
          me: { id: c.userId, canWrite: all || can(c, 'helpdesk.write'), canAssign: all || c.perms.includes('helpdesk.assign'), canManage: all || c.perms.includes('helpdesk.manage'), seesUnassigned: !v || switchOn(c, 'helpdesk_unassigned'),
            canSend: all || c.perms.includes('comms.send'), canEmail: all || c.perms.includes('email.send'), canAi: all || c.perms.includes('ai.use') }
        }));
      });

      // ---------------------------------------------------- tickets
      app.get('/tickets', async (req) => {
        const q = z.object({ q: z.string().max(100).optional(), status: z.enum(STATUSES).optional(), category: z.string().max(40).optional(), assignedTo: uuid.optional(), customerId: uuid.optional(),
          open: z.enum(['1', 'true']).optional(), breached: z.enum(['1', 'true']).optional(), unassigned: z.enum(['1', 'true']).optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
        return read(req, (rec) => listTickets(rec, { ...q, open: !!q.open, breached: !!q.breached, unassigned: !!q.unassigned }, person(req), now()));
      });
      // by hand (after a call, a visit): the customer from the Customers app (only one the person sees), an order / invoice of theirs
      app.post('/tickets', async (req, reply) => {
        const c = person(req); need(c, 'helpdesk.write');
        const b = ticketInput.parse(req.body);
        let cust: { id: string; business_name: string; whatsapp_number: string | null; email: string | null } | null = null;
        if (b.customerId) cust = await core.customers.get(req.ctx.tenantId, b.customerId, { asUser: c.userId }).catch(() => { throw new HttpError(404, 'not_found', 'Customer not found'); });
        const phone = b.phone ? normPhone(b.phone) : normPhone(cust?.whatsapp_number);
        if (b.phone && !phone) throw new HttpError(400, 'bad_phone', 'Phone number looks wrong');
        const email = b.email ? normEmail(b.email) : normEmail(cust?.email);
        if (b.email && !email) throw new HttpError(400, 'bad_email', 'Email looks wrong');
        if (!cust && !b.customerName && !phone && !email) throw new HttpError(400, 'who', 'Choose the customer, or give a name / phone / email');
        let own: string | null | undefined = b.assignedUserId;
        if (own && own !== c.userId) { need(c, 'helpdesk.assign'); if (!visibleUsers(c, 'helpdesk')?.has(own) && visibleUsers(c, 'helpdesk')) throw new HttpError(403, 'forbidden', 'You can give tickets only to people in your team'); }
        if (own === undefined && visibleUsers(c, 'helpdesk')) own = c.userId;    // someone who sees only their own tickets keeps the one they open
        const team = info(await teamOf(req.ctx.tenantId));
        const r = await (await req.store()).records((t) => createTicket(t, { source: 'manual', data: { title: b.title, description: b.description ?? null, customerId: cust?.id ?? null, customerName: cust?.business_name ?? b.customerName ?? null,
          phone, email, orderId: b.orderId ?? null, orderNo: b.orderNo ?? null, invoiceId: b.invoiceId ?? null, invoiceNo: b.invoiceNo ?? null, category: b.category ?? null, priority: b.priority, tags: b.tags, custom: b.custom },
          defaults: { userId: own ?? null, teamId: b.teamId ?? null } }, c, team, now()));
        if (r.assignedTo && r.assignedTo !== c.userId) await tellNew(req.ctx.tenantId, r.ticket, r.assignedTo, 'Given to you');
        return reply.code(201).send(r);
      });
      app.get('/tickets/:id', async (req) => read(req, (rec) => getTicket(rec, z.object({ id: uuid }).parse(req.params).id, person(req), now())));
      app.patch('/tickets/:id', async (req) => {
        const c = person(req); const { id } = z.object({ id: uuid }).parse(req.params); const p = ticketPatch.parse(req.body);
        const team = info(await teamOf(req.ctx.tenantId));
        const store = await req.store();
        const before = await store.records(({ rec }) => rec.get('tickets', id));
        const r = await store.records(async (t) => {
          const u = await updateTicket(t, id, p, c, team, now());
          // solved: a rating question queued for the customer (when switched on and the ticket has a WhatsApp number)
          if (u.solved) { const set = await settings(t.rec); const tk = (await t.rec.get('tickets', id))!; if (set.csatTicket && tk.phone) await queueRating(t.rec, { kind: 'ticket', ticketId: id, customerId: (tk.customer_id as string) ?? null, customerName: (tk.customer_name as string) ?? null, phone: tk.phone as string }); }
          return u;
        });
        if (r.solved) await sendPending(req.ctx.tenantId, store).catch(() => 0);
        if (p.assignedUserId && before?.assigned_user_id !== p.assignedUserId && p.assignedUserId !== c.userId) await tellNew(req.ctx.tenantId, r.ticket, p.assignedUserId, 'Given to you');
        return r.ticket;
      });
      app.post('/tickets/:id/notes', async (req) => {
        const c = person(req); need(c, 'helpdesk.write');
        const { id } = z.object({ id: uuid }).parse(req.params); const { body } = z.object({ body: z.string().trim().min(1).max(4000) }).strict().parse(req.body);
        await (await req.store()).records((t) => addActivity(t, id, { kind: 'note', body }, c, now()));
        return { ok: true };
      });
      // a call made from the phone (tel:) or elsewhere: how it went, a note; a call counts as the first reply
      app.post('/tickets/:id/call-log', async (req) => {
        const c = person(req); need(c, 'helpdesk.write');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ outcome: z.enum(['connected', 'no_answer', 'busy', 'wrong_number', 'callback']), note: z.string().trim().max(2000).default('') }).strict().parse(req.body);
        await (await req.store()).records((t) => addActivity(t, id, { kind: 'call', body: b.note, detail: { outcome: b.outcome, direction: 'out' } }, c, now(), b.outcome === 'connected'));
        return { ok: true };
      });
      // WhatsApp and email on the ticket page: the chat / mail threads, templates, sending (those apps keep their rules)
      app.get('/tickets/:id/comms', async (req) => {
        const c = person(req); const { id } = z.object({ id: uuid }).parse(req.params);
        const tk = await read(req, (rec) => getTicket(rec, id, c, now()));
        const whatsapp = tk.phone ? await appCall<Record<string, unknown>>(req.ctx.tenantId, c.userId, 'whatsapp', '/ticket_thread', { phone: tk.phone, ticketId: id, ticketTitle: String(tk.title).slice(0, 200) }) : { connected: false, reason: 'no_phone' };
        const email = tk.email ? await appCall<Record<string, unknown>>(req.ctx.tenantId, c.userId, 'email', '/ticket_threads', { email: tk.email }) : { connected: false, reason: 'no_email' };
        return { call: { phone: tk.phone ?? null }, whatsapp, email,
          values: { 'customer.name': tk.customer_name ?? '', 'ticket.number': tk.number, 'order.number': tk.order_no ?? '', 'business.name': await businessName(req.ctx.tenantId) } };
      });
      app.post('/tickets/:id/whatsapp', async (req) => {
        const c = person(req); need(c, 'helpdesk.write');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ text: z.string().trim().min(1).max(1000).optional(), templateId: z.string().regex(/^\d{1,30}$/).optional(), values: z.record(z.string().max(40), z.string().max(1000)).default({}) }).strict()
          .refine((x) => !!x.text !== !!x.templateId, 'Send either a text or a template').parse(req.body);
        const tk = await read(req, (rec) => getTicket(rec, id, c, now()));
        if (!tk.phone) throw new HttpError(422, 'no_phone', 'This ticket has no WhatsApp number');
        const r = await appCall<{ id: string; status: string; error: string | null; preview: string }>(req.ctx.tenantId, c.userId, 'whatsapp', '/ticket_send', { phone: tk.phone, ticketId: id, ticketTitle: String(tk.title).slice(0, 200), ...b }, true);
        await logReply(req, id, 'whatsapp', r.preview, { messageId: r.id, status: r.status, ...(b.templateId ? { templateId: b.templateId } : {}), ...(r.error ? { error: r.error } : {}) }, c);
        return r;
      });
      app.post('/tickets/:id/email', async (req) => {
        const c = person(req); need(c, 'helpdesk.write');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ subject: z.string().trim().max(250).default(''), text: z.string().min(1).max(100_000), threadId: uuid.optional(), replyTo: uuid.optional() }).strict().parse(req.body);
        const tk = await read(req, (rec) => getTicket(rec, id, c, now()));
        if (!tk.email) throw new HttpError(422, 'no_email', 'This ticket has no email address');
        const subject = b.subject || `[${tk.number}] ${String(tk.title).slice(0, 150)}`;
        const r = await appCall<{ sent: boolean; messageId: string; threadId: string | null }>(req.ctx.tenantId, c.userId, 'email', '/ticket_send', { to: { address: tk.email, name: String(tk.customer_name ?? '').slice(0, 120) }, subject, text: b.text, threadId: b.threadId, replyTo: b.replyTo }, true);
        await logReply(req, id, 'email', [subject, b.text.replace(/\s+/g, ' ').slice(0, 300)].join(' — '), { messageId: r.messageId, threadId: r.threadId }, c);
        return r;
      });
      app.post('/tickets/:id/ai', async (req) => {
        const c = person(req); const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ task: z.enum(['summary', 'reply']), language: z.enum(['en', 'hi', 'hinglish']).default('en'), channel: z.enum(['whatsapp', 'email']).default('whatsapp'), instruction: z.string().max(500).nullable().default(null) }).parse(req.body);
        const tk = await read(req, (rec) => getTicket(rec, id, c, now()));        // the person's scope: only a ticket they see
        const ticket = { number: tk.number, title: tk.title, description: tk.description, category: tk.category, priority: tk.priority, status: tk.status, customer: tk.customer_name, order: tk.order_no,
          activities: tk.activities.filter((a) => a.kind !== 'assigned').slice(0, 20).map((a) => ({ kind: a.kind, text: a.body ?? '', at: String(a.at) })) };
        return ai(req, { task: b.task, ticket, language: b.language, channel: b.channel, instruction: b.instruction, business: await businessName(req.ctx.tenantId) });
      });
      // the customer's orders / invoices to link a ticket to (the person's own scope, from the Inventory app)
      app.get('/customers', async (req) => {
        const c = person(req); need(c, 'helpdesk.write');
        const { q } = z.object({ q: z.string().trim().max(100).default('') }).parse(req.query);
        const rows = await core.customers.list(req.ctx.tenantId, { ...(q ? { q } : {}), limit: 20 }, { asUser: c.userId }).catch(() => []);
        return { data: rows.map((x) => ({ id: x.id, name: x.business_name, code: x.code, phone: x.whatsapp_number ?? null, email: x.email ?? null })) };
      });
      app.get('/customers/:id/orders', async (req) => {
        const c = person(req); need(c, 'helpdesk.write');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const tid = req.ctx.tenantId;
        const [orders, invoices] = await Promise.all([
          core.call<{ data: { id: string; order_no: string; status: string; total: string }[] }>('inventory', '/recent_orders', { tenantId: tid, method: 'POST', userId: c.userId ?? undefined, body: { customerId: id, limit: 10 } }).then((r) => r.data, () => []),
          core.call<{ data: { id: string; invoice_no: string; status: string }[] }>('inventory', '/list_invoices', { tenantId: tid, method: 'POST', userId: c.userId ?? undefined, body: { customerId: id, limit: 10 } }).then((r) => r.data, () => [])]);
        return { orders: orders.map((x) => ({ id: x.id, number: x.order_no, status: x.status, total: x.total })), invoices: invoices.map((x) => ({ id: x.id, number: x.invoice_no, status: x.status })) };
      });

      // ---------------------------------------------------- dashboard (within the person's scope)
      app.get('/dashboard', async (req) => {
        const c = person(req); need(c, 'helpdesk.read');
        const { days } = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }).parse(req.query);
        const t = now(); const since = t.getTime() - days * 86400_000;
        return read(req, async (rec) => {
          const rows = (await rec.find('tickets', { deleted_at: null })).filter((x) => seesTicket(c, x));
          const recent = rows.filter((x) => new Date(x.created_at as string).getTime() >= since);
          const open = rows.filter((x) => x.status !== 'resolved' && x.status !== 'closed');
          const count = (list: Row[], key: (x: Row) => string) => { const m: Record<string, number> = {}; for (const x of list) { const k = key(x); m[k] = (m[k] ?? 0) + 1; } return m; };
          const ids = new Set(rows.map((x) => x.id as string));
          const fb = (await rec.find('feedback', { status: 'answered' })).filter((f) => f.rating != null && new Date(f.answered_at as string).getTime() >= since && f.kind !== 'review' && (!c.userId || !visibleUsers(c, 'helpdesk') || (f.ticket_id && ids.has(f.ticket_id as string))));
          const csat = fb.filter((f) => f.kind !== 'nps'); const nps = fb.filter((f) => f.kind === 'nps');
          const promoters = nps.filter((f) => Number(f.rating) >= 9).length, detractors = nps.filter((f) => Number(f.rating) <= 6).length;
          const solved = recent.filter((x) => x.resolved_at);
          const hrs = solved.map((x) => (new Date(x.resolved_at as string).getTime() - new Date(x.created_at as string).getTime()) / 3600_000);
          return {
            days, open: open.length, new: open.filter((x) => x.status === 'new').length, waiting: open.filter((x) => x.status === 'waiting').length, unassigned: open.filter((x) => !x.assigned_user_id).length,
            breached: open.filter((x) => slaOf(x, t).state === 'breached').length, atRisk: open.filter((x) => slaOf(x, t).state === 'at_risk').length,
            created: recent.length, solved: solved.length, avgSolveHours: hrs.length ? Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length * 10) / 10 : null,
            slaMet: recent.length ? Math.round(recent.filter((x) => !x.sla_breached).length / recent.length * 100) : null,
            byCategory: count(recent, (x) => String(x.category)), bySource: count(recent, (x) => String(x.source)), byAgent: count(open, (x) => String(x.assigned_user_id ?? 'unassigned')), byStatus: count(rows, (x) => String(x.status)),
            csat: { answers: csat.length, average: csat.length ? Math.round(csat.reduce((a, f) => a + Number(f.rating), 0) / csat.length * 10) / 10 : null, bad: csat.filter((f) => Number(f.rating) <= 2).length },
            nps: { answers: nps.length, score: nps.length ? Math.round((promoters - detractors) / nps.length * 100) : null },
            unhappy: [...new Map(csat.filter((f) => Number(f.rating) <= 2).map((f) => [String(f.customer_id ?? f.phone), { customerId: f.customer_id ?? null, name: f.customer_name ?? f.phone, rating: f.rating, comment: f.comment ?? null, at: f.answered_at }])).values()].slice(0, 10)
          };
        });
      });
      // AI: what the complaints are about (the person's scope: only tickets they see), and customers who seem upset
      app.post('/dashboard/ai', async (req) => {
        const c = person(req); need(c, 'helpdesk.read');
        const { days } = z.object({ days: z.number().int().min(1).max(90).default(30) }).parse(req.body ?? {});
        const since = now().getTime() - days * 86400_000;
        const rows = (await read(req, (rec) => rec.find('tickets', { deleted_at: null }))).filter((x) => seesTicket(c, x) && new Date(x.created_at as string).getTime() >= since).slice(0, 150);
        if (!rows.length) return { text: 'No tickets in this period.' };
        const tickets = rows.map((x) => ({ number: x.number, category: x.category, priority: x.priority, status: x.status, customer: x.customer_name ?? null, title: String(x.title).slice(0, 120), text: String(x.description ?? '').slice(0, 300) }));
        return ai(req, { task: 'trends', tickets, days, language: 'en', business: await businessName(req.ctx.tenantId) });
      });
      app.get('/feedback', async (req) => {
        const c = person(req); need(c, 'helpdesk.manage');
        return read(req, async (rec) => ({ data: (await rec.find('feedback', {}, { orderBy: [['asked_at', 'desc']], limit: 200 })).filter((f) => f.kind !== 'review').map((f) => ({ id: f.id, kind: f.kind, ticketId: f.ticket_id ?? null, orderNo: f.order_no ?? null,
          customer: f.customer_name ?? f.phone, status: f.status, rating: f.rating ?? null, comment: f.comment ?? null, error: f.error ?? null, followupTicketId: f.followup_ticket_id ?? null, askedAt: f.asked_at, answeredAt: f.answered_at ?? null })) }));
      });

      // ---------------------------------------------------- settings
      const manage = (req: FastifyRequest) => { const c = person(req); need(c, 'helpdesk.manage'); return c; };
      app.put('/settings', async (req) => { const c = manage(req); return read(req, (rec) => saveSettings(rec, settingsBody.parse(req.body), c)); });
      app.put('/categories', async (req) => { const c = manage(req); return read(req, (rec) => saveCategories(rec, categoriesBody.parse(req.body), c)); });
      app.post('/fields', async (req) => { const c = manage(req); return read(req, (rec) => saveField(rec, fieldBody.parse(req.body), c)); });
      app.delete('/fields/:key', async (req) => {
        const c = manage(req); const { key } = z.object({ key: z.string().max(40) }).parse(req.params);
        const n = await read(req, (rec) => rec.update('fields', { key }, { deleted_at: new Date() }));
        if (!n) throw new HttpError(404, 'not_found', 'Field not found');
        await read(req, (rec) => audit(rec, 'field.delete', key, c.userId ?? null));
        return { deleted: true };
      });
      // the business's approved WhatsApp templates (to pick the rating / NPS question)
      app.get('/whatsapp-templates', async (req) => { manage(req); return appCall<Record<string, unknown>>(req.ctx.tenantId, req.ctx.userId ?? null, 'whatsapp', '/ticket_templates', {}); });
      app.get('/rules', async (req) => { need(person(req), 'helpdesk.read'); return read(req, async (rec) => ({ data: (await rec.find('rules', {}, { orderBy: [['position', 'asc']] })).map((r) => ({ id: r.id, name: r.name, position: r.position, enabled: !!r.enabled, conditions: obj(r.conditions), teamId: r.team_id ?? null, userIds: arr(r.user_ids), method: r.method })) })); });
      app.post('/rules', async (req, reply) => {
        manage(req); const b = ruleBody.parse(req.body); const id = uuidv7();
        await read(req, async (rec) => rec.insert('rules', { id, name: b.name, position: await rec.count('rules'), enabled: b.enabled, conditions: b.conditions as Row[string], team_id: b.teamId, user_ids: b.userIds as Row[string], method: b.method, last_user_id: null }));
        return reply.code(201).send({ id });
      });
      app.put('/rules/:id', async (req) => {
        manage(req); const { id } = z.object({ id: uuid }).parse(req.params); const b = ruleBody.parse(req.body);
        const n = await read(req, (rec) => rec.update('rules', { id }, { name: b.name, enabled: b.enabled, conditions: b.conditions as Row[string], team_id: b.teamId, user_ids: b.userIds as Row[string], method: b.method }));
        if (!n) throw new HttpError(404, 'not_found', 'Rule not found');
        return { ok: true };
      });
      app.delete('/rules/:id', async (req) => { manage(req); await read(req, (rec) => rec.delete('rules', { id: z.object({ id: uuid }).parse(req.params).id })); return { deleted: true }; });
      const formLink = (tid: string, id: string) => `${publicUrl}/api/public/helpdesk/${tid}/form/${id}`;
      app.get('/forms', async (req) => { need(person(req), 'helpdesk.read'); return read(req, async (rec) => ({ data: (await rec.find('forms', {}, { orderBy: [['created_at', 'asc']] })).map((f) => ({ ...f, field_keys: arr(f.field_keys), link: formLink(req.ctx.tenantId, f.id as string) })) })); });
      app.post('/forms', async (req, reply) => { const c = manage(req); const f = await read(req, (rec) => saveForm(rec, null, formBody.parse(req.body), c)); return reply.code(201).send({ ...f, link: formLink(req.ctx.tenantId, f.id) }); });
      app.put('/forms/:id', async (req) => { const c = manage(req); return read(req, (rec) => saveForm(rec, z.object({ id: uuid }).parse(req.params).id, formBody.parse(req.body), c)); });
      app.delete('/forms/:id', async (req) => { manage(req); const n = await read(req, (rec) => rec.delete('forms', { id: z.object({ id: uuid }).parse(req.params).id })); if (!n) throw new HttpError(404, 'not_found', 'Form not found'); return { deleted: true }; });
    },
    api: {
      // N15 onboarding: is the helpdesk set up (a category with a team, or a form)? a yes/no only
      setup: async (req) => {
        if (req.ctx.caller === 'user') throw new HttpError(403, 'forbidden', 'Only the platform asks for this.');
        return (await req.store()).records(async ({ rec }) => ({ ready: (await rec.count('tickets', {})) > 0 || (await rec.count('forms', {})) > 0 }));
      },
      form_page: async (req) => {
        const b = z.object({ formId: uuid, action: z.string().max(500) }).parse(req.body);
        return (await req.store()).records(async ({ rec }) => {
          const f = await rec.get('forms', b.formId);
          if (!f || !f.public) throw new HttpError(404, 'not_found', 'This form is not available');
          return { html: formPage(f, await listFields(rec), await categories(rec), b.action, await businessName(req.ctx.tenantId)) };
        });
      },
      form_submit: async (req) => {
        const b = z.object({ formId: uuid, fields: z.record(z.string().max(60), z.union([z.string().max(4000), z.array(z.string().max(200)).max(50)])), ip: z.string().max(64).nullable().default(null) }).parse(req.body);
        const store = await req.store();
        const f = await store.records(({ rec }) => rec.get('forms', b.formId));
        if (!f || !f.public) throw new HttpError(404, 'not_found', 'This form is not available');
        const biz = await businessName(req.ctx.tenantId);
        const one = (k: string) => { const v = b.fields[k]; return Array.isArray(v) ? v[0] ?? '' : v ?? ''; };
        if (one('website').trim()) return { html: thanksPage(f, biz, null), spam: true };            // the honeypot: a bot
        if (await store.records(({ rec }) => overLimit(rec, `form:${f.id}:${b.ip ?? '-'}`, 5, now())) || await store.records(({ rec }) => overLimit(rec, `form:${f.id}`, FORM_PER_MINUTE, now())))
          throw new HttpError(429, 'rate_limited', 'Too many entries just now. Please try again in a minute.');
        const name = one('name').trim().slice(0, 200), message = one('message').trim();
        const phone = normPhone(one('phone')), email = normEmail(one('email'));
        if (!name || !message) throw new HttpError(400, 'field_required', 'Please give your name and what the problem is');
        if (one('phone') && !phone) throw new HttpError(400, 'bad_phone', 'Please check the phone number');
        if (one('email') && !email) throw new HttpError(400, 'bad_email', 'Please check the email');
        if (!phone && !email) throw new HttpError(400, 'field_required', 'Please give a phone number or an email so we can reply');
        const own = await store.records(({ rec }) => listFields(rec));
        const custom: Record<string, unknown> = {};
        for (const k of arr<string>(f.field_keys)) if (own.some((x) => x.key === k) && b.fields[k] !== undefined) custom[k] = one(k);
        for (const x of own) if (x.required && arr<string>(f.field_keys).includes(x.key as string) && !String(custom[x.key as string] ?? '').trim()) throw new HttpError(400, 'field_required', `${x.label} is required`);
        // a known customer by their WhatsApp number (so the ticket is on them)
        const cust = phone ? (await core.customers.list(req.ctx.tenantId, { whatsapp: phone, limit: 1 }).catch(() => []))[0] : undefined;
        const r = await ingest(req.ctx.tenantId, store, { source: 'form', data: { title: message.replace(/\s+/g, ' ').slice(0, 80), description: message.slice(0, 4000), customerId: cust?.id ?? null, customerName: cust?.business_name ?? name,
          phone, email, orderNo: one('order_no').trim().slice(0, 40) || null, category: (f.category as string) ?? (one('category') || null), tags: [String(f.name).slice(0, 40)], custom } }, `Form: ${f.name}`);
        return { html: thanksPage(f, biz, String(r.ticket.number)) };
      },
      tick: async (req) => tick(req.ctx.tenantId, await req.store()),
      // "Make ticket" in a WhatsApp chat (the person who presses it; their scope)
      from_whatsapp: async (req) => {
        const c = ctxOf(req); need(c, 'helpdesk.write');
        const b = z.object({ phone: z.string().max(30), customerId: uuid.nullable().default(null), name: z.string().max(200).nullable().default(null), text: z.string().max(4000).default(''), messageId: z.string().max(120).nullable().default(null) }).parse(req.body);
        const phone = normPhone(b.phone); if (!phone) throw new HttpError(400, 'bad_phone', 'Phone number looks wrong');
        const store = await req.store();
        const open = await store.records(({ rec }) => openTicketOf(rec, { customerId: b.customerId, phone }, now()));
        if (open && seesTicket(c, open)) return { ticket: { id: open.id, number: open.number }, existing: true };
        const r = await ingest(req.ctx.tenantId, store, { source: 'whatsapp', sourceRef: b.messageId ? `wa:${b.messageId}` : null, data: { title: (b.text || 'WhatsApp message').replace(/\s+/g, ' ').slice(0, 80), description: b.text || null, customerId: b.customerId, customerName: b.name, phone },
          defaults: { userId: c.userId && visibleUsers(c, 'helpdesk') ? c.userId : null } }, 'From a WhatsApp chat', c, 'whatsapp');
        return { ticket: { id: r.ticket.id, number: r.ticket.number }, existing: r.existing };
      },
      // "Make ticket" on a mail thread (Email app, the person who presses it)
      from_email: async (req) => {
        const c = ctxOf(req); need(c, 'helpdesk.write');
        const b = z.object({ from: z.object({ address: z.string().max(254), name: z.string().max(200).default('') }), subject: z.string().max(300).default(''), text: z.string().max(4000).default(''), threadId: z.string().max(60).nullable().default(null) }).parse(req.body);
        const email = normEmail(b.from.address); if (!email) throw new HttpError(400, 'bad_email', 'Email looks wrong');
        const store = await req.store();
        const r = await ingest(req.ctx.tenantId, store, { source: 'email', sourceRef: b.threadId ? `mail:${b.threadId}` : null, data: { title: (b.subject || 'Email').slice(0, 200), description: b.text || null, customerName: b.from.name || email, email },
          defaults: { userId: c.userId && visibleUsers(c, 'helpdesk') ? c.userId : null } }, 'From a mail', c, 'email');
        return { ticket: { id: r.ticket.id, number: r.ticket.number }, existing: r.existing };
      },
      // the Workflow app (N21): a ticket made by a workflow step, with the rights of the person who made the workflow
      wf_ticket: async (req) => {
        const c = ctxOf(req); need(c, 'helpdesk.write');
        const b = z.object({ title: z.string().trim().min(1).max(200), description: z.string().max(4000).nullable().default(null), customerId: uuid.nullable().default(null),
          customerName: z.string().max(200).nullable().default(null), phone: z.string().max(30).nullable().default(null), ref: z.string().max(120).nullable().default(null) }).strict().parse(req.body);
        const r = await ingest(req.ctx.tenantId, await req.store(), { source: 'manual', sourceRef: b.ref ? `wf:${b.ref}` : null,
          data: { title: b.title, description: b.description, customerId: b.customerId, customerName: b.customerName, phone: b.phone ? normPhone(b.phone) : null },
          defaults: { userId: c.userId && visibleUsers(c, 'helpdesk') ? c.userId : null } }, 'Made by a workflow', c, 'workflow');
        return { ticket: { id: r.ticket.id, number: r.ticket.number }, existing: r.existing };
      },
      // the Email app asks which mails make tickets (words in the subject / sender), then hands each matching new mail over
      mail_rules: async (req) => { const s = await (await req.store()).records(({ rec }) => settings(rec)); return { enabled: s.mailWords.length > 0, words: s.mailWords }; },
      mail_in: async (req) => {
        const b = z.object({ from: z.object({ address: z.string().max(254), name: z.string().max(200).default('') }), subject: z.string().max(300).default(''), text: z.string().max(20_000).default(''), messageId: z.string().max(300).nullable().default(null) }).parse(req.body);
        const store = await req.store();
        const set = await store.records(({ rec }) => settings(rec));
        const hay = `${b.subject} ${b.from.address} ${b.from.name}`.toLowerCase();
        if (!set.mailWords.some((w: string) => hay.includes(w))) return { status: 'no_rule' };
        const email = normEmail(b.from.address); if (!email) return { status: 'bad_sender' };
        // a reply on an open ticket of the same sender: on its timeline
        const open = await store.records(({ rec }) => openTicketOf(rec, { email }, now()));
        if (open) {
          await store.records(async ({ rec }) => { await rec.insert('activities', { id: uuidv7(), ticket_id: open.id as string, kind: 'customer', body: `${b.subject}\n${b.text}`.slice(0, 4000), detail: { channel: 'email', messageId: b.messageId } as Row[string], by_user: null, at: now() });
            await rec.update('tickets', { id: open.id as string }, { last_activity_at: now(), updated_at: now(), ...(open.status === 'waiting' ? { status: 'open' } : {}) }); });
          return { status: 'added', number: open.number };
        }
        const r = await ingest(req.ctx.tenantId, store, { source: 'email', sourceRef: b.messageId ? `mail:${b.messageId}` : null, data: { title: (b.subject || 'Email').slice(0, 200), description: b.text.slice(0, 4000) || null, customerName: b.from.name || email, email } }, `Email: ${b.subject.slice(0, 60)}`);
        return { status: r.existing ? 'seen' : 'created', number: r.ticket.number };
      },
      count: async (req) => ({ open: await (await req.store()).records(async ({ rec }) => (await rec.find('tickets', { deleted_at: null })).filter((x) => x.status !== 'resolved' && x.status !== 'closed' && seesTicket(ctxOf(req), x)).length) })
    }
  });
}
export type { TenantContext, Settings };
export { shape };

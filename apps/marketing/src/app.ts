import { randomBytes } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, StoreManager, createAppServer, seesUser, uuidv7, type CoreClient, type CoreCustomer, type CoreTeam, type KeyInput, type Records, type Row, type StoreManagerOptions, type StoreResolver } from '@crm/app-sdk';
import { manifest } from './manifest.js';
import { schema } from './schema.js';
import { checkRules, customerFacts, customerFields, leadFacts, leadFields, matches, rulesSchema, type FieldDef, type Rule, type Source } from './segments.js';
import { EVENTS, upcoming } from './calendar.js';

export function buildStores(resolver: StoreResolver, maxStores?: number, more: Partial<StoreManagerOptions> = {}): StoreManager {
  return new StoreManager({ manifest, schema, resolver, migrationsDir: '/nonexistent', maxStores, ...more });
}

const uuid = z.string().uuid();
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : typeof v === 'string' && v ? JSON.parse(v) as Record<string, unknown> : {});
const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : typeof v === 'string' && v ? (JSON.parse(v) as T[]) : []);
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);
const TEAM_TTL_MS = 60_000;
const MAX_AUDIENCE = 5000;
const DAY = 86400_000;
const SENT = ['sent', 'delivered', 'read'];

export interface Ctx { userId: string | null; perms: string[]; vis?: Record<string, string>; vsw?: string[] }
const can = (c: Ctx, p: string) => c.perms.includes('*') || c.perms.includes(p);
const need = (c: Ctx, p: string) => { if (!can(c, p)) throw new HttpError(403, 'forbidden', `Needs permission ${p}`); };

export interface Settings { approvalAbove: number; waPerMinute: number; emailPerMinute: number; emailPerDay: number; attributionDays: number }
const DEFAULTS: Settings = { approvalAbove: 200, waPerMinute: 20, emailPerMinute: 10, emailPerDay: 400, attributionDays: 7 };
const settingsBody = z.object({ approvalAbove: z.number().int().min(0).max(100_000), waPerMinute: z.number().int().min(1).max(200), emailPerMinute: z.number().int().min(1).max(100),
  emailPerDay: z.number().int().min(1).max(10_000), attributionDays: z.number().int().min(1).max(90) }).partial().strict();

/** {{customer.name}}, {{lead.name}}, {{business.name}}, {{offer.code}} in a campaign's text / values. */
export function fill(text: string, v: Record<string, string>): string {
  return text.replace(/\{\{\s*(customer\.name|lead\.name|business\.name|offer\.code)\s*\}\}/g, (_m, k: string) => v[k === 'lead.name' ? 'customer.name' : k] ?? '');
}
const PLACEHOLDER_RE = /\{\{\s*([a-z_.]+)\s*\}\}/g;
const unknownPlaceholders = (t: string) => [...t.matchAll(PLACEHOLDER_RE)].map((m) => m[1]!).filter((k) => !['customer.name', 'lead.name', 'business.name', 'offer.code'].includes(k));

const campaignBody = z.object({
  name: z.string().trim().min(2).max(120),
  source: z.enum(['customers', 'leads']),
  segmentId: uuid.nullable().optional(),
  rules: rulesSchema.optional(),
  channel: z.enum(['whatsapp', 'email']),
  templateId: z.string().regex(/^\d{1,30}$/).nullable().optional(),
  values: z.record(z.string().regex(/^(header\.1|body\.\d{1,2}|button\.\d)$/), z.string().max(1000)).default({}),
  subject: z.string().trim().max(200).nullable().optional(),
  body: z.string().trim().max(20_000).nullable().optional(),
  variantB: z.object({ templateId: z.string().regex(/^\d{1,30}$/).optional(), subject: z.string().trim().max(200).optional(), body: z.string().trim().max(20_000).optional(),
    values: z.record(z.string(), z.string().max(1000)).optional() }).nullable().optional(),
  offerCode: z.string().trim().max(40).nullable().optional(),
  scheduledAt: z.string().datetime().nullable().optional(),
  attributionDays: z.number().int().min(1).max(90).optional()
}).strict();

interface Person { kind: 'customer' | 'lead'; refId: string; name: string; phone: string | null; email: string | null; assignedUserId: string | null; stage: string | null }
interface WaTemplate { id: string; name: string; language: string; category: string; status?: string; slots: { key: string; label: string }[]; fields: Record<string, string> }

export interface MarketingAppOptions { corePublicKey: KeyInput; stores: StoreManager; core: CoreClient; now?: () => Date; logger?: boolean; publicUrl?: string }

/**
 * Marketing (N5 + N6 marketing agent). People reach the routes through core's gateway (their permissions and "Kya
 * dikhe" signed in): segments are evaluated as THAT person (core's customer list and the Leads app answer within
 * their scope; this app checks every row again), a submitted campaign freezes its recipients. Core's worker sends
 * "tick" every minute: scheduled campaigns start, messages go out at the set pace, statuses / replies come back.
 * WhatsApp's rules (STOP, offers only to those who wrote) are kept by the WhatsApp app; email unsubscribes here.
 */
export function buildMarketingApp(o: MarketingAppOptions) {
  const { core, stores } = o;
  const now = o.now ?? (() => new Date());
  const publicUrl = (o.publicUrl ?? process.env.PUBLIC_APP_URL ?? 'https://one.thecolloidal.com').replace(/\/$/, '');

  const ctxOf = (req: FastifyRequest): Ctx => ({ userId: req.ctx.userId ?? null, perms: req.ctx.perms ?? [], ...(req.ctx.vis ? { vis: req.ctx.vis } : {}), ...(req.ctx.vsw ? { vsw: req.ctx.vsw } : {}) });
  const person = (req: FastifyRequest) => { if (!req.ctx.userId) throw new HttpError(403, 'forbidden', 'A person must ask'); return ctxOf(req); };
  const read = async <T>(req: FastifyRequest, fn: (rec: Records) => Promise<T>) => (await req.store()).records(({ rec }) => fn(rec));
  const audit = (rec: Records, action: string, id: string | null, actor: string | null, detail?: unknown) =>
    rec.insert('audit', { id: uuidv7(), action, entity_id: id, actor, detail: (detail ?? null) as Row[string], at: now() });

  // ------------------------------------------------------------ the business (team, groups, products) — cached a minute
  const teams = new Map<string, { at: number; t: CoreTeam }>();
  const teamOf = async (tid: string): Promise<CoreTeam> => {
    const hit = teams.get(tid);
    if (hit && Date.now() - hit.at < TEAM_TTL_MS) return hit.t;
    const t = await core.team.list(tid).catch(() => ({ members: [], teams: [] }) as CoreTeam);
    teams.set(tid, { at: Date.now(), t });
    return t;
  };
  const businessName = async (tid: string) => { const w = await core.workspace.get(tid).catch(() => null) as { displayName?: string | null; legalName?: string } | null; return w?.displayName ?? w?.legalName ?? ''; };
  /** another app; "not added / not connected" is an answer, not an error */
  const opt = async <T>(tid: string, slug: string, op: string, body: unknown, userId?: string | null): Promise<T | null> =>
    core.call<T>(slug, op, { tenantId: tid, method: 'POST', userId: userId ?? undefined, body }).catch(() => null);

  const settings = async (rec: Records): Promise<Settings> => ({ ...DEFAULTS, ...obj((await rec.get('settings', 'main'))?.value) as Partial<Settings> });

  // ------------------------------------------------------------ audiences: customers (+ Inventory) or leads, as a person
  const allCustomers = async (tid: string, asUser: string | null): Promise<CoreCustomer[]> => {
    const out: CoreCustomer[] = [];
    for (let offset = 0; offset < MAX_AUDIENCE; offset += 100) {
      const page = await core.customers.list(tid, { limit: 100, offset }, { asUser });
      out.push(...page);
      if (page.length < 100) break;
    }
    return out;
  };
  const productsOf = async (tid: string) => {
    const all: { id: string; name: string; category: string | null }[] = [];
    for (let offset = 0; offset < 2000; offset += 100) {
      const page = await core.products.list(tid, { limit: 100, offset }).catch(() => []);
      all.push(...page.map((p) => ({ id: p.id, name: p.name, category: p.category })));
      if (page.length < 100) break;
    }
    return all;
  };
  type Stats = { customerId: string; orders: number; total: string; lastOrderAt: string | null; productIds: string[]; ledgerDue: string };
  const statsOf = async (tid: string, body: Record<string, unknown> = {}) => {
    const r = await opt<{ data: Stats[] }>(tid, 'inventory', '/customer_stats', body);
    return r ? new Map(r.data.map((s) => [s.customerId, s])) : null;
  };
  type LeadRow = { id: string; number: string; name: string; phone: string | null; email: string | null; company: string | null; city: string | null; source: string; productId: string | null; productName: string | null;
    stage: string; assignedUserId: string | null; teamId: string | null; value: string | null; score: string | null; lastActivityAt: string | null; createdAt: string; wonAt: string | null; customerId: string | null; custom: Record<string, unknown> };
  type LeadsAnswer = { stages: { key: string; label: string; kind: string; position: number }[]; fields: { key: string; label: string; type: string; options: string[] | null }[]; data: LeadRow[] };
  const leadsOf = (tid: string, userId: string | null, ids?: string[]) => opt<LeadsAnswer>(tid, 'leads', '/mkt_leads', ids ? { ids } : {}, userId);

  const people = (t: CoreTeam, c: Ctx, module: string) => t.members.filter((m) => m.active && seesUser(c, m.userId, module)).map((m) => ({ value: m.userId, label: m.name }));

  /** The fields + the facts rows of one source, for this person. */
  async function audience(tid: string, c: Ctx, source: Source): Promise<{ fields: FieldDef[]; rows: { p: Person; facts: Record<string, unknown> }[] }> {
    const t = await teamOf(tid);
    const teamOpts = t.teams.map((x) => ({ value: x.id, label: x.name }));
    const at = now().getTime();
    if (source === 'leads') {
      const l = await leadsOf(tid, c.userId);
      if (!l) throw new HttpError(409, 'leads_not_added', 'Add the Leads app first to send campaigns to leads.');
      const fields = leadFields({ stages: l.stages.map((s) => ({ value: s.key, label: s.label })), sources: [...new Set(l.data.map((x) => x.source))].sort(), people: people(t, c, 'leads'), teams: teamOpts,
        custom: l.fields.map((f) => ({ key: f.key, label: f.label, type: f.type, options: f.options })) });
      return { fields, rows: l.data.map((x) => ({ p: { kind: 'lead' as const, refId: x.id, name: x.name, phone: x.phone, email: x.email, assignedUserId: x.assignedUserId, stage: x.stage },
        facts: leadFacts({ ...x, custom: x.custom ?? {} }, at) })) };
    }
    const [custs, stats, products, groups] = await Promise.all([allCustomers(tid, c.userId), statsOf(tid), productsOf(tid),
      opt<{ data: { id: string; name: string }[] } | { id: string; name: string }[]>(tid, 'customers', '/groups', {})]);
    const groupList = Array.isArray(groups) ? groups : groups?.data ?? [];
    const cat = new Map(products.map((p) => [p.id, p.category]));
    const teamIds = new Map(t.members.map((m) => [m.userId, m.teamIds]));
    const fields = customerFields({ groups: groupList.map((g) => ({ value: g.id, label: g.name })), people: people(t, c, 'customers'), teams: teamOpts,
      products: products.map((p) => ({ value: p.id, label: p.name })), categories: [...new Set(products.map((p) => p.category).filter((x): x is string => !!x))].sort(), inventory: !!stats });
    return { fields, rows: custs.filter((x) => seesUser(c, x.assigned_user_id, 'customers')).map((x) => ({
      p: { kind: 'customer' as const, refId: x.id, name: x.business_name, phone: x.whatsapp_number, email: x.email, assignedUserId: x.assigned_user_id, stage: null },
      facts: customerFacts(x, stats?.get(x.id), (uid) => (uid ? teamIds.get(uid) ?? [] : []), (pid) => cat.get(pid) ?? null, at) })) };
  }
  async function evaluate(tid: string, c: Ctx, source: Source, rules: Rule[]) {
    const a = await audience(tid, c, source);
    const bad = checkRules(rules, a.fields);
    if (bad) throw new HttpError(400, 'invalid_rule', bad);
    return { fields: a.fields, people: a.rows.filter((r) => matches(r.facts, rules, a.fields)).map((r) => r.p) };
  }

  // ------------------------------------------------------------ campaigns: helpers
  const waTemplates = async (tid: string) => (await opt<{ connected: boolean; data: WaTemplate[] }>(tid, 'whatsapp', '/mkt_templates', {})) ?? { connected: false, data: [] as WaTemplate[] };
  const addressOf = (channel: string, p: Person) => (channel === 'whatsapp' ? (p.phone && /^\+\d{8,15}$/.test(p.phone) ? p.phone : null) : (p.email ? p.email.toLowerCase() : null));
  /** template blanks for one person: the campaign's own values (with placeholders), and for a lead the name / product / business */
  const valuesFor = (t: WaTemplate, given: Record<string, string>, p: Person, v: Record<string, string>, leadProduct: string | null) => {
    const out: Record<string, string> = {};
    for (const s of t.slots) {
      if (given[s.key] !== undefined && given[s.key] !== '') { out[s.key] = fill(given[s.key]!, v); continue; }
      if (p.kind === 'lead') {
        const f = t.fields[s.key];
        if (f === 'customer.name') out[s.key] = p.name;
        else if (f === 'business.name') out[s.key] = v['business.name'] ?? '';
        else if (f === 'product.name' && leadProduct) out[s.key] = leadProduct;
      }
    }
    return out;
  };
  /** what must be filled for a template: blanks One cannot fill for this source need the campaign's own value */
  const blanksMissing = (t: WaTemplate, given: Record<string, string>, source: Source) =>
    t.slots.filter((s) => !(given[s.key] ?? '').trim() && !(t.fields[s.key] && (source === 'customers' || ['customer.name', 'business.name', 'product.name'].includes(t.fields[s.key]!)))).map((s) => s.label);

  const campaignOut = (r: Row) => ({ id: r.id, name: r.name, source: r.source, segmentId: r.segment_id ?? null, rules: arr<Rule>(r.rules), channel: r.channel, status: r.status, template: r.template ? obj(r.template) : null,
    values: obj(r.values), subject: r.subject ?? null, body: r.body ?? null, variantB: r.variant_b ? obj(r.variant_b) : null, offerCode: r.offer_code ?? null, scheduledAt: iso(r.scheduled_at),
    submittedBy: r.submitted_by ?? null, approvedBy: r.approved_by ?? null, approvedAt: iso(r.approved_at), rejectReason: r.reject_reason ?? null, sentAt: iso(r.sent_at), finishedAt: iso(r.finished_at),
    recipients: Number(r.recipients ?? 0), attributionDays: Number(r.attribution_days ?? DEFAULTS.attributionDays), createdBy: r.created_by, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) });
  const seesCampaign = (c: Ctx, r: Row) => can(c, 'marketing.manage') || r.created_by === c.userId;
  const campaignFor = async (req: FastifyRequest, id: string, c: Ctx) => {
    const r = await read(req, (rec) => rec.get('campaigns', id));
    if (!r || !seesCampaign(c, r)) throw new HttpError(404, 'not_found', 'Campaign not found');
    return r;
  };

  /** checks a campaign's content against its channel (template exists and approved, blanks filled, email text). */
  async function checkContent(tid: string, b: z.infer<typeof campaignBody>) {
    let template: WaTemplate | null = null; let templateB: WaTemplate | null = null;
    if (b.channel === 'whatsapp') {
      const list = await waTemplates(tid);
      if (!list.connected) throw new HttpError(409, 'whatsapp_not_connected', 'Connect WhatsApp Business first (App Store → WhatsApp Business).');
      template = list.data.find((t) => t.id === b.templateId) ?? null;
      if (!template) throw new HttpError(400, 'template_required', 'Choose an approved WhatsApp template.');
      const miss = blanksMissing(template, b.values, b.source);
      if (miss.length) throw new HttpError(400, 'template_values_missing', `Fill in: ${miss.join(', ')}`);
      if (b.variantB?.templateId) {
        templateB = list.data.find((t) => t.id === b.variantB!.templateId) ?? null;
        if (!templateB) throw new HttpError(400, 'template_required', 'Variant B: choose an approved WhatsApp template.');
        const mb = blanksMissing(templateB, b.variantB.values ?? {}, b.source);
        if (mb.length) throw new HttpError(400, 'template_values_missing', `Variant B: fill in ${mb.join(', ')}`);
      }
    } else {
      if (!b.subject?.trim() || !b.body?.trim()) throw new HttpError(400, 'email_text_required', 'Write the subject and the email text.');
      const unk = [...unknownPlaceholders(`${b.subject} ${b.body}`), ...unknownPlaceholders(`${b.variantB?.subject ?? ''} ${b.variantB?.body ?? ''}`)];
      if (unk.length) throw new HttpError(400, 'unknown_placeholder', `Unknown placeholder {{${unk[0]}}}: use {{customer.name}}, {{business.name}} or {{offer.code}}.`);
      const s = await opt<{ connected: boolean }>(tid, 'email', '/mkt_status', {});
      if (!s?.connected) throw new HttpError(409, 'email_not_connected', 'Connect your business mailbox first (Email app).');
    }
    return { template, templateB };
  }
  const tplRef = (t: WaTemplate | null) => (t ? { id: t.id, name: t.name, language: t.language, category: t.category } : null);

  // ------------------------------------------------------------ sending (core's worker → tick)
  async function sendOne(tid: string, camp: Row, r: Row, ctxv: { business: string; templates: Map<string, WaTemplate>; leadProducts: Map<string, string | null> }) {
    const variantB = r.variant === 'B' ? obj(camp.variant_b) : null;
    const v = { 'customer.name': String(r.name), 'business.name': ctxv.business, 'offer.code': String(camp.offer_code ?? '') };
    const p: Person = { kind: r.kind as 'customer' | 'lead', refId: r.ref_id as string, name: String(r.name), phone: r.kind === 'lead' || camp.channel === 'whatsapp' ? (r.address as string) : null, email: null, assignedUserId: null, stage: null };
    try {
      if (camp.channel === 'whatsapp') {
        const tRef = obj(variantB?.templateId ? { id: variantB.templateId } : camp.template);
        const t = ctxv.templates.get(String(tRef.id));
        if (!t) return { status: 'failed', reason: 'The template is no longer approved in WhatsApp.' };
        const values = valuesFor(t, (variantB?.values as Record<string, string> | undefined) ?? (obj(camp.values) as Record<string, string>), p, v, ctxv.leadProducts.get(r.ref_id as string) ?? null);
        const body = r.kind === 'customer' ? { kind: 'customer', templateId: t.id, customerId: r.ref_id, values }
          : { kind: 'lead', templateId: t.id, lead: { phone: r.address, leadId: r.ref_id, leadName: String(r.name).slice(0, 200) }, values };
        const out = await core.call<{ id: string; status: string; error?: string | null }>('whatsapp', '/mkt_send', { tenantId: tid, method: 'POST', body });
        if (out.status === 'failed') return { status: 'failed', reason: out.error ?? 'WhatsApp did not take it', providerId: out.id };
        return { status: out.status === 'queued' ? 'sent' : out.status, providerId: out.id };
      }
      const supp = await (await stores.forTenant(tid)).records(({ rec }) => rec.get('suppressions', String(r.address)));
      if (supp) return { status: 'skipped', reason: 'Unsubscribed from emails' };
      const subject = fill(String(variantB?.subject ?? camp.subject ?? ''), v);
      const text = fill(String(variantB?.body ?? camp.body ?? ''), v);
      const out = await core.call<{ messageId?: string }>('email', '/mkt_send', { tenantId: tid, method: 'POST', body: { to: { address: r.address, name: String(r.name).slice(0, 120) }, subject, text, unsubscribeUrl: `${publicUrl}/api/public/marketing/${tid}/u/${r.unsub_token}` } });
      return { status: 'sent', providerId: out.messageId ?? null };
    } catch (e) {
      const st = (e as { status?: number }).status;
      const m = (e instanceof Error ? e.message : String(e)).replace(/^.*?: /, '').slice(0, 300);
      // WhatsApp's / the mailbox's "no" for this one person (STOP, no consent, no number, blanks): skipped, the rest go on
      if (st && st >= 400 && st < 500) return { status: 'skipped', reason: m };
      throw e;          // the app / server is down: this recipient stays queued, next tick tries again
    }
  }

  async function tick(tid: string) {
    const store = await stores.forTenant(tid);
    const t = now();
    const out = { started: 0, sent: 0, skipped: 0, failed: 0, finished: 0, statuses: 0 };
    const set = await store.records(({ rec }) => settings(rec));
    // scheduled → sending
    for (const c of await store.records(({ rec }) => rec.find('campaigns', { status: 'scheduled' }))) {
      if (c.scheduled_at && new Date(c.scheduled_at as Date).getTime() > t.getTime()) continue;
      await store.records(({ rec }) => rec.update('campaigns', { id: c.id as string }, { status: 'sending', updated_at: t }));
      out.started++;
    }
    const sending = await store.records(({ rec }) => rec.find('campaigns', { status: 'sending' }, { orderBy: [['created_at', 'asc']] }));
    if (sending.length) {
      const business = await businessName(tid);
      const templates = new Map((await waTemplates(tid)).data.map((x) => [x.id, x]));
      let waLeft = set.waPerMinute, emLeft = set.emailPerMinute;
      const dayStart = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()));
      const allEmail = await store.records(({ rec }) => rec.find('campaigns', { channel: 'email' }));
      const sentToday = allEmail.length ? (await store.records(({ rec }) => rec.find('recipients', { campaign_id: { in: allEmail.map((c) => c.id as string) }, sent_at: { gte: dayStart } }))).length : 0;
      emLeft = Math.min(emLeft, Math.max(0, set.emailPerDay - sentToday));
      for (const c of sending) {
        const left = c.channel === 'whatsapp' ? waLeft : emLeft;
        if (left <= 0) continue;
        const batch = await store.records(({ rec }) => rec.find('recipients', { campaign_id: c.id as string, status: 'queued' }, { orderBy: [['queued_at', 'asc'], ['id', 'asc']], limit: left }));
        const leadIds = batch.filter((r) => r.kind === 'lead').map((r) => r.ref_id as string);
        const leadProducts = new Map<string, string | null>();
        if (leadIds.length && c.channel === 'whatsapp') for (const l of (await leadsOf(tid, null, leadIds))?.data ?? []) leadProducts.set(l.id, l.productName);
        const sentLeads: string[] = []; let sentHere = 0;
        for (const r of batch) {
          let res: { status: string; reason?: string; providerId?: string | null };
          try { res = await sendOne(tid, c, r, { business, templates, leadProducts }); }
          catch { break; }                                   // the sending app is not reachable: try again next minute
          await store.records(({ rec }) => rec.update('recipients', { id: r.id as string }, { status: res.status, reason: res.reason ?? null, provider_id: res.providerId ?? null,
            ...(SENT.includes(res.status) ? { sent_at: t } : {}) }));
          if (SENT.includes(res.status)) { out.sent++; sentHere++; if (r.kind === 'lead') sentLeads.push(r.ref_id as string); }
          else if (res.status === 'skipped') out.skipped++; else out.failed++;
          if (c.channel === 'whatsapp') waLeft--; else emLeft--;
        }
        if (sentLeads.length) await opt(tid, 'leads', '/mkt_activity', { leadIds: sentLeads, title: `Campaign: ${String(c.name).slice(0, 150)}`, channel: c.channel, campaignId: c.id });
        if (sentHere && !c.sent_at) await store.records(({ rec }) => rec.update('campaigns', { id: c.id as string }, { sent_at: t }));
        const queued = await store.records(({ rec }) => rec.count('recipients', { campaign_id: c.id as string, status: 'queued' }));
        if (!queued) {
          await store.records(async ({ rec }) => { await rec.update('campaigns', { id: c.id as string }, { status: 'sent', finished_at: t, updated_at: t, ...(c.sent_at ? {} : { sent_at: t }) }); await audit(rec, 'campaign.finished', c.id as string, null); });
          out.finished++;
          await core.notifications.notify(tid, { kind: 'campaign', title: `Campaign sent: ${String(c.name).slice(0, 60)}`, body: 'See the results in Marketing.', link: `/app/x/marketing/c/${c.id}`, perm: 'marketing.read',
            ...(c.created_by ? { userId: String(c.created_by), allPerm: 'marketing.manage' } : { allPerm: 'marketing.manage' }) }).catch(() => {});
        }
      }
    }
    // WhatsApp: delivered / read / failed and replies, for what went out in the last 7 days
    const wa = await store.records(({ rec }) => rec.find('campaigns', { channel: 'whatsapp' }));
    if (wa.length) {
      const open = (await store.records(({ rec }) => rec.find('recipients', { campaign_id: { in: wa.map((c) => c.id as string) }, status: { in: ['sent', 'delivered', 'read'] }, sent_at: { gte: new Date(t.getTime() - 7 * DAY) } })))
        .filter((r) => r.provider_id && !r.replied_at).slice(0, 500);
      if (open.length) {
        const st = await opt<{ data: { id: string; status: string; error: string | null; repliedAt: string | null; reply: string | null }[] }>(tid, 'whatsapp', '/mkt_status', { ids: open.map((r) => r.provider_id as string) });
        const byId = new Map((st?.data ?? []).map((x) => [x.id, x]));
        for (const r of open) {
          const s = byId.get(r.provider_id as string);
          if (!s) continue;
          const status = s.status === 'queued' ? r.status as string : s.status;
          const patch: Record<string, unknown> = {};
          if (status !== r.status) patch.status = status;
          if (status === 'failed') patch.reason = s.error ?? 'Not delivered';
          if ((status === 'delivered' || status === 'read') && !r.delivered_at) patch.delivered_at = t;
          if (status === 'read' && !r.read_at) patch.read_at = t;
          if (s.repliedAt && !r.replied_at) { patch.replied_at = new Date(s.repliedAt); patch.reply = s.reply; }
          if (Object.keys(patch).length) { await store.records(({ rec }) => rec.update('recipients', { id: r.id as string }, patch as never)); out.statuses++; }
        }
      }
    }
    return out;
  }

  // ------------------------------------------------------------ results: statuses + orders / won leads after it went out
  async function report(tid: string, camp: Row, c: Ctx) {
    const store = await stores.forTenant(tid);
    const rows = (await store.records(({ rec }) => rec.find('recipients', { campaign_id: camp.id as string }))).filter((r) => seesUser(c, r.assigned_user_id as string | null, camp.source === 'leads' ? 'leads' : 'customers') || can(c, 'marketing.manage'));
    const by = (list: Row[]) => {
      const n = (s: string) => list.filter((r) => r.status === s).length;
      return { total: list.length, queued: n('queued'), sent: list.filter((r) => SENT.includes(r.status as string)).length, delivered: list.filter((r) => r.status === 'delivered' || r.status === 'read').length,
        read: n('read'), replied: list.filter((r) => r.replied_at).length, failed: n('failed'), skipped: n('skipped'), unsubscribed: n('unsubscribed') };
    };
    const variants = [...new Set(rows.map((r) => r.variant as string))].sort();
    const result: Record<string, unknown> = { status: by(rows), variants: Object.fromEntries(variants.map((v) => [v, by(rows.filter((r) => r.variant === v))])) };
    const days = Number(camp.attribution_days ?? DEFAULTS.attributionDays);
    if (camp.sent_at) {
      const since = new Date(camp.sent_at as Date); const until = new Date(since.getTime() + days * DAY);
      const reached = rows.filter((r) => SENT.includes(r.status as string) || r.status === 'unsubscribed');
      if (camp.source === 'customers' && reached.length) {
        const stats = await statsOf(tid, { customerIds: reached.map((r) => r.ref_id as string), since: since.toISOString(), until: until.toISOString() });
        if (stats) {
          const attr = (list: Row[]) => { let orders = 0, revenue = 0, buyers = 0; for (const r of list) { const s = stats.get(r.ref_id as string); if (s && s.orders) { buyers++; orders += s.orders; revenue += Number(s.total); } }
            return { buyers, orders, revenue: revenue.toFixed(2), conversion: list.length ? Math.round((buyers / list.length) * 1000) / 10 : 0 }; };
          result.orders = { days, ...attr(reached), variants: Object.fromEntries(variants.map((v) => [v, attr(reached.filter((r) => r.variant === v))])) };
        }
      }
      if (camp.source === 'leads' && reached.length) {
        const l = await leadsOf(tid, c.userId, reached.map((r) => r.ref_id as string));
        if (l) {
          const pos = new Map(l.stages.map((s) => [s.key, s.position]));
          const byId = new Map(l.data.map((x) => [x.id, x]));
          const attr = (list: Row[]) => { let won = 0, value = 0, forward = 0;
            for (const r of list) { const x = byId.get(r.ref_id as string); if (!x) continue;
              if (x.wonAt && new Date(x.wonAt).getTime() >= since.getTime() && new Date(x.wonAt).getTime() < until.getTime()) { won++; value += Number(x.value ?? 0); }
              if ((pos.get(x.stage) ?? 0) > (pos.get(String(r.stage_at_send ?? '')) ?? 0)) forward++; }
            return { won, value: value.toFixed(2), movedForward: forward, conversion: list.length ? Math.round((won / list.length) * 1000) / 10 : 0 }; };
          result.leads = { days, ...attr(reached), variants: Object.fromEntries(variants.map((v) => [v, attr(reached.filter((r) => r.variant === v))])) };
        }
      }
    }
    return result;
  }

  const unsubPage = (title: string, text: string, form: boolean) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>` +
    `<div style="font-family:system-ui;max-width:520px;margin:32px auto;padding:22px;border:1px solid #e5e7eb;border-radius:14px"><h1 style="font-size:1.3rem;margin-top:0">${title}</h1><p>${text}</p>` +
    (form ? '<form method="post"><input type="hidden" name="List-Unsubscribe" value="One-Click"><button style="padding:10px 18px;border-radius:9px;border:0;background:#111;color:#fff;font-size:1rem">Unsubscribe</button></form>' : '') + '</div>';
  const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
  const mask = (a: string) => { const [u, d] = a.split('@'); return d ? `${u!.slice(0, 2)}…@${d}` : a; };

  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores, logger: o.logger, uiDir: new URL('../ui', import.meta.url).pathname,
    events: {},
    api: {
      tick: async (req) => tick(req.ctx.tenantId),
      unsub_page: async (req) => {
        const { token } = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{20,80}$/) }).strict().parse(req.body);
        const r = await read(req, async (rec) => (await rec.find('recipients', { unsub_token: token }, { limit: 1 }))[0]);
        const business = esc(await businessName(req.ctx.tenantId) || 'this business');
        if (!r) return { html: unsubPage('Link not found', 'This unsubscribe link is not valid any more.', false), code: 404 };
        if (r.status === 'unsubscribed') return { html: unsubPage('You are unsubscribed', `${esc(mask(String(r.address)))} gets no more campaign emails from ${business}.`, false) };
        return { html: unsubPage('Unsubscribe', `Stop campaign emails from ${business} to ${esc(mask(String(r.address)))}?`, true) };
      },
      unsubscribe: async (req) => {
        const { token } = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{20,80}$/) }).strict().parse(req.body);
        const business = esc(await businessName(req.ctx.tenantId) || 'this business');
        const done = await (await req.store()).records(async ({ rec }) => {
          const r = (await rec.find('recipients', { unsub_token: token }, { limit: 1 }))[0];
          if (!r) return null;
          const address = String(r.address).toLowerCase();
          if (!(await rec.get('suppressions', address))) await rec.insert('suppressions', { address, reason: 'unsubscribed', campaign_id: r.campaign_id as string, at: now() });
          if (r.status !== 'unsubscribed') await rec.update('recipients', { id: r.id as string }, { status: 'unsubscribed', unsub_at: now() });
          await audit(rec, 'email.unsubscribed', r.campaign_id as string, null, { recipient: r.id });
          return address;
        });
        if (!done) return { html: unsubPage('Link not found', 'This unsubscribe link is not valid any more.', false), code: 404 };
        return { html: unsubPage('You are unsubscribed', `${esc(mask(done))} gets no more campaign emails from ${business}.`, false) };
      }
    },
    routes: (app) => {
      // ---------------------------------------------------- what the screens need
      app.get('/meta', async (req) => {
        const c = person(req); need(c, 'marketing.read');
        const tid = req.ctx.tenantId;
        const [wa, em, leads] = await Promise.all([waTemplates(tid), opt<{ connected: boolean; mailbox: string | null }>(tid, 'email', '/mkt_status', {}), leadsOf(tid, c.userId, [])]);
        return read(req, async (rec) => ({
          me: { id: c.userId, canSend: can(c, 'marketing.send'), canManage: can(c, 'marketing.manage'), canAi: can(c, 'ai.use') },
          channels: { whatsapp: wa.connected, email: !!em?.connected, mailbox: em?.mailbox ?? null },
          sources: { customers: true, leads: !!leads },
          templates: wa.data.map((t) => ({ id: t.id, name: t.name, language: t.language, category: t.category, slots: t.slots, fields: t.fields })),
          settings: await settings(rec),
          calendar: upcoming(now().toISOString().slice(0, 10), 120)
        }));
      });
      app.get('/fields', async (req) => {
        const c = person(req); need(c, 'marketing.read');
        const { source } = z.object({ source: z.enum(['customers', 'leads']) }).parse(req.query);
        return { source, fields: (await audience(req.ctx.tenantId, c, source)).fields };
      });

      // ---------------------------------------------------- segments
      app.get('/segments', async (req) => {
        const c = person(req); need(c, 'marketing.read');
        return { data: (await read(req, (rec) => rec.find('segments', { deleted_at: null }, { orderBy: [['name', 'asc']] }))).map((s) => ({ id: s.id, name: s.name, source: s.source, rules: arr<Rule>(s.rules), createdBy: s.created_by, updatedAt: iso(s.updated_at) })) };
      });
      app.post('/segments/preview', async (req) => {
        const c = person(req); need(c, 'marketing.read');
        const b = z.object({ source: z.enum(['customers', 'leads']), rules: rulesSchema }).strict().parse(req.body);
        const r = await evaluate(req.ctx.tenantId, c, b.source, b.rules);
        const sup = await read(req, async (rec) => new Set((await rec.find('suppressions', {})).map((x) => x.address as string)));
        return { count: r.people.length, withWhatsapp: r.people.filter((p) => addressOf('whatsapp', p)).length, withEmail: r.people.filter((p) => addressOf('email', p) && !sup.has(addressOf('email', p)!)).length,
          sample: r.people.slice(0, 50).map((p) => ({ name: p.name, phone: p.phone, email: p.email, assignedUserId: p.assignedUserId, stage: p.stage })) };
      });
      const segBody = z.object({ name: z.string().trim().min(2).max(120), source: z.enum(['customers', 'leads']), rules: rulesSchema }).strict();
      app.post('/segments', async (req, reply) => {
        const c = person(req); need(c, 'marketing.send');
        const b = segBody.parse(req.body);
        const bad = checkRules(b.rules, (await audience(req.ctx.tenantId, c, b.source)).fields);
        if (bad) throw new HttpError(400, 'invalid_rule', bad);
        const row = { id: uuidv7(), name: b.name, source: b.source, rules: b.rules as unknown as Row[string], created_by: c.userId, created_at: now(), updated_at: now(), deleted_at: null };
        await (await req.store()).records(async ({ rec }) => { await rec.insert('segments', row); await audit(rec, 'segment.created', row.id, c.userId, { name: b.name }); });
        return reply.code(201).send({ id: row.id, name: row.name, source: row.source, rules: b.rules });
      });
      app.put('/segments/:id', async (req) => {
        const c = person(req); need(c, 'marketing.send');
        const { id } = z.object({ id: uuid }).parse(req.params); const b = segBody.parse(req.body);
        const bad = checkRules(b.rules, (await audience(req.ctx.tenantId, c, b.source)).fields);
        if (bad) throw new HttpError(400, 'invalid_rule', bad);
        return (await req.store()).records(async ({ rec }) => {
          const s = await rec.get('segments', id);
          if (!s || s.deleted_at) throw new HttpError(404, 'not_found', 'Segment not found');
          await rec.update('segments', { id }, { name: b.name, source: b.source, rules: b.rules as unknown as Row[string], updated_at: now() });
          return { id, name: b.name, source: b.source, rules: b.rules };
        });
      });
      app.delete('/segments/:id', async (req) => {
        const c = person(req); need(c, 'marketing.send');
        const { id } = z.object({ id: uuid }).parse(req.params);
        await (await req.store()).records(({ rec }) => rec.update('segments', { id }, { deleted_at: now() }));
        return { deleted: true };
      });

      // ---------------------------------------------------- campaigns
      app.get('/campaigns', async (req) => {
        const c = person(req); need(c, 'marketing.read');
        const rows = (await read(req, (rec) => rec.find('campaigns', {}, { orderBy: [['created_at', 'desc']], limit: 500 }))).filter((r) => seesCampaign(c, r));
        return { data: rows.map(campaignOut) };
      });
      app.get('/campaigns/:id', async (req) => { const c = person(req); need(c, 'marketing.read'); return campaignOut(await campaignFor(req, z.object({ id: uuid }).parse(req.params).id, c)); });
      const rulesOf = async (req: FastifyRequest, b: z.infer<typeof campaignBody>) => {
        if (b.segmentId) {
          const s = await read(req, (rec) => rec.get('segments', b.segmentId!));
          if (!s || s.deleted_at) throw new HttpError(400, 'segment_not_found', 'Segment not found');
          if (s.source !== b.source) throw new HttpError(400, 'segment_source', 'That segment is for other people (customers / leads)');
          return arr<Rule>(s.rules);
        }
        return b.rules ?? [];
      };
      app.post('/campaigns', async (req, reply) => {
        const c = person(req); need(c, 'marketing.send');
        const b = campaignBody.parse(req.body);
        const rules = await rulesOf(req, b);
        const { template, templateB } = await checkContent(req.ctx.tenantId, b);
        const id = uuidv7(); const t = now();
        const set = await read(req, (rec) => settings(rec));
        const row = { id, name: b.name, source: b.source, segment_id: b.segmentId ?? null, rules: rules as unknown as Row[string], channel: b.channel, status: 'draft', template: tplRef(template) as Row[string],
          values: b.values as Row[string], subject: b.subject ?? null, body: b.body ?? null, variant_b: (b.variantB ? { ...b.variantB, ...(templateB ? { template: tplRef(templateB) } : {}) } : null) as Row[string],
          offer_code: b.offerCode ?? null, scheduled_at: b.scheduledAt ? new Date(b.scheduledAt) : null, submitted_by: null, approved_by: null, approved_at: null, reject_reason: null, sent_at: null, finished_at: null,
          recipients: 0, attribution_days: b.attributionDays ?? set.attributionDays, created_by: c.userId!, created_at: t, updated_at: t };
        await (await req.store()).records(async ({ rec }) => { await rec.insert('campaigns', row); await audit(rec, 'campaign.created', id, c.userId, { name: b.name, channel: b.channel }); });
        return reply.code(201).send(campaignOut(row as unknown as Row));
      });
      app.put('/campaigns/:id', async (req) => {
        const c = person(req); need(c, 'marketing.send');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const cur = await campaignFor(req, id, c);
        if (cur.status !== 'draft') throw new HttpError(409, 'not_draft', 'Only a draft can be changed.');
        const b = campaignBody.parse(req.body);
        const rules = await rulesOf(req, b);
        const { template, templateB } = await checkContent(req.ctx.tenantId, b);
        const patch = { name: b.name, source: b.source, segment_id: b.segmentId ?? null, rules: rules as unknown as Row[string], channel: b.channel, template: tplRef(template) as Row[string], values: b.values as Row[string],
          subject: b.subject ?? null, body: b.body ?? null, variant_b: (b.variantB ? { ...b.variantB, ...(templateB ? { template: tplRef(templateB) } : {}) } : null) as Row[string], offer_code: b.offerCode ?? null,
          scheduled_at: b.scheduledAt ? new Date(b.scheduledAt) : null, attribution_days: b.attributionDays ?? Number(cur.attribution_days), updated_at: now() };
        await (await req.store()).records(({ rec }) => rec.update('campaigns', { id }, patch));
        return campaignOut({ ...cur, ...patch } as Row);
      });
      // each person's message as it will go out (first 20), and how many can be reached
      app.post('/campaigns/:id/preview', async (req) => {
        const c = person(req); need(c, 'marketing.read');
        const camp = await campaignFor(req, z.object({ id: uuid }).parse(req.params).id, c);
        const tid = req.ctx.tenantId;
        const r = await evaluate(tid, c, camp.source as Source, arr<Rule>(camp.rules));
        const business = await businessName(tid);
        const sup = await read(req, async (rec) => new Set((await rec.find('suppressions', {})).map((x) => x.address as string)));
        const t = camp.channel === 'whatsapp' ? (await waTemplates(tid)).data.find((x) => x.id === obj(camp.template).id) ?? null : null;
        const reach = r.people.filter((p) => { const a = addressOf(String(camp.channel), p); return a && !(camp.channel === 'email' && sup.has(a)); });
        const sample = reach.slice(0, 20).map((p) => {
          const v = { 'customer.name': p.name, 'business.name': business, 'offer.code': String(camp.offer_code ?? '') };
          if (camp.channel === 'email') return { name: p.name, to: addressOf('email', p), subject: fill(String(camp.subject ?? ''), v), text: fill(String(camp.body ?? ''), v) };
          return { name: p.name, to: addressOf('whatsapp', p), values: t ? valuesFor(t, obj(camp.values) as Record<string, string>, p, v, null) : {}, note: p.kind === 'customer' ? 'Blanks linked to CRM fields are filled by One when it is sent.' : null };
        });
        return { count: r.people.length, reachable: reach.length, noAddress: r.people.filter((p) => !addressOf(String(camp.channel), p)).length,
          unsubscribed: camp.channel === 'email' ? r.people.filter((p) => { const a = addressOf('email', p); return a && sup.has(a); }).length : 0, sample };
      });
      // submit: the recipients are frozen now (the submitter's scope); big ones wait for the owner / admin
      app.post('/campaigns/:id/submit', async (req) => {
        const c = person(req); need(c, 'marketing.send');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const camp = await campaignFor(req, id, c);
        if (camp.status !== 'draft') throw new HttpError(409, 'not_draft', 'This campaign was already submitted.');
        const tid = req.ctx.tenantId;
        const r = await evaluate(tid, c, camp.source as Source, arr<Rule>(camp.rules));
        if (r.people.length > MAX_AUDIENCE) throw new HttpError(422, 'too_many', `At most ${MAX_AUDIENCE} people per campaign.`);
        const set = await read(req, (rec) => settings(rec));
        const sup = await read(req, async (rec) => new Set((await rec.find('suppressions', {})).map((x) => x.address as string)));
        const t = now(); const ab = !!camp.variant_b;
        let i = 0; let reachable = 0;
        const rows = r.people.map((p) => {
          const a = addressOf(String(camp.channel), p);
          const skip = !a ? (camp.channel === 'whatsapp' ? 'No WhatsApp number' : 'No email') : camp.channel === 'email' && sup.has(a) ? 'Unsubscribed from emails' : null;
          if (!skip) reachable++;
          return { id: uuidv7(), campaign_id: id, kind: p.kind, ref_id: p.refId, name: p.name.slice(0, 200), address: a, assigned_user_id: p.assignedUserId, variant: ab && !skip ? (i++ % 2 === 0 ? 'A' : 'B') : 'A',
            status: skip ? 'skipped' : 'queued', reason: skip, provider_id: null, stage_at_send: p.stage, queued_at: t, sent_at: null, delivered_at: null, read_at: null, replied_at: null, reply: null,
            unsub_token: camp.channel === 'email' && !skip ? randomBytes(24).toString('base64url') : null, unsub_at: null };
        });
        if (!reachable) throw new HttpError(422, 'nobody_to_send', camp.channel === 'whatsapp' ? 'Nobody in this segment has a WhatsApp number.' : 'Nobody in this segment has an email (or all unsubscribed).');
        const approval = reachable > set.approvalAbove && !can(c, 'marketing.manage');
        const status = approval ? 'pending_approval' : 'scheduled';
        await (await req.store()).records(async ({ rec }) => {
          for (const row of rows) await rec.insert('recipients', row as unknown as Row);
          await rec.update('campaigns', { id }, { status, submitted_by: c.userId, recipients: reachable, updated_at: t, ...(approval ? {} : { approved_by: c.userId, approved_at: t }) });
          await audit(rec, approval ? 'campaign.approval_asked' : 'campaign.scheduled', id, c.userId, { recipients: reachable, skipped: rows.length - reachable });
        });
        if (approval) await core.notifications.notify(tid, { kind: 'campaign_approval', title: `Approve campaign: ${String(camp.name).slice(0, 60)}`, body: `${reachable} people · ${camp.channel}`, link: `/app/x/marketing/c/${id}`, perm: 'marketing.read', allPerm: 'marketing.manage' }).catch(() => {});
        return { status, recipients: reachable, skipped: rows.length - reachable, approvalNeeded: approval };
      });
      app.post('/campaigns/:id/approve', async (req) => {
        const c = person(req); need(c, 'marketing.manage');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const camp = await campaignFor(req, id, c);
        if (camp.status !== 'pending_approval') throw new HttpError(409, 'not_pending', 'This campaign is not waiting for approval.');
        await (await req.store()).records(async ({ rec }) => { await rec.update('campaigns', { id }, { status: 'scheduled', approved_by: c.userId, approved_at: now(), updated_at: now() }); await audit(rec, 'campaign.approved', id, c.userId); });
        if (camp.created_by) await core.notifications.notify(req.ctx.tenantId, { kind: 'campaign', title: `Approved: ${String(camp.name).slice(0, 60)}`, link: `/app/x/marketing/c/${id}`, perm: 'marketing.read', userId: String(camp.created_by), allPerm: 'marketing.manage' }).catch(() => {});
        return { status: 'scheduled' };
      });
      app.post('/campaigns/:id/reject', async (req) => {
        const c = person(req); need(c, 'marketing.manage');
        const { id } = z.object({ id: uuid }).parse(req.params); const { reason } = z.object({ reason: z.string().trim().min(3).max(300) }).strict().parse(req.body);
        const camp = await campaignFor(req, id, c);
        if (camp.status !== 'pending_approval') throw new HttpError(409, 'not_pending', 'This campaign is not waiting for approval.');
        await (await req.store()).records(async ({ rec }) => {
          await rec.update('campaigns', { id }, { status: 'rejected', reject_reason: reason, updated_at: now() });
          await rec.update('recipients', { campaign_id: id, status: 'queued' }, { status: 'skipped', reason: 'Campaign not approved' });
          await audit(rec, 'campaign.rejected', id, c.userId, { reason });
        });
        return { status: 'rejected' };
      });
      app.post('/campaigns/:id/cancel', async (req) => {
        const c = person(req); need(c, 'marketing.send');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const camp = await campaignFor(req, id, c);
        if (!['draft', 'pending_approval', 'scheduled', 'sending'].includes(camp.status as string)) throw new HttpError(409, 'cannot_cancel', 'This campaign is finished.');
        await (await req.store()).records(async ({ rec }) => {
          await rec.update('campaigns', { id }, { status: 'cancelled', updated_at: now() });
          await rec.update('recipients', { campaign_id: id, status: 'queued' }, { status: 'skipped', reason: 'Campaign cancelled' });
          await audit(rec, 'campaign.cancelled', id, c.userId);
        });
        return { status: 'cancelled' };
      });
      app.get('/campaigns/:id/report', async (req) => {
        const c = person(req); need(c, 'marketing.read');
        const camp = await campaignFor(req, z.object({ id: uuid }).parse(req.params).id, c);
        return { campaign: campaignOut(camp), ...(await report(req.ctx.tenantId, camp, c)) };
      });
      app.get('/campaigns/:id/recipients', async (req) => {
        const c = person(req); need(c, 'marketing.read');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const q = z.object({ status: z.string().max(20).optional(), limit: z.coerce.number().int().min(1).max(500).default(100), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
        const camp = await campaignFor(req, id, c);
        const module = camp.source === 'leads' ? 'leads' : 'customers';
        const rows = (await read(req, (rec) => rec.find('recipients', { campaign_id: id, ...(q.status === 'replied' ? {} : q.status ? { status: q.status } : {}) }, { orderBy: [['queued_at', 'asc'], ['id', 'asc']] })))
          .filter((r) => (q.status === 'replied' ? !!r.replied_at : true) && (can(c, 'marketing.manage') || seesUser(c, r.assigned_user_id as string | null, module)));
        return { total: rows.length, data: rows.slice(q.offset, q.offset + q.limit).map((r) => ({ id: r.id, kind: r.kind, refId: r.ref_id, name: r.name, address: r.address, variant: r.variant, status: r.status, reason: r.reason ?? null,
          sentAt: iso(r.sent_at), deliveredAt: iso(r.delivered_at), readAt: iso(r.read_at), repliedAt: iso(r.replied_at), reply: r.reply ?? null })) };
      });

      // ---------------------------------------------------- AI (the person's own AI key and scope, through the AI app)
      app.post('/ai', async (req) => {
        const c = person(req); need(c, 'marketing.send');
        if (!can(c, 'ai.use')) throw new HttpError(403, 'forbidden', 'Needs permission ai.use');
        const b = z.object({ task: z.enum(['whatsapp', 'email', 'segment', 'ideas', 'caption', 'replies']), language: z.enum(['en', 'hi', 'hinglish']).default('hinglish'), goal: z.string().max(800).nullable().default(null),
          audience: z.string().max(300).nullable().default(null), offerCode: z.string().max(40).nullable().default(null), category: z.enum(['UTILITY', 'MARKETING']).nullable().default(null),
          variants: z.union([z.literal(1), z.literal(2)]).default(1), source: z.enum(['customers', 'leads']).default('customers'), campaignId: uuid.optional() }).strict().parse(req.body);
        const tid = req.ctx.tenantId;
        const body: Record<string, unknown> = { ...b, business: await businessName(tid) };
        delete body.campaignId;
        if (b.task === 'segment') body.fields = (await audience(tid, c, b.source)).fields.map((f) => ({ key: f.key, label: f.label, type: f.type === 'days' ? 'number (days)' : f.type, options: f.options ? f.options.slice(0, 60).map((x) => x.label) : null }));
        if (b.task === 'ideas') body.events = upcoming(now().toISOString().slice(0, 10), 120).map((e) => ({ name: e.name, date: e.date, kind: e.kind }));
        if (b.task === 'replies') {
          if (!b.campaignId) throw new HttpError(400, 'invalid_input', 'campaignId is required');
          const camp = await campaignFor(req, b.campaignId, c);
          const module = camp.source === 'leads' ? 'leads' : 'customers';
          body.replies = (await read(req, (rec) => rec.find('recipients', { campaign_id: camp.id as string }))).filter((r) => r.reply && (can(c, 'marketing.manage') || seesUser(c, r.assigned_user_id as string | null, module))).map((r) => String(r.reply)).slice(0, 200);
        }
        const r = await core.call<Record<string, unknown>>('ai', '/marketing_assist', { tenantId: tid, method: 'POST', userId: c.userId ?? undefined, body }).catch((e: unknown) => {
          const m = e instanceof Error ? e.message : '';
          if (/app_not_subscribed|No such app|has no operation/.test(m)) throw new HttpError(409, 'ai_not_set_up', 'Add the AI assistant app and connect your AI first (App Store → AI assistant).');
          throw e;
        });
        return r;
      });

      // ---------------------------------------------------- WhatsApp templates (approved list; a new one from an AI draft)
      app.get('/templates', async (req) => { const c = person(req); need(c, 'marketing.read'); return waTemplates(req.ctx.tenantId); });
      app.post('/templates', async (req, reply) => {
        const c = person(req); need(c, 'marketing.send');
        const b = z.object({ name: z.string().regex(/^[a-z0-9_]{1,40}$/), category: z.enum(['MARKETING', 'UTILITY']), language: z.string().regex(/^[a-z]{2}(_[A-Z]{2})?$/).default('en'),
          body: z.string().trim().min(5).max(1024), footer: z.string().trim().max(60).nullable().default(null),
          variables: z.array(z.object({ n: z.number().int().min(1).max(20), meaning: z.string().max(30), example: z.string().trim().min(1).max(200) })).max(20).default([]) }).strict().parse(req.body);
        const nums = [...new Set([...b.body.matchAll(/\{\{(\d{1,2})\}\}/g)].map((m) => Number(m[1])))].sort((x, y) => x - y);
        const examples = nums.map((n) => b.variables.find((v) => v.n === n)?.example ?? '');
        if (examples.some((e) => !e)) throw new HttpError(400, 'examples_required', 'Give an example for every {{n}} (Meta asks for one).');
        const fields: Record<string, string> = {};
        for (const v of b.variables) if (v.meaning === 'customer.name' || v.meaning === 'business.name') fields[`body.${v.n}`] = v.meaning;
        const r = await core.call<Record<string, unknown>>('whatsapp', '/mkt_template_create', { tenantId: req.ctx.tenantId, method: 'POST', userId: c.userId ?? undefined,
          body: { draft: { name: b.name, language: b.language, category: b.category, header: null, body: { text: b.body, examples }, footer: b.footer, buttons: [] }, fields } })
          .catch((e: unknown) => { const st = (e as { status?: number }).status; const m = e instanceof Error ? e.message.replace(/^.*?: /, '') : 'WhatsApp did not take it'; throw new HttpError(st && st < 500 ? st : 502, (e as { code?: string }).code ?? 'template_refused', m); });
        return reply.code(201).send(r);
      });

      // ---------------------------------------------------- settings, calendar, unsubscribes
      app.get('/settings', async (req) => { const c = person(req); need(c, 'marketing.read'); return read(req, (rec) => settings(rec)); });
      app.put('/settings', async (req) => {
        const c = person(req); need(c, 'marketing.manage');
        const b = settingsBody.parse(req.body);
        return (await req.store()).records(async ({ rec }) => {
          const next = { ...(await settings(rec)), ...b };
          if (await rec.get('settings', 'main')) await rec.update('settings', { key: 'main' }, { value: next as unknown as Row[string] }); else await rec.insert('settings', { key: 'main', value: next as unknown as Row[string] });
          await audit(rec, 'settings.changed', null, c.userId, b);
          return next;
        });
      });
      app.get('/calendar', async (req) => { const c = person(req); need(c, 'marketing.read'); return { data: upcoming(now().toISOString().slice(0, 10), 400), all: EVENTS.length }; });
      app.get('/suppressions', async (req) => { const c = person(req); need(c, 'marketing.manage'); return { data: (await read(req, (rec) => rec.find('suppressions', {}, { orderBy: [['at', 'desc']], limit: 500 }))).map((s) => ({ address: s.address, reason: s.reason, at: iso(s.at) })) }; });
    }
  });
}

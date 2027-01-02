import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, StoreManager, createAppServer, switchOn, uuidv7, visibleUsers, type CoreClient, type CoreTeam, type KeyInput, type Records, type Row, type StoreManagerOptions, type StoreResolver, type TenantContext } from '@crm/app-sdk';
import { manifest } from './manifest.js';
import { schema } from './schema.js';
import {
  BUILTIN_FORM_FIELDS, activityBody, addActivity, createLead, createManual, deleteField, deleteLead, fieldBody, formBody, formOut, getLead, leadInput, leadPatch, listFields, listLeads,
  need, overLimit, ruleBody, saveField, saveForm, saveSettings, saveStages, seesLead, settings, settingsBody, shape, stages, stagesBody, updateLead, type Ctx, type TeamInfo
} from './service.js';
import { CATALOG, GROUPS, csvCell, facebookLead, hashToken, indiamartPull, mapFields, newToken, normEmail, normPhone, parseBody, parseCsv, sameHash, verifySignature, type IncomingLead } from './sources.js';
import { FORM_SCRIPT_HASH, formPage, thanksPage } from './form-page.js';
import { visibleFields } from './conditions.js';
import { OUTCOME_TEXT, callLogBody, dialBody, exotelConnect, exotelStatus, leadValues, outcomeOf, telQr, type DialConfig } from './comms.js';
import { HOOK_KINDS, SAMPLES, callHook, googleAds, indiamartPush, isHookKind, justdial, leadFromMail, mailMatches, typeform, type MailRule, type PresetResult } from './presets.js';

export function buildStores(resolver: StoreResolver, maxStores?: number, more: Partial<StoreManagerOptions> = {}): StoreManager {
  return new StoreManager({ manifest, schema, resolver, migrationsDir: '/nonexistent', maxStores, ...more });
}

const uuid = z.string().uuid();
const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : typeof v === 'string' && v ? (JSON.parse(v) as T[]) : []);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : typeof v === 'string' && v ? JSON.parse(v) as Record<string, unknown> : {});
const TEAM_TTL_MS = 60_000;
const INDIAMART_EVERY_MS = 6 * 60_000;          // IndiaMART allows one read every 5 minutes
const HOOK_PER_MINUTE = 60, FORM_PER_MINUTE = 20;
const ADDABLE = new Set(CATALOG.filter((c) => c.addable).map((c) => c.kind));

export interface LeadsAppOptions { corePublicKey: KeyInput; stores: StoreManager; core: CoreClient; fetchImpl?: typeof fetch; now?: () => Date; logger?: boolean; publicUrl?: string }

/**
 * Leads (N4). People reach the routes through core's gateway (their permissions and "Kya dikhe" → Leads signed in);
 * core's public endpoints hand over webhook bodies, public form posts and Meta lead ads as operations; the worker's
 * "tick" every minute reads IndiaMART, sends follow-up reminders and escalates missed follow-ups up the reporting line.
 */
export function buildLeadsApp(o: LeadsAppOptions) {
  const { core, stores } = o;
  const fetchImpl = o.fetchImpl ?? fetch;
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

  /** The bell for the lead's owner (or the business's lead managers when nobody has it). */
  const tellNew = async (tid: string, lead: Record<string, unknown>, assignedTo: string | null, why: string) => {
    await core.notifications.notify(tid, { kind: 'lead', title: `New lead: ${String(lead.name).slice(0, 60)}`, body: why.slice(0, 140), link: `/app/x/leads/l/${lead.id}`, perm: 'leads.read',
      ...(assignedTo ? { userId: assignedTo, allPerm: 'leads.manage' } : { allPerm: 'leads.manage' }), groupKey: assignedTo ? `lead-new:${assignedTo}` : 'lead-new:unassigned' }).catch(() => {});
  };

  /** One lead in from a source (webhook, form, CSV, WhatsApp, email, IndiaMART, Facebook): saved, routed, the owner told. */
  const ingest = async (tid: string, store: Awaited<ReturnType<FastifyRequest['store']>>, source: { kind: string; id?: string | null; config?: unknown }, data: IncomingLead, why: string) => {
    const team = info(await teamOf(tid));
    const cfg = obj(source.config), defaults = obj(cfg.defaults);
    const r = await store.records((t) => createLead(t, { source: source.kind, sourceId: source.id ?? null, data,
      defaults: { userId: (defaults.userId as string) ?? null, teamId: (defaults.teamId as string) ?? null, productId: (defaults.productId as string) ?? null, stage: (defaults.stage as string) ?? null } }, APP, team, { app: source.kind }));
    if (source.id) await store.records(({ rec }) => rec.update('sources', { id: source.id! }, { last_lead_at: now(), last_error: null, ...(r.duplicate ? {} : { leads_count: { inc: 1 } }) }));
    if (!r.duplicate) await tellNew(tid, r.lead, r.assignedTo, why);
    return r;
  };
  const customKeys = async (rec: Records) => (await listFields(rec)).map((f) => f.key as string);

  // ------------------------------------------------------------ IndiaMART: one read per source, at most every ~6 minutes
  const pullIndiamart = async (tid: string, store: Awaited<ReturnType<FastifyRequest['store']>>, s: Row, force = false) => {
    if (!s.secret_sealed) return { ok: false, message: 'Add the IndiaMART Pull API key first' };
    if (!force && s.last_run_at && now().getTime() - new Date(s.last_run_at as string).getTime() < INDIAMART_EVERY_MS) return { ok: true, skipped: true };
    const key = await core.vault.open(tid, `ld-src:${s.id}`, s.secret_sealed as string);
    const to = now();
    const from = s.cursor ? new Date(String(s.cursor)) : new Date(to.getTime() - 7 * 86400_000);
    await store.records(({ rec }) => rec.update('sources', { id: s.id as string }, { last_run_at: to }));
    const r = await indiamartPull(fetchImpl, key, from, to);
    if (!r.ok) { await store.records(({ rec }) => rec.update('sources', { id: s.id as string }, { last_error: r.message })); return { ok: false, message: r.message }; }
    let added = 0;
    for (const l of r.leads) { const x = await ingest(tid, store, { kind: 'indiamart', id: s.id as string, config: s.config }, l, `IndiaMART${l.productName ? ` · ${l.productName}` : ''}`); if (!x.duplicate) added++; }
    await store.records(({ rec }) => rec.update('sources', { id: s.id as string }, { cursor: to.toISOString(), last_error: null }));
    return { ok: true, read: r.leads.length, added };
  };

  // ------------------------------------------------------------ the worker's tick: reminders, escalation, IndiaMART
  const tick = async (tid: string, store: Awaited<ReturnType<FastifyRequest['store']>>) => {
    const out = { reminded: 0, escalated: 0, indiamart: 0 };
    const set = await store.records(({ rec }) => settings(rec));
    const last = await store.records(async ({ rec }) => { const r = await rec.get('settings', 'tick'); return r ? new Date(String(obj(r.value).at)) : new Date(now().getTime() - 60_000); });
    const t = now();
    const open = new Set((await store.records(({ rec }) => stages(rec))).filter((s) => s.kind === 'open').map((s) => s.key as string));
    const due = await store.records(({ rec }) => rec.find('leads', { deleted_at: null, next_followup_at: { lte: t } }));
    const team = await teamOf(tid);
    for (const l of due) {
      if (!open.has(l.stage as string)) continue;
      const at = new Date(l.next_followup_at as string);
      if (at > last && l.assigned_user_id) {      // just became due: remind the owner
        await core.notifications.notify(tid, { kind: 'lead_followup', title: `Follow up: ${String(l.name).slice(0, 60)}`, body: `${l.number} · due now`, link: `/app/x/leads/l/${l.id}`, perm: 'leads.read', userId: l.assigned_user_id as string, allPerm: 'leads.manage' }).catch(() => {});
        out.reminded++;
      }
      if (!l.followup_escalated_at && t.getTime() - at.getTime() >= set.escalateAfterHours * 3600_000) {
        const boss = team.members.find((m) => m.userId === l.assigned_user_id)?.reportsTo ?? null;
        await core.notifications.notify(tid, { kind: 'lead_escalation', title: `Missed follow-up: ${String(l.name).slice(0, 60)}`, body: `${l.number} · ${set.escalateAfterHours}h late${boss ? '' : ' · nobody above the owner'}`, link: `/app/x/leads/l/${l.id}`, perm: 'leads.read',
          ...(boss ? { userId: boss, allPerm: 'leads.manage' } : { allPerm: 'leads.manage' }) }).catch(() => {});
        await store.records(async ({ rec }) => {
          await rec.update('leads', { id: l.id as string }, { followup_escalated_at: t });
          await rec.insert('activities', { id: uuidv7(), lead_id: l.id as string, kind: 'escalated', body: null, detail: { to: boss, hours: set.escalateAfterHours } as Row[string], by_user: null, at: t });
        });
        out.escalated++;
      }
    }
    for (const s of await store.records(({ rec }) => rec.find('sources', { kind: 'indiamart', enabled: true }))) { const r = await pullIndiamart(tid, store, s).catch(() => null); if (r && 'added' in r) out.indiamart += r.added ?? 0; }
    await store.records(async ({ rec }) => { if (await rec.get('settings', 'tick')) await rec.update('settings', { key: 'tick' }, { value: { at: t.toISOString() } }); else await rec.insert('settings', { key: 'tick', value: { at: t.toISOString() } }); });
    return out;
  };

  // ------------------------------------------------------------ AI help (the AI app, the person's own key and scope)
  const ai = async (req: FastifyRequest, body: Record<string, unknown>) => {
    if (!req.ctx.perms.includes('*') && !req.ctx.perms.includes('ai.use')) throw new HttpError(403, 'forbidden', 'Needs permission ai.use');
    return core.call<Record<string, unknown>>('ai', '/lead_assist', { tenantId: req.ctx.tenantId, method: 'POST', userId: req.ctx.userId ?? undefined, body })
      .catch((e: unknown) => { const m = e instanceof Error ? e.message : ''; if (/app_not_subscribed|not_found|404/.test(m)) throw new HttpError(409, 'ai_not_set_up', 'Add the AI assistant app and connect your AI first (App Store → AI assistant).'); throw e; });
  };

  const sourceOut = (s: Row) => ({ id: s.id, kind: s.kind, name: s.name, enabled: !!s.enabled, config: obj(s.config), hasSecret: !!s.secret_sealed, lastRunAt: s.last_run_at ?? null, lastLeadAt: s.last_lead_at ?? null, lastError: s.last_error ?? null, leads: Number(s.leads_count ?? 0), createdAt: s.created_at,
    lastTestAt: s.last_test_at ?? null, ...(isHookKind(s.kind) ? { url: null } : {}) });
  const hookUrl = (tid: string, id: string) => `${publicUrl}/api/public/leads/${tid}/hook/${id}`;
  /** A provider's request in its own shape → leads (the "Webhook link" reads any flat JSON / form; the others their provider's layout). */
  const parsePreset = (kind: string, body: string, contentType: string | null, query: Record<string, string>, cfg: Record<string, unknown>, keys: string[]): PresetResult => {
    const mapping = obj(cfg.mapping) as Record<string, string>;
    if (kind === 'google_ads') { const r = googleAds(body); r.leads = r.leads.map((l) => ({ ...l, ...remap(l, mapping, keys) })); return r; }
    if (kind === 'indiamart_push') return indiamartPush(body);
    if (kind === 'call') return callHook(body, contentType, query, String(cfg.provider ?? 'other'), (cfg.callerField as string) ?? null);
    if (kind === 'justdial') return justdial(body, contentType, query, mapping, keys);
    if (kind === 'typeform') return typeform(body, mapping, keys);
    const items = body.trim() ? parseBody(body, contentType ?? undefined) : [query];
    return { leads: items.map((it) => mapFields(it, mapping, keys)) };
  };
  /** A source's mapping applied to the "extra" fields a provider sent (e.g. a Google Ads custom question → one of the business's own fields). */
  const remap = (l: IncomingLead, mapping: Record<string, string>, keys: string[]): Partial<IncomingLead> => {
    const extra = obj(l.custom?._extra);
    if (!Object.keys(mapping).length || !Object.keys(extra).length) return {};
    const m = mapFields(extra, mapping, keys);
    return { custom: { ...(l.custom ?? {}), ...(m.custom ?? {}) }, ...(m.productName && !l.productName ? { productName: m.productName } : {}), ...(m.city && !l.city ? { city: m.city } : {}), ...(m.message && !l.message ? { message: m.message } : {}) };
  };

  // ------------------------------------------------------------ lead page actions: helpers
  const businessName = async (tid: string) => { const w = await core.workspace.get(tid).catch(() => null) as { displayName?: string | null; legalName?: string; name?: string } | null; return w?.displayName ?? w?.name ?? w?.legalName ?? ''; };
  /** the enabled call source with click-to-call set up (one per business is enough) */
  const dialSource = async (rec: Records) => (await rec.find('sources', { kind: 'call', enabled: true })).find((x) => x.dial_sealed && obj(obj(x.config).dial).provider) ?? null;
  /** another app, for the person (their rights go along); an app the business has not added = "not connected", not an error */
  const appCall = async <T>(req: FastifyRequest, slug: string, op: string, body: unknown, strict = false): Promise<T> =>
    core.call<T>(slug, op, { tenantId: req.ctx.tenantId, method: 'POST', userId: req.ctx.userId ?? undefined, body }).catch((e: unknown) => {
      const m = e instanceof Error ? e.message : '';
      const code = (e as { code?: string }).code;
      const st = (e as { status?: number }).status;
      const missing = code === 'app_not_subscribed' || (st === 404 && /No such app|has no operation/.test(m));
      if (!strict) return (missing ? { connected: false, app: false } : { connected: false, error: m.slice(0, 200) }) as T;
      if (missing) throw new HttpError(409, `${slug}_not_added`, slug === 'whatsapp' ? 'Add the WhatsApp Business app and connect your number first.' : 'Add the Email app and connect your mailbox first.');
      throw new HttpError(st && st >= 400 && st < 500 ? st : 502, code ?? `${slug}_refused`, m.slice(0, 300) || 'Could not send');
    });
  const logActivity = async (req: FastifyRequest, leadId: string, kind: string, body: string, detail: Record<string, unknown>, c: Ctx) =>
    (await req.store()).records(async ({ rec }) => {
      const at = now();
      await rec.insert('activities', { id: uuidv7(), lead_id: leadId, kind, body: body.slice(0, 4000) || null, detail: { ...detail, direction: 'out' } as Row[string], by_user: c.userId ?? null, at });
      await rec.update('leads', { id: leadId }, { last_activity_at: at, updated_at: at });
    });

  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores, logger: o.logger, uiDir: new URL('../ui', import.meta.url).pathname,
    events: {},
    recordEvents: {
      // WhatsApp: an unknown number wrote to the business (when this source is on)
      'whatsapp.unknown_contact': async (t, e) => {
        const p = obj(e.payload);
        const on = (await t.rec.find('sources', { kind: 'whatsapp', enabled: true }, { limit: 1 }))[0];
        if (!on) return;
        const phone = normPhone(p.phone);
        if (!phone) return;
        const team = info(await teamOf(t.tenantId));
        const cfg = obj(on.config), defaults = obj(cfg.defaults);
        const r = await createLead(t, { source: 'whatsapp', sourceId: on.id as string, data: { name: typeof p.name === 'string' && p.name ? p.name : phone, phone, message: 'Wrote on WhatsApp' },
          defaults: { userId: (defaults.userId as string) ?? null, teamId: (defaults.teamId as string) ?? null, productId: (defaults.productId as string) ?? null } }, APP, team, { app: 'whatsapp' });
        await t.rec.update('sources', { id: on.id as string }, { last_lead_at: new Date(), ...(r.duplicate ? {} : { leads_count: { inc: 1 } }) });
        if (!r.duplicate) await tellNew(t.tenantId, r.lead, r.assignedTo, 'WhatsApp: a new number wrote to you');
      }
    },
    routes: (app) => {
      // ---------------------------------------------------- what the screens need
      app.get('/meta', async (req) => {
        const c = person(req); need(c, 'leads.read');
        const t = await teamOf(req.ctx.tenantId);
        const v = visibleUsers(c, 'leads');
        return read(req, async (rec) => ({
          stages: await stages(rec), fields: await listFields(rec), settings: await settings(rec),
          // the people this person may give leads to (within their scope), with names
          people: t.members.filter((m) => m.active && (!v || v.has(m.userId))).map((m) => ({ id: m.userId, name: m.name, role: m.role, teamIds: m.teamIds })),
          teams: t.teams, me: { id: c.userId, canAssign: c.perms.includes('*') || c.perms.includes('leads.assign'), canManage: c.perms.includes('*') || c.perms.includes('leads.manage'), canExport: (c.perms.includes('*') || c.perms.includes('leads.export')) && switchOn(c, 'export'), seesUnassigned: !v || switchOn(c, 'leads_unassigned') },
          builtinFormFields: BUILTIN_FORM_FIELDS
        }));
      });

      // ---------------------------------------------------- leads
      app.get('/leads', async (req) => {
        const q = z.object({ q: z.string().max(100).optional(), stage: z.string().max(40).optional(), source: z.string().max(30).optional(), assignedTo: uuid.optional(), teamId: uuid.optional(),
          due: z.enum(['1', 'true']).optional(), unassigned: z.enum(['1', 'true']).optional(), limit: z.coerce.number().int().min(1).max(500).default(100), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
        return read(req, (rec) => listLeads(rec, { ...q, due: !!q.due, unassigned: !!q.unassigned }, person(req)));
      });
      app.post('/leads', async (req, reply) => {
        const c = person(req); const b = leadInput.parse(req.body);
        const team = info(await teamOf(req.ctx.tenantId));
        const r = await (await req.store()).records((t) => createManual(t, b, c, team));
        if (!r.duplicate && r.assignedTo && r.assignedTo !== c.userId) await tellNew(req.ctx.tenantId, r.lead, r.assignedTo, 'Given to you');
        return reply.code(r.duplicate ? 200 : 201).send(r);
      });
      app.get('/leads/:id', async (req) => read(req, (rec) => getLead(rec, z.object({ id: uuid }).parse(req.params).id, person(req))));
      app.patch('/leads/:id', async (req) => {
        const c = person(req); const { id } = z.object({ id: uuid }).parse(req.params); const p = leadPatch.parse(req.body);
        const team = info(await teamOf(req.ctx.tenantId));
        const before = await read(req, (rec) => rec.get('leads', id));
        const lead = await (await req.store()).records((t) => updateLead(t, id, p, c, team));
        if (p.assignedUserId && before?.assigned_user_id !== p.assignedUserId && p.assignedUserId !== c.userId) await tellNew(req.ctx.tenantId, lead, p.assignedUserId, 'Given to you');
        return lead;
      });
      app.delete('/leads/:id', async (req) => { const c = person(req); await (await req.store()).records((t) => deleteLead(t, z.object({ id: uuid }).parse(req.params).id, c)); return { deleted: true }; });
      app.post('/leads/:id/activities', async (req) => {
        const c = person(req); const { id } = z.object({ id: uuid }).parse(req.params);
        return (await req.store()).records((t) => addActivity(t, id, activityBody.parse(req.body), c));
      });
      // Won → a customer in the Customers app (the lead's details); the lead stays linked
      app.post('/leads/:id/won', async (req) => {
        const c = person(req); need(c, 'leads.write');
        if (!c.perms.includes('*') && !c.perms.includes('customer.write')) throw new HttpError(403, 'forbidden', 'Needs permission customer.write to make a customer');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const l = await read(req, (rec) => getLead(rec, id, c));
        if (l.customer_id) throw new HttpError(409, 'already_customer', 'This lead is already a customer');
        const customer = await core.customers.create(req.ctx.tenantId, { businessName: String(l.company || l.name).slice(0, 200), whatsappNumber: (l.phone as string) ?? null, email: (l.email as string) ?? null, assignedUserId: (l.assigned_user_id as string) ?? c.userId ?? null }, c.userId ?? undefined)
          .catch((e: unknown) => { const m = e instanceof Error ? e.message : 'Could not make the customer'; throw new HttpError(409, 'customer_failed', m.replace(/^.*?: /, '')); });
        const won = (await read(req, (rec) => stages(rec))).find((s) => s.kind === 'won')!;
        const team = info(await teamOf(req.ctx.tenantId));
        const lead = await (await req.store()).records(async (t) => {
          await t.rec.update('leads', { id }, { customer_id: customer.id });
          await t.rec.insert('activities', { id: uuidv7(), lead_id: id, kind: 'customer', body: null, detail: { customerId: customer.id, code: customer.code } as Row[string], by_user: c.userId ?? null, at: new Date() });
          return l.stage === won.key ? shape((await t.rec.get('leads', id))!) : updateLead(t, id, { stage: won.key as string }, c, team);
        });
        return { lead, customer: { id: customer.id, code: customer.code, name: customer.business_name }, orderLink: `/app/x/inventory/orders/new?customer=${customer.id}` };
      });
      app.post('/leads/:id/ai', async (req) => {
        const c = person(req); const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ task: z.enum(['summary', 'reply', 'score', 'call_note']), language: z.enum(['en', 'hi', 'hinglish']).default('en'), channel: z.enum(['whatsapp', 'email']).default('whatsapp'), instruction: z.string().max(500).nullable().default(null) }).parse(req.body);
        const l = await read(req, (rec) => getLead(rec, id, c));                   // the person's scope: only a lead they see
        const w = await core.workspace.get(req.ctx.tenantId).catch(() => null) as { displayName?: string | null; legalName?: string } | null;
        const lead = { name: l.name, company: l.company, city: l.city, source: l.source, product: l.product_name, stage: l.stage, value: l.value, message: l.message, custom: l.custom,
          activities: (l.activities as { kind: string; body: string | null; at: unknown }[]).slice(0, 15).map((a) => ({ kind: a.kind, text: a.body ?? '', at: String(a.at) })) };
        const r = await ai(req, { task: b.task, lead, language: b.language, channel: b.channel, instruction: b.instruction, business: w?.displayName ?? w?.legalName ?? null });
        if (b.task === 'score' && (r.score === 'hot' || r.score === 'warm' || r.score === 'cold')) {
          await (await req.store()).records((t) => updateLead(t, id, { score: r.score as 'hot', scoreReason: String(r.reason ?? '').slice(0, 300) }, c, { members: [], teams: [] }));
        }
        return r;
      });
      // ---------------------------------------------------- lead page actions: call, WhatsApp, email (2026-12-17)
      // Everything goes through getLead first: only a person who sees the lead (N1b "Kya dikhe" → Leads) can act on it.
      app.get('/leads/:id/comms', async (req) => {
        const c = person(req); const { id } = z.object({ id: uuid }).parse(req.params);
        const l = await read(req, (rec) => getLead(rec, id, c));
        const biz = await businessName(req.ctx.tenantId);
        const vals = leadValues(l, biz);
        const dial = await read(req, (rec) => dialSource(rec));
        const myPhone = c.userId ? await read(req, async (rec) => (obj((await rec.get('settings', `phone:${c.userId}`))?.value).phone as string | undefined) ?? null) : null;
        const whatsapp = l.phone ? await appCall<Record<string, unknown>>(req, 'whatsapp', '/lead_thread', { phone: l.phone, leadId: id, leadName: String(l.name).slice(0, 200) }) : { connected: false, reason: 'no_phone' };
        const email = l.email ? await appCall<Record<string, unknown>>(req, 'email', '/lead_threads', { email: l.email, leadId: id, leadName: String(l.name).slice(0, 200) }) : { connected: false, reason: 'no_email' };
        return {
          call: { phone: l.phone ?? null, clickToCall: dial ? { provider: (obj(obj(dial.config).dial).provider as string) ?? null, sourceId: dial.id } : null, myPhone },
          whatsapp, email, values: vals,
          can: { send: c.perms.includes('*') || c.perms.includes('comms.send'), email: c.perms.includes('*') || c.perms.includes('email.send'), write: c.perms.includes('*') || c.perms.includes('leads.write'), ai: c.perms.includes('*') || c.perms.includes('ai.use') }
        };
      });
      // the lead's number as a QR code (desktop: scan with your phone to dial)
      app.get('/leads/:id/call-qr', async (req) => {
        const c = person(req); const { id } = z.object({ id: uuid }).parse(req.params);
        const l = await read(req, (rec) => getLead(rec, id, c));
        if (!l.phone) throw new HttpError(422, 'no_phone', 'This lead has no phone number');
        return { svg: telQr(String(l.phone)) };
      });
      // the person's own phone, rung first by click-to-call
      app.put('/me/phone', async (req) => {
        const c = person(req); need(c, 'leads.read');
        const { phone } = z.object({ phone: z.string().max(20) }).strict().parse(req.body);
        const p = normPhone(phone); if (!p) throw new HttpError(400, 'bad_phone', 'Phone number looks wrong');
        await read(req, async (rec) => { const k = `phone:${c.userId}`; if (await rec.get('settings', k)) await rec.update('settings', { key: k }, { value: { phone: p } }); else await rec.insert('settings', { key: k, value: { phone: p } }); });
        return { phone: p };
      });
      // click-to-call: the business's call provider rings the person first, then the lead (the lead sees the business number)
      app.post('/leads/:id/call', async (req, reply) => {
        const c = person(req); need(c, 'leads.write');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const store = await req.store();
        const l = await store.records(({ rec }) => getLead(rec, id, c));
        if (!l.phone) throw new HttpError(422, 'no_phone', 'This lead has no phone number');
        const src = await store.records(({ rec }) => dialSource(rec));
        if (!src) throw new HttpError(409, 'no_dialer', 'Click-to-call is not set up. Lead sources → your call provider → "Click-to-call" (Exotel), or use your phone.');
        const me = await store.records(async ({ rec }) => (obj((await rec.get('settings', `phone:${c.userId}`))?.value).phone as string | undefined) ?? null);
        if (!me) throw new HttpError(422, 'no_my_phone', 'Add your own phone number first (it rings first)');
        const cfg = obj(obj(src.config).dial) as unknown as DialConfig;
        const creds = JSON.parse(await core.vault.open(req.ctx.tenantId, `ld-dial:${src.id}`, src.dial_sealed as string)) as { apiKey: string; apiToken: string };
        const sid = uuidv7(); const key = newToken();
        const statusUrl = `${publicUrl}/api/public/leads/${req.ctx.tenantId}/call/${sid}?k=${key}`;
        const at = now();
        const actId = uuidv7();
        await store.records(async ({ rec }) => {
          await rec.insert('call_sessions', { id: sid, lead_id: id, user_id: c.userId ?? null, source_id: src.id as string, provider: cfg.provider, provider_ref: null, key_hash: hashToken(key), status: 'dialing', duration_sec: null, recording_url: null, activity_id: actId, created_at: at, ended_at: null });
          await rec.insert('activities', { id: actId, lead_id: id, kind: 'call', body: null, detail: { status: 'dialing', provider: cfg.provider, sessionId: sid, direction: 'out' } as Row[string], by_user: c.userId ?? null, at });
          await rec.update('leads', { id }, { last_activity_at: at, updated_at: at });
        });
        const r = await exotelConnect(fetchImpl, cfg, creds, { from: me, to: String(l.phone), statusUrl, customField: `lead:${l.number}` });
        if (!r.ok) {
          await store.records(async ({ rec }) => { await rec.update('call_sessions', { id: sid }, { status: 'failed', ended_at: now() }); await rec.update('activities', { id: actId }, { detail: { status: 'failed', outcome: 'failed', provider: cfg.provider, sessionId: sid, direction: 'out', error: r.message } as Row[string] }); });
          throw new HttpError(502, 'call_failed', r.message ?? 'The call could not be started');
        }
        await store.records(({ rec }) => rec.update('call_sessions', { id: sid }, { provider_ref: r.ref ?? null }));
        return reply.code(202).send({ calling: true, sessionId: sid, message: 'Your phone rings first; pick up and the lead is connected.' });
      });
      // a call made outside One (or its result): outcome, note, next follow-up
      app.post('/leads/:id/call-log', async (req) => {
        const c = person(req); need(c, 'leads.write');
        const { id } = z.object({ id: uuid }).parse(req.params); const b = callLogBody.parse(req.body);
        return (await req.store()).records(async (t) => {
          const cur = await t.rec.get('leads', id);
          if (!cur || cur.deleted_at || !seesLead(c, cur)) throw new HttpError(404, 'not_found', 'Lead not found');
          const at = now();
          await t.rec.insert('activities', { id: uuidv7(), lead_id: id, kind: 'call', body: b.note || null, detail: { outcome: b.outcome, manual: true, direction: 'out', ...(b.durationMin != null ? { durationSec: Math.round(b.durationMin * 60) } : {}) } as Row[string], by_user: c.userId ?? null, at });
          const patch: Row = { last_activity_at: at, updated_at: at };
          if (b.nextFollowupAt !== undefined) { patch.next_followup_at = b.nextFollowupAt; patch.followup_escalated_at = null; }
          await t.rec.update('leads', { id }, patch);
          return { ok: true, outcome: OUTCOME_TEXT[b.outcome] };
        });
      });
      // WhatsApp from the lead's page: a text inside the 24-hour window, else an approved template (the WhatsApp app keeps the rules)
      app.post('/leads/:id/whatsapp', async (req) => {
        const c = person(req); need(c, 'leads.write');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ text: z.string().trim().min(1).max(1000).optional(), templateId: z.string().regex(/^\d{1,30}$/).optional(), values: z.record(z.string().max(40), z.string().max(1000)).default({}) }).strict().parse(req.body);
        const l = await read(req, (rec) => getLead(rec, id, c));
        if (!l.phone) throw new HttpError(422, 'no_phone', 'This lead has no phone number');
        const r = await appCall<{ id: string; status: string; error: string | null; preview: string; conversationId: string }>(req, 'whatsapp', '/lead_send', { phone: l.phone, leadId: id, leadName: String(l.name).slice(0, 200), ...b }, true);
        await logActivity(req, id, 'whatsapp', r.preview, { messageId: r.id, status: r.status, ...(b.templateId ? { templateId: b.templateId } : {}), ...(r.error ? { error: r.error } : {}) }, c);
        return r;
      });
      // email from the lead's page, through the business's mailbox (Email app); a template filled with the lead's values
      app.post('/leads/:id/email/fill', async (req) => {
        const c = person(req); const { id } = z.object({ id: uuid }).parse(req.params);
        const { templateId, values } = z.object({ templateId: uuid, values: z.record(z.string().max(40), z.string().max(1000)).default({}) }).strict().parse(req.body);
        const l = await read(req, (rec) => getLead(rec, id, c));
        return appCall(req, 'email', '/lead_fill', { templateId, values: { ...leadValues(l, await businessName(req.ctx.tenantId)).email, ...values } }, true);
      });
      app.post('/leads/:id/email', async (req) => {
        const c = person(req); need(c, 'leads.write');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ subject: z.string().trim().max(250).default(''), text: z.string().min(1).max(100_000), threadId: uuid.optional(), replyTo: uuid.optional() }).strict().parse(req.body);
        const l = await read(req, (rec) => getLead(rec, id, c));
        if (!l.email) throw new HttpError(422, 'no_email', 'This lead has no email address');
        const r = await appCall<{ sent: boolean; messageId: string; threadId: string | null }>(req, 'email', '/lead_send', { to: { address: l.email, name: String(l.name).slice(0, 120) }, leadId: id, leadName: String(l.name).slice(0, 200), ...b }, true);
        await logActivity(req, id, 'email', [b.subject, b.text.replace(/\s+/g, ' ').slice(0, 300)].filter(Boolean).join(' — '), { messageId: r.messageId, threadId: r.threadId }, c);
        return r;
      });
      // the call source's click-to-call setup (Exotel): API key + token sealed by core's vault, the rest in the source's config
      app.post('/sources/:id/dial', async (req) => {
        manage(req); const { id } = z.object({ id: uuid }).parse(req.params);
        const b = dialBody.parse(req.body);
        const s = await read(req, (rec) => rec.get('sources', id));
        if (!s || s.kind !== 'call') throw new HttpError(404, 'not_found', 'Call source not found');
        if (String(obj(s.config).provider ?? '') !== b.provider) throw new HttpError(400, 'provider_mismatch', 'Click-to-call is for the same provider as this call source');
        const sealed = await core.vault.seal(req.ctx.tenantId, `ld-dial:${id}`, JSON.stringify({ apiKey: b.apiKey, apiToken: b.apiToken }));
        const dial: DialConfig = { provider: b.provider, subdomain: b.subdomain, accountSid: b.accountSid, callerId: b.callerId.replace(/^\+/, ''), record: b.record };
        await read(req, (rec) => rec.update('sources', { id }, { dial_sealed: sealed, config: { ...obj(s.config), dial } as Row[string] }));
        return { ok: true, dial };
      });
      app.delete('/sources/:id/dial', async (req) => {
        manage(req); const { id } = z.object({ id: uuid }).parse(req.params);
        const s = await read(req, (rec) => rec.get('sources', id));
        if (!s || s.kind !== 'call') throw new HttpError(404, 'not_found', 'Call source not found');
        const { dial: _d, ...rest } = obj(s.config);
        await read(req, (rec) => rec.update('sources', { id }, { dial_sealed: null, config: rest as Row[string] }));
        return { ok: true };
      });
      // download (leads.export + the "export" switch), within the person's scope; cells that would run as formulas are quoted
      app.get('/export.csv', async (req, reply) => {
        const c = person(req); need(c, 'leads.export');
        if (!switchOn(c, 'export')) throw new HttpError(403, 'forbidden', 'Export is switched off for you (Settings → Roles → "Kya dikhe")');
        const { data } = await read(req, (rec) => listLeads(rec, { limit: 100_000, offset: 0 }, c));
        const fields = await read(req, listFields);
        const head = ['number', 'name', 'phone', 'email', 'company', 'city', 'source', 'product_name', 'stage', 'value', 'assigned_user_id', 'next_followup_at', 'created_at', ...fields.map((f) => `custom.${f.key}`)];
        const lines = [head.join(','), ...data.map((l) => head.map((h) => csvCell(h.startsWith('custom.') ? (l.custom as Record<string, unknown>)[h.slice(7)] : (l as Record<string, unknown>)[h])).join(','))];
        return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="leads.csv"').send(lines.join('\n'));
      });

      // ---------------------------------------------------- settings: stages, fields, forms, rules
      const manage = (req: FastifyRequest) => { const c = person(req); need(c, 'leads.manage'); return c; };
      app.put('/settings', async (req) => { const c = manage(req); return read(req, (rec) => saveSettings(rec, settingsBody.parse(req.body), c)); });
      app.put('/stages', async (req) => { const c = manage(req); return read(req, (rec) => saveStages(rec, stagesBody.parse(req.body), c)); });
      app.post('/fields', async (req) => { const c = manage(req); return read(req, (rec) => saveField(rec, fieldBody.parse(req.body), c)); });
      app.delete('/fields/:key', async (req) => { const c = manage(req); await read(req, (rec) => deleteField(rec, z.object({ key: z.string().max(40) }).parse(req.params).key, c)); return { deleted: true }; });
      app.get('/forms', async (req) => { need(person(req), 'leads.read'); return read(req, async (rec) => ({ data: (await rec.find('forms', {}, { orderBy: [['created_at', 'asc']] })).map((f) => ({ ...formOut(f), link: `${publicUrl}/api/public/leads/${req.ctx.tenantId}/form/${f.id}` })) })); });
      app.post('/forms', async (req, reply) => { const c = manage(req); const f = await read(req, (rec) => saveForm(rec, null, formBody.parse(req.body), c)); return reply.code(201).send({ ...formOut(f as never), link: `${publicUrl}/api/public/leads/${req.ctx.tenantId}/form/${f.id}` }); });
      app.put('/forms/:id', async (req) => { const c = manage(req); const f = await read(req, (rec) => saveForm(rec, z.object({ id: uuid }).parse(req.params).id, formBody.parse(req.body), c)); return { ...formOut(f as never), link: `${publicUrl}/api/public/leads/${req.ctx.tenantId}/form/${f.id}` }; });
      app.delete('/forms/:id', async (req) => { manage(req); const n = await read(req, (rec) => rec.delete('forms', { id: z.object({ id: uuid }).parse(req.params).id })); if (!n) throw new HttpError(404, 'not_found', 'Form not found'); return { deleted: true }; });
      app.get('/rules', async (req) => { need(person(req), 'leads.read'); return read(req, async (rec) => ({ data: (await rec.find('rules', {}, { orderBy: [['position', 'asc']] })).map((r) => ({ id: r.id, name: r.name, position: r.position, enabled: !!r.enabled, conditions: obj(r.conditions), teamId: r.team_id ?? null, userIds: arr(r.user_ids), method: r.method })) })); });
      app.post('/rules', async (req, reply) => {
        manage(req); const b = ruleBody.parse(req.body);
        const id = uuidv7();
        await read(req, async (rec) => rec.insert('rules', { id, name: b.name, position: await rec.count('rules'), enabled: b.enabled, conditions: b.conditions as Row[string], team_id: b.teamId, user_ids: b.userIds as Row[string], method: b.method, last_user_id: null }));
        return reply.code(201).send({ id });
      });
      app.put('/rules/:id', async (req) => {
        manage(req); const { id } = z.object({ id: uuid }).parse(req.params); const b = ruleBody.parse(req.body);
        const n = await read(req, (rec) => rec.update('rules', { id }, { name: b.name, enabled: b.enabled, conditions: b.conditions as Row[string], team_id: b.teamId, user_ids: b.userIds as Row[string], method: b.method }));
        if (!n) throw new HttpError(404, 'not_found', 'Rule not found');
        return { ok: true };
      });
      app.put('/rules-order', async (req) => { manage(req); const ids = z.array(uuid).max(100).parse(req.body); await read(req, async (rec) => { for (const [i, id] of ids.entries()) await rec.update('rules', { id }, { position: i }); }); return { ok: true }; });
      app.delete('/rules/:id', async (req) => { manage(req); await read(req, (rec) => rec.delete('rules', { id: z.object({ id: uuid }).parse(req.params).id })); return { deleted: true }; });

      // ---------------------------------------------------- Lead Sources
      app.get('/sources', async (req) => {
        need(person(req), 'leads.read');
        const mine = await read(req, (rec) => rec.find('sources', {}, { orderBy: [['created_at', 'asc']] }));
        const fb = await core.facebookPages.list(req.ctx.tenantId).catch(() => ({ data: [] }));
        const review = await read(req, (rec) => rec.count('mail_review', { status: 'open' }));
        return { catalog: CATALOG, groups: GROUPS, sources: mine.map((s) => ({ ...sourceOut(s), ...(isHookKind(s.kind) ? { url: hookUrl(req.ctx.tenantId, s.id as string) } : {}) })), facebookPages: fb.data, toCheck: review };
      });
      app.post('/sources', async (req, reply) => {
        const c = manage(req);
        const b = z.object({ kind: z.string().max(30), name: z.string().trim().min(1).max(80).optional(), signed: z.boolean().default(false),
          config: z.object({ mapping: z.record(z.string().max(60), z.string().max(60)).optional(), defaults: z.object({ teamId: uuid.nullable().optional(), userId: uuid.nullable().optional(), productId: uuid.nullable().optional(), stage: z.string().max(40).nullable().optional() }).optional(), provider: z.enum(['exotel', 'myoperator', 'knowlarity', 'servetel', 'other']).optional(), callerField: z.string().max(60).nullable().optional(), rules: z.array(z.object({ provider: z.string().max(30).nullable().optional(), from: z.string().max(120).nullable().optional(), subject: z.string().max(120).nullable().optional() })).max(30).optional() }).default({}) }).parse(req.body);
        if (!ADDABLE.has(b.kind)) throw new HttpError(400, 'not_addable', 'This source is connected through a webhook link or email for now (see its card)');
        const one = ['whatsapp', 'email', 'facebook', 'email_rules'];
        if (one.includes(b.kind) && (await read(req, (rec) => rec.count('sources', { kind: b.kind })))) throw new HttpError(409, 'already_added', 'This source is already added');
        const id = uuidv7(); const card = CATALOG.find((x) => x.kind === b.kind)!;
        const token = isHookKind(b.kind) ? newToken() : null;
        const secret = b.kind === 'webhook' && b.signed ? newToken() : null;
        const sealed = secret ? await core.vault.seal(req.ctx.tenantId, `ld-src:${id}`, secret) : null;
        await read(req, async (rec) => {
          await rec.insert('sources', { id, kind: b.kind, name: b.name ?? card.name, enabled: true, token_hash: token ? hashToken(token) : null, secret_sealed: sealed, config: b.config as Row[string], cursor: null, last_run_at: null, last_lead_at: null, last_error: null, leads_count: 0, created_at: new Date() });
          await rec.insert('audit', { id: uuidv7(), action: 'source.add', entity_id: id, actor: c.userId ?? null, detail: { kind: b.kind } as Row[string], created_at: new Date() });
        });
        // the webhook's token and signing secret are shown ONCE (only a hash / the vault's seal is kept)
        // Google Ads: the same secret is the link's token and the "key" typed in Google Ads (checked in every request's google_key)
        return reply.code(201).send({ id, kind: b.kind, ...(token ? { url: `${hookUrl(req.ctx.tenantId, id)}?token=${token}`, token } : {}), ...(secret ? { signingSecret: secret } : {}), ...(b.kind === 'google_ads' && token ? { key: token } : {}) });
      });
      app.patch('/sources/:id', async (req) => {
        manage(req); const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ name: z.string().trim().min(1).max(80).optional(), enabled: z.boolean().optional(),
          config: z.object({ mapping: z.record(z.string().max(60), z.string().max(60)).optional(), defaults: z.object({ teamId: uuid.nullable().optional(), userId: uuid.nullable().optional(), productId: uuid.nullable().optional(), stage: z.string().max(40).nullable().optional() }).optional(), provider: z.enum(['exotel', 'myoperator', 'knowlarity', 'servetel', 'other']).optional(), callerField: z.string().max(60).nullable().optional(), rules: z.array(z.object({ provider: z.string().max(30).nullable().optional(), from: z.string().max(120).nullable().optional(), subject: z.string().max(120).nullable().optional() })).max(30).optional() }).optional() }).strict().parse(req.body);
        const n = await read(req, (rec) => rec.update('sources', { id }, { ...(b.name ? { name: b.name } : {}), ...(b.enabled !== undefined ? { enabled: b.enabled } : {}), ...(b.config ? { config: b.config as Row[string] } : {}) }));
        if (!n) throw new HttpError(404, 'not_found', 'Source not found');
        return { ok: true };
      });
      app.post('/sources/:id/rotate', async (req) => {
        manage(req); const { id } = z.object({ id: uuid }).parse(req.params);
        const s = await read(req, (rec) => rec.get('sources', id));
        if (!s || !isHookKind(s.kind)) throw new HttpError(404, 'not_found', 'Link source not found');
        const token = newToken();
        await read(req, (rec) => rec.update('sources', { id }, { token_hash: hashToken(token) }));
        return { url: `${hookUrl(req.ctx.tenantId, id)}?token=${token}`, token, ...(s.kind === 'google_ads' ? { key: token } : {}) };
      });
      // the "Test" button: the provider's sample request through this source's reader and mapping — nothing is saved
      app.post('/sources/:id/test', async (req) => {
        manage(req); const { id } = z.object({ id: uuid }).parse(req.params);
        const s = await read(req, (rec) => rec.get('sources', id));
        if (!s || !isHookKind(s.kind)) throw new HttpError(404, 'not_found', 'Link source not found');
        const sample = SAMPLES[s.kind]!;
        const keys = await read(req, (rec) => customKeys(rec));
        const r = parsePreset(s.kind, sample.body, sample.contentType, sample.query ?? {}, obj(s.config), keys);
        return { sample: { contentType: sample.contentType, body: sample.body ? JSON.parse(sample.contentType.includes('json') ? sample.body : '{}') : null, query: sample.query ?? null }, leads: r.leads, test: !!r.test };
      });
      // lead emails that could not be read: a person checks them (make a lead with the right details, or dismiss)
      app.get('/mail-review', async (req) => {
        manage(req);
        return { data: (await read(req, (rec) => rec.find('mail_review', { status: 'open' }, { orderBy: [['created_at', 'desc']], limit: 100 }))).map((r) => ({ id: r.id, from: r.from_addr, fromName: r.from_name, subject: r.subject, text: r.text, provider: r.provider, reason: r.reason, createdAt: r.created_at })) };
      });
      app.post('/mail-review/:id', async (req) => {
        const c = manage(req); const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ action: z.enum(['lead', 'dismiss']), name: z.string().trim().max(160).optional(), phone: z.string().max(40).optional(), email: z.string().max(254).optional(), city: z.string().max(80).optional(), message: z.string().max(2000).optional() }).parse(req.body);
        const store = await req.store();
        const r = await store.records(({ rec }) => rec.get('mail_review', id));
        if (!r || r.status !== 'open') throw new HttpError(404, 'not_found', 'Nothing to check here');
        if (b.action === 'dismiss') { await store.records(({ rec }) => rec.update('mail_review', { id }, { status: 'dismissed', handled_at: now(), handled_by: c.userId ?? null })); return { ok: true }; }
        const phone = normPhone(b.phone), email = normEmail(b.email);
        if (!phone && !email) throw new HttpError(400, 'need_contact', 'Give a phone number or an email');
        const src = await store.records(({ rec }) => rec.get('sources', r.source_id as string));
        const x = await ingest(req.ctx.tenantId, store, { kind: 'email_rules', id: r.source_id as string, config: src?.config ?? {} },
          { name: b.name || phone || email, phone, email, city: b.city ?? null, message: b.message ?? (r.subject as string), sourceRef: r.message_id ? `mail:${r.message_id}` : null, tags: [String(r.provider ?? 'Email')] }, `Email: ${String(r.subject).slice(0, 60)}`);
        await store.records(({ rec }) => rec.update('mail_review', { id }, { status: 'done', lead_id: x.lead.id as string, handled_at: now(), handled_by: c.userId ?? null }));
        return { lead: { id: x.lead.id, number: x.lead.number }, duplicate: x.duplicate };
      });
      app.post('/sources/:id/key', async (req) => {
        manage(req); const { id } = z.object({ id: uuid }).parse(req.params);
        const { key } = z.object({ key: z.string().trim().min(10).max(200) }).parse(req.body);
        const s = await read(req, (rec) => rec.get('sources', id));
        if (!s || s.kind !== 'indiamart') throw new HttpError(404, 'not_found', 'IndiaMART source not found');
        const sealed = await core.vault.seal(req.ctx.tenantId, `ld-src:${id}`, key);
        await read(req, (rec) => rec.update('sources', { id }, { secret_sealed: sealed, last_error: null, last_run_at: null }));
        return { ok: true };
      });
      app.post('/sources/:id/pull', async (req) => {
        manage(req); const { id } = z.object({ id: uuid }).parse(req.params);
        const store = await req.store();
        const s = await store.records(({ rec }) => rec.get('sources', id));
        if (!s || s.kind !== 'indiamart') throw new HttpError(404, 'not_found', 'IndiaMART source not found');
        if (s.last_run_at && now().getTime() - new Date(s.last_run_at as string).getTime() < 5 * 60_000) throw new HttpError(429, 'too_soon', 'IndiaMART allows one read every 5 minutes. Try again in a few minutes.');
        return pullIndiamart(req.ctx.tenantId, store, s, true);
      });
      app.delete('/sources/:id', async (req) => { manage(req); const n = await read(req, (rec) => rec.delete('sources', { id: z.object({ id: uuid }).parse(req.params).id })); if (!n) throw new HttpError(404, 'not_found', 'Source not found'); return { deleted: true }; });
      app.get('/facebook/connect', async (req) => { const c = manage(req); return core.facebookPages.connectUrl(req.ctx.tenantId, c.userId!); });
      app.delete('/facebook/pages/:pageId', async (req) => { const c = manage(req); return core.facebookPages.disconnect(req.ctx.tenantId, z.object({ pageId: z.string().regex(/^\d{3,25}$/) }).parse(req.params).pageId, c.userId!); });

      // CSV: preview (columns, mapped rows, duplicates), then import
      const csvBody = z.object({ csv: z.string().min(1).max(5_000_000), mapping: z.record(z.string().max(60), z.string().max(60)).default({}),
        defaults: z.object({ teamId: uuid.nullable().optional(), userId: uuid.nullable().optional(), productId: uuid.nullable().optional(), stage: z.string().max(40).nullable().optional() }).default({}) });
      app.post('/csv/preview', async (req) => {
        manage(req); const b = csvBody.parse(req.body);
        const { headers, rows } = parseCsv(b.csv);
        return read(req, async (rec) => {
          const keys = await customKeys(rec);
          const mapped = rows.slice(0, 200).map((r) => mapFields(r, b.mapping, keys));
          const dup = await Promise.all(mapped.map(async (m) => !!((m.phone && (await rec.count('leads', { phone: m.phone, deleted_at: null }))) || (m.email && (await rec.count('leads', { email: m.email, deleted_at: null }))))));
          return { headers, total: rows.length, preview: mapped.slice(0, 20).map((m, i) => ({ ...m, duplicate: dup[i] })), duplicates: dup.filter(Boolean).length, empty: mapped.filter((m) => !m.name && !m.phone && !m.email).length };
        });
      });
      app.post('/csv/import', async (req) => {
        const c = manage(req); const b = csvBody.parse(req.body);
        const store = await req.store();
        const { rows } = parseCsv(b.csv);
        const keys = await store.records(({ rec }) => customKeys(rec));
        let src = (await store.records(({ rec }) => rec.find('sources', { kind: 'csv' }, { limit: 1 })))[0];
        if (!src) { const id = uuidv7(); await store.records(({ rec }) => rec.insert('sources', { id, kind: 'csv', name: 'CSV file', enabled: true, token_hash: null, secret_sealed: null, config: {} as Row[string], cursor: null, last_run_at: null, last_lead_at: null, last_error: null, leads_count: 0, created_at: new Date() })); src = { id, kind: 'csv', config: {} } as Row; }
        const out = { added: 0, again: 0, skipped: 0, errors: [] as { row: number; error: string }[] };
        for (const [i, r] of rows.entries()) {
          const m = mapFields(r, b.mapping, keys);
          if (!m.name && !m.phone && !m.email) { out.skipped++; continue; }
          try { const x = await ingest(req.ctx.tenantId, store, { kind: 'csv', id: src.id as string, config: { defaults: b.defaults } }, m, 'From a CSV import'); if (x.duplicate) out.again++; else out.added++; }
          catch (e) { if (out.errors.length < 20) out.errors.push({ row: i + 2, error: e instanceof Error ? e.message : 'error' }); out.skipped++; }
        }
        await store.records(({ rec }) => rec.insert('audit', { id: uuidv7(), action: 'csv.import', entity_id: src!.id as string, actor: c.userId ?? null, detail: { added: out.added, again: out.again, skipped: out.skipped } as Row[string], created_at: new Date() }));
        return out;
      });
    },
    api: {
      // N15 onboarding: is any lead source connected? (core asks, for the setup checklist; a yes/no only)
      setup: async (req) => {
        if (req.ctx.caller === 'user') throw new HttpError(403, 'forbidden', 'Only the platform asks for this.');
        return (await req.store()).records(async ({ rec }) => ({ source: (await rec.count('sources', { enabled: true })) > 0 }));
      },
      // ---------------------------------------------------- core's public endpoints hand these over
      hook: async (req) => {
        const b = z.object({ sourceId: uuid, token: z.string().max(200).nullable().default(null), signature: z.string().max(300).nullable().default(null), contentType: z.string().max(200).nullable().default(null), body: z.string().max(262_144),
          query: z.record(z.string().max(60), z.string().max(2000)).default({}), ip: z.string().max(64).nullable().default(null) }).parse(req.body);
        const store = await req.store();
        const s = await store.records(({ rec }) => rec.get('sources', b.sourceId));
        if (!s || !isHookKind(s.kind) || !s.token_hash) throw new HttpError(404, 'not_found', 'Unknown webhook link');
        // the link's token; for Google Ads also (or instead) the key Google puts in every request (google_key)
        let googleKey: string | null = null;
        if (s.kind === 'google_ads' && !b.token) { try { googleKey = googleAds(b.body).providerKey ?? null; } catch { googleKey = null; } }
        if (!(b.token && sameHash(b.token, s.token_hash as string)) && !(googleKey && sameHash(googleKey, s.token_hash as string))) throw new HttpError(404, 'not_found', 'Unknown webhook link');
        if (!s.enabled) throw new HttpError(403, 'source_off', 'This webhook is switched off');
        if (s.secret_sealed) {
          const secret = await core.vault.open(req.ctx.tenantId, `ld-src:${s.id}`, s.secret_sealed as string);
          if (!verifySignature(b.body, b.signature ?? undefined, secret, now().getTime())) throw new HttpError(401, 'bad_signature', 'Signature missing, wrong or older than 5 minutes (X-One-Signature)');
        }
        if (await store.records(({ rec }) => overLimit(rec, `hook:${s.id}`, HOOK_PER_MINUTE, now()))) throw new HttpError(429, 'rate_limited', `At most ${HOOK_PER_MINUTE} leads a minute on one link`);
        const keys = await store.records(({ rec }) => customKeys(rec));
        const cfg = obj(s.config);
        let parsed: PresetResult;
        try { parsed = parsePreset(s.kind as string, b.body, b.contentType, b.query, cfg, keys); }
        catch { await store.records(({ rec }) => rec.update('sources', { id: s.id as string }, { last_error: 'A request was not valid JSON / form data' })); throw new HttpError(400, 'bad_body', 'Send JSON (an object or a list) or form data'); }
        // a provider's own test (Google Ads "Send test data"): the link and key are right; nothing is saved
        if (parsed.test) { await store.records(({ rec }) => rec.update('sources', { id: s.id as string }, { last_test_at: now(), last_error: null })); return { received: 0, test: true, leads: [], code: 200 }; }
        const results: { number: string; duplicate: boolean }[] = [];
        for (const m of parsed.leads) {
          if (!m.name && !m.phone && !m.email) { await store.records(({ rec }) => rec.update('sources', { id: s.id as string }, { last_error: s.kind === 'call' ? 'A call came without the caller\'s number (tell One which field has it: Settings on the source)' : 'A request had no name, phone or email (check the field names / mapping)' })); continue; }
          const r = await ingest(req.ctx.tenantId, store, { kind: s.kind as string, id: s.id as string, config: s.config }, m, `${s.name}`);
          results.push({ number: String(r.lead.number), duplicate: r.duplicate });
        }
        // a call without a caller number / a provider ping is answered quietly (the provider must not keep retrying)
        if (!results.length && (s.kind === 'call' || s.kind === 'indiamart_push')) {
          if (!parsed.leads.length) await store.records(({ rec }) => rec.update('sources', { id: s.id as string }, { last_error: s.kind === 'call' ? 'A call came without the caller\'s number (tell One which field has it: Settings on the source)' : 'IndiaMART sent a request without a lead' }));
          return { received: 0, leads: [], code: 200 };
        }
        if (!results.length) throw new HttpError(400, 'empty_lead', 'No lead in the request: send at least a name, phone or email');
        return { received: results.length, leads: results, ...(s.kind === 'webhook' ? {} : { code: 200 }) };
      },
      form_page: async (req) => {
        const b = z.object({ formId: uuid, action: z.string().max(500) }).parse(req.body);
        return (await req.store()).records(async ({ rec }) => {
          const f = await rec.get('forms', b.formId);
          if (!f || !f.public) throw new HttpError(404, 'not_found', 'This form is not available');
          const w = await core.workspace.get(req.ctx.tenantId).catch(() => null) as { displayName?: string | null; legalName?: string } | null;
          const html = formPage(f, await listFields(rec), b.action, w?.displayName ?? w?.legalName ?? '');
          return { html, ...(html.includes('<script>') ? { scriptHash: FORM_SCRIPT_HASH } : {}) };
        });
      },
      form_submit: async (req) => {
        const b = z.object({ formId: uuid, fields: z.record(z.string().max(60), z.union([z.string().max(4000), z.array(z.string().max(200)).max(50)])), ip: z.string().max(64).nullable().default(null) }).parse(req.body);
        const store = await req.store();
        const f = await store.records(({ rec }) => rec.get('forms', b.formId));
        if (!f || !f.public) throw new HttpError(404, 'not_found', 'This form is not available');
        const w = await core.workspace.get(req.ctx.tenantId).catch(() => null) as { displayName?: string | null; legalName?: string } | null;
        const biz = w?.displayName ?? w?.legalName ?? '';
        // the honeypot field (hidden from people) filled = a bot: answer as if all went well, save nothing
        if (typeof b.fields.website === 'string' && b.fields.website.trim()) return { html: thanksPage(f, biz), spam: true };
        if (await store.records(({ rec }) => overLimit(rec, `form:${f.id}:${b.ip ?? '-'}`, 5, now())) || await store.records(({ rec }) => overLimit(rec, `form:${f.id}`, FORM_PER_MINUTE, now())))
          throw new HttpError(429, 'rate_limited', 'Too many entries just now. Please try again in a minute.');
        const own = await store.records(({ rec }) => listFields(rec));
        // only this form's fields; a field hidden by its condition (the answer it depends on does not match) is dropped
        const formFields = own.filter((x) => arr<string>(f.field_keys).includes(x.key as string));
        const shown = visibleFields(formFields, b.fields);
        const keys = arr<string>(f.field_keys).filter((k) => !formFields.some((x) => x.key === k) || shown.has(k));
        for (const k of keys) {
          const isOwn = own.find((x) => x.key === k);
          const v = b.fields[k];
          const empty = v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.some((x) => x.trim()));
          if (empty && ((k === 'name') || (isOwn && isOwn.required))) throw new HttpError(400, 'field_required', `${isOwn ? isOwn.label : 'Name'} is required`);
        }
        if (keys.includes('phone') && b.fields.phone && !normPhone(b.fields.phone)) throw new HttpError(400, 'bad_phone', 'Please check the phone number');
        if (keys.includes('email') && b.fields.email && !normEmail(b.fields.email)) throw new HttpError(400, 'bad_email', 'Please check the email');
        const data = mapFields(Object.fromEntries(keys.filter((k) => b.fields[k] !== undefined).map((k) => [own.some((x) => x.key === k) ? k : k, b.fields[k]])), Object.fromEntries(own.map((x) => [x.key as string, `custom.${x.key}`])), own.map((x) => x.key as string));
        if (!data.name && !data.phone && !data.email) throw new HttpError(400, 'field_required', 'Please give your name and a phone or email');
        if (f.product_id) data.productId = f.product_id as string;
        const fc = obj(f.config);
        if (typeof fc.productName === 'string' && fc.productName && !data.productName) data.productName = fc.productName;
        let src = (await store.records(({ rec }) => rec.find('sources', { kind: 'form' }, { limit: 1 })))[0];
        if (!src) { const id = uuidv7(); await store.records(({ rec }) => rec.insert('sources', { id, kind: 'form', name: 'Your own web form', enabled: true, token_hash: null, secret_sealed: null, config: {} as Row[string], cursor: null, last_run_at: null, last_lead_at: null, last_error: null, leads_count: 0, created_at: new Date() })); src = { id, kind: 'form', config: {}, enabled: true } as Row; }
        if (!src.enabled) throw new HttpError(403, 'source_off', 'This form is not taking entries right now');
        // the form's own defaults (person, team, stage, source name) come before the "Your own web form" source's
        const sd = obj(obj(src.config).defaults);
        const defaults = { ...sd, ...Object.fromEntries(Object.entries({ userId: fc.userId, teamId: fc.teamId, stage: fc.stage, productId: f.product_id }).filter(([, v]) => typeof v === 'string' && v)) };
        await ingest(req.ctx.tenantId, store, { kind: typeof fc.source === 'string' && fc.source ? fc.source : 'form', id: src.id as string, config: { ...obj(src.config), defaults } }, { ...data, tags: [String(f.name).slice(0, 40)] }, `Form: ${f.name}`);
        return { html: thanksPage(f, biz) };
      },
      facebook_lead: async (req) => {
        const b = z.object({ pageId: z.string().max(30), pageName: z.string().max(200).nullable().default(null), leadgenId: z.string().max(40), formId: z.string().max(40).nullable().default(null), createdTime: z.string().max(40).nullable().default(null),
          fieldData: z.array(z.object({ name: z.string().max(100), values: z.array(z.any()).max(50).optional() })).max(80).nullable().default(null), error: z.string().max(300).nullable().default(null) }).parse(req.body);
        const store = await req.store();
        let src = (await store.records(({ rec }) => rec.find('sources', { kind: 'facebook' }, { limit: 1 })))[0];
        if (!src) { const id = uuidv7(); await store.records(({ rec }) => rec.insert('sources', { id, kind: 'facebook', name: 'Facebook / Instagram lead ads', enabled: true, token_hash: null, secret_sealed: null, config: {} as Row[string], cursor: null, last_run_at: null, last_lead_at: null, last_error: null, leads_count: 0, created_at: new Date() })); src = { id, kind: 'facebook', config: {}, enabled: true, name: 'Facebook / Instagram lead ads' } as Row; }
        if (!src.enabled) return { status: 'source_off' };
        if (b.error || !b.fieldData) { await store.records(({ rec }) => rec.update('sources', { id: src!.id as string }, { last_error: `Could not read a lead from Facebook (${(b.error ?? 'no data').slice(0, 120)})` })); return { status: 'error' }; }
        const flat = facebookLead(b.fieldData, b.leadgenId, b.createdTime);
        const keys = await store.records(({ rec }) => customKeys(rec));
        const { __ref, __at, ...rest } = flat as Record<string, unknown> & { __ref: string; __at?: string };
        const m = mapFields(rest, obj(obj(src.config).mapping) as Record<string, string>, keys);
        m.sourceRef = __ref; if (__at) m.at = new Date(__at);
        m.custom = { ...(m.custom ?? {}), _extra: { ...((m.custom?._extra as object) ?? {}), page: b.pageName ?? b.pageId, form: b.formId ?? '' } };
        const r = await ingest(req.ctx.tenantId, store, { kind: 'facebook', id: src.id as string, config: src.config }, m, `Facebook${b.pageName ? ` · ${b.pageName}` : ''}`);
        return { status: r.duplicate ? 'duplicate' : 'created', number: r.lead.number };
      },
      tick: async (req) => tick(req.ctx.tenantId, await req.store()),
      // the call provider's status callback for a call started from One (core's public URL, a secret per call)
      call_status: async (req) => {
        const b = z.object({ sessionId: uuid, key: z.string().max(200).nullable().default(null), contentType: z.string().max(200).nullable().default(null), body: z.string().max(65_536) }).parse(req.body);
        const store = await req.store();
        const cs = await store.records(({ rec }) => rec.get('call_sessions', b.sessionId));
        if (!cs || !b.key || !sameHash(b.key, cs.key_hash as string)) throw new HttpError(404, 'not_found', 'Unknown call');
        const st = exotelStatus(b.body, b.contentType);
        if (st.ref && cs.provider_ref && st.ref !== cs.provider_ref) throw new HttpError(404, 'not_found', 'Unknown call');
        const outcome = outcomeOf(st.status, st.durationSec);
        await store.records(async ({ rec }) => {
          await rec.update('call_sessions', { id: b.sessionId }, { status: st.status, duration_sec: st.durationSec, recording_url: st.recordingUrl, ended_at: now(), ...(st.ref && !cs.provider_ref ? { provider_ref: st.ref } : {}) });
          if (cs.activity_id) await rec.update('activities', { id: cs.activity_id as string }, { detail: { status: st.status, outcome, provider: cs.provider, sessionId: b.sessionId, direction: 'out',
            ...(st.durationSec != null ? { durationSec: st.durationSec } : {}), ...(st.recordingUrl ? { recordingUrl: st.recordingUrl } : {}) } as Row[string] });
          await rec.update('leads', { id: cs.lead_id as string }, { last_activity_at: now() });
        });
        return { ok: true, outcome, code: 200 };
      },
      from_email: async (req) => {
        const b = z.object({ from: z.object({ address: z.string().max(254), name: z.string().max(200).default('') }), subject: z.string().max(300).default(''), text: z.string().max(4000).default(''), threadId: z.string().max(60).nullable().default(null) }).parse(req.body);
        const c = ctxOf(req); need(c, 'leads.write');
        const store = await req.store();
        const src = (await store.records(({ rec }) => rec.find('sources', { kind: 'email', enabled: true }, { limit: 1 })))[0];
        if (!src) throw new HttpError(409, 'source_off', 'Turn on "Email: make a lead from a mail" in Leads → Lead sources first');
        const email = normEmail(b.from.address);
        const r = await ingest(req.ctx.tenantId, store, { kind: 'email', id: src.id as string, config: src.config }, { name: b.from.name || email, email, message: [b.subject, b.text].filter(Boolean).join('\n').slice(0, 2000), sourceRef: b.threadId ? `mail:${b.threadId}` : null }, `Email: ${b.subject.slice(0, 60)}`);
        return { lead: { id: r.lead.id, number: r.lead.number }, duplicate: r.duplicate };
      },
      // the Email app asks which mails count (its rules), then hands over each matching mail
      mail_rules: async (req) => {
        const src = (await (await req.store()).records(({ rec }) => rec.find('sources', { kind: 'email_rules', enabled: true }, { limit: 1 })))[0];
        return src ? { enabled: true, rules: arr<MailRule>(obj(src.config).rules) } : { enabled: false, rules: [] };
      },
      mail_in: async (req) => {
        const b = z.object({ from: z.object({ address: z.string().max(254), name: z.string().max(200).default('') }), subject: z.string().max(300).default(''), text: z.string().max(20_000).default(''), messageId: z.string().max(300).nullable().default(null) }).parse(req.body);
        const store = await req.store();
        const src = (await store.records(({ rec }) => rec.find('sources', { kind: 'email_rules', enabled: true }, { limit: 1 })))[0];
        if (!src) return { status: 'off' };
        if (!mailMatches(arr<MailRule>(obj(src.config).rules), { from: b.from.address, subject: b.subject })) return { status: 'no_rule' };
        // the same mail twice (another sync, another folder) is one lead
        if (b.messageId && (await store.records(({ rec }) => rec.find('mail_review', { message_id: b.messageId }, { limit: 1 }))).length) return { status: 'seen' };
        const r = leadFromMail({ from: b.from.address, fromName: b.from.name, subject: b.subject, text: b.text, messageId: b.messageId });
        if (!r.lead) {
          await store.records(({ rec }) => rec.insert('mail_review', { id: uuidv7(), source_id: src.id as string, message_id: b.messageId, from_addr: b.from.address.toLowerCase(), from_name: b.from.name || null, subject: b.subject || '(no subject)', text: b.text.slice(0, 8000),
            provider: r.provider, reason: r.reason ?? 'Could not read the mail', status: 'open', lead_id: null, created_at: now(), handled_at: null, handled_by: null }));
          await store.records(({ rec }) => rec.update('sources', { id: src.id as string }, { last_error: 'A lead email could not be read: see "To check" on Lead sources' }));
          return { status: 'review' };
        }
        const x = await ingest(req.ctx.tenantId, store, { kind: 'email_rules', id: src.id as string, config: src.config }, r.lead, `Email: ${b.subject.slice(0, 60)}`);
        if (b.messageId) await store.records(({ rec }) => rec.insert('mail_review', { id: uuidv7(), source_id: src.id as string, message_id: b.messageId, from_addr: b.from.address.toLowerCase(), from_name: b.from.name || null, subject: b.subject || '(no subject)', text: '',
          provider: r.provider, reason: 'read', status: 'done', lead_id: x.lead.id as string, created_at: now(), handled_at: now(), handled_by: null }));
        return { status: x.duplicate ? 'duplicate' : 'created', number: x.lead.number };
      },
      // the Marketing app (N5): the leads the person sees (their "Kya dikhe" → Leads, signed in by core), for segments and
      // a campaign's result (stage now, won); and "campaign sent" on each lead's timeline
      // the Workflow app (N21): the same service calls as the Leads screen, with the workflow maker's rights (scope applies)
      wf_lead: async (req) => {
        const c = person(req);
        const b = z.discriminatedUnion('action', [
          z.object({ action: z.literal('get'), leadId: uuid }),
          z.object({ action: z.literal('create'), lead: leadInput }),
          z.object({ action: z.literal('update'), leadId: uuid, patch: leadPatch })
        ]).parse(req.body);
        if (b.action === 'get') return { lead: await read(req, (rec) => getLead(rec, b.leadId, c)) };
        const team = info(await teamOf(req.ctx.tenantId));
        if (b.action === 'create') {
          const r = await (await req.store()).records((t) => createManual(t, b.lead, c, team));
          if (!r.duplicate && r.assignedTo && r.assignedTo !== c.userId) await tellNew(req.ctx.tenantId, r.lead, r.assignedTo, 'Given to you by a workflow');
          return { lead: { id: r.lead.id, number: r.lead.number }, duplicate: !!r.duplicate };
        }
        const before = await read(req, (rec) => rec.get('leads', b.leadId));
        const lead = await (await req.store()).records((t) => updateLead(t, b.leadId, b.patch, c, team));
        if (b.patch.assignedUserId && before?.assigned_user_id !== b.patch.assignedUserId && b.patch.assignedUserId !== c.userId) await tellNew(req.ctx.tenantId, lead, b.patch.assignedUserId, 'Given to you by a workflow');
        return { lead: { id: lead.id, number: lead.number, stage: lead.stage } };
      },
      mkt_leads: async (req) => {
        const b = z.object({ ids: z.array(uuid).max(5000).optional() }).strict().parse(req.body ?? {});
        const c = ctxOf(req);
        return read(req, async (rec) => {
          const st = await stages(rec);
          const rows = (b.ids ? await rec.find('leads', { id: { in: b.ids.length ? b.ids : ['00000000-0000-0000-0000-000000000000'] } }) : await rec.find('leads', { deleted_at: null }))
            .filter((l) => !l.deleted_at && seesLead(c, l));
          return { stages: st.map((x) => ({ key: x.key, label: x.label, kind: x.kind, position: x.position })), fields: (await listFields(rec)).map((f) => ({ key: f.key, label: f.label, type: f.type, options: f.options ?? null, showIf: f.show_if ?? null })),
            data: rows.map((l) => ({ id: l.id, number: l.number, name: l.name, phone: l.phone ?? null, email: l.email ?? null, company: l.company ?? null, city: l.city ?? null, source: l.source,
              productId: l.product_id ?? null, productName: l.product_name ?? null, stage: l.stage, assignedUserId: l.assigned_user_id ?? null, teamId: l.team_id ?? null, value: l.value ?? null,
              score: l.score ?? null, lastActivityAt: l.last_activity_at ?? null, createdAt: l.created_at, wonAt: l.won_at ?? null, customerId: l.customer_id ?? null, custom: obj(l.custom) })) };
        });
      },
      mkt_activity: async (req) => {
        const b = z.object({ leadIds: z.array(uuid).min(1).max(500), title: z.string().trim().min(1).max(200), channel: z.enum(['whatsapp', 'email']), campaignId: uuid }).strict().parse(req.body);
        return (await req.store()).records(async ({ rec }) => {
          const at = now(); let n = 0;
          for (const l of await rec.find('leads', { id: { in: b.leadIds } })) {
            if (l.deleted_at) continue;
            await rec.insert('activities', { id: uuidv7(), lead_id: l.id as string, kind: 'campaign', body: b.title, detail: { channel: b.channel, campaignId: b.campaignId, direction: 'out' } as Row[string], by_user: req.ctx.userId ?? null, at });
            n++;
          }
          return { logged: n };
        });
      },
      // N12 One Team app (core, signed for the person): calls from their phone's call log. 'log' puts each call on the
      // newest lead with that number the person sees (none = core keeps it in its "Calls" list); 'recording' adds the
      // Drive link of the phone recorder's file to that call. Core sends each call once (it keeps the phone's call ids).
      phone_call: async (req) => {
        const c = person(req);
        const b = z.discriminatedUnion('action', [
          z.object({ action: z.literal('log'), calls: z.array(z.object({ ref: z.string().min(1).max(80), phone: z.string().max(20), direction: z.enum(['in', 'out', 'missed', 'rejected']),
            at: z.coerce.date(), durationSec: z.number().int().min(0).max(86_400), leadId: uuid.optional() }).strict()).min(1).max(200) }).strict(),
          z.object({ action: z.literal('recording'), leadId: uuid, activityId: uuid, url: z.string().url().startsWith('https://drive.google.com/').max(300) }).strict()
        ]).parse(req.body);
        return (await req.store()).records(async ({ rec }) => {
          if (b.action === 'recording') {
            const a = await rec.get('activities', b.activityId);
            const l = a && a.lead_id === b.leadId ? await rec.get('leads', b.leadId) : undefined;
            if (!a || !l || l.deleted_at || !seesLead(c, l)) throw new HttpError(404, 'not_found', 'Call not found');
            await rec.update('activities', { id: b.activityId }, { detail: { ...obj(a.detail), recordingUrl: b.url } as Row[string] });
            return { ok: true };
          }
          const out: { ref: string; leadId: string | null; leadName: string | null; activityId: string | null }[] = [];
          const byPhone = new Map<string, Row | null>();
          for (const x of b.calls) {
            const phone = normPhone(x.phone);
            let lead: Row | null | undefined;
            if (x.leadId) { const l = await rec.get('leads', x.leadId); lead = l && !l.deleted_at && seesLead(c, l) ? l : null; }
            else if (!phone) lead = null;
            else if (byPhone.has(phone)) lead = byPhone.get(phone);
            else {
              const found = (await rec.find('leads', { phone })).filter((l) => !l.deleted_at && seesLead(c, l))
                .sort((p, q) => new Date(String(q.created_at)).getTime() - new Date(String(p.created_at)).getTime());
              lead = found[0] ?? null; byPhone.set(phone, lead);
            }
            if (!lead) { out.push({ ref: x.ref, leadId: null, leadName: null, activityId: null }); continue; }
            const outcome = x.direction === 'missed' || x.direction === 'rejected' ? 'no_answer' : x.durationSec > 0 ? 'connected' : 'no_answer';
            const id = uuidv7();
            await rec.insert('activities', { id, lead_id: lead.id as string, kind: 'call', body: null, detail: { source: 'phone', direction: x.direction, outcome, durationSec: x.durationSec, callRef: x.ref } as Row[string], by_user: c.userId ?? null, at: x.at });
            const last = lead.last_activity_at ? new Date(String(lead.last_activity_at)) : null;
            if (!last || last < x.at) { await rec.update('leads', { id: lead.id as string }, { last_activity_at: x.at }); lead.last_activity_at = x.at; }
            out.push({ ref: x.ref, leadId: lead.id as string, leadName: String(lead.name), activityId: id });
          }
          return { results: out };
        });
      },
      count: async (req) => ({ leads: await (await req.store()).records(async ({ rec }) => (await rec.find('leads', { deleted_at: null })).filter((l) => seesLead(ctxOf(req), l)).length) })
    }
  });
}
export type { TenantContext };

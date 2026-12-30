import { z } from 'zod';
import { HttpError, seesUser, switchOn, uuidv7, visibleUsers, type Records, type RecordsTx, type Row, type VisSubject } from '@crm/app-sdk';
import { normEmail, normPhone, type IncomingLead } from './sources.js';
import { condOf, condSchema, findCycle, visibleFields } from './conditions.js';

/**
 * Leads on the portable records API (Postgres, MySQL, a Google Sheet alike).
 * Who sees a lead ("Kya dikhe" → Leads, N1b): its assigned person must be in the person's visible set; a lead nobody has
 * yet is seen only by those who see everyone or have the switch "leads_unassigned". A call with no person (a webhook,
 * the worker) has no limit here.
 */
export type Ctx = VisSubject;
const uuid = z.string().uuid();
const notFound = (what = 'Lead') => new HttpError(404, 'not_found', `${what} not found`);
const can = (c: Ctx, p: string) => !c.userId || c.perms.includes('*') || c.perms.includes(p);
export const need = (c: Ctx, p: string) => { if (!can(c, p)) throw new HttpError(403, 'forbidden', `Needs permission ${p}`); };

export function seesLead(c: Ctx, l: Row): boolean {
  if (!c.userId) return true;
  const owner = typeof l.assigned_user_id === 'string' ? l.assigned_user_id : null;
  if (!owner) return !visibleUsers(c, 'leads') || switchOn(c, 'leads_unassigned');
  return seesUser(c, owner, 'leads');
}

const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : typeof v === 'string' && v ? (JSON.parse(v) as T[]) : []);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : typeof v === 'string' && v ? JSON.parse(v) as Record<string, unknown> : {});
const actorOf = (c: Ctx, app?: string) => c.userId ?? (app ? `app:${app}` : null);
async function audit(rec: Records, action: string, entityId: string | null, actor: string | null, detail?: unknown) {
  await rec.insert('audit', { id: uuidv7(), action, entity_id: entityId, actor, detail: (detail ?? null) as Row[string], created_at: new Date() });
}

// ------------------------------------------------------------------ setup: stages, settings
export const DEFAULT_STAGES = [
  { key: 'new', label: 'New', kind: 'open', color: '#6b7280' }, { key: 'contacted', label: 'Contacted', kind: 'open', color: '#2563eb' },
  { key: 'interested', label: 'Interested', kind: 'open', color: '#7c3aed' }, { key: 'quotation', label: 'Quotation', kind: 'open', color: '#d97706' },
  { key: 'won', label: 'Won', kind: 'won', color: '#16a34a' }, { key: 'lost', label: 'Lost', kind: 'lost', color: '#dc2626' }];
export const DEFAULT_SETTINGS = { escalateAfterHours: 4, lostReasons: ['Price too high', 'Bought elsewhere', 'Not interested', 'Wrong number', 'No response'], whatsappSource: false };

export async function ensureSetup(rec: Records): Promise<void> {
  if (await rec.count('stages')) return;
  await rec.lock('leads:setup');
  if (await rec.count('stages')) return;
  for (const [i, s] of DEFAULT_STAGES.entries()) await rec.insertIfAbsent('stages', { ...s, position: i });
}
export async function stages(rec: Records): Promise<Row[]> {
  await ensureSetup(rec);
  return rec.find('stages', {}, { orderBy: [['position', 'asc']] });
}
export async function settings(rec: Records): Promise<typeof DEFAULT_SETTINGS> {
  const r = await rec.get('settings', 'main');
  return { ...DEFAULT_SETTINGS, ...obj(r?.value) } as typeof DEFAULT_SETTINGS;
}
export const settingsBody = z.object({ escalateAfterHours: z.number().int().min(1).max(168), lostReasons: z.array(z.string().trim().min(1).max(80)).max(20), whatsappSource: z.boolean() }).partial().strict();
export async function saveSettings(rec: Records, patch: z.infer<typeof settingsBody>, c: Ctx) {
  const next = { ...(await settings(rec)), ...patch };
  if (await rec.get('settings', 'main')) await rec.update('settings', { key: 'main' }, { value: next as Row[string] });
  else await rec.insert('settings', { key: 'main', value: next as Row[string] });
  await audit(rec, 'settings.update', null, actorOf(c), patch);
  return next;
}

async function nextNumber(rec: Records): Promise<string> {
  await rec.lock('seq:lead');
  const s = await rec.get('sequences', 'lead', { forUpdate: true });
  if (!s) { await rec.insert('sequences', { code: 'lead', prefix: 'LD-', next_value: 2, padding: 5 }); return 'LD-00001'; }
  await rec.update('sequences', { code: 'lead' }, { next_value: { inc: 1 } });
  return `${s.prefix}${String(s.next_value).padStart(Number(s.padding), '0')}`;
}

// ------------------------------------------------------------------ the business's own fields (dynamic form)
export const BUILTIN_FORM_FIELDS = ['name', 'phone', 'email', 'company', 'city', 'message'];
/** The "source" a form's leads carry (the Leads list filters and the assignment rules read it). */
export const FORM_SOURCES = ['form', 'website', 'instagram', 'facebook', 'whatsapp', 'qr', 'event', 'referral'] as const;
export const FIELD_TYPES = ['text', 'number', 'phone', 'email', 'dropdown', 'multiselect', 'date', 'photo', 'location', 'checkbox'] as const;
export const fieldBody = z.object({
  key: z.string().trim().regex(/^[a-z][a-z0-9_]{1,39}$/, 'Use lower-case letters, digits and _ (2-40), starting with a letter'),
  label: z.string().trim().min(1).max(80), type: z.enum(FIELD_TYPES), options: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  required: z.boolean().default(false), inList: z.boolean().default(false),
  // shown (and required) only when another field's answer matches; null = always
  showIf: condSchema.nullable().optional()
}).strict();
const RESERVED = new Set(['name', 'phone', 'email', 'company', 'city', 'message', 'product', 'value', 'tags', 'stage', 'source', '_extra']);
export async function listFields(rec: Records): Promise<Row[]> {
  return (await rec.find('fields', {}, { orderBy: [['position', 'asc']] })).filter((f) => !f.deleted_at);
}
export async function saveField(rec: Records, b: z.infer<typeof fieldBody>, c: Ctx) {
  if (RESERVED.has(b.key)) throw new HttpError(400, 'reserved_field', `"${b.key}" is a built-in lead field`);
  if ((b.type === 'dropdown' || b.type === 'multiselect') && !(b.options ?? []).length) throw new HttpError(400, 'options_required', 'A dropdown needs its choices');
  const cur = await rec.get('fields', b.key);
  const others = (await listFields(rec)).filter((f) => f.key !== b.key);
  const showIf = b.showIf === undefined ? (cur && !cur.deleted_at ? condOf(cur) : null) : b.showIf;
  if (showIf) {
    if (showIf.field === b.key) throw new HttpError(400, 'bad_condition', 'A field cannot depend on itself');
    if (!BUILTIN_FORM_FIELDS.includes(showIf.field) && !others.some((f) => f.key === showIf.field)) throw new HttpError(400, 'bad_condition', `Unknown field ${showIf.field} in the condition`);
    const loop = findCycle([...others, { key: b.key, show_if: showIf }]);
    if (loop) throw new HttpError(400, 'condition_loop', `These fields depend on each other in a circle: ${loop.join(' → ')}`);
  }
  const row = { key: b.key, label: b.label, type: b.type, options: (b.options ?? null) as Row[string], required: b.required, in_list: b.inList, show_if: (showIf ?? null) as Row[string], deleted_at: null };
  if (cur) await rec.update('fields', { key: b.key }, row);
  else await rec.insert('fields', { ...row, position: await rec.count('fields') });
  await audit(rec, 'field.save', b.key, actorOf(c), { type: b.type });
  return row;
}
export async function deleteField(rec: Records, key: string, c: Ctx) {
  const users = (await listFields(rec)).filter((f) => condOf(f)?.field === key);
  if (users.length) throw new HttpError(409, 'field_in_use', `${users.map((f) => f.label).join(', ')} ${users.length > 1 ? 'are' : 'is'} shown depending on this field: change ${users.length > 1 ? 'their conditions' : 'its condition'} first`);
  if (!(await rec.update('fields', { key }, { deleted_at: new Date() }))) throw notFound('Field');
  await audit(rec, 'field.delete', key, actorOf(c));
}
/** The business's own fields, checked and tidied (unknown keys kept in _extra by the mapping, never here). */
export function cleanCustom(fields: Row[], custom: Record<string, unknown>, requireAll = false, base: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const shown = visibleFields(fields, { ...base, ...custom });
  for (const f of fields) {
    const k = f.key as string, v = custom[k];
    if (!shown.has(k)) continue;                                    // hidden by its condition: its answer is dropped
    const empty = v == null || v === '' || (Array.isArray(v) && !v.length);
    if (empty) { if (requireAll && f.required) throw new HttpError(400, 'field_required', `${f.label} is required`); continue; }
    const opts = arr<string>(f.options);
    switch (f.type) {
      case 'number': { const n = Number(v); if (!Number.isFinite(n)) throw new HttpError(400, 'bad_field', `${f.label}: a number`); out[k] = n; break; }
      case 'checkbox': out[k] = v === true || v === 'true' || v === 'on' || v === '1' || v === 'yes'; break;
      case 'date': { const s = String(v); if (!/^\d{4}-\d{2}-\d{2}/.test(s)) throw new HttpError(400, 'bad_field', `${f.label}: a date (YYYY-MM-DD)`); out[k] = s.slice(0, 10); break; }
      case 'dropdown': { const s = String(v); if (opts.length && !opts.includes(s)) throw new HttpError(400, 'bad_field', `${f.label}: choose one of the choices`); out[k] = s; break; }
      case 'multiselect': { const list = (Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim()).filter(Boolean); if (opts.length && list.some((x) => !opts.includes(x))) throw new HttpError(400, 'bad_field', `${f.label}: choose from the choices`); out[k] = list.slice(0, 50); break; }
      case 'location': { const s = String(v).slice(0, 200); out[k] = s; break; }
      case 'photo': { const s = String(v); if (!/^https:\/\//.test(s)) throw new HttpError(400, 'bad_field', `${f.label}: a photo link (https)`); out[k] = s.slice(0, 500); break; }
      default: out[k] = String(v).slice(0, 1000);
    }
  }
  if (custom._extra && typeof custom._extra === 'object') out._extra = custom._extra;
  return out;
}

// ------------------------------------------------------------------ assignment rules
export interface TeamInfo { members: { userId: string; reportsTo: string | null; teamIds: string[]; active: boolean }[]; teams: { id: string; name: string; leadUserId: string | null }[] }
export const ruleBody = z.object({
  name: z.string().trim().min(1).max(80), enabled: z.boolean().default(true),
  conditions: z.object({ sources: z.array(z.string().max(30)).max(20).optional(), sourceIds: z.array(uuid).max(50).optional(), productIds: z.array(uuid).max(100).optional(),
    productWords: z.array(z.string().trim().min(1).max(60)).max(20).optional(), cities: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
    field: z.object({ key: z.string().max(40), values: z.array(z.string().max(80)).min(1).max(30) }).optional() }).strict().default({}),
  teamId: uuid.nullable().default(null), userIds: z.array(uuid).max(200).default([]), method: z.enum(['round_robin', 'least_load']).default('round_robin')
}).strict().refine((r) => r.teamId || r.userIds.length, 'Choose a team or people');

const lower = (s: unknown) => String(s ?? '').toLowerCase();
export function ruleMatches(cond: Record<string, unknown>, l: { source: string; sourceId?: string | null; productId?: string | null; productName?: string | null; city?: string | null; custom?: Record<string, unknown> }): boolean {
  const c = cond as z.infer<typeof ruleBody>['conditions'];
  if (c.sources?.length && !c.sources.includes(l.source)) return false;
  if (c.sourceIds?.length && !(l.sourceId && c.sourceIds.includes(l.sourceId))) return false;
  if (c.productIds?.length && !(l.productId && c.productIds.includes(l.productId))) return false;
  if (c.productWords?.length && !c.productWords.some((w) => lower(l.productName).includes(lower(w)))) return false;
  if (c.cities?.length && !c.cities.some((x) => lower(x) === lower(l.city))) return false;
  if (c.field) { const v = l.custom?.[c.field.key]; const vals = Array.isArray(v) ? v.map(String) : [String(v ?? '')]; if (!vals.some((x) => c.field!.values.includes(x))) return false; }
  return true;
}
/** People a rule hands leads to: its own list, else its team's active members except the TL. Sorted, so round-robin is stable. */
export function poolOf(rule: { team_id?: unknown; user_ids?: unknown }, team: TeamInfo): string[] {
  const own = arr<string>(rule.user_ids);
  const active = new Set(team.members.filter((m) => m.active).map((m) => m.userId));
  if (own.length) return [...new Set(own)].filter((u) => active.has(u)).sort();
  const tid = typeof rule.team_id === 'string' ? rule.team_id : null;
  if (!tid) return [];
  const t = team.teams.find((x) => x.id === tid);
  // the team lead (TL) hands out and checks; leads go to the other members (the TL only when nobody else is there)
  const all = team.members.filter((m) => m.active && m.teamIds.includes(tid)).map((m) => m.userId);
  const ids = all.filter((u) => u !== t?.leadUserId);
  if (!ids.length && t?.leadUserId && active.has(t.leadUserId)) ids.push(t.leadUserId);
  return [...new Set(ids)].sort();
}
async function openLoad(rec: Records, users: string[]): Promise<Map<string, number>> {
  const open = new Set((await stages(rec)).filter((s) => s.kind === 'open').map((s) => s.key as string));
  const rows = await rec.find('leads', { assigned_user_id: { in: users }, deleted_at: null });
  const m = new Map(users.map((u) => [u, 0]));
  for (const r of rows) if (open.has(r.stage as string)) m.set(r.assigned_user_id as string, (m.get(r.assigned_user_id as string) ?? 0) + 1);
  return m;
}
/** Who gets a new lead: the first enabled rule that matches (round-robin or least-loaded in its pool), else the source's default. */
export async function route(rec: Records, team: TeamInfo, l: Parameters<typeof ruleMatches>[1], defaults: { userId?: string | null; teamId?: string | null } = {}):
  Promise<{ userId: string | null; teamId: string | null; ruleId: string | null }> {
  const active = new Set(team.members.filter((m) => m.active).map((m) => m.userId));
  if (defaults.userId && active.has(defaults.userId)) return { userId: defaults.userId, teamId: defaults.teamId ?? null, ruleId: null };
  const rules = (await rec.find('rules', { enabled: true }, { orderBy: [['position', 'asc']] }));
  const candidates: { id: string | null; team_id: unknown; user_ids: unknown; method: unknown; last_user_id: unknown }[] = rules.filter((r) => ruleMatches(obj(r.conditions), l)) as never[];
  if (defaults.teamId) candidates.push({ id: null, team_id: defaults.teamId, user_ids: [], method: 'round_robin', last_user_id: null });
  for (const r of candidates) {
    const pool = poolOf(r, team);
    if (!pool.length) continue;
    let pick: string;
    if (r.method === 'least_load') {
      const load = await openLoad(rec, pool);
      const min = Math.min(...pool.map((u) => load.get(u) ?? 0));
      const tied = pool.filter((u) => (load.get(u) ?? 0) === min);
      const after = tied.find((u) => !r.last_user_id || u > String(r.last_user_id));
      pick = after ?? tied[0]!;
    } else {
      const i = r.last_user_id ? pool.indexOf(String(r.last_user_id)) : -1;
      pick = pool[(i + 1) % pool.length]!;
    }
    if (r.id) { await rec.lock(`rule:${r.id}`); await rec.update('rules', { id: r.id }, { last_user_id: pick }); }
    return { userId: pick, teamId: typeof r.team_id === 'string' ? r.team_id : null, ruleId: r.id };
  }
  return { userId: null, teamId: defaults.teamId ?? null, ruleId: null };
}

// ------------------------------------------------------------------ leads
const PUBLIC = ['id', 'number', 'name', 'phone', 'email', 'company', 'city', 'message', 'source', 'source_id', 'product_id', 'product_name', 'stage', 'lost_reason',
  'assigned_user_id', 'team_id', 'value', 'next_followup_at', 'last_activity_at', 'tags', 'custom', 'score', 'score_reason', 'customer_id', 'won_at', 'created_at', 'updated_at'] as const;
export const shape = (r: Row): Record<string, unknown> => Object.fromEntries(PUBLIC.map((k) => [k, k === 'tags' ? arr(r[k]) : k === 'custom' ? obj(r[k]) : r[k] ?? null]));

export const leadInput = z.object({
  name: z.string().trim().min(1).max(160), phone: z.string().max(30).nullable().optional(), email: z.string().max(254).nullable().optional(),
  company: z.string().trim().max(160).nullable().optional(), city: z.string().trim().max(80).nullable().optional(), message: z.string().max(2000).nullable().optional(),
  productId: uuid.nullable().optional(), productName: z.string().trim().max(160).nullable().optional(), stage: z.string().max(40).optional(),
  assignedUserId: uuid.nullable().optional(), teamId: uuid.nullable().optional(), value: z.coerce.number().min(0).max(1e12).nullable().optional(),
  nextFollowupAt: z.coerce.date().nullable().optional(), tags: z.array(z.string().trim().min(1).max(40)).max(10).optional(), custom: z.record(z.string(), z.any()).optional()
}).strict();
export type LeadInput = z.infer<typeof leadInput>;

/** Same person again (phone or email), and not closed: the old lead gets "came again" instead of a new one. */
async function findDuplicate(rec: Records, phone: string | null, email: string | null): Promise<Row | undefined> {
  const won = new Set((await stages(rec)).filter((s) => s.kind !== 'open').map((s) => s.key as string));
  for (const [col, v] of [['phone', phone], ['email', email]] as const) {
    if (!v) continue;
    const hit = (await rec.find('leads', { [col]: v, deleted_at: null }, { orderBy: [['created_at', 'desc']], limit: 5 }));
    const open = hit.find((r) => !won.has(r.stage as string));
    if (open) return open;
    if (hit[0] && hit[0].won_at == null && Date.now() - new Date(hit[0].updated_at as string).getTime() < 30 * 86400_000) return hit[0];   // lost lately: same lead, reopened by "came again"
  }
  return undefined;
}

export interface Incoming { source: string; sourceId?: string | null; data: IncomingLead; requireFields?: boolean; defaults?: { userId?: string | null; teamId?: string | null; productId?: string | null; stage?: string | null } }
export interface CreateResult { lead: Record<string, unknown>; duplicate: boolean; assignedTo: string | null }

/**
 * One lead in, from any source or a person: dedupe (phone / email), route (rules → source default), number, activity,
 * event. A person adding by hand may pick the owner (needs leads.assign for someone else).
 */
export async function createLead(t: RecordsTx, inc: Incoming, c: Ctx, team: TeamInfo, by: { app?: string } = {}): Promise<CreateResult> {
  const { rec } = t;
  const d = inc.data;
  const phone = d.phone ?? null, email = d.email ?? null;
  if (!d.name && !phone && !email) throw new HttpError(400, 'empty_lead', 'A lead needs a name, phone or email');
  const fields = await listFields(rec);
  const custom = cleanCustom(fields, d.custom ?? {}, !!inc.requireFields, { name: d.name, phone, email, company: d.company, city: d.city, message: d.message });
  const now = d.at && !Number.isNaN(d.at.getTime()) && d.at.getTime() < Date.now() + 60_000 ? d.at : new Date();
  if (d.sourceRef) {
    const seen = (await rec.find('leads', { source_ref: d.sourceRef }, { limit: 3 })).find((r) => r.source === inc.source);
    if (seen) return { lead: shape(seen), duplicate: true, assignedTo: (seen.assigned_user_id as string) ?? null };   // the same provider lead again (retry): nothing new
  }
  const dup = await findDuplicate(rec, phone, email);
  if (dup) {
    const fill: Row = { last_activity_at: new Date(), updated_at: new Date() };
    for (const [k, v] of [['email', email], ['phone', phone], ['company', d.company], ['city', d.city]] as const) if (v && !dup[k]) fill[k] = v;
    const st = await stages(rec);
    if (st.find((s) => s.key === dup.stage)?.kind === 'lost') { fill.stage = st.find((s) => s.kind === 'open')!.key as string; fill.lost_reason = null; }
    await rec.update('leads', { id: dup.id as string }, fill);
    await rec.insert('activities', { id: uuidv7(), lead_id: dup.id as string, kind: 'again', body: d.message ?? null, detail: { source: inc.source, product: d.productName ?? null } as Row[string], by_user: c.userId ?? null, at: new Date() });
    const row = (await rec.get('leads', dup.id as string))!;
    await t.publish('lead.updated', { leadId: dup.id, again: true, source: inc.source });
    return { lead: shape(row), duplicate: true, assignedTo: (row.assigned_user_id as string) ?? null };
  }
  const st = await stages(rec);
  const stage = inc.defaults?.stage && st.some((s) => s.key === inc.defaults!.stage) ? inc.defaults.stage : (st.find((s) => s.kind === 'open')?.key as string);
  const productId = d.productId ?? inc.defaults?.productId ?? null;
  const routed = await route(rec, team, { source: inc.source, sourceId: inc.sourceId, productId, productName: d.productName, city: d.city, custom }, inc.defaults);
  const id = uuidv7();
  const row: Row = {
    id, number: await nextNumber(rec), name: d.name || phone || email || 'Lead', phone, email, company: d.company ?? null, city: d.city ?? null, message: d.message ?? null,
    source: inc.source, source_id: inc.sourceId ?? null, source_ref: d.sourceRef ?? null, product_id: productId, product_name: d.productName ?? null, stage, lost_reason: null,
    assigned_user_id: routed.userId, team_id: routed.teamId, value: d.value ?? null, next_followup_at: null, followup_escalated_at: null, last_activity_at: now,
    tags: (d.tags ?? []) as Row[string], custom: custom as Row[string], score: null, score_reason: null, customer_id: null, won_at: null,
    created_by: actorOf(c, by.app), created_at: now, updated_at: now, deleted_at: null
  };
  await rec.insert('leads', row);
  await rec.insert('activities', { id: uuidv7(), lead_id: id, kind: 'created', body: d.message ?? null, detail: { source: inc.source, rule: routed.ruleId } as Row[string], by_user: c.userId ?? null, at: now });
  if (routed.userId) await rec.insert('activities', { id: uuidv7(), lead_id: id, kind: 'assigned', body: null, detail: { to: routed.userId, by: routed.ruleId ? 'rule' : 'source' } as Row[string], by_user: null, at: now });
  await t.publish('lead.created', { leadId: id, number: row.number, source: inc.source, assignedUserId: routed.userId });
  return { lead: shape(row), duplicate: false, assignedTo: routed.userId };
}

/** A lead added by a person on the screen. */
export async function createManual(t: RecordsTx, b: LeadInput, c: Ctx, team: TeamInfo): Promise<CreateResult> {
  need(c, 'leads.write');
  const own = b.assignedUserId ?? (c.userId && visibleUsers(c, 'leads') ? c.userId : undefined);
  if (b.assignedUserId && b.assignedUserId !== c.userId) { need(c, 'leads.assign'); if (!seesUser(c, b.assignedUserId, 'leads')) throw new HttpError(403, 'forbidden', 'You can give leads only to people in your team'); }
  const phone = b.phone ? normPhone(b.phone) : null, email = b.email ? normEmail(b.email) : null;
  if (b.phone && !phone) throw new HttpError(400, 'bad_phone', 'Phone number looks wrong');
  if (b.email && !email) throw new HttpError(400, 'bad_email', 'Email looks wrong');
  const r = await createLead(t, { source: 'manual', requireFields: true, data: { name: b.name, phone, email, company: b.company, city: b.city, message: b.message, productId: b.productId, productName: b.productName, value: b.value != null ? b.value.toFixed(2) : null, tags: b.tags, custom: b.custom },
    defaults: { userId: own ?? null, teamId: b.teamId ?? null, stage: b.stage ?? null } }, c, team);
  if (b.nextFollowupAt && !r.duplicate) await t.rec.update('leads', { id: r.lead.id as string }, { next_followup_at: b.nextFollowupAt });
  return r;
}

export interface LeadQuery { q?: string; stage?: string; source?: string; assignedTo?: string; teamId?: string; due?: boolean; unassigned?: boolean; limit: number; offset: number }
export async function listLeads(rec: Records, q: LeadQuery, c: Ctx) {
  need(c, 'leads.read');
  const where: Record<string, unknown> = { deleted_at: null };
  if (q.stage) where.stage = q.stage;
  if (q.source) where.source = q.source;
  if (q.assignedTo) where.assigned_user_id = q.assignedTo;
  if (q.unassigned) where.assigned_user_id = null;
  if (q.teamId) where.team_id = q.teamId;
  let rows = (await rec.find('leads', where as never)).filter((r) => seesLead(c, r));
  if (q.due) { const now = Date.now(); rows = rows.filter((r) => r.next_followup_at && new Date(r.next_followup_at as string).getTime() <= now); }
  if (q.q) {
    const s = q.q.toLowerCase(), digits = q.q.replace(/\D/g, '');
    rows = rows.filter((r) => [r.name, r.company, r.email, r.number, r.city, r.product_name].some((x) => lower(x).includes(s)) || (digits.length >= 4 && String(r.phone ?? '').includes(digits)));
  }
  const counts: Record<string, { count: number; value: string }> = {};
  for (const r of rows) { const k = r.stage as string; const cur = counts[k] ?? (counts[k] = { count: 0, value: '0.00' }); cur.count++; cur.value = (Number(cur.value) + Number(r.value ?? 0)).toFixed(2); }
  rows.sort((a, b) => new Date(b.last_activity_at as string).getTime() - new Date(a.last_activity_at as string).getTime() || String(b.id).localeCompare(String(a.id)));
  return { data: rows.slice(q.offset, q.offset + q.limit).map(shape), total: rows.length, stages: counts };
}

export async function getLead(rec: Records, id: string, c: Ctx) {
  need(c, 'leads.read');
  const r = await rec.get('leads', id);
  if (!r || r.deleted_at || !seesLead(c, r)) throw notFound();
  const acts = await rec.find('activities', { lead_id: id }, { orderBy: [['at', 'desc']], limit: 200 });
  const out: Record<string, unknown> & { activities: { id: unknown; kind: string; body: string | null; detail: Record<string, unknown>; byUser: string | null; at: unknown }[] } =
    { ...shape(r), activities: acts.map((a) => ({ id: a.id, kind: String(a.kind), body: (a.body as string) ?? null, detail: obj(a.detail), byUser: (a.by_user as string) ?? null, at: a.at })) };
  return out;
}

export const leadPatch = leadInput.partial().extend({ lostReason: z.string().trim().max(120).nullable().optional(), score: z.enum(['hot', 'warm', 'cold']).nullable().optional(), scoreReason: z.string().max(300).nullable().optional() }).strict();
const COLS: Record<string, string> = { name: 'name', company: 'company', city: 'city', message: 'message', productId: 'product_id', productName: 'product_name', teamId: 'team_id',
  nextFollowupAt: 'next_followup_at', tags: 'tags', lostReason: 'lost_reason', score: 'score', scoreReason: 'score_reason' };

/** Changes to a lead: fields, stage (Lost needs a reason), owner (leads.assign, within the person's team), follow-up. */
export async function updateLead(t: RecordsTx, id: string, p: z.infer<typeof leadPatch>, c: Ctx, team: TeamInfo) {
  need(c, 'leads.write');
  const { rec } = t;
  const cur = await rec.get('leads', id, { forUpdate: true });
  if (!cur || cur.deleted_at || !seesLead(c, cur)) throw notFound();
  const patch: Row = { updated_at: new Date(), last_activity_at: new Date() };
  const acts: Row[] = [];
  for (const [k, col] of Object.entries(COLS)) if ((p as Record<string, unknown>)[k] !== undefined) patch[col] = (p as Record<string, unknown>)[k] as Row[string];
  if (p.phone !== undefined) { const v = p.phone ? normPhone(p.phone) : null; if (p.phone && !v) throw new HttpError(400, 'bad_phone', 'Phone number looks wrong'); patch.phone = v; }
  if (p.email !== undefined) { const v = p.email ? normEmail(p.email) : null; if (p.email && !v) throw new HttpError(400, 'bad_email', 'Email looks wrong'); patch.email = v; }
  if (p.value !== undefined) patch.value = p.value == null ? null : p.value.toFixed(2);
  if (p.custom !== undefined) {
    const base = Object.fromEntries(['name', 'phone', 'email', 'company', 'city', 'message'].map((k) => [k, patch[k] !== undefined ? patch[k] : cur[k]]));
    patch.custom = cleanCustom(await listFields(rec), { ...obj(cur.custom), ...p.custom }, true, base) as Row[string];
  }
  if (p.nextFollowupAt !== undefined) { patch.followup_escalated_at = null; acts.push({ kind: 'followup', body: null, detail: { at: p.nextFollowupAt } }); }
  if (p.stage !== undefined && p.stage !== cur.stage) {
    const st = (await stages(rec)).find((s) => s.key === p.stage);
    if (!st) throw new HttpError(400, 'bad_stage', 'No such stage');
    if (st.kind === 'lost' && !(p.lostReason ?? cur.lost_reason)) throw new HttpError(400, 'lost_reason_required', 'Say why it was lost');
    if (st.kind === 'won' && !cur.won_at) patch.won_at = new Date();
    if (st.kind !== 'lost') patch.lost_reason = null;
    if (st.kind !== 'open') patch.next_followup_at = null;
    patch.stage = p.stage;
    acts.push({ kind: st.kind === 'won' ? 'won' : st.kind === 'lost' ? 'lost' : 'stage', body: st.kind === 'lost' ? (p.lostReason ?? (cur.lost_reason as string)) : null, detail: { from: cur.stage, to: p.stage } });
  }
  if (p.assignedUserId !== undefined && p.assignedUserId !== cur.assigned_user_id) {
    need(c, 'leads.assign');
    if (p.assignedUserId && !seesUser(c, p.assignedUserId, 'leads')) throw new HttpError(403, 'forbidden', 'You can give leads only to people in your team');
    if (p.assignedUserId && !team.members.some((m) => m.userId === p.assignedUserId && m.active)) throw new HttpError(400, 'not_a_member', 'That person is not active in this business');
    patch.assigned_user_id = p.assignedUserId;
    patch.followup_escalated_at = null;
    acts.push({ kind: 'assigned', body: null, detail: { from: cur.assigned_user_id ?? null, to: p.assignedUserId } });
  }
  await rec.update('leads', { id }, patch);
  for (const a of acts) await rec.insert('activities', { id: uuidv7(), lead_id: id, kind: a.kind as string, body: (a.body ?? null) as Row[string], detail: (a.detail ?? null) as Row[string], by_user: c.userId ?? null, at: new Date() });
  const row = (await rec.get('leads', id))!;
  await t.publish(patch.won_at ? 'lead.won' : 'lead.updated', { leadId: id, fields: Object.keys(p) });
  return shape(row);
}

export const activityBody = z.object({ kind: z.enum(['note', 'call', 'whatsapp', 'email', 'meeting']), body: z.string().trim().min(1).max(4000), nextFollowupAt: z.coerce.date().nullable().optional() }).strict();
export async function addActivity(t: RecordsTx, id: string, b: z.infer<typeof activityBody>, c: Ctx) {
  need(c, 'leads.write');
  const cur = await t.rec.get('leads', id);
  if (!cur || cur.deleted_at || !seesLead(c, cur)) throw notFound();
  const at = new Date();
  await t.rec.insert('activities', { id: uuidv7(), lead_id: id, kind: b.kind, body: b.body, detail: null, by_user: c.userId ?? null, at });
  const patch: Row = { last_activity_at: at, updated_at: at };
  if (b.nextFollowupAt !== undefined) { patch.next_followup_at = b.nextFollowupAt; patch.followup_escalated_at = null; }
  await t.rec.update('leads', { id }, patch);
  return { ok: true };
}

export async function deleteLead(t: RecordsTx, id: string, c: Ctx) {
  need(c, 'leads.write');
  const cur = await t.rec.get('leads', id);
  if (!cur || cur.deleted_at || !seesLead(c, cur)) throw notFound();
  await t.rec.update('leads', { id }, { deleted_at: new Date(), updated_at: new Date() });
  await audit(t.rec, 'lead.delete', id, actorOf(c));
}

// ------------------------------------------------------------------ stages (the business's pipeline)
export const stagesBody = z.array(z.object({ key: z.string().trim().regex(/^[a-z][a-z0-9_]{1,29}$/), label: z.string().trim().min(1).max(40), kind: z.enum(['open', 'won', 'lost']), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional() })).min(3).max(15);
export async function saveStages(rec: Records, list: z.infer<typeof stagesBody>, c: Ctx) {
  if (!list.some((s) => s.kind === 'open') || list.filter((s) => s.kind === 'won').length !== 1 || list.filter((s) => s.kind === 'lost').length !== 1)
    throw new HttpError(400, 'bad_stages', 'Keep at least one open stage, and exactly one Won and one Lost stage');
  if (new Set(list.map((s) => s.key)).size !== list.length) throw new HttpError(400, 'bad_stages', 'Two stages have the same key');
  const cur = await stages(rec);
  const keep = new Set(list.map((s) => s.key));
  for (const s of cur) if (!keep.has(s.key as string) && (await rec.count('leads', { stage: s.key as string, deleted_at: null }))) throw new HttpError(409, 'stage_in_use', `Move the leads out of "${s.label}" first`);
  for (const s of cur) if (!keep.has(s.key as string)) await rec.delete('stages', { key: s.key as string });
  for (const [i, s] of list.entries()) {
    const row = { key: s.key, label: s.label, kind: s.kind, color: s.color ?? null, position: i };
    if (cur.some((x) => x.key === s.key)) await rec.update('stages', { key: s.key }, row); else await rec.insert('stages', row);
  }
  await audit(rec, 'stages.save', null, actorOf(c), { count: list.length });
  return stages(rec);
}

// ------------------------------------------------------------------ forms (made of the fields)
export const formBody = z.object({
  name: z.string().trim().min(1).max(80), title: z.string().trim().max(120).nullable().default(null), intro: z.string().trim().max(500).nullable().default(null),
  thankYou: z.string().trim().max(300).nullable().default(null), fieldKeys: z.array(z.string().max(40)).max(40).default([]), public: z.boolean().default(true), productId: uuid.nullable().default(null),
  // what a lead from this form gets: its source name, person / team (else the assignment rules), first stage
  source: z.enum(FORM_SOURCES).default('form'), userId: uuid.nullable().default(null), teamId: uuid.nullable().default(null), stage: z.string().max(40).nullable().default(null),
  productName: z.string().trim().max(160).nullable().default(null)
}).strict();
export const formOut = (f: Row) => { const cfg = obj(f.config); return { ...f, field_keys: arr<string>(f.field_keys), public: !!f.public, source: (cfg.source as string) ?? 'form', userId: (cfg.userId as string) ?? null, teamId: (cfg.teamId as string) ?? null, stage: (cfg.stage as string) ?? null, productName: (cfg.productName as string) ?? null }; };
export async function saveForm(rec: Records, id: string | null, b: z.infer<typeof formBody>, c: Ctx) {
  const fields = await listFields(rec);
  const own = new Set(fields.map((f) => f.key as string));
  for (const k of b.fieldKeys) if (!BUILTIN_FORM_FIELDS.includes(k) && !own.has(k)) throw new HttpError(400, 'bad_field', `Unknown field ${k}`);
  const keys = [...new Set(b.fieldKeys.length ? b.fieldKeys : ['name', 'phone', 'message'])];
  // a field shown "only if X …" needs X on the same form (else nobody could ever see it)
  for (const k of keys) {
    const cond = condOf(fields.find((f) => f.key === k) ?? {});
    if (cond && !keys.includes(cond.field)) {
      const lab = (x: string) => (fields.find((f) => f.key === x)?.label as string) ?? x;
      throw new HttpError(400, 'condition_field_missing', `${lab(k)} is shown only by ${lab(cond.field)}: add ${lab(cond.field)} to the form too`);
    }
  }
  if (b.stage && !(await stages(rec)).some((s) => s.key === b.stage)) throw new HttpError(400, 'bad_stage', 'No such stage');
  const config = { source: b.source, userId: b.userId, teamId: b.teamId, stage: b.stage, productName: b.productName };
  const row = { name: b.name, title: b.title, intro: b.intro, thank_you: b.thankYou, field_keys: keys as Row[string], public: b.public, product_id: b.productId, config: config as Row[string], updated_at: new Date() };
  if (id) { if (!(await rec.update('forms', { id }, row))) throw notFound('Form'); }
  else { id = uuidv7(); await rec.insert('forms', { id, ...row, created_at: new Date() }); }
  await audit(rec, 'form.save', id, actorOf(c));
  return { id, ...row };
}

// ------------------------------------------------------------------ public endpoints: a small per-minute limit
export async function overLimit(rec: Records, key: string, perMinute: number, now = new Date()): Promise<boolean> {
  const minute = `${key}:${Math.floor(now.getTime() / 60_000)}`;
  await rec.lock(`hit:${key}`);
  const cur = await rec.get('hits', minute);
  if (cur) { if (Number(cur.count) >= perMinute) return true; await rec.update('hits', { id: minute }, { count: { inc: 1 } }); }
  else {
    await rec.insert('hits', { id: minute, count: 1, at: now });
    await rec.delete('hits', { at: { lt: new Date(now.getTime() - 10 * 60_000) } });   // keep the table tiny
  }
  return false;
}

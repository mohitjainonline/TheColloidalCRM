import { z } from 'zod';
import { HttpError, seesUser, switchOn, uuidv7, visibleUsers, type Records, type RecordsTx, type Row, type VisSubject } from '@crm/app-sdk';

/**
 * Tickets on the portable records API (Postgres, MySQL, a Google Sheet alike).
 * Who sees a ticket ("Kya dikhe" → Helpdesk, N1b): its assigned person must be in the person's visible set; a ticket
 * nobody has yet is seen only by those who see everyone or have the switch "helpdesk_unassigned". A call with no person
 * (WhatsApp, the web form, the worker) has no limit here.
 */
export type Ctx = VisSubject;
const uuid = z.string().uuid();
export const notFound = (what = 'Ticket') => new HttpError(404, 'not_found', `${what} not found`);
export const can = (c: Ctx, p: string) => !c.userId || c.perms.includes('*') || c.perms.includes(p);
export const need = (c: Ctx, p: string) => { if (!can(c, p)) throw new HttpError(403, 'forbidden', `Needs permission ${p}`); };
export const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : typeof v === 'string' && v ? (JSON.parse(v) as T[]) : []);
export const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : typeof v === 'string' && v ? JSON.parse(v) as Record<string, unknown> : {});
const lower = (s: unknown) => String(s ?? '').toLowerCase();
const actorOf = (c: Ctx, app?: string) => c.userId ?? (app ? `app:${app}` : null);

export function seesTicket(c: Ctx, t: Row): boolean {
  if (!c.userId) return true;
  const owner = typeof t.assigned_user_id === 'string' ? t.assigned_user_id : null;
  if (!owner) return !visibleUsers(c, 'helpdesk') || switchOn(c, 'helpdesk_unassigned');
  return seesUser(c, owner, 'helpdesk');
}

export function normPhone(v: unknown, cc = '91'): string | null {
  if (v == null) return null;
  const s = String(v).trim(); if (!s) return null;
  let d = s.replace(/\D/g, ''); if (!d) return null;
  if (s.startsWith('+')) return d.length >= 8 && d.length <= 15 ? `+${d}` : null;
  if (d.startsWith('00')) { d = d.slice(2); return d.length >= 8 && d.length <= 15 ? `+${d}` : null; }
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) return `+${cc}${d}`;
  if (d.length === 12 && d.startsWith(cc)) return `+${d}`;
  return d.length >= 8 && d.length <= 15 ? `+${d}` : null;
}
export function normEmail(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 254 ? s : null;
}

async function audit(rec: Records, action: string, entityId: string | null, actor: string | null, detail?: unknown) {
  await rec.insert('audit', { id: uuidv7(), action, entity_id: entityId, actor, detail: (detail ?? null) as Row[string], created_at: new Date() });
}

// ------------------------------------------------------------------ setup: categories (with SLA), settings
export const DEFAULT_CATEGORIES = [
  { key: 'delivery', label: 'Delivery', first_reply_hours: 4, solve_hours: 48 },
  { key: 'quality', label: 'Quality / damage', first_reply_hours: 4, solve_hours: 72 },
  { key: 'billing', label: 'Billing / payment', first_reply_hours: 8, solve_hours: 72 },
  { key: 'return', label: 'Return / replacement', first_reply_hours: 8, solve_hours: 120 },
  { key: 'question', label: 'Question', first_reply_hours: 8, solve_hours: 48 },
  { key: 'other', label: 'Other', first_reply_hours: 24, solve_hours: 120 }];
/**
 * Defaults (autopilot, owner-decisions.md): feedback after a solved ticket and after a delivered order are ON but send
 * nothing until the business picks an approved WhatsApp template for them; NPS and the Google review request are OFF;
 * the WhatsApp keyword is empty (only the "Make ticket" button makes tickets from chats).
 */
export const DEFAULT_SETTINGS = {
  csatTicket: true, csatOrder: true, csatTemplateId: null as string | null, ratingScale: 'five' as 'five' | 'thumbs',
  npsEnabled: false, npsTemplateId: null as string | null, npsEveryDays: 90,
  reviewEnabled: false, reviewLink: null as string | null,
  whatsappKeywords: [] as string[], mailWords: [] as string[],
  badRatingCategory: 'quality', closeAfterDays: 7
};
export type Settings = typeof DEFAULT_SETTINGS;
export const settingsBody = z.object({
  csatTicket: z.boolean(), csatOrder: z.boolean(), csatTemplateId: z.string().regex(/^\d{1,30}$/).nullable(), ratingScale: z.enum(['five', 'thumbs']),
  npsEnabled: z.boolean(), npsTemplateId: z.string().regex(/^\d{1,30}$/).nullable(), npsEveryDays: z.number().int().min(30).max(365),
  reviewEnabled: z.boolean(), reviewLink: z.string().url().max(300).refine((u) => u.startsWith('https://'), 'An https link').nullable(),
  whatsappKeywords: z.array(z.string().trim().toLowerCase().min(3).max(40)).max(20), mailWords: z.array(z.string().trim().toLowerCase().min(3).max(60)).max(20),
  badRatingCategory: z.string().max(40), closeAfterDays: z.number().int().min(1).max(60)
}).partial().strict();

export async function ensureSetup(rec: Records): Promise<void> {
  if (await rec.count('categories')) return;
  await rec.lock('helpdesk:setup');
  if (await rec.count('categories')) return;
  for (const [i, c] of DEFAULT_CATEGORIES.entries()) await rec.insertIfAbsent('categories', { ...c, team_id: null, position: i, deleted_at: null });
}
export async function categories(rec: Records): Promise<Row[]> {
  await ensureSetup(rec);
  return (await rec.find('categories', {}, { orderBy: [['position', 'asc']] })).filter((c) => !c.deleted_at);
}
export async function settings(rec: Records): Promise<Settings> {
  const r = await rec.get('settings', 'main');
  return { ...DEFAULT_SETTINGS, ...obj(r?.value) } as Settings;
}
export async function saveSettings(rec: Records, patch: z.infer<typeof settingsBody>, c: Ctx) {
  const next = { ...(await settings(rec)), ...patch };
  if (await rec.get('settings', 'main')) await rec.update('settings', { key: 'main' }, { value: next as Row[string] });
  else await rec.insert('settings', { key: 'main', value: next as Row[string] });
  await audit(rec, 'settings.update', null, actorOf(c), Object.keys(patch));
  return next;
}
export const categoriesBody = z.array(z.object({
  key: z.string().trim().regex(/^[a-z][a-z0-9_]{1,29}$/), label: z.string().trim().min(1).max(60),
  firstReplyHours: z.number().int().min(1).max(720), solveHours: z.number().int().min(1).max(2160), teamId: uuid.nullable().default(null)
})).min(1).max(30);
export async function saveCategories(rec: Records, list: z.infer<typeof categoriesBody>, c: Ctx) {
  if (new Set(list.map((x) => x.key)).size !== list.length) throw new HttpError(400, 'bad_categories', 'Two categories have the same key');
  for (const x of list) if (x.solveHours < x.firstReplyHours) throw new HttpError(400, 'bad_sla', `${x.label}: "solved within" must be at least the first-reply time`);
  const cur = await categories(rec);
  const keep = new Set(list.map((x) => x.key));
  for (const x of cur) if (!keep.has(x.key as string)) await rec.update('categories', { key: x.key as string }, { deleted_at: new Date() });   // old tickets keep their category
  for (const [i, x] of list.entries()) {
    const row = { key: x.key, label: x.label, first_reply_hours: x.firstReplyHours, solve_hours: x.solveHours, team_id: x.teamId, position: i, deleted_at: null };
    if (await rec.get('categories', x.key)) await rec.update('categories', { key: x.key }, row); else await rec.insert('categories', row);
  }
  await audit(rec, 'categories.save', null, actorOf(c), { count: list.length });
  return categories(rec);
}

async function nextNumber(rec: Records): Promise<string> {
  await rec.lock('seq:ticket');
  const s = await rec.get('sequences', 'ticket', { forUpdate: true });
  if (!s) { await rec.insert('sequences', { code: 'ticket', prefix: 'TK-', next_value: 2, padding: 5 }); return 'TK-00001'; }
  await rec.update('sequences', { code: 'ticket' }, { next_value: { inc: 1 } });
  return `${s.prefix}${String(s.next_value).padStart(Number(s.padding), '0')}`;
}

// ------------------------------------------------------------------ the business's own fields (like Leads)
export const FIELD_TYPES = ['text', 'number', 'dropdown', 'date', 'checkbox'] as const;
export const fieldBody = z.object({
  key: z.string().trim().regex(/^[a-z][a-z0-9_]{1,39}$/, 'Use lower-case letters, digits and _ (2-40), starting with a letter'),
  label: z.string().trim().min(1).max(80), type: z.enum(FIELD_TYPES), options: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  required: z.boolean().default(false), inList: z.boolean().default(false)
}).strict();
const RESERVED = new Set(['name', 'phone', 'email', 'title', 'message', 'category', 'priority', 'order_no', 'status', 'website']);
export async function listFields(rec: Records): Promise<Row[]> { return (await rec.find('fields', {}, { orderBy: [['position', 'asc']] })).filter((f) => !f.deleted_at); }
export async function saveField(rec: Records, b: z.infer<typeof fieldBody>, c: Ctx) {
  if (RESERVED.has(b.key)) throw new HttpError(400, 'reserved_field', `"${b.key}" is a built-in ticket field`);
  if (b.type === 'dropdown' && !(b.options ?? []).length) throw new HttpError(400, 'options_required', 'A dropdown needs its choices');
  const row = { key: b.key, label: b.label, type: b.type, options: (b.options ?? null) as Row[string], required: b.required, in_list: b.inList, deleted_at: null };
  if (await rec.get('fields', b.key)) await rec.update('fields', { key: b.key }, row); else await rec.insert('fields', { ...row, position: await rec.count('fields') });
  await audit(rec, 'field.save', b.key, actorOf(c), { type: b.type });
  return row;
}
export function cleanCustom(fields: Row[], custom: Record<string, unknown>, requireAll = false): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const k = f.key as string, v = custom[k];
    if (v == null || v === '') { if (requireAll && f.required) throw new HttpError(400, 'field_required', `${f.label} is required`); continue; }
    const opts = arr<string>(f.options);
    switch (f.type) {
      case 'number': { const x = Number(v); if (!Number.isFinite(x)) throw new HttpError(400, 'bad_field', `${f.label}: a number`); out[k] = x; break; }
      case 'checkbox': out[k] = v === true || v === 'true' || v === 'on' || v === 'yes' || v === '1'; break;
      case 'date': { const s = String(v); if (!/^\d{4}-\d{2}-\d{2}/.test(s)) throw new HttpError(400, 'bad_field', `${f.label}: a date (YYYY-MM-DD)`); out[k] = s.slice(0, 10); break; }
      case 'dropdown': { const s = String(v); if (opts.length && !opts.includes(s)) throw new HttpError(400, 'bad_field', `${f.label}: choose one of the choices`); out[k] = s; break; }
      default: out[k] = String(v).slice(0, 1000);
    }
  }
  return out;
}

// ------------------------------------------------------------------ assignment (category / product words / source → team; round-robin or least busy)
export interface TeamInfo { members: { userId: string; reportsTo: string | null; teamIds: string[]; active: boolean }[]; teams: { id: string; name: string; leadUserId: string | null }[] }
export const ruleBody = z.object({
  name: z.string().trim().min(1).max(80), enabled: z.boolean().default(true),
  conditions: z.object({ categories: z.array(z.string().max(40)).max(30).optional(), sources: z.array(z.enum(['manual', 'whatsapp', 'email', 'form', 'feedback'])).max(5).optional(),
    priorities: z.array(z.enum(['low', 'normal', 'high', 'urgent'])).max(4).optional(), words: z.array(z.string().trim().min(1).max(60)).max(20).optional() }).strict().default({}),
  teamId: uuid.nullable().default(null), userIds: z.array(uuid).max(200).default([]), method: z.enum(['round_robin', 'least_load']).default('round_robin')
}).strict().refine((r) => r.teamId || r.userIds.length, 'Choose a team or people');
export interface RouteInput { category: string; source: string; priority: string; text: string }
export function ruleMatches(cond: Record<string, unknown>, t: RouteInput): boolean {
  const c = cond as z.infer<typeof ruleBody>['conditions'];
  if (c.categories?.length && !c.categories.includes(t.category)) return false;
  if (c.sources?.length && !c.sources.includes(t.source as never)) return false;
  if (c.priorities?.length && !c.priorities.includes(t.priority as never)) return false;
  if (c.words?.length && !c.words.some((w) => lower(t.text).includes(lower(w)))) return false;
  return true;
}
/** People a rule (or a category's team) hands tickets to: its own list, else its team's active members except the TL. */
export function poolOf(rule: { team_id?: unknown; user_ids?: unknown }, team: TeamInfo): string[] {
  const active = new Set(team.members.filter((m) => m.active).map((m) => m.userId));
  const own = arr<string>(rule.user_ids);
  if (own.length) return [...new Set(own)].filter((u) => active.has(u)).sort();
  const tid = typeof rule.team_id === 'string' ? rule.team_id : null;
  if (!tid) return [];
  const t = team.teams.find((x) => x.id === tid);
  const ids = team.members.filter((m) => m.active && m.teamIds.includes(tid) && m.userId !== t?.leadUserId).map((m) => m.userId);
  if (!ids.length && t?.leadUserId && active.has(t.leadUserId)) ids.push(t.leadUserId);
  return [...new Set(ids)].sort();
}
async function openLoad(rec: Records, users: string[]): Promise<Map<string, number>> {
  const rows = await rec.find('tickets', { assigned_user_id: { in: users }, deleted_at: null });
  const m = new Map(users.map((u) => [u, 0]));
  for (const r of rows) if (r.status !== 'resolved' && r.status !== 'closed') m.set(r.assigned_user_id as string, (m.get(r.assigned_user_id as string) ?? 0) + 1);
  return m;
}
export async function route(rec: Records, team: TeamInfo, t: RouteInput, defaults: { userId?: string | null; teamId?: string | null } = {}): Promise<{ userId: string | null; teamId: string | null; ruleId: string | null }> {
  const active = new Set(team.members.filter((m) => m.active).map((m) => m.userId));
  if (defaults.userId && active.has(defaults.userId)) return { userId: defaults.userId, teamId: defaults.teamId ?? null, ruleId: null };
  const rules = await rec.find('rules', { enabled: true }, { orderBy: [['position', 'asc']] });
  const cand: { id: string | null; team_id: unknown; user_ids: unknown; method: unknown; last_user_id: unknown }[] = rules.filter((r) => ruleMatches(obj(r.conditions), t)) as never[];
  // the category's own team comes after the rules (round-robin, its turn kept in settings)
  const cat = (await categories(rec)).find((x) => x.key === t.category);
  if (cat?.team_id) { const turn = await rec.get('settings', `turn:${t.category}`); cand.push({ id: null, team_id: cat.team_id, user_ids: [], method: 'round_robin', last_user_id: obj(turn?.value).last ?? null }); }
  if (defaults.teamId) cand.push({ id: null, team_id: defaults.teamId, user_ids: [], method: 'round_robin', last_user_id: null });
  for (const r of cand) {
    const pool = poolOf(r, team);
    if (!pool.length) continue;
    let pick: string;
    if (r.method === 'least_load') {
      const load = await openLoad(rec, pool);
      const min = Math.min(...pool.map((u) => load.get(u) ?? 0));
      const tied = pool.filter((u) => (load.get(u) ?? 0) === min);
      pick = tied.find((u) => !r.last_user_id || u > String(r.last_user_id)) ?? tied[0]!;
    } else {
      const i = r.last_user_id ? pool.indexOf(String(r.last_user_id)) : -1;
      pick = pool[(i + 1) % pool.length]!;
    }
    if (r.id) { await rec.lock(`rule:${r.id}`); await rec.update('rules', { id: r.id }, { last_user_id: pick }); }
    else if (cat?.team_id && r.team_id === cat.team_id) {
      const k = `turn:${t.category}`;
      if (await rec.get('settings', k)) await rec.update('settings', { key: k }, { value: { last: pick } }); else await rec.insert('settings', { key: k, value: { last: pick } });
    }
    return { userId: pick, teamId: typeof r.team_id === 'string' ? r.team_id : null, ruleId: r.id };
  }
  return { userId: null, teamId: defaults.teamId ?? cat?.team_id as string ?? null, ruleId: null };
}

// ------------------------------------------------------------------ SLA
export type SlaState = 'on_time' | 'at_risk' | 'breached' | 'done';
/** on time / at risk (less than a quarter of the time left) / breached, for the next due moment of an open ticket. */
export function slaOf(t: Row, now: Date): { state: SlaState; due: string | null; what: 'first_reply' | 'solve' | null } {
  if (t.status === 'resolved' || t.status === 'closed') return { state: t.sla_breached ? 'breached' : 'done', due: null, what: null };
  const what = t.first_replied_at ? 'solve' : 'first_reply';
  const dueRaw = what === 'first_reply' ? t.first_reply_due : t.solve_due;
  if (!dueRaw) return { state: 'on_time', due: null, what };
  const due = new Date(dueRaw as string), created = new Date(t.created_at as string);
  if (t.sla_breached || due.getTime() <= now.getTime()) return { state: 'breached', due: due.toISOString(), what };
  const left = due.getTime() - now.getTime(), total = Math.max(1, due.getTime() - created.getTime());
  return { state: left < total / 4 ? 'at_risk' : 'on_time', due: due.toISOString(), what };
}

// ------------------------------------------------------------------ tickets
const PUBLIC = ['id', 'number', 'title', 'description', 'customer_id', 'customer_name', 'phone', 'email', 'order_id', 'order_no', 'invoice_id', 'invoice_no', 'category', 'priority', 'status', 'source',
  'assigned_user_id', 'team_id', 'tags', 'custom', 'first_reply_due', 'solve_due', 'first_replied_at', 'resolved_at', 'closed_at', 'sla_breached', 'reopened', 'last_activity_at', 'created_at', 'updated_at'] as const;
export const shape = (r: Row, now = new Date()): Record<string, unknown> => ({ ...Object.fromEntries(PUBLIC.map((k) => [k, k === 'tags' ? arr(r[k]) : k === 'custom' ? obj(r[k]) : k === 'sla_breached' ? !!r[k] : r[k] ?? null])), sla: slaOf(r, now) });

export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const ticketInput = z.object({
  title: z.string().trim().min(1).max(200), description: z.string().max(4000).nullable().optional(),
  customerId: uuid.nullable().optional(), customerName: z.string().trim().max(200).nullable().optional(), phone: z.string().max(30).nullable().optional(), email: z.string().max(254).nullable().optional(),
  orderId: uuid.nullable().optional(), orderNo: z.string().max(40).nullable().optional(), invoiceId: uuid.nullable().optional(), invoiceNo: z.string().max(40).nullable().optional(),
  category: z.string().max(40).optional(), priority: z.enum(PRIORITIES).default('normal'), assignedUserId: uuid.nullable().optional(), teamId: uuid.nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(10).optional(), custom: z.record(z.string(), z.any()).optional()
}).strict();
export type TicketInput = z.infer<typeof ticketInput>;

export interface Incoming {
  source: 'manual' | 'whatsapp' | 'email' | 'form' | 'feedback' | 'channel'; sourceRef?: string | null;
  data: { title: string; description?: string | null; customerId?: string | null; customerName?: string | null; phone?: string | null; email?: string | null; orderId?: string | null; orderNo?: string | null;
    invoiceId?: string | null; invoiceNo?: string | null; category?: string | null; priority?: string | null; tags?: string[]; custom?: Record<string, unknown> };
  defaults?: { userId?: string | null; teamId?: string | null };
}
export interface CreateResult { ticket: Record<string, unknown>; existing: boolean; assignedTo: string | null }

/** An open ticket of the same customer (or number) from the same channel in the last 3 days: a new message joins it. */
/** A customer's open ticket from the last 3 days. `at` = the app's clock (not Date.now(): tests and the app share one clock). */
export async function openTicketOf(rec: Records, by: { customerId?: string | null; phone?: string | null; email?: string | null }, at: Date = new Date()): Promise<Row | undefined> {
  for (const [col, v] of [['customer_id', by.customerId], ['phone', by.phone], ['email', by.email]] as const) {
    if (!v) continue;
    const hit = (await rec.find('tickets', { [col]: v, deleted_at: null }, { orderBy: [['created_at', 'desc']], limit: 10 }))
      .find((t) => t.status !== 'resolved' && t.status !== 'closed' && at.getTime() - new Date(t.created_at as string).getTime() < 3 * 86400_000);
    if (hit) return hit;
  }
  return undefined;
}

/** One ticket in, from any channel or a person: one per source message, category + SLA, route, number, activity, event. */
export async function createTicket(t: RecordsTx, inc: Incoming, c: Ctx, team: TeamInfo, now: Date, by: { app?: string } = {}): Promise<CreateResult> {
  const { rec } = t;
  const d = inc.data;
  if (inc.sourceRef) {
    const seen = (await rec.find('tickets', { source_ref: inc.sourceRef }, { limit: 1 }))[0];
    if (seen) return { ticket: shape(seen, now), existing: true, assignedTo: (seen.assigned_user_id as string) ?? null };
  }
  const cats = await categories(rec);
  const cat = cats.find((x) => x.key === d.category) ?? cats.find((x) => x.key === 'other') ?? cats[0]!;
  const priority = (PRIORITIES as readonly string[]).includes(String(d.priority)) ? String(d.priority) : 'normal';
  const custom = cleanCustom(await listFields(rec), d.custom ?? {});
  const routed = await route(rec, team, { category: cat.key as string, source: inc.source, priority, text: `${d.title} ${d.description ?? ''}` }, inc.defaults);
  const id = uuidv7();
  const hours = (h: unknown) => new Date(now.getTime() + Number(h) * 3600_000);
  const row: Row = {
    id, number: await nextNumber(rec), title: d.title.slice(0, 200), description: d.description ? d.description.slice(0, 4000) : null,
    customer_id: d.customerId ?? null, customer_name: d.customerName ?? null, phone: d.phone ?? null, email: d.email ?? null,
    order_id: d.orderId ?? null, order_no: d.orderNo ?? null, invoice_id: d.invoiceId ?? null, invoice_no: d.invoiceNo ?? null,
    category: cat.key as string, priority, status: 'new', source: inc.source, source_ref: inc.sourceRef ?? null,
    assigned_user_id: routed.userId, team_id: routed.teamId, tags: (d.tags ?? []) as Row[string], custom: custom as Row[string],
    first_reply_due: hours(cat.first_reply_hours), solve_due: hours(cat.solve_hours), first_replied_at: null, resolved_at: null, closed_at: null,
    sla_breached: false, escalated_at: null, reopened: 0, last_activity_at: now, created_by: actorOf(c, by.app), created_at: now, updated_at: now, deleted_at: null
  };
  await rec.insert('tickets', row);
  await rec.insert('activities', { id: uuidv7(), ticket_id: id, kind: 'created', body: d.description ?? null, detail: { source: inc.source, rule: routed.ruleId } as Row[string], by_user: c.userId ?? null, at: now });
  if (routed.userId) await rec.insert('activities', { id: uuidv7(), ticket_id: id, kind: 'assigned', body: null, detail: { to: routed.userId, by: routed.ruleId ? 'rule' : 'category' } as Row[string], by_user: null, at: now });
  await t.publish('ticket.created', { ticketId: id, number: row.number, source: inc.source, category: row.category, customerId: row.customer_id });
  return { ticket: shape(row, now), existing: false, assignedTo: routed.userId };
}

export interface TicketQuery { q?: string; status?: string; category?: string; assignedTo?: string; customerId?: string; open?: boolean; breached?: boolean; unassigned?: boolean; limit: number; offset: number }
export async function listTickets(rec: Records, q: TicketQuery, c: Ctx, now: Date) {
  need(c, 'helpdesk.read');
  const where: Record<string, unknown> = { deleted_at: null };
  if (q.status) where.status = q.status;
  if (q.category) where.category = q.category;
  if (q.assignedTo) where.assigned_user_id = q.assignedTo;
  if (q.unassigned) where.assigned_user_id = null;
  if (q.customerId) where.customer_id = q.customerId;
  let rows = (await rec.find('tickets', where as never)).filter((r) => seesTicket(c, r));
  if (q.open) rows = rows.filter((r) => r.status !== 'resolved' && r.status !== 'closed');
  if (q.breached) rows = rows.filter((r) => slaOf(r, now).state === 'breached');
  if (q.q) {
    const s = q.q.toLowerCase(), digits = q.q.replace(/\D/g, '');
    rows = rows.filter((r) => [r.number, r.title, r.customer_name, r.order_no, r.invoice_no, r.email].some((x) => lower(x).includes(s)) || (digits.length >= 4 && String(r.phone ?? '').includes(digits)));
  }
  const counts: Record<string, number> = {};
  for (const r of rows) counts[r.status as string] = (counts[r.status as string] ?? 0) + 1;
  const rank: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };
  rows.sort((a, b) => (Number(a.status === 'resolved' || a.status === 'closed') - Number(b.status === 'resolved' || b.status === 'closed')) || ((rank[a.priority as string] ?? 2) - (rank[b.priority as string] ?? 2))
    || new Date(b.last_activity_at as string).getTime() - new Date(a.last_activity_at as string).getTime());
  return { data: rows.slice(q.offset, q.offset + q.limit).map((r) => shape(r, now)), total: rows.length, statuses: counts };
}

export type TicketView = Record<string, unknown> & { activities: { id: unknown; kind: string; body: string | null; detail: Record<string, unknown>; byUser: string | null; at: unknown }[]; feedback: Record<string, unknown>[] };
export async function getTicket(rec: Records, id: string, c: Ctx, now: Date): Promise<TicketView> {
  need(c, 'helpdesk.read');
  const r = await rec.get('tickets', id);
  if (!r || r.deleted_at || !seesTicket(c, r)) throw notFound();
  const acts = await rec.find('activities', { ticket_id: id }, { orderBy: [['at', 'desc']], limit: 300 });
  const fb = await rec.find('feedback', { ticket_id: id }, { orderBy: [['asked_at', 'desc']], limit: 5 });
  return { ...shape(r, now), activities: acts.map((a) => ({ id: a.id, kind: String(a.kind), body: (a.body as string) ?? null, detail: obj(a.detail), byUser: (a.by_user as string) ?? null, at: a.at })),
    feedback: fb.map((f) => ({ id: f.id, status: f.status, rating: f.rating ?? null, comment: f.comment ?? null, askedAt: f.asked_at, answeredAt: f.answered_at ?? null })) };
}

export const STATUSES = ['new', 'open', 'waiting', 'resolved', 'closed'] as const;
export const ticketPatch = z.object({
  title: z.string().trim().min(1).max(200).optional(), description: z.string().max(4000).nullable().optional(), category: z.string().max(40).optional(), priority: z.enum(PRIORITIES).optional(),
  status: z.enum(STATUSES).optional(), assignedUserId: uuid.nullable().optional(), teamId: uuid.nullable().optional(), orderId: uuid.nullable().optional(), orderNo: z.string().max(40).nullable().optional(),
  invoiceId: uuid.nullable().optional(), invoiceNo: z.string().max(40).nullable().optional(), tags: z.array(z.string().trim().min(1).max(40)).max(10).optional(), custom: z.record(z.string(), z.any()).optional()
}).strict();

/** Changes to a ticket: fields, status (Resolved / Closed / reopen), owner (helpdesk.assign, within the person's team). */
export async function updateTicket(t: RecordsTx, id: string, p: z.infer<typeof ticketPatch>, c: Ctx, team: TeamInfo, now: Date) {
  need(c, 'helpdesk.write');
  const { rec } = t;
  const cur = await rec.get('tickets', id, { forUpdate: true });
  if (!cur || cur.deleted_at || !seesTicket(c, cur)) throw notFound();
  const patch: Row = { updated_at: now, last_activity_at: now };
  const acts: { kind: string; body?: string | null; detail?: Record<string, unknown> }[] = [];
  const simple: Record<string, string> = { title: 'title', description: 'description', orderId: 'order_id', orderNo: 'order_no', invoiceId: 'invoice_id', invoiceNo: 'invoice_no', tags: 'tags', teamId: 'team_id' };
  for (const [k, col] of Object.entries(simple)) if ((p as Record<string, unknown>)[k] !== undefined) patch[col] = (p as Record<string, unknown>)[k] as Row[string];
  if (p.custom !== undefined) patch.custom = cleanCustom(await listFields(rec), { ...obj(cur.custom), ...p.custom }) as Row[string];
  if (p.category !== undefined && p.category !== cur.category) {
    const cat = (await categories(rec)).find((x) => x.key === p.category);
    if (!cat) throw new HttpError(400, 'bad_category', 'No such category');
    patch.category = p.category;
    // a new category's SLA, counted from when the ticket was opened
    const created = new Date(cur.created_at as string);
    patch.first_reply_due = new Date(created.getTime() + Number(cat.first_reply_hours) * 3600_000);
    patch.solve_due = new Date(created.getTime() + Number(cat.solve_hours) * 3600_000);
    acts.push({ kind: 'category', detail: { from: cur.category, to: p.category } });
  }
  if (p.priority !== undefined && p.priority !== cur.priority) { patch.priority = p.priority; acts.push({ kind: 'priority', detail: { from: cur.priority, to: p.priority } }); }
  let solved = false;
  if (p.status !== undefined && p.status !== cur.status) {
    const wasDone = cur.status === 'resolved' || cur.status === 'closed';
    patch.status = p.status;
    if (p.status === 'resolved') { patch.resolved_at = now; solved = !wasDone; }
    if (p.status === 'closed') { patch.closed_at = now; if (!cur.resolved_at) { patch.resolved_at = now; solved = !wasDone; } }
    if (wasDone && (p.status === 'open' || p.status === 'new' || p.status === 'waiting')) { patch.reopened = Number(cur.reopened ?? 0) + 1; patch.resolved_at = null; patch.closed_at = null; }
    acts.push({ kind: 'status', detail: { from: cur.status, to: p.status } });
  }
  if (p.assignedUserId !== undefined && p.assignedUserId !== cur.assigned_user_id) {
    need(c, 'helpdesk.assign');
    if (p.assignedUserId && !seesUser(c, p.assignedUserId, 'helpdesk')) throw new HttpError(403, 'forbidden', 'You can give tickets only to people in your team');
    if (p.assignedUserId && !team.members.some((m) => m.userId === p.assignedUserId && m.active)) throw new HttpError(400, 'not_a_member', 'That person is not active in this business');
    patch.assigned_user_id = p.assignedUserId;
    patch.escalated_at = null;
    acts.push({ kind: 'assigned', detail: { from: cur.assigned_user_id ?? null, to: p.assignedUserId } });
  }
  await rec.update('tickets', { id }, patch);
  for (const a of acts) await rec.insert('activities', { id: uuidv7(), ticket_id: id, kind: a.kind, body: (a.body ?? null) as Row[string], detail: (a.detail ?? null) as Row[string], by_user: c.userId ?? null, at: now });
  const row = (await rec.get('tickets', id))!;
  await t.publish(solved ? 'ticket.solved' : 'ticket.updated', { ticketId: id, fields: Object.keys(p), status: row.status, number: row.number, customerId: row.customer_id ?? null });
  return { ticket: shape(row, now), solved };
}

/** A note (internal) or a logged reply: the first reply counts for the SLA; a new ticket becomes "open". */
export async function addActivity(t: RecordsTx, id: string, a: { kind: string; body: string; detail?: Record<string, unknown> }, c: Ctx, now: Date, reply = false) {
  const cur = await t.rec.get('tickets', id);
  if (!cur || cur.deleted_at || !seesTicket(c, cur)) throw notFound();
  await t.rec.insert('activities', { id: uuidv7(), ticket_id: id, kind: a.kind, body: a.body.slice(0, 4000) || null, detail: (a.detail ?? null) as Row[string], by_user: c.userId ?? null, at: now });
  const patch: Row = { last_activity_at: now, updated_at: now };
  if (reply) { if (!cur.first_replied_at) patch.first_replied_at = now; if (cur.status === 'new') patch.status = 'open'; }
  await t.rec.update('tickets', { id }, patch);
}

// ------------------------------------------------------------------ feedback (CSAT / NPS)
/** A customer's answer to a rating question: "1"–"5", ⭐⭐⭐, 👍 / 👎, words; NPS "0"–"10". Null = not an answer. */
export function parseRating(text: string, nps = false): { rating: number; comment: string | null } | null {
  const s = text.trim();
  if (!s || s.length > 500) return null;
  const stars = (s.match(/⭐|★/g) ?? []).length;
  if (!nps && stars >= 1 && stars <= 5) return { rating: stars, comment: s.replace(/⭐|★/g, '').trim() || null };
  if (!nps && /^(👍|👍🏻|👍🏼|👍🏽|👍🏾|👍🏿)/u.test(s)) return { rating: 5, comment: s.replace(/^\S+/u, '').trim() || null };
  if (!nps && /^(👎|👎🏻|👎🏼|👎🏽|👎🏾|👎🏿)/u.test(s)) return { rating: 1, comment: s.replace(/^\S+/u, '').trim() || null };
  const m = /^(\d{1,2})(?:\s*\/\s*(?:5|10))?(?:[\s.,:\-–]+(.*))?$/su.exec(s);
  if (m) {
    const n = Number(m[1]);
    if (nps ? n >= 0 && n <= 10 : n >= 1 && n <= 5) return { rating: n, comment: m[2]?.trim() || null };
    return null;
  }
  if (!nps) {
    const w = s.toLowerCase();
    if (/^(very good|excellent|bahut accha|bahut badhiya|great|awesome)\b/.test(w)) return { rating: 5, comment: s };
    if (/^(good|accha|achha|theek|ok|okay)\b/.test(w)) return { rating: 4, comment: s };
    if (/^(bad|bekar|bura|kharab|very bad|poor|worst)\b/.test(w)) return { rating: /^(very bad|worst)/.test(w) ? 1 : 2, comment: s };
  }
  return null;
}
export const isBad = (rating: number, nps: boolean) => (nps ? rating <= 6 : rating <= 2);

// ------------------------------------------------------------------ public endpoints: a small per-minute limit
export async function overLimit(rec: Records, key: string, perMinute: number, now = new Date()): Promise<boolean> {
  const minute = `${key}:${Math.floor(now.getTime() / 60_000)}`;
  await rec.lock(`hit:${key}`);
  const cur = await rec.get('hits', minute);
  if (cur) { if (Number(cur.count) >= perMinute) return true; await rec.update('hits', { id: minute }, { count: { inc: 1 } }); }
  else { await rec.insert('hits', { id: minute, count: 1, at: now }); await rec.delete('hits', { at: { lt: new Date(now.getTime() - 10 * 60_000) } }); }
  return false;
}

export const formBody = z.object({
  name: z.string().trim().min(1).max(80), title: z.string().trim().max(120).nullable().default(null), intro: z.string().trim().max(500).nullable().default(null),
  thankYou: z.string().trim().max(300).nullable().default(null), category: z.string().max(40).nullable().default(null), fieldKeys: z.array(z.string().max(40)).max(40).default([]), public: z.boolean().default(true)
}).strict();
export const BUILTIN_FORM_FIELDS = ['name', 'phone', 'email', 'order_no', 'category', 'message'];
export async function saveForm(rec: Records, id: string | null, b: z.infer<typeof formBody>, c: Ctx) {
  const own = new Set((await listFields(rec)).map((f) => f.key as string));
  for (const k of b.fieldKeys) if (!BUILTIN_FORM_FIELDS.includes(k) && !own.has(k)) throw new HttpError(400, 'bad_field', `Unknown field ${k}`);
  if (b.category && !(await categories(rec)).some((x) => x.key === b.category)) throw new HttpError(400, 'bad_category', 'No such category');
  const keys = b.fieldKeys.length ? b.fieldKeys : ['name', 'phone', 'order_no', 'category', 'message'];
  if (!keys.includes('message')) keys.push('message');
  const row = { name: b.name, title: b.title, intro: b.intro, thank_you: b.thankYou, category: b.category, field_keys: keys as Row[string], public: b.public, updated_at: new Date() };
  if (id) { if (!(await rec.update('forms', { id }, row))) throw notFound('Form'); }
  else { id = uuidv7(); await rec.insert('forms', { id, ...row, created_at: new Date() }); }
  await audit(rec, 'form.save', id, actorOf(c));
  return { id, ...row };
}
export { audit };

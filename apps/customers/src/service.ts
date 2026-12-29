import { visibleUsers } from '@crm/app-sdk';
import { z } from 'zod';
import { HttpError, RecordConflict, uuidv7, type Records, type RecordsTx, type Row } from '@crm/app-sdk';
import { formatScaled, parseScaled } from './money.js';

/**
 * Customers on the portable records API (Postgres, MySQL, Google Sheets alike). Same rules and the same row shape as
 * core's former module (crm/service.ts), so core can forward to these functions without anyone noticing: decimals as
 * exact strings with core's scale, snake_case columns. Every change is announced as customer.created / .updated /
 * .deleted in the same transaction (outbox), with core's payload.
 */
const uuid = z.string().uuid();
const e164 = z.string().regex(/^\+[1-9]\d{7,14}$/, 'Use E.164 format, e.g. +919876543210');
const gstin = z.string().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'Invalid GSTIN');
const money = z.coerce.number().min(0).max(999_999_999_999);
const fields = {
  businessName: z.string().trim().min(1).max(200),
  groupId: uuid.nullable(),
  priceListId: uuid.nullable(),
  assignedUserId: uuid.nullable(),
  whatsappNumber: e164.nullable(),
  email: z.string().trim().email().max(254).nullable(),
  gstin: gstin.nullable(),
  creditLimit: money.nullable(),
  creditPolicy: z.enum(['block', 'approval', 'flag']).nullable(),
  paymentTermsDays: z.number().int().min(0).max(365).nullable()
};
export const createCustomerSchema = z.object({ ...fields, code: z.string().trim().min(1).max(40).optional() }).partial({
  groupId: true, priceListId: true, assignedUserId: true, whatsappNumber: true, email: true, gstin: true, creditLimit: true, creditPolicy: true, paymentTermsDays: true
});
export const patchCustomerSchema = z.object(fields).partial().strict();
export type CreateCustomer = z.infer<typeof createCustomerSchema>;
export type PatchCustomer = z.infer<typeof patchCustomerSchema>;

const COLS: Record<keyof typeof fields, string> = { businessName: 'business_name', groupId: 'group_id', priceListId: 'price_list_id', assignedUserId: 'assigned_user_id',
  whatsappNumber: 'whatsapp_number', email: 'email', gstin: 'gstin', creditLimit: 'credit_limit', creditPolicy: 'credit_policy', paymentTermsDays: 'payment_terms_days' };

/** An exact decimal string with the column's scale (all engines read back the same text). */
const dec = (v: number | string | null | undefined, scale: number): string | null =>
  v === null || v === undefined || v === '' ? null : formatScaled(parseScaled(typeof v === 'number' ? numText(v) : v, scale), scale);
const numText = (x: number) => (Number.isInteger(x) ? String(x) : x.toFixed(6).replace(/0+$/, ''));
const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found`);

export interface Actor { userId?: string | null; app?: string }
async function audit(rec: Records, action: string, entityId: string | null, actor: Actor, detail?: unknown) {
  await rec.insert('audit', { id: uuidv7(), action, entity_id: entityId, actor: actor.userId ?? (actor.app ? `app:${actor.app}` : null), detail: (detail ?? null) as Row[string], created_at: new Date() });
}

// ------------------------------------------------------------------ who may see which customer (the role scope, once)
/**
 * The person a call is made for (core signs their user id and their permissions in this business into the call, N2
 * step 1). No person (a WhatsApp message, a webhook, another app on its own): the operation's scope alone decides.
 */
export interface Scope { userId?: string | null; perms: string[]; vis?: Record<string, string> }
/**
 * Which customers this person may see and change (N1b): core signs into the call whose customers they see, from the
 * business's roles, teams and reporting chain (own / team / chain / all; Settings → Roles → "Kya dikhe"). Without that
 * (an older core) the old rule: everything with `customer.all` (or `*`), else only their own.
 * Returns null when there is no limit.
 */
export function scopeLimit(s: Scope): { assignedTo: string[] } | null {
  const v = visibleUsers(s, 'customers');
  return v ? { assignedTo: [...v] } : null;
}
const sees = (s: Scope, row: Row) => { const l = scopeLimit(s); return !l || l.assignedTo.includes(row.assigned_user_id as string); };

// ------------------------------------------------------------------ customers
const PUBLIC = ['id', 'code', 'business_name', 'group_id', 'price_list_id', 'assigned_user_id', 'whatsapp_number', 'email', 'gstin',
  'credit_limit', 'credit_policy', 'payment_terms_days', 'opening_balance', 'status', 'created_at', 'updated_at'] as const;
export type CustomerRow = Record<(typeof PUBLIC)[number], unknown>;
const shape = (r: Row): CustomerRow => Object.fromEntries(PUBLIC.map((k) => [k, r[k] ?? null])) as CustomerRow;
const byName = (a: Row, b: Row) => { const x = String(a.business_name), y = String(b.business_name); return x < y ? -1 : x > y ? 1 : String(a.id).localeCompare(String(b.id)); };

export interface CustomerQuery { q?: string; groupId?: string; ids?: string[]; whatsapp?: string; assignedTo?: string; limit: number; offset: number }
/**
 * Same filters as core: name contains, or code starts with, the text (any case, literally); group; ids; WhatsApp number
 * (exact, indexed: the WhatsApp app looks every sender up); assigned person. Within the person's scope.
 */
export async function listCustomers(rec: Records, q: CustomerQuery, s: Scope): Promise<CustomerRow[]> {
  const limit = scopeLimit(s);
  if (q.assignedTo && limit && !limit.assignedTo.includes(q.assignedTo)) return [];
  const assigned = q.assignedTo ? [q.assignedTo] : limit?.assignedTo;
  const base = { deleted_at: null,
    ...(q.whatsapp ? { whatsapp_number: q.whatsapp } : {}), ...(q.ids ? { id: { in: q.ids } } : {}), ...(q.groupId ? { group_id: q.groupId } : {}),
    ...(assigned ? { assigned_user_id: assigned.length === 1 ? assigned[0]! : { in: assigned } } : {}) };
  let rows: Row[];
  if (q.q != null && q.q !== '') {
    // search pushed down to the store (D-Any phase 4): name contains the text, or the code starts with it (any case)
    const t = q.q.toLowerCase();
    const byName = await rec.find('customers', { ...base, business_name: { contains: q.q } });
    const byCode = (await rec.find('customers', { ...base, code: { contains: q.q } })).filter((r) => String(r.code).toLowerCase().startsWith(t));
    const seen = new Set<string>();
    rows = [...byName, ...byCode].filter((r) => !seen.has(r.id as string) && !!seen.add(r.id as string));
  } else rows = await rec.find('customers', base);
  rows.sort(byName);
  return rows.slice(q.offset, q.offset + q.limit).map(shape);
}

async function live(rec: Records, id: string, s: Scope, forUpdate = false): Promise<Row> {
  const r = await rec.get('customers', id, { forUpdate });
  if (!r || r.deleted_at || !sees(s, r)) throw notFound('Customer');
  return r;
}
/** One customer (404 when deleted or outside the person's scope), with its group's name and price list. */
export async function getCustomer(rec: Records, id: string, s: Scope): Promise<CustomerRow & { group_name: string | null; group_price_list_id: string | null }> {
  const r = await live(rec, id, s);
  const g = r.group_id ? await rec.get('groups', r.group_id as string) : undefined;
  return { ...shape(r), group_name: (g?.name as string | undefined) ?? null, group_price_list_id: (g?.price_list_id as string | null | undefined) ?? null };
}
export async function countCustomers(rec: Records, s: Scope): Promise<number> {
  const limit = scopeLimit(s);
  return rec.count('customers', { deleted_at: null, ...(limit ? { assigned_user_id: { in: limit.assignedTo } } : {}) });
}

const event = (r: Row) => ({ customerId: r.id, code: r.code, businessName: r.business_name, groupId: r.group_id ?? null, status: r.status });

/** Gap-free customer codes (CUS-00001), taken under a lock in the caller's transaction. */
async function nextCode(rec: Records): Promise<string> {
  await rec.lock('cus-seq:customer');
  const r = await rec.get('sequences', 'customer', { forUpdate: true });
  if (!r) { await rec.insert('sequences', { code: 'customer', prefix: 'CUS-', next_value: 2, padding: 5 }); return 'CUS-00001'; }
  await rec.update('sequences', { code: 'customer' }, { next_value: { inc: 1 } });
  return `${r.prefix as string}${String(r.next_value).padStart(r.padding as number, '0')}`;
}
async function needGroup(rec: Records, id: string | null | undefined) { if (id && !(await rec.get('groups', id))) throw new HttpError(400, 'bad_request', 'Unknown group'); }
/** A WhatsApp number belongs to one live customer at most (core had a partial unique index). */
async function needFreeNumber(rec: Records, wa: string | null | undefined, self?: string) {
  if (!wa) return;
  const taken = (await rec.find('customers', { whatsapp_number: wa, deleted_at: null })).filter((r) => r.id !== self);
  if (taken.length) throw new HttpError(409, 'conflict', 'Another customer has this WhatsApp number already');
}

export async function createCustomer(t: RecordsTx, b: CreateCustomer, actor: Actor): Promise<CustomerRow> {
  const { rec } = t;
  await needGroup(rec, b.groupId);
  await rec.lock('cus-wa');   // two customers with one number at the same moment: one waits
  await needFreeNumber(rec, b.whatsappNumber);
  const code = b.code ?? (await nextCode(rec));
  if (await rec.count('customers', { code })) throw new HttpError(409, 'conflict', `A customer with code "${code}" exists already`);
  const id = uuidv7(); const now = new Date();
  try {
    await rec.insert('customers', { id, code, business_name: b.businessName, group_id: b.groupId ?? null, price_list_id: b.priceListId ?? null,
      assigned_user_id: b.assignedUserId ?? null, whatsapp_number: b.whatsappNumber ?? null, email: b.email ?? null, gstin: b.gstin ?? null,
      tax_details: null, credit_limit: dec(b.creditLimit, 2), credit_policy: b.creditPolicy ?? null, payment_terms_days: b.paymentTermsDays ?? null,
      opening_balance: '0.00', is_sample: false, status: 'active', custom_fields: null, created_at: now, updated_at: now, deleted_at: null });
  } catch (e) { if (e instanceof RecordConflict) throw new HttpError(409, 'conflict', `A customer with code "${code}" exists already`); throw e; }
  await audit(rec, 'customer.create', id, actor, { code, ...(actor.app ? { app: actor.app } : {}) });
  const r = (await rec.get('customers', id))!;
  await t.publish('customer.created', event(r));
  return shape(r);
}

export async function updateCustomer(t: RecordsTx, id: string, b: PatchCustomer, actor: Actor, s: Scope): Promise<CustomerRow> {
  const { rec } = t;
  await live(rec, id, s, true);
  await needGroup(rec, b.groupId);
  if (b.whatsappNumber) { await rec.lock('cus-wa'); await needFreeNumber(rec, b.whatsappNumber, id); }
  const patch: Row = { updated_at: new Date() };
  for (const [k, v] of Object.entries(b)) { const col = COLS[k as keyof typeof COLS]; patch[col] = col === 'credit_limit' ? dec(v as number | null, 2) : (v as Row[string]); }
  await rec.update('customers', { id }, patch);
  await audit(rec, 'customer.update', id, actor, { ...b, ...(actor.app ? { app: actor.app } : {}) });
  const r = (await rec.get('customers', id))!;
  await t.publish('customer.updated', { ...event(r), fields: Object.keys(b) });
  return shape(r);
}

export async function deleteCustomer(t: RecordsTx, id: string, actor: Actor, s: Scope): Promise<void> {
  const { rec } = t;
  await live(rec, id, s, true);
  await rec.update('customers', { id }, { deleted_at: new Date(), whatsapp_number: null, updated_at: new Date() });
  await audit(rec, 'customer.delete', id, actor, actor.app ? { app: actor.app } : undefined);
  await t.publish('customer.deleted', event((await rec.get('customers', id))!));
}

// ------------------------------------------------------------------ matching a name as people write it
/** pg_trgm's similarity, in code (portable): words padded "  w ", trigram sets, |A∩B| / |A∪B|. */
function trigrams(x: string): Set<string> {
  const out = new Set<string>();
  for (const w of x.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
    const p = `  ${w} `;
    for (let i = 0; i + 3 <= p.length; i++) out.add(p.slice(i, i + 3));
  }
  return out;
}
export function similarity(a: string, b: string): number {
  const x = trigrams(a), y = trigrams(b);
  if (!x.size || !y.size) return 0;
  let both = 0; for (const tg of x) if (y.has(tg)) both++;
  return both / (x.size + y.size - both);
}
/** Customers by a name or code as people type it ("sharma traders", a code): best first, with how sure (0..1); core's rule. */
export async function matchCustomers(rec: Records, q: string, o: { assignedTo?: string; limit: number }, s: Scope) {
  const ql = q.toLowerCase();
  const limit = scopeLimit(s);
  if (o.assignedTo && limit && !limit.assignedTo.includes(o.assignedTo)) return [];
  const assigned = o.assignedTo ? [o.assignedTo] : limit?.assignedTo;
  const rows = (await rec.find('customers', { deleted_at: null, ...(assigned ? { assigned_user_id: { in: assigned } } : {}) })).map((r) => {
    const name = String(r.business_name), code = String(r.code);
    return { id: r.id as string, code, business_name: name, sim: Math.max(similarity(name, q), similarity(code, q)),
      exact: code.toLowerCase() === ql || name.toLowerCase() === ql, nameSim: similarity(name, q), contains: name.toLowerCase().includes(ql) };
  }).filter((r) => r.code.toLowerCase() === ql || r.nameSim > 0.25 || r.contains);
  rows.sort((a, b) => Number(b.exact) - Number(a.exact) || b.sim - a.sim || a.business_name.localeCompare(b.business_name));
  return rows.slice(0, o.limit).map(({ id, code, business_name, sim, exact }) => ({ id, code, business_name, sim, exact }));
}

// ------------------------------------------------------------------ groups (each with its price list, a Products app list)
const groupOut = (r: Row) => ({ id: r.id, name: r.name, price_list_id: r.price_list_id ?? null });
export async function listGroups(rec: Records) { return (await rec.find('groups', {})).sort((a, b) => (String(a.name) < String(b.name) ? -1 : String(a.name) > String(b.name) ? 1 : 0)).map(groupOut); }
export const groupBody = z.object({ name: z.string().trim().min(1).max(100), priceListId: uuid.nullable().optional() });
export async function createGroup(rec: Records, b: z.infer<typeof groupBody>, actor: Actor) {
  const id = uuidv7();
  if (await rec.count('groups', { name_key: b.name.toLowerCase() })) throw new HttpError(409, 'conflict', `A group called "${b.name}" exists already`);
  try { await rec.insert('groups', { id, name: b.name, name_key: b.name.toLowerCase(), price_list_id: b.priceListId ?? null }); }
  catch (e) { if (e instanceof RecordConflict) throw new HttpError(409, 'conflict', `A group called "${b.name}" exists already`); throw e; }
  await audit(rec, 'customer_group.create', id, actor, b);
  return groupOut((await rec.get('groups', id))!);
}
export const groupPatch = z.object({ priceListId: uuid.nullable() }).strict();
export async function updateGroup(rec: Records, id: string, b: z.infer<typeof groupPatch>, actor: Actor) {
  if (!(await rec.get('groups', id))) throw notFound('Group');
  await rec.update('groups', { id }, { price_list_id: b.priceListId });
  await audit(rec, 'customer_group.update', id, actor, b);
  return groupOut((await rec.get('groups', id))!);
}

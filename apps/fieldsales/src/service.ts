import { z } from 'zod';
import { HttpError, seesUser, uuidv7, visibleUsers, type Records, type Row, type VisSubject } from '@crm/app-sdk';

/** The Field sales app's rules, apart from HTTP: who sees what, days in the business's time zone, distances, settings, targets. */
export type Ctx = VisSubject;
export const MODULE = 'fieldsales';
export const can = (c: Ctx, p: string) => !c.userId || c.perms.includes('*') || c.perms.includes(p);
export const need = (c: Ctx, p: string) => { if (!can(c, p)) throw new HttpError(403, 'forbidden', `Needs permission ${p}`); };
export const notFound = (what = 'Visit') => new HttpError(404, 'not_found', `${what} not found`);
/** Whose field work this person sees (N1b "Kya dikhe" → Field sales): null = everyone. */
export const scopeOf = (c: Ctx) => visibleUsers(c, MODULE);
export const sees = (c: Ctx, userId: unknown) => !c.userId || seesUser(c, typeof userId === 'string' ? userId : null, MODULE);
export const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v));
export const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : typeof v === 'string' && v ? JSON.parse(v) as Record<string, unknown> : {});

// ------------------------------------------------------------------ days, months, distances
/** The business's local day (YYYY-MM-DD) for a moment, in its time zone. */
export function dayIn(tz: string, at: Date): string {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at); }
  catch { return at.toISOString().slice(0, 10); }
}
/** 0 = Sunday … 6 = Saturday for a YYYY-MM-DD day. */
export const weekdayOf = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay();
export const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const MONTH = /^\d{4}-\d{2}$/;
export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Metres between two points (haversine; plenty for "is the salesman at the shop"). */
export function metres(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(h))));
}
/** A free map link (no key, no paid maps): OpenStreetMap at the point. */
export const mapLink = (lat: unknown, lng: unknown) => {
  const a = num(lat), b = num(lng);
  return a === null || b === null ? null : `https://www.openstreetmap.org/?mlat=${a.toFixed(6)}&mlon=${b.toFixed(6)}#map=18/${a.toFixed(6)}/${b.toFixed(6)}`;
};

/** The phone's location as the browser gives it (accuracy in metres is kept: a 2 km "location" is not proof of a visit). */
export const locationIn = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracy: z.number().min(0).max(100_000) }).strict();
export type Loc = z.infer<typeof locationIn>;
export const locCols = (prefix: string, l: Loc | null | undefined): Row => ({ [`${prefix}_lat`]: l ? l.lat.toFixed(6) : null, [`${prefix}_lng`]: l ? l.lng.toFixed(6) : null, [`${prefix}_acc`]: l ? Math.round(l.accuracy) : null });

// ------------------------------------------------------------------ settings
export const DEFAULT_REASONS = ['Shop closed', 'Owner not available', 'Enough stock', 'Payment pending', 'Price issue', 'Other'];
export const settingsBody = z.object({
  maxDistanceM: z.number().int().min(20).max(5000).optional(),          // a check-in farther than this from the shop is flagged
  learnShopLocation: z.boolean().optional(),                             // the first check-in saves the shop's place
  goodAccuracyM: z.number().int().min(10).max(2000).optional(),          // only a location at least this accurate saves a shop's place
  requireLocation: z.boolean().optional(),                               // no check-in / day start without the phone's location
  noOrderReasons: z.array(z.string().trim().min(1).max(60)).min(1).max(20).optional()
}).strict();
export interface Settings { maxDistanceM: number; learnShopLocation: boolean; goodAccuracyM: number; requireLocation: boolean; noOrderReasons: string[] }
export async function settings(rec: Records): Promise<Settings> {
  const r = await rec.get('settings', 'main');
  const v = obj(r?.value);
  return { maxDistanceM: 200, learnShopLocation: true, goodAccuracyM: 100, requireLocation: true, noOrderReasons: DEFAULT_REASONS, ...v } as Settings;
}
export async function saveSettings(rec: Records, b: z.infer<typeof settingsBody>, c: Ctx): Promise<Settings> {
  const cur = await settings(rec);
  const next = { ...cur, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) };
  if (await rec.get('settings', 'main')) await rec.update('settings', { key: 'main' }, { value: next as unknown as Row[string] });
  else await rec.insert('settings', { key: 'main', value: next as unknown as Row[string] });
  await audit(rec, 'settings.changed', null, c, b);
  return next;
}

export async function audit(rec: Records, action: string, entityId: string | null, c: Ctx, detail: unknown = null) {
  await rec.insert('audit', { id: uuidv7(), action, entity_id: entityId, actor: c.userId ?? 'app', detail: (detail ?? null) as Row[string], created_at: new Date() });
}

// ------------------------------------------------------------------ shapes
export function visitOut(v: Row) {
  return {
    id: v.id, userId: v.user_id, day: v.day, beatId: v.beat_id ?? null, planned: !!v.planned, customerId: v.customer_id, customerName: v.customer_name, status: v.status,
    inAt: v.in_at, inLocation: v.in_lat == null ? null : { lat: num(v.in_lat), lng: num(v.in_lng), accuracy: num(v.in_acc) }, distanceM: num(v.distance_m), far: !!v.far,
    outAt: v.out_at ?? null, outcome: v.outcome ?? null, reason: v.reason ?? null, note: v.note ?? null,
    order: v.order_id ? { id: v.order_id, number: v.order_no, total: v.order_total == null ? null : Number(v.order_total).toFixed(2) } : null,
    payment: v.payment_amount != null ? { amount: Number(v.payment_amount).toFixed(2), method: v.payment_method, ref: v.payment_ref ?? null, id: v.payment_id ?? null } : null,
    map: mapLink(v.in_lat, v.in_lng)
  };
}
export const attendanceOut = (a: Row | undefined) => (a ? {
  day: a.day, userId: a.user_id, startAt: a.start_at, endAt: a.end_at ?? null,
  start: a.start_lat == null ? null : { lat: num(a.start_lat), lng: num(a.start_lng), accuracy: num(a.start_acc), map: mapLink(a.start_lat, a.start_lng) },
  end: a.end_lat == null ? null : { lat: num(a.end_lat), lng: num(a.end_lng), accuracy: num(a.end_acc), map: mapLink(a.end_lat, a.end_lng) },
  hours: a.end_at ? Math.round((new Date(a.end_at as string).getTime() - new Date(a.start_at as string).getTime()) / 360_000) / 10 : null
} : null);

// ------------------------------------------------------------------ beats
export const beatBody = z.object({
  name: z.string().trim().min(1).max(100),
  weekday: z.number().int().min(0).max(6).nullable().default(null),
  salesmanId: z.string().uuid().nullable().default(null),
  notes: z.string().max(1000).nullable().default(null),
  active: z.boolean().default(true),
  // the shops in visiting order (reorder = send them in the new order)
  shops: z.array(z.object({ customerId: z.string().uuid(), name: z.string().trim().min(1).max(200) })).max(300).default([])
}).strict();
export async function beatOut(rec: Records, b: Row) {
  const shops = await rec.find('beat_shops', { beat_id: b.id as string }, { orderBy: [['position', 'asc']] });
  return { id: b.id, name: b.name, weekday: num(b.weekday), salesmanId: b.salesman_id ?? null, notes: b.notes ?? null, active: !!b.active,
    shops: shops.map((s) => ({ customerId: s.customer_id, name: s.customer_name })) };
}
/** Beats this person sees: the salesman's own (or anyone's in their scope); a beat nobody has yet only for planners. */
export const seesBeat = (c: Ctx, b: Row) => (b.salesman_id ? sees(c, b.salesman_id) : can(c, 'fieldsales.plan'));
export async function saveBeat(rec: Records, id: string | null, b: z.infer<typeof beatBody>, c: Ctx, now: Date) {
  if (new Set(b.shops.map((s) => s.customerId)).size !== b.shops.length) throw new HttpError(400, 'duplicate_shop', 'A shop is on this beat twice');
  if (b.salesmanId && !sees(c, b.salesmanId)) throw new HttpError(403, 'not_in_scope', 'You can only plan beats for the people you see');
  const row: Row = { name: b.name, weekday: b.weekday, salesman_id: b.salesmanId, notes: b.notes, active: b.active, updated_at: now };
  if (id) {
    const cur = await rec.get('beats', id);
    if (!cur || cur.deleted_at || !seesBeat(c, cur)) throw notFound('Beat');
    await rec.update('beats', { id }, row);
    await rec.delete('beat_shops', { beat_id: id });
  } else {
    id = uuidv7();
    await rec.insert('beats', { id, ...row, created_by: c.userId ?? null, created_at: now, deleted_at: null });
  }
  let pos = 0;
  for (const s of b.shops) await rec.insert('beat_shops', { id: uuidv7(), beat_id: id, customer_id: s.customerId, customer_name: s.name, position: pos++ });
  await audit(rec, 'beat.saved', id, c, { name: b.name, shops: b.shops.length, salesmanId: b.salesmanId });
  return beatOut(rec, (await rec.get('beats', id))!);
}

// ------------------------------------------------------------------ targets and achievement
export const targetBody = z.object({
  userId: z.string().uuid(), month: z.string().regex(MONTH),
  ordersValue: z.number().min(0).max(1e11).nullable().default(null), visits: z.number().int().min(0).max(100_000).nullable().default(null), newShops: z.number().int().min(0).max(10_000).nullable().default(null)
}).strict();
export interface Achieved { ordersValue: number; orders: number; visits: number; newShops: number; collected: number }
/** What a set of people did in days [from, to] (from their visits and the shops they added). */
export async function achieved(rec: Records, from: string, to: string, userIds: string[] | null, tz: string): Promise<Map<string, Achieved>> {
  const out = new Map<string, Achieved>();
  const get = (u: string) => { let a = out.get(u); if (!a) { a = { ordersValue: 0, orders: 0, visits: 0, newShops: 0, collected: 0 }; out.set(u, a); } return a; };
  for (const u of userIds ?? []) get(u);
  const want = (u: unknown) => typeof u === 'string' && (!userIds || userIds.includes(u));
  for (const v of await rec.find('visits', { day: { gte: from } })) {
    if ((v.day as string) > to || !want(v.user_id)) continue;
    const a = get(v.user_id as string);
    if (v.status === 'done') a.visits++;
    if (v.order_id) { a.orders++; a.ordersValue += Number(v.order_total ?? 0); }
    if (v.payment_amount != null) a.collected += Number(v.payment_amount);
  }
  for (const s of await rec.find('shops', {})) {
    if (!want(s.added_by) || !s.added_at) continue;
    const d = dayIn(tz, new Date(s.added_at as string));
    if (d >= from && d <= to) get(s.added_by as string).newShops++;
  }
  for (const a of out.values()) { a.ordersValue = Math.round(a.ordersValue * 100) / 100; a.collected = Math.round(a.collected * 100) / 100; }
  return out;
}
export const monthEnd = (m: string) => { const [y, mo] = m.split('-').map(Number) as [number, number]; return `${m}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0')}`; };
export const pct = (got: number, want: unknown) => { const w = num(want); return w ? Math.round(got / w * 100) : null; };

// ------------------------------------------------------------------ CSV
/** One CSV cell: quoted when needed; a cell that a spreadsheet would run as a formula starts with ' (CSV injection). */
export const cell = (v: unknown) => {
  let s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const csv = (head: string[], rows: unknown[][]) => [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';

import { HttpError, uuidv7, type Db, type TenantContext } from '@crm/app-sdk';

/** Who is acting: a person (via the gateway) or another app / a channel (userId null). */
export interface Actor { tenantId: string; userId: string | null; perms: string[] }
export const actorOf = (ctx: TenantContext): Actor => ({ tenantId: ctx.tenantId, userId: ctx.userId ?? null, perms: ctx.perms });
export const can = (a: Actor, perm: string) => a.perms.includes('*') || a.perms.includes(perm);
/** Record-level access: without customer.all a person works only with customers assigned to them. */
export const seesCustomer = (a: Actor, assignedUserId: string | null) => !a.userId || can(a, 'customer.all') || assignedUserId === a.userId;

export const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found`);
export const badRequest = (msg: string) => new HttpError(400, 'bad_request', msg);
export const now = () => new Date();

/** The business day in the workspace's time zone (invoices and ledger are dated with it). */
export function businessDay(timezone: string, at: Date = new Date()): string {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at); }
  catch { return at.toISOString().slice(0, 10); }
}
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}

/** Gap-free document numbers (ORD-00001, INV-00001), taken under a row lock in the caller's transaction. */
export async function nextNumber(db: Db, code: 'order' | 'invoice'): Promise<string> {
  const r = (await db.query<{ prefix: string; next_value: number; padding: number }>('SELECT prefix, next_value, padding FROM inv_sequences WHERE code = $1 FOR UPDATE', [code]))[0];
  if (!r) throw new Error(`Number sequence '${code}' missing`);
  await db.execute('UPDATE inv_sequences SET next_value = next_value + 1 WHERE code = $1', [code]);
  return `${r.prefix}${String(r.next_value).padStart(r.padding, '0')}`;
}

export async function setting(db: Db, key: string): Promise<string | undefined> {
  return (await db.query<{ value: string }>('SELECT value FROM inv_settings WHERE key = $1', [key]))[0]?.value;
}
export async function setSetting(db: Db, key: string, value: string): Promise<void> {
  if (!(await db.execute('UPDATE inv_settings SET value = $2 WHERE key = $1', [key, value]))) await db.execute('INSERT INTO inv_settings (key, value) VALUES ($1, $2)', [key, value]);
}
export const stockTrackingOn = async (db: Db) => (await setting(db, 'stock_tracking')) === 'true';

export const id = uuidv7;
/** IN-list placeholders starting at $start (portable; no array parameters). */
export const inList = (n: number, start = 1) => Array.from({ length: n }, (_, i) => `$${start + i}`).join(', ');

import { HttpError, uuidv7, type Records, type TenantContext } from '@crm/app-sdk';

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

/** Document number series; a store made by the records schema starts them on first use. */
const SERIES = { order: { prefix: 'ORD-', padding: 5 }, invoice: { prefix: 'INV-', padding: 5 } } as const;

/** Gap-free document numbers (ORD-00001, INV-00001), taken under a lock in the caller's transaction (never twice). */
export async function nextNumber(rec: Records, code: 'order' | 'invoice'): Promise<string> {
  await rec.lock(`inv-seq:${code}`);
  const r = await rec.get('sequences', code, { forUpdate: true });
  if (!r) {
    const d = SERIES[code];
    await rec.insert('sequences', { code, prefix: d.prefix, next_value: 2, padding: d.padding });
    return `${d.prefix}${'1'.padStart(d.padding, '0')}`;
  }
  await rec.update('sequences', { code }, { next_value: { inc: 1 } });
  return `${r.prefix as string}${String(r.next_value).padStart(r.padding as number, '0')}`;
}

export async function setting(rec: Records, key: string): Promise<string | undefined> {
  return (await rec.get('settings', key))?.value as string | undefined;
}
export async function setSetting(rec: Records, key: string, value: string): Promise<void> {
  if (!(await rec.update('settings', { key }, { value }))) await rec.insert('settings', { key, value });
}
export const stockTrackingOn = async (rec: Records) => (await setting(rec, 'stock_tracking')) === 'true';

export const id = uuidv7;
/** Only the named fields of a row (what an API answer shows), missing ones as null. */
export const pick = (r: Record<string, unknown>, cols: readonly string[]) => Object.fromEntries(cols.map((k) => [k, r[k] ?? null]));

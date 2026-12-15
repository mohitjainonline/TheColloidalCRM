import { seesUser, switchOn, visibleUsers, type VisSubject } from '@crm/app-sdk';

/**
 * Who sees which mail thread (owner 2026-12-15, N1b module "email"):
 *  - a private thread: only those with the switch "private threads" (the owner always);
 *  - a thread given to someone: that person, and everyone whose Email scope includes them;
 *  - a thread with customers: whoever's Email scope includes one of those customers' salesperson;
 *  - a thread from an unknown sender (no customer, given to nobody): only those with the switch "unknown senders";
 *  - scope "Everyone" (the owner, admin by default): all of the above except private ones without the switch.
 * The AI works with the same rule: it only ever reads threads the person sees.
 */
export interface ThreadAccess { private?: unknown; assigned_user_id?: unknown; customer_ids?: unknown }
export type CustomerOwners = Map<string, string | null>;   // customer id -> assigned salesperson

export function seesThread(ctx: VisSubject, t: ThreadAccess, owners: CustomerOwners): boolean {
  if (!ctx.userId) return true;                                         // the app itself (sync, notifications)
  if (t.private) return switchOn(ctx, 'email_private');
  const assigned = typeof t.assigned_user_id === 'string' ? t.assigned_user_id : null;
  if (assigned && seesUser(ctx, assigned, 'email')) return true;
  const customers = Array.isArray(t.customer_ids) ? (t.customer_ids as string[]) : [];
  if (!assigned && !customers.length) return switchOn(ctx, 'email_unknown');
  if (!visibleUsers(ctx, 'email')) return true;                          // scope "Everyone"
  return customers.some((c) => { const o = owners.get(c); return !!o && seesUser(ctx, o, 'email'); });
}

/** Sees the whole mailbox (folder counts, search on the server, the mailbox settings). */
export const seesAll = (ctx: VisSubject) => !ctx.userId || (!visibleUsers(ctx, 'email') && switchOn(ctx, 'email_unknown'));

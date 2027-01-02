import { customerScope, memberAccess } from '../identity/perms.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTenant, type Pool } from '@crm/db';
import { AppError } from '@crm/shared';
import { authenticate } from '../identity/guards.js';
import { appBySlug } from '../marketplace/registry.js';
import type { AppCaller } from '../internal/auth.js';

/**
 * Notification center (core). Apps (and core) tell a workspace's people about something new; the bell in the shell
 * lists it. Visibility: people with `perm`; when `allPerm` is set, only those with `allPerm` or the one `userId`
 * (a salesperson sees chats of THEIR customers, people with customer.all see every chat). Same `groupKey` within a day
 * = one notification with a count, unread again for everyone. Apps send with scope core:notify.
 */
export const NOTIFY = 'core:notify';
const PERM = z.string().regex(/^[a-z][a-z_]*\.[a-z_]+$/);
export const notifyBody = z.object({
  kind: z.string().regex(/^[a-z][a-z_]*\.[a-z_]+$/),
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().max(300).optional(),
  link: z.string().regex(/^\/app\/[A-Za-z0-9/_\-?=&.]{0,200}$/).optional(),     // only a place inside the shell
  perm: PERM, allPerm: PERM.optional(), userId: z.string().uuid().optional(),
  groupKey: z.string().min(1).max(200).optional()
}).strict();
// $1 the person, $2 their permissions, $V the people whose records they see (N1b: own / team / chain; themselves at least):
// a notification about one person's customer reaches that person and everyone whose scope includes them
// perm 'self' (core only, e.g. a reply to the person's own feedback ticket, N11): that one person only, nobody else
const visibleAt = (v: number) => `(CASE WHEN n.perm = 'self' THEN n.user_id = $1 ELSE ($2::text[] @> ARRAY['*'] OR n.perm = ANY($2)) AND (n.all_perm IS NULL OR $2::text[] @> ARRAY['*'] OR n.all_perm = ANY($2) OR n.user_id = ANY($${v}::uuid[])) END)`;

export type NotifyInput = z.infer<typeof notifyBody>;

/**
 * N12: after a notification is saved, the same news goes as a push to the One Team app of each person who sees it
 * (when Firebase is configured: app.ts sets the hook; without it nothing is sent). Never blocks or fails the notification.
 */
type PushHook = (tenantId: string, n: NotifyInput) => Promise<unknown>;
let pushHook: PushHook | null = null;
const inFlight = new Set<Promise<unknown>>();
export function setPushHook(h: PushHook | null) { pushHook = h; }
/** Tests: wait until the pushes started so far are done. */
export async function pushesSettled(): Promise<void> { await Promise.allSettled([...inFlight]); }

/** Does this person see notification `n` in the bell? (the same rule as `visibleAt`, for one person; used for push) */
export async function personSees(adminPool: Pool, tenantId: string, userId: string, n: Pick<NotifyInput, 'perm' | 'allPerm' | 'userId'>): Promise<boolean> {
  if (n.perm === 'self') return n.userId === userId;
  const a = await memberAccess(adminPool, tenantId, userId);
  if (!a) return false;
  const all = a.perms.includes('*');
  if (!all && !a.perms.includes(n.perm)) return false;
  if (!n.allPerm || all || a.perms.includes(n.allPerm)) return true;
  if (!n.userId) return false;
  const people = await customerScope(adminPool, tenantId, userId);
  return people === undefined || people.includes(n.userId);
}

export async function notify(adminPool: Pool, tenantId: string, source: string, n: NotifyInput): Promise<string> {
  const id = await saveNotification(adminPool, tenantId, source, n);
  if (pushHook) { const p = pushHook(tenantId, n).catch(() => {}); inFlight.add(p); void p.finally(() => inFlight.delete(p)); }
  return id;
}

async function saveNotification(adminPool: Pool, tenantId: string, source: string, n: NotifyInput): Promise<string> {
  const c = await adminPool.connect();
  try {
    await c.query('BEGIN');
    // one per group per day: a new event updates it (count, text, time) and makes it unread for everyone again
    const g = n.groupKey ? (await c.query<{ id: string }>(
      `SELECT id FROM notifications WHERE tenant_id=$1 AND source=$2 AND group_key=$3 AND updated_at > now() - interval '1 day' ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
      [tenantId, source, n.groupKey])).rows[0] : undefined;
    let id: string;
    if (g) {
      await c.query(`UPDATE notifications SET count=count+1, title=$2, body=$3, link=$4, updated_at=now() WHERE id=$1`, [g.id, n.title, n.body ?? null, n.link ?? null]);
      await c.query('DELETE FROM notification_reads WHERE notification_id=$1', [g.id]);
      id = g.id;
    } else {
      id = (await c.query<{ id: string }>(
        `INSERT INTO notifications (tenant_id, source, kind, group_key, title, body, link, perm, all_perm, user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [tenantId, source, n.kind, n.groupKey ?? null, n.title, n.body ?? null, n.link ?? null, n.perm, n.allPerm ?? null, n.userId ?? null])).rows[0]!.id;
    }
    // housekeeping: notifications are for today and the last weeks, not an archive
    if (Math.random() < 0.02) await c.query(`DELETE FROM notifications WHERE tenant_id=$1 AND updated_at < now() - interval '30 days'`, [tenantId]);
    await c.query('COMMIT');
    return id;
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}

export async function notificationRoutes(app: FastifyInstance, d: { pool: Pool; adminPool: Pool; caller: (req: FastifyRequest) => Promise<AppCaller> }): Promise<void> {
  // apps: tell the workspace's people
  app.post('/internal/core/notifications', async (req, reply) => {
    const caller = await d.caller(req);
    if (!(appBySlug(caller.slug)?.permissions ?? []).includes(NOTIFY)) throw new AppError(403, 'forbidden_scope', `${caller.slug} may not do this (needs ${NOTIFY})`);
    const id = await notify(d.adminPool, caller.tenantId, caller.slug, notifyBody.parse(req.body));
    return reply.status(201).send({ id });
  });

  /** The person's current permissions and whose customers they see (null user list = everyone: customer.all is in perms). */
  const whoSees = async (tid: string, sub: string, tokenPerms: string[]) => {
    const a = await memberAccess(d.adminPool, tid, sub);
    const scope = await customerScope(d.adminPool, tid, sub);
    return { perms: a?.perms ?? tokenPerms, people: scope ?? [sub] };
  };

  // people: the bell (newest first; unread = not read since its last update)
  app.get('/v1/notifications', { preHandler: authenticate }, async (req) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }).parse(req.query);
    const { perms, people } = await whoSees(req.user.tid, req.user.sub, req.user.perms);
    const visible = visibleAt(3);
    return withTenant(d.pool, req.user.tid, async (c) => {
      const rows = (await c.query(
        `SELECT n.id, n.source, n.kind, n.title, n.body, n.link, n.count, n.created_at, n.updated_at, (r.read_at IS NOT NULL AND r.read_at >= n.updated_at) AS read
           FROM notifications n LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.user_id = $1
          WHERE ${visible} AND n.updated_at > now() - interval '30 days' ORDER BY n.updated_at DESC LIMIT ${q.limit}`, [req.user.sub, perms, people])).rows;
      const unread = Number((await c.query<{ n: string }>(
        `SELECT count(*) AS n FROM notifications n LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.user_id = $1
          WHERE ${visible} AND n.updated_at > now() - interval '30 days' AND (r.read_at IS NULL OR r.read_at < n.updated_at)`, [req.user.sub, perms, people])).rows[0]!.n);
      return { unread, data: rows };
    });
  });

  // people: mark read (some, or all they can see)
  app.post('/v1/notifications/read', { preHandler: authenticate }, async (req) => {
    const b = z.object({ ids: z.array(z.string().uuid()).max(100).optional(), all: z.literal(true).optional() }).strict().refine((v) => v.ids || v.all, 'ids or all').parse(req.body);
    const { perms, people } = await whoSees(req.user.tid, req.user.sub, req.user.perms);
    const visible = visibleAt(4);
    return withTenant(d.pool, req.user.tid, async (c) => {
      const r = await c.query(
        `INSERT INTO notification_reads (notification_id, tenant_id, user_id, read_at)
         SELECT n.id, n.tenant_id, $1, now() FROM notifications n WHERE ${visible} AND ($3::uuid[] IS NULL OR n.id = ANY($3))
         ON CONFLICT (notification_id, user_id) DO UPDATE SET read_at = now()`, [req.user.sub, perms, b.all ? null : b.ids, people]);
      return { marked: r.rowCount };
    });
  });
}

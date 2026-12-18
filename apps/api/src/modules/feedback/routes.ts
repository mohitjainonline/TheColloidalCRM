import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticate } from '../identity/guards.js';
import { memberAccess } from '../identity/perms.js';
import type { AdminService } from '../admin/service.js';
import { clientIp } from '../admin/routes.js';
import type { FeedbackService, Person } from './service.js';

const uuid = z.string().uuid();
const STATUS = z.enum(['new', 'seen', 'planned', 'in_progress', 'done', 'wont_do']);

/**
 * N11 feedback API. Subscribers: /v1/feedback/* (their own tickets, the board, votes). The One team: /v1/admin/feedback/*
 * (admin session with 2-step, like every One Admin page; each change in platform_audit).
 */
export async function feedbackRoutes(app: FastifyInstance, d: { svc: FeedbackService; admin: AdminService; adminPool: import('@crm/db').Pool }) {
  const person = async (req: FastifyRequest): Promise<Person> => {
    const a = await memberAccess(d.adminPool, req.user.tid, req.user.sub).catch(() => null);
    return { tenantId: req.user.tid, userId: req.user.sub, perms: a?.perms ?? req.user.perms };
  };
  const auth = { preHandler: authenticate };
  // the real limits are per person and per business (FeedbackService); this only stops a flood from one address
  const sendLimit = { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } }, bodyLimit: 2_500_000 };

  app.get('/v1/feedback', auth, async (req) => ({ data: await d.svc.mine(await person(req)) }));
  app.post('/v1/feedback', sendLimit, async (req, reply) => {
    const b = z.object({
      type: z.enum(['bug', 'idea', 'question']), title: z.string().max(400), detail: z.string().max(12000).optional(),
      page: z.string().max(500).optional(), app: z.string().max(60).optional(), browser: z.string().max(600).optional(),
      screenshot: z.string().max(2_200_000).optional()
    }).strict().parse(req.body);
    return reply.status(201).send(await d.svc.submit(await person(req), { ...b, browser: b.browser ?? String(req.headers['user-agent'] ?? '') }));
  });
  app.get('/v1/feedback/board', auth, async (req) => d.svc.board(await person(req)));
  app.get('/v1/feedback/similar', auth, async (req) => d.svc.similar(await person(req), z.object({ q: z.string().max(2000).default('') }).parse(req.query).q));
  app.get('/v1/feedback/:id', auth, async (req) => d.svc.ticket(await person(req), uuid.parse((req.params as { id: string }).id)));
  app.post('/v1/feedback/:id/reply', { ...auth, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) =>
    d.svc.reply(await person(req), uuid.parse((req.params as { id: string }).id), z.object({ body: z.string().max(12000) }).strict().parse(req.body).body));
  app.get('/v1/feedback/:id/screenshot', auth, async (req, reply) => {
    const s = await d.svc.screenshotOf(await person(req), uuid.parse((req.params as { id: string }).id));
    return reply.header('content-type', s.type).header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff').send(s.buf);
  });
  app.post('/v1/feedback/:id/vote', auth, async (req) => d.svc.vote(await person(req), uuid.parse((req.params as { id: string }).id), true));
  app.delete('/v1/feedback/:id/vote', auth, async (req) => d.svc.vote(await person(req), uuid.parse((req.params as { id: string }).id), false));

  // ------------------------------------------------------------------ the One team
  const withAdmin = async (req: FastifyRequest) => {
    await authenticate(req);
    return d.admin.check(req.user.sub, req.headers['x-admin-session'] as string | undefined, clientIp(req));
  };
  app.get('/v1/admin/feedback', async (req) => {
    await withAdmin(req);
    const f = z.object({ type: z.enum(['bug', 'idea', 'question']).optional(), status: STATUS.optional(), app: z.string().max(60).optional(), tenantId: uuid.optional(),
      pilot: z.enum(['1', 'true']).optional(), task: z.enum(['none', 'approved', 'added']).optional(), merged: z.enum(['1', 'true']).optional() }).parse(req.query);
    return d.svc.inbox({ ...f, pilot: !!f.pilot, merged: !!f.merged });
  });
  app.get('/v1/admin/feedback/most-requested', async (req) => { await withAdmin(req); return d.svc.mostRequested(); });
  app.get('/v1/admin/feedback/groups', async (req) => { await withAdmin(req); return d.svc.groups(); });
  app.get('/v1/admin/feedback/:id', async (req) => { await withAdmin(req); return d.svc.detail(uuid.parse((req.params as { id: string }).id)); });
  app.get('/v1/admin/feedback/:id/screenshot', async (req, reply) => {
    await withAdmin(req);
    const s = await d.svc.screenshotOf(null, uuid.parse((req.params as { id: string }).id));
    return reply.header('content-type', s.type).header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff').send(s.buf);
  });
  app.post('/v1/admin/feedback/:id/reply', async (req) => {
    const a = await withAdmin(req); const id = uuid.parse((req.params as { id: string }).id);
    const b = z.object({ body: z.string().max(12000), internal: z.boolean().default(false) }).strict().parse(req.body);
    const r = await d.svc.teamReply(a.userId, id, b.body, b.internal);
    await d.admin.audit(a.userId, b.internal ? 'feedback.note' : 'feedback.reply', a.ip, id);
    return r;
  });
  app.patch('/v1/admin/feedback/:id', async (req) => {
    const a = await withAdmin(req); const id = uuid.parse((req.params as { id: string }).id);
    const b = z.object({ status: STATUS.optional(), priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(), onBoard: z.boolean().optional(),
      boardTitle: z.string().max(400).nullable().optional(), taskStatus: z.enum(['none', 'approved', 'added']).optional() }).strict().parse(req.body);
    const r = await d.svc.update(id, b);
    await d.admin.audit(a.userId, 'feedback.update', a.ip, id, b);
    return r;
  });
  app.post('/v1/admin/feedback/:id/merge', async (req) => {
    const a = await withAdmin(req); const id = uuid.parse((req.params as { id: string }).id);
    const { into } = z.object({ into: uuid }).strict().parse(req.body);
    const r = await d.svc.merge(id, into);
    await d.admin.audit(a.userId, 'feedback.merge', a.ip, id, { into });
    return r;
  });
}

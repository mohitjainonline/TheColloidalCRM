import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requirePerm } from '../identity/guards.js';
import type { TeamService } from './service.js';

const uuid = z.string().uuid();
const name = z.string().trim().min(1).max(120);
const method = z.enum(['email', 'ecode']);
const pin = z.string().regex(/^\d{4,6}$/, 'PIN must be 4 to 6 digits');
const perms = z.array(z.string().regex(/^[a-z][a-z0-9-]*\.[a-z_]{2,40}$/)).max(200);
const actor = (req: FastifyRequest) => ({ tid: req.user.tid, sub: req.user.sub, perms: req.user.perms });
/** N1b: "who sees what" for a role or a person: scope per module, switches on / off. */
const visibility = z.object({
  scopes: z.record(z.string().regex(/^[a-z][a-z_]{1,30}$/), z.enum(['own', 'team', 'chain', 'all'])).optional(),
  switches: z.record(z.string().regex(/^[a-z][a-z_]{1,30}$/), z.boolean()).optional()
}).strict();

/** Settings → Team and Roles (N1). Everything needs team.manage (owner '*', admin); the invite / PIN links are public. */
export async function teamRoutes(app: FastifyInstance, svc: TeamService, authRateLimitMax = 10): Promise<void> {
  const can = { preHandler: requirePerm('team.manage') };
  const strict = { config: { rateLimit: { max: authRateLimitMax, timeWindow: '1 minute' } } };

  app.get('/v1/team', can, async (req) => svc.list(actor(req)));
  app.post('/v1/team', can, async (req, reply) => {
    const b = z.object({ name, roleId: uuid, method, email: z.string().trim().max(254).optional(), pin: pin.optional() }).strict().parse(req.body);
    return reply.status(201).send(await svc.add(actor(req), b));
  });
  app.patch('/v1/team/:id', can, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ roleId: uuid.optional(), method: method.optional(), email: z.string().trim().max(254).optional(), name: name.optional(),
      reportsTo: uuid.nullable().optional(), visibility: visibility.extend({ teams: z.array(uuid).max(50).optional() }).strict().nullable().optional() }).strict().parse(req.body);
    return svc.update(actor(req), id, b);
  });
  // N1b: teams (product-wise / area-wise / other) and what can be set for "who sees what"
  app.get('/v1/team/visibility', can, async (req) => svc.hierarchy.catalog(req.user.tid));
  app.get('/v1/teams', can, async (req) => ({ data: await svc.hierarchy.teams(req.user.tid) }));
  const teamBody = z.object({ name: z.string().trim().min(1).max(80), kind: z.enum(['product', 'area', 'other']).default('other'), leadUserId: uuid.nullable().optional(), members: z.array(uuid).max(500).optional() }).strict();
  app.post('/v1/teams', can, async (req, reply) => reply.status(201).send(await svc.hierarchy.createTeam(actor(req), teamBody.parse(req.body))));
  app.patch('/v1/teams/:id', can, async (req) => svc.hierarchy.updateTeam(actor(req), z.object({ id: uuid }).parse(req.params).id,
    z.object({ name: z.string().trim().min(1).max(80).optional(), kind: z.enum(['product', 'area', 'other']).optional(), leadUserId: uuid.nullable().optional(), members: z.array(uuid).max(500).optional() }).strict().parse(req.body)));
  app.delete('/v1/teams/:id', can, async (req, reply) => { await svc.hierarchy.deleteTeam(actor(req), z.object({ id: uuid }).parse(req.params).id); return reply.status(204).send(); });
  app.post('/v1/team/:id/deactivate', can, async (req) => svc.setActive(actor(req), z.object({ id: uuid }).parse(req.params).id, false));
  app.post('/v1/team/:id/activate', can, async (req) => svc.setActive(actor(req), z.object({ id: uuid }).parse(req.params).id, true));
  app.post('/v1/team/:id/pin', can, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return svc.resetPin(actor(req), id, z.object({ pin: pin.optional() }).strict().parse(req.body ?? {}).pin);
  });
  // the same subscriber's existing members (from its other businesses): the owner's list, and adding one here directly
  app.get('/v1/team/candidates', can, async (req) => svc.candidates(actor(req)));
  app.post('/v1/team/existing', can, async (req, reply) => {
    const b = z.object({ userId: uuid.optional(), email: z.string().trim().max(254).optional(), employeeCode: z.string().trim().max(40).optional(), roleId: uuid }).strict()
      .refine((x) => [x.userId, x.email, x.employeeCode].filter(Boolean).length === 1, 'Give one of userId, email, employeeCode').parse(req.body);
    return reply.status(201).send(await svc.addExisting(actor(req), b));
  });
  app.post('/v1/team/:id/link', can, async (req) => svc.newLink(actor(req), z.object({ id: uuid }).parse(req.params).id));
  app.get('/v1/team/activity', can, async (req) => ({ data: await svc.activity(actor(req)) }));

  app.get('/v1/roles', can, async (req) => svc.roles(actor(req)));
  app.post('/v1/roles', can, async (req, reply) =>
    reply.status(201).send(await svc.createRole(actor(req), z.object({ name: z.string().trim().min(2).max(60), permissions: perms, visibility: visibility.optional() }).strict().parse(req.body))));
  app.patch('/v1/roles/:id', can, async (req) => svc.updateRole(actor(req), z.object({ id: uuid }).parse(req.params).id,
    z.object({ name: z.string().trim().min(2).max(60).optional(), permissions: perms.optional(), visibility: visibility.optional() }).strict().parse(req.body)));
  app.delete('/v1/roles/:id', can, async (req, reply) => { await svc.deleteRole(actor(req), z.object({ id: uuid }).parse(req.params).id); return reply.status(204).send(); });

  // the member's side: open the link, then set a password / use Google, or choose the PIN
  const token = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{40,60}$/) });
  app.get('/v1/team/join/:token', strict, async (req) => svc.inviteInfo(token.parse(req.params).token));
  app.post('/v1/team/join/:token', strict, async (req) => {
    const b = z.object({ password: z.string().min(10, 'Password must be at least 10 characters').max(128).optional(), pin: pin.optional(), googleCredential: z.string().min(20).max(4000).optional() }).strict().parse(req.body);
    return svc.acceptInvite(token.parse(req.params).token, b, { ip: req.ip, userAgent: req.headers['user-agent'] });
  });
}

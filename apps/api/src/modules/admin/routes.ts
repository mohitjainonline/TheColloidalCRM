import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticate } from '../identity/guards.js';
import type { Admin, AdminService } from './service.js';
import type { AdminDriveBackups } from './drive-backups.js';

/** The visitor's address: Caddy (on our private network) passes it on in X-Forwarded-For; anyone else is taken as is. */
export function clientIp(req: FastifyRequest): string {
  const peer = req.ip ?? '';
  const internal = /^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|::1$|::ffff:(127|10|172|192)\.|fc|fd)/.test(peer);
  const fwd = String(req.headers['x-forwarded-for'] ?? '').split(',')[0]!.trim();
  return internal && fwd ? fwd : peer;
}

/**
 * N13 One Admin API (/v1/admin/*). Every route needs the person's login; all but me / 2-step need an admin session
 * (header X-Admin-Session) opened with the 2-step code. Admin pages show platform metadata only.
 */
export async function adminRoutes(app: FastifyInstance, d: { admin: AdminService; drive: AdminDriveBackups }) {
  const withAdmin = async (req: FastifyRequest): Promise<Admin> => {
    await authenticate(req);
    return d.admin.check(req.user.sub, req.headers['x-admin-session'] as string | undefined, clientIp(req));
  };
  const code = z.object({ code: z.string().trim().regex(/^\d{6}$/).optional(), backupCode: z.string().trim().max(20).optional() }).strict()
    .refine((v) => !!v.code !== !!v.backupCode, 'Give the 6-digit code or one backup code');
  const limited = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };

  app.get('/v1/admin/me', { preHandler: authenticate }, async (req) => d.admin.me(req.user.sub, clientIp(req)));
  app.post('/v1/admin/2fa/setup', { preHandler: authenticate, ...limited }, async (req) => d.admin.setup(req.user.sub, clientIp(req)));
  app.post('/v1/admin/2fa/enable', { preHandler: authenticate, ...limited }, async (req) =>
    d.admin.enable(req.user.sub, z.object({ code: z.string().trim().regex(/^\d{6}$/) }).strict().parse(req.body).code, clientIp(req)));
  app.post('/v1/admin/session', { preHandler: authenticate, ...limited }, async (req) => d.admin.login(req.user.sub, code.parse(req.body), clientIp(req)));
  app.post('/v1/admin/logout', async (req, reply) => { await d.admin.logout(await withAdmin(req)); return reply.status(204).send(); });

  // businesses: metadata only
  app.get('/v1/admin/businesses', async (req) => { await withAdmin(req); return { data: await d.admin.businesses() }; });
  app.get('/v1/admin/businesses/:id', async (req) => {
    const a = await withAdmin(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    await d.admin.audit(a.userId, 'admin.business_viewed', a.ip, id);
    return d.admin.business(id);
  });

  app.get('/v1/admin/health', async (req) => { await withAdmin(req); return d.admin.health(); });
  app.get('/v1/admin/audit', async (req) => { await withAdmin(req); return { data: await d.admin.auditLog() }; });

  // backups to the owner's Google Drive (encrypted on the host; core only uploads ciphertext)
  app.get('/v1/admin/backups', async (req) => { await withAdmin(req); return d.drive.status(); });
  app.post('/v1/admin/backups/drive', async (req) => { await withAdmin(req); return d.drive.start(req.user.tid, req.user.sub); });
  app.delete('/v1/admin/backups/drive', async (req, reply) => { const a = await withAdmin(req); await d.drive.disconnect(a.userId); return reply.status(204).send(); });
  app.post('/v1/admin/backups/run', async (req) => {
    const a = await withAdmin(req);
    await d.drive.requestNow(a.userId);
    const now = await d.drive.runPending('button');   // a set made earlier and not sent yet goes right away
    return { requested: true, uploaded: now.uploaded, archive: now.archive, logs: now.logs, error: now.error ?? null };
  });
  // once: an encrypted archive of every database backup still on the server (the host makes it; the worker sends it)
  app.post('/v1/admin/backups/archive', async (req) => {
    const a = await withAdmin(req);
    await d.drive.requestArchive(a.userId);
    return { requested: true };
  });

  // the weekly tester's suggestions (N14): the owner decides; approved ones go to the task list
  app.get('/v1/admin/tester', async (req) => {
    await withAdmin(req);
    const { status } = z.object({ status: z.enum(['pending', 'approved', 'rejected', 'added']).optional() }).parse(req.query);
    return d.admin.suggestions(status);
  });
  app.post('/v1/admin/tester/:id/decide', async (req) => {
    const a = await withAdmin(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ status: z.enum(['approved', 'rejected', 'added']), note: z.string().max(1000).optional() }).strict().parse(req.body);
    return d.admin.decide(a, id, b.status, b.note);
  });
  app.get('/v1/admin/tester/screenshots/:name', async (req, reply) => {
    await withAdmin(req);
    const { name } = z.object({ name: z.string().max(130) }).parse(req.params);
    const buf = await d.admin.screenshot(name);
    const type = name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
    return reply.header('content-type', type).header('cache-control', 'private, no-store').send(buf);
  });
}

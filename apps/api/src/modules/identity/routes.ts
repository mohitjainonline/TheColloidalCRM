import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticate } from './guards.js';
import type { IdentityService, RequestCtx } from './service.js';

const email = z.string().trim().email().max(254);
const password = z.string().min(10, 'Password must be at least 10 characters').max(128);

const signupBody = z.object({
  email, password,
  fullName: z.string().trim().min(1).max(120),
  businessName: z.string().trim().min(2).max(120)
});
const loginBody = z.object({ email, password: z.string().min(1).max(128), tenantId: z.string().uuid().optional() });
const tokenBody = z.object({ refreshToken: z.string().min(40).max(200) });
const codeBody = z.object({ code: z.string().regex(/^\d{6}$/) });

const ctxOf = (req: FastifyRequest): RequestCtx => ({ ip: req.ip, userAgent: req.headers['user-agent'] });

export async function identityRoutes(app: FastifyInstance, svc: IdentityService, authRateLimitMax = 10): Promise<void> {
  // Brute-force protection on credential endpoints (on top of the global limit).
  const strict = { config: { rateLimit: { max: authRateLimitMax, timeWindow: '1 minute' } } };
  app.post('/v1/auth/signup', strict, async (req, reply) => {
    const body = signupBody.parse(req.body);
    return reply.status(201).send(await svc.signup(body, ctxOf(req)));
  });

  app.post('/v1/auth/login', strict, async (req) => svc.login(loginBody.parse(req.body), ctxOf(req)));

  app.post('/v1/auth/refresh', strict, async (req) => svc.refresh(tokenBody.parse(req.body).refreshToken, ctxOf(req)));

  app.post('/v1/auth/logout', async (req, reply) => {
    await svc.logout(tokenBody.parse(req.body).refreshToken);
    return reply.status(204).send();
  });

  app.post('/v1/auth/verify-email/request', { ...strict, preHandler: authenticate }, async (req, reply) => {
    await svc.requestEmailOtp(req.user.sub);
    return reply.status(202).send({ status: 'sent' });
  });

  app.post('/v1/auth/verify-email/confirm', { ...strict, preHandler: authenticate }, async (req) => {
    await svc.confirmEmailOtp(req.user.sub, codeBody.parse(req.body).code);
    return { status: 'verified' };
  });

  app.get('/v1/me', { preHandler: authenticate }, async (req) => ({
    ...(await svc.me(req.user.sub, req.user.tid)),
    permissions: req.user.perms
  }));
}

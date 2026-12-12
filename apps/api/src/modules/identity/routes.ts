import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '@crm/shared';
import { authenticate } from './guards.js';
import type { IdentityService, RequestCtx } from './service.js';
import type { FacebookLogin } from './facebook.js';
import type { GoogleLogin } from './google-login.js';

const email = z.string().trim().email().max(254);
const password = z.string().min(10, 'Password must be at least 10 characters').max(128);

const signupBody = z.object({
  email, password,
  fullName: z.string().trim().min(1).max(120),
  businessName: z.string().trim().min(2).max(120)
});
// one box (N1): "identifier" is an email or an employee code; `email` is still accepted from older clients. A code goes with a PIN.
const loginBody = z.object({
  identifier: z.string().trim().min(2).max(254).optional(), email: z.string().trim().min(2).max(254).optional(),
  password: z.string().min(1).max(128).optional(), pin: z.string().min(1).max(12).optional(),
  tenantId: z.string().uuid().optional()          // ignored: one email / code = one business
}).refine((b) => b.identifier || b.email, 'Enter your email or employee code').refine((b) => b.password || b.pin, 'Enter your password or PIN');
const tokenBody = z.object({ refreshToken: z.string().min(40).max(200) });
const codeBody = z.object({ code: z.string().regex(/^\d{6}$/) });

const ctxOf = (req: FastifyRequest): RequestCtx => ({ ip: req.ip, userAgent: req.headers['user-agent'] });

const facebookBody = z.object({
  accessToken: z.string().min(20).max(1000),
  tenantId: z.string().uuid().optional(),   // ignored (one business per person)
  businessName: z.string().trim().min(2).max(120).optional(),
  fullName: z.string().trim().min(1).max(120).optional()
}).strict();

const googleBody = z.object({
  credential: z.string().min(20).max(4000),
  tenantId: z.string().uuid().optional(),
  businessName: z.string().trim().min(2).max(120).optional(),
  fullName: z.string().trim().min(1).max(120).optional()
}).strict();

export async function identityRoutes(app: FastifyInstance, svc: IdentityService, authRateLimitMax = 10, fb?: FacebookLogin, google?: GoogleLogin): Promise<void> {
  // Brute-force protection on credential endpoints (on top of the global limit).
  const strict = { config: { rateLimit: { max: authRateLimitMax, timeWindow: '1 minute' } } };
  app.post('/v1/auth/signup', strict, async (req, reply) => {
    const body = signupBody.parse(req.body);
    return reply.status(201).send(await svc.signup(body, ctxOf(req)));
  });

  app.post('/v1/auth/login', strict, async (req) => {
    const b = loginBody.parse(req.body);
    return svc.login({ identifier: (b.identifier ?? b.email)!, password: b.password, pin: b.pin }, ctxOf(req));
  });

  // Sign in / sign up with Facebook: what the browser needs to open Facebook's window (public values only)
  app.get('/v1/auth/facebook', async () => fb?.publicConfig() ?? { available: false });
  // The token from Facebook's window. Meta confirms it (valid, issued to our app) before anything else happens.
  app.post('/v1/auth/facebook', strict, async (req, reply) => {
    const b = facebookBody.parse(req.body);
    if (!fb?.available) throw new AppError(404, 'not_available', 'Signing in with Facebook is not available.');
    const r = await svc.social('facebook', await fb.profile(b.accessToken), { businessName: b.businessName, fullName: b.fullName }, ctxOf(req));
    return reply.status('accessToken' in r && b.businessName ? 201 : 200).send(r);
  });

  // Sign in / sign up with Google: the client id for Google's button, then the ID token (credential) it gives
  app.get('/v1/auth/google', async () => google?.publicConfig() ?? { available: false });
  app.post('/v1/auth/google', strict, async (req, reply) => {
    const b = googleBody.parse(req.body);
    if (!google?.available) throw new AppError(404, 'not_available', 'Signing in with Google is not available.');
    const r = await svc.social('google', await google.profile(b.credential), { businessName: b.businessName, fullName: b.fullName }, ctxOf(req));
    return reply.status('accessToken' in r && b.businessName ? 201 : 200).send(r);
  });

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

import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '@crm/shared';
import { appBySlug } from '../marketplace/registry.js';
import { callAppOp, type AppOpDeps } from '../apps-clients/app-op.js';
import type { AppCaller } from '../internal/auth.js';

/**
 * Public UPI payment pages (free UPI collection, 2026-12-10).
 *  - The Online payments app asks core to sign a link for one of its payment requests (POST /internal/core/pay-links,
 *    scope core:pay_links). The token = workspace id + request id + an HMAC (key derived from MASTER_KEY): it cannot be
 *    guessed or changed, and it carries no amount; the page reads amount and UPI ID from the app.
 *  - The customer's browser (no login) reads the page (GET /v1/pay/:token) and may submit the UTR (POST /v1/pay/:token/utr).
 *    Core checks the token and that the workspace still has the app, then calls the app's operation for that workspace
 *    only. Strict rate limits; nothing about any other request or merchant can be reached from a token.
 */
export const PAY_LINKS = 'core:pay_links';

export function payLinkKey(masterKeyBase64: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(masterKeyBase64, 'base64'), Buffer.alloc(0), 'one:pay-links:v1', 32));
}
const hex = (uuid: string) => Buffer.from(uuid.replace(/-/g, ''), 'hex');
const uuidOf = (b: Buffer) => { const h = b.toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };

export function signPayToken(key: Buffer, tenantId: string, transactionId: string): string {
  const ids = Buffer.concat([hex(tenantId), hex(transactionId)]);
  const mac = createHmac('sha256', key).update(ids).digest().subarray(0, 16);
  return Buffer.concat([ids, mac]).toString('base64url');
}
export function verifyPayToken(key: Buffer, token: string): { tenantId: string; transactionId: string } | null {
  if (!/^[A-Za-z0-9_-]{64}$/.test(token)) return null;
  const raw = Buffer.from(token, 'base64url');
  if (raw.length !== 48) return null;
  const ids = raw.subarray(0, 32), mac = raw.subarray(32);
  const want = createHmac('sha256', key).update(ids).digest().subarray(0, 16);
  if (!timingSafeEqual(mac, want)) return null;
  return { tenantId: uuidOf(ids.subarray(0, 16)), transactionId: uuidOf(ids.subarray(16)) };
}

const uuid = z.string().uuid();
const invalid = () => new AppError(404, 'not_found', 'This payment link is not valid.');

export async function payLinkInternalRoutes(app: FastifyInstance, d: { key: Buffer; publicUrl: string; caller: (req: FastifyRequest) => Promise<AppCaller> }): Promise<void> {
  app.post('/internal/core/pay-links', async (req) => {
    const c = await d.caller(req);
    if (!(appBySlug(c.slug)?.permissions ?? []).includes(PAY_LINKS)) throw new AppError(403, 'forbidden_scope', `${c.slug} may not do this (needs ${PAY_LINKS})`);
    const { transactionId } = z.object({ transactionId: uuid }).strict().parse(req.body);
    const token = signPayToken(d.key, c.tenantId, transactionId);
    return { token, url: `${d.publicUrl.replace(/\/$/, '')}/pay/${token}` };
  });
}

export async function payLinkPublicRoutes(app: FastifyInstance, d: AppOpDeps & { key: Buffer }): Promise<void> {
  const resolve = async (token: string) => {
    const v = verifyPayToken(d.key, token);
    if (!v || !(await d.gate.has(v.tenantId, 'payments'))) throw invalid();   // app switched off: the link stops working
    return v;
  };
  app.get('/v1/pay/:token', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { token } = z.object({ token: z.string().max(100) }).parse(req.params);
    const v = await resolve(token);
    const out = await callAppOp(d, 'payments', 'checkout', v.tenantId, { transactionId: v.transactionId });
    return reply.header('cache-control', 'no-store').header('x-robots-tag', 'noindex').send(out);
  });
  app.post('/v1/pay/:token/utr', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (req) => {
    const { token } = z.object({ token: z.string().max(100) }).parse(req.params);
    const { utr } = z.object({ utr: z.string().trim().max(40) }).strict().parse(req.body);
    const v = await resolve(token);
    return callAppOp(d, 'payments', 'submit_utr', v.tenantId, { transactionId: v.transactionId, utr });
  });
}

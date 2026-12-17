import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { AppError } from '@crm/shared';
import { callAppOp, type AppOpDeps } from '../apps-clients/app-op.js';

/**
 * The Marketing app's door to the outside (N5, 2026-12-17): the unsubscribe link in every campaign email.
 *  - GET  /public/marketing/<business>/u/<token>   a page with one "Unsubscribe" button (a mail scanner opening the
 *    link never unsubscribes anyone by itself);
 *  - POST /public/marketing/<business>/u/<token>   the button, and mail apps' one-click unsubscribe (RFC 8058:
 *    List-Unsubscribe-Post "List-Unsubscribe=One-Click"). The app keeps the address on its suppression list.
 * The token is random per recipient and known only to that business's store; plain HTML, no script.
 */
const params = z.object({ tid: z.string().uuid(), token: z.string().regex(/^[A-Za-z0-9_-]{20,80}$/) });
const page = (reply: FastifyReply, html: string, code = 200) => reply.code(code).header('content-type', 'text/html; charset=utf-8').header('cache-control', 'no-store')
  .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'").header('x-robots-tag', 'noindex').send(html);
const gone = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Link not found</title><div style="font-family:system-ui;max-width:520px;margin:32px auto;padding:22px;border:1px solid #e5e7eb;border-radius:14px"><h1 style="font-size:1.3rem;margin-top:0">Link not found</h1><p>This unsubscribe link is not valid any more.</p></div>';

export async function marketingPublicRoutes(app: FastifyInstance, d: AppOpDeps): Promise<void> {
  await app.register(async (scope) => {
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 4096 }, (_req, body, done) => done(null, body));
    scope.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 4096 }, (_req, body, done) => done(null, body));
    const run = async (op: 'unsub_page' | 'unsubscribe', raw: unknown, reply: FastifyReply) => {
      const p = params.safeParse(raw);
      if (!p.success || !(await d.gate.has(p.data.tid, 'marketing'))) return page(reply, gone, 404);
      try {
        const out = await callAppOp<{ html: string; code?: number }>(d, 'marketing', op, p.data.tid, { token: p.data.token });
        return page(reply, out.html, out.code ?? 200);
      } catch (e) {
        if (e instanceof AppError && e.status < 500) return page(reply, gone, 404);
        return page(reply, gone.replace('Link not found', 'Please try again').replace('This unsubscribe link is not valid any more.', 'This page is not available right now. Please try again in a few minutes.'), 503);
      }
    };
    scope.get('/public/marketing/:tid/u/:token', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, (req, reply) => run('unsub_page', req.params, reply));
    scope.post('/public/marketing/:tid/u/:token', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, (req, reply) => run('unsubscribe', req.params, reply));
  });
}

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePerm } from '../identity/guards.js';
import { renderSaasInvoicePdf } from './pdf.js';
import type { BillingService } from './service.js';
import type { CouponService } from './coupons.js';

/** Billing page API (workspace owners: permission billing.manage) and the platform Razorpay webhook. */
export async function saasBillingRoutes(app: FastifyInstance, d: { billing: BillingService; sellerName: string; coupons?: CouponService }): Promise<void> {
  app.get('/v1/billing', { preHandler: requirePerm('billing.manage') }, async (req) => d.billing.summary(req.user.tid));

  app.post('/v1/billing/apps/:slug/checkout', { preHandler: requirePerm('billing.manage') }, async (req) => {
    const { slug } = z.object({ slug: z.string().min(1).max(40) }).parse(req.params);
    return d.billing.checkout(req.user.tid, slug);
  });

  // a coupon code from the One team (owner 2026-12-20); the same "not valid" for any wrong code, and few tries a minute
  app.post('/v1/billing/coupon', { preHandler: requirePerm('billing.manage'), config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    if (!d.coupons) throw new Error('coupons off');
    const { code } = z.object({ code: z.string().trim().min(3).max(32) }).strict().parse(req.body);
    const r = await d.coupons.apply(req.user.tid, code, { kind: 'subscriber', userId: req.user.sub });
    return { code: r.code, percent: r.percent, apps: r.apps, endsAt: r.ends_at };
  });

  app.get('/v1/billing/invoices/:id/pdf', { preHandler: requirePerm('billing.manage') }, async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const inv = await d.billing.invoice(req.user.tid, id);
    const pdf = await renderSaasInvoicePdf(inv, d.sellerName);
    return reply.type('application/pdf').header('content-disposition', `attachment; filename="${inv.number.replace(/[^A-Za-z0-9-]/g, '_')}.pdf"`).send(pdf);
  });

  // signatures are over the raw bytes: keep the body as a string in this scope
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_r, body, done) => done(null, body));
    scope.post('/webhooks/razorpay/platform', async (req) => d.billing.handleWebhook(String(req.body ?? ''), req.headers));
  });
}

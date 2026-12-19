import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { AppError } from '@crm/shared';
import { callAppOp, type AppOpDeps } from '../apps-clients/app-op.js';

/**
 * The Helpdesk app's public door (N10): the business's own support form, plain HTML with no script, served by core;
 * the app keeps the form and makes the ticket. Per-IP limits here, per-form / per-IP limits and a honeypot in the app.
 *   GET / POST /public/helpdesk/<business>/form/<form>
 */
const uuid = z.string().uuid();
export type HelpdeskPublicDeps = AppOpDeps & { publicUrl: string };

export async function helpdeskPublicRoutes(app: FastifyInstance, d: HelpdeskPublicDeps): Promise<void> {
  await app.register(async (scope) => {
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 65_536 }, (_req, body, done) => done(null, body));
    const page = (reply: FastifyReply, html: string, code = 200) => reply.code(code).header('content-type', 'text/html; charset=utf-8').header('cache-control', 'no-store')
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors *; base-uri 'none'").header('x-robots-tag', 'noindex').send(html);
    const formPath = (tid: string, formId: string) => `${d.publicUrl.replace(/\/$/, '')}/api/public/helpdesk/${tid}/form/${formId}`;
    const errHtml = (m: string) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Please check</title><div style="font-family:system-ui;max-width:520px;margin:24px auto;padding:20px;border:1px solid #e5e7eb;border-radius:14px"><h1 style="font-size:1.3rem">Please check</h1><p>${m.replace(/[&<>"']/g, '')}</p><p style="color:#777">Go back and try again.</p></div>`;

    scope.get('/public/helpdesk/:tid/form/:formId', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
      const p = z.object({ tid: uuid, formId: uuid }).safeParse(req.params);
      if (!p.success || !(await d.gate.has(p.data.tid, 'helpdesk'))) return page(reply, errHtml('This form is not available.'), 404);
      try {
        const out = await callAppOp<{ html: string }>(d, 'helpdesk', 'form_page', p.data.tid, { formId: p.data.formId, action: formPath(p.data.tid, p.data.formId) });
        return page(reply, out.html);
      } catch (e) { return page(reply, errHtml(e instanceof AppError && e.status < 500 ? e.message : 'This form is not available right now.'), e instanceof AppError && e.status < 500 ? e.status : 503); }
    });
    scope.post('/public/helpdesk/:tid/form/:formId', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
      const p = z.object({ tid: uuid, formId: uuid }).safeParse(req.params);
      if (!p.success || !(await d.gate.has(p.data.tid, 'helpdesk'))) return page(reply, errHtml('This form is not available.'), 404);
      const fields: Record<string, string | string[]> = {};
      for (const [k, v] of new URLSearchParams(typeof req.body === 'string' ? req.body : '')) {
        if (Object.keys(fields).length > 60) break;
        const val = v.slice(0, 4000);
        fields[k] = fields[k] === undefined ? val : [fields[k] as string | string[], val].flat().slice(0, 50);
      }
      try {
        const out = await callAppOp<{ html: string }>(d, 'helpdesk', 'form_submit', p.data.tid, { formId: p.data.formId, fields, ip: req.ip ?? null });
        return page(reply, out.html);
      } catch (e) { return page(reply, errHtml(e instanceof AppError && e.status < 500 ? e.message : 'Your request could not be sent right now. Please try again in a minute.'), e instanceof AppError && e.status < 500 ? e.status : 503); }
    });
  });
}

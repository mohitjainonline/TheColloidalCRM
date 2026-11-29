import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Pool } from '@crm/db';
import { AppError } from '@crm/shared';
import { callAppOp, type AppOpDeps } from '../apps-clients/app-op.js';

/**
 * The public address payment gateways call: POST /webhooks/payments/<connectionId> (it stays in core, so the address the
 * workspace gave Razorpay keeps working). Core only routes: which workspace owns the connection, and does it have the Online
 * payments app? Then the RAW body and the signature headers go to that app's `webhook` operation (P16), which verifies the
 * signature with the workspace's secret and records the payment through the Inventory app.
 */
const FORWARDED_HEADERS = ['x-razorpay-signature', 'x-razorpay-event-id', 'x-test-signature'];

export async function paymentWebhookRoutes(app: FastifyInstance, d: AppOpDeps & { adminPool: Pool }): Promise<void> {
  await app.register(async (scope) => {
    // keep the body as the exact raw string: signatures are computed over the raw bytes
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));

    scope.post('/webhooks/payments/:connectionId', async (req, reply) => {
      const { connectionId } = z.object({ connectionId: z.string().uuid() }).parse(req.params);
      const conn = (await d.adminPool.query<{ tenant_id: string }>(
        `SELECT tenant_id FROM connections WHERE id=$1 AND kind='payment' AND status='connected'`, [connectionId])).rows[0];
      if (!conn) throw new AppError(404, 'not_found', 'Unknown connection');                                                     // disconnected = no new calls accepted
      if (!(await d.gate.has(conn.tenant_id, 'payments'))) throw new AppError(404, 'not_found', 'Unknown connection');            // app switched off
      const headers: Record<string, string> = {};
      for (const h of FORWARDED_HEADERS) { const v = req.headers[h]; if (typeof v === 'string') headers[h] = v; }
      const out = await callAppOp<{ received: boolean; results: unknown[] }>(d, 'payments', 'webhook', conn.tenant_id,
        { connectionId, body: typeof req.body === 'string' ? req.body : '', headers });
      return reply.status(200).send(out);
    });
  });
}

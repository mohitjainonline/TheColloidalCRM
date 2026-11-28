import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { AppError, SecretVault } from '@crm/shared';
import { recordPayment } from '../billing/payments.js';
import { parseScaled } from '../pricing/money.js';

/**
 * Payment gateway adapters (Razorpay, …) live behind this interface. An adapter's ONLY jobs are:
 *   1. verify the provider's signature over the RAW body using the tenant's webhook secret
 *   2. translate the provider payload into neutral GatewayEvents
 * Everything after that (dedupe, allocation, ledger) is gateway-agnostic and shared.
 * No adapter is registered by default: verify the provider's current webhook docs before writing one.
 */
export class InvalidSignature extends Error {}
export interface GatewayEvent {
  eventId: string;                 // provider's unique event id (dedupe key)
  type: 'captured' | 'failed' | 'link_expired' | 'link_cancelled';
  providerPaymentId: string | null; // null for pure link-status events
  amount: string;                  // major units, e.g. "236.00"
  currency: string;
  invoiceId: string | null;        // our invoice id echoed back through provider metadata
  linkId?: string | null;          // provider payment-link id (ties the event to a payment_requests row)
  linkFinal?: boolean;             // true when the link is now fully paid
}
export interface PaymentGatewayAdapter {
  parse(rawBody: string, headers: Record<string, string | string[] | undefined>, secrets: Record<string, string>): GatewayEvent[];
}
export type GatewayRegistry = Record<string, PaymentGatewayAdapter>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function gatewayWebhookRoutes(app: FastifyInstance, deps: { pool: DataPool; adminPool: Pool; gate?: EntitlementGate; vault: SecretVault; gateways: GatewayRegistry }): Promise<void> {
  // Encapsulated scope: keep the body as the exact raw string (signatures are computed over raw bytes).
  await app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));

    scope.post('/webhooks/payments/:connectionId', async (req, reply) => {
      const { connectionId } = z.object({ connectionId: z.string().uuid() }).parse(req.params);
      const conn = (await deps.adminPool.query<{ id: string; tenant_id: string; provider: string; secret_enc: Buffer | null; key_version: number }>(
        `SELECT id, tenant_id, provider, secret_enc, key_version FROM connections WHERE id=$1 AND kind='payment' AND status='connected'`, [connectionId])).rows[0];
      const adapter = conn && deps.gateways[conn.provider];
      if (!conn || !conn.secret_enc || !adapter) throw new AppError(404, 'not_found', 'Unknown connection'); // disconnected = no new calls accepted
      if (deps.gate && !(await deps.gate.has(conn.tenant_id, 'payments'))) throw new AppError(404, 'not_found', 'Unknown connection'); // app switched off

      const secrets = JSON.parse(deps.vault.decrypt(conn.secret_enc, conn.key_version, `${conn.tenant_id}:${conn.id}`)) as Record<string, string>;
      let events: GatewayEvent[];
      try {
        events = adapter.parse(typeof req.body === 'string' ? req.body : '', req.headers, secrets);
      } catch (e) {
        if (e instanceof InvalidSignature) throw new AppError(401, 'invalid_signature', 'Signature verification failed');
        throw new AppError(400, 'bad_payload', 'Could not parse webhook payload');
      }

      const results = await withTenant(deps.pool, conn.tenant_id, async (c) => {
        const out: { eventId: string; result: string }[] = [];
        for (const ev of events) {
          // dedupe layer 1: the provider's event id (same tx as processing, so a crash lets the provider retry)
          const first = await c.query(
            'INSERT INTO processed_events (provider, external_event_id, tenant_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1',
            [conn.provider, ev.eventId, conn.tenant_id]);
          if (!first.rowCount) { out.push({ eventId: ev.eventId, result: 'duplicate' }); continue; }

          if (ev.type === 'link_expired' || ev.type === 'link_cancelled') {
            if (ev.linkId) await c.query(`UPDATE payment_requests SET status=$3 WHERE connection_id=$1 AND provider_link_id=$2 AND status IN ('created','partially_paid')`,
              [conn.id, ev.linkId, ev.type === 'link_expired' ? 'expired' : 'cancelled']);
            out.push({ eventId: ev.eventId, result: 'link_updated' });
            continue;
          }

          if (!ev.providerPaymentId) { out.push({ eventId: ev.eventId, result: 'ignored_no_payment_id' }); continue; }

          const inv = ev.invoiceId && UUID.test(ev.invoiceId)
            ? (await c.query<{ customer_id: string }>('SELECT customer_id FROM invoices WHERE id=$1', [ev.invoiceId])).rows[0] // RLS: only THIS tenant's invoices
            : undefined;
          if (!inv) { out.push({ eventId: ev.eventId, result: 'ignored_unknown_invoice' }); continue; }
          const cur = (await c.query<{ currency: string }>('SELECT currency FROM tenants WHERE id=$1', [conn.tenant_id])).rows[0]!.currency;
          if (ev.currency.toUpperCase() !== cur) { out.push({ eventId: ev.eventId, result: 'ignored_currency_mismatch' }); continue; }

          if (ev.type === 'failed') {
            await c.query(
              `INSERT INTO payments (tenant_id, customer_id, invoice_id, connection_id, method, amount, currency, status, provider_ref, verified_at)
               VALUES ($1,$2,$3,$4,'gateway',$5,$6,'failed',$7, now()) ON CONFLICT DO NOTHING`,
              [conn.tenant_id, inv.customer_id, ev.invoiceId, conn.id, ev.amount, cur, ev.providerPaymentId]);
            if (ev.linkId) await c.query(`UPDATE payment_requests SET error='payment attempt failed' WHERE connection_id=$1 AND provider_link_id=$2`, [conn.id, ev.linkId]);
            out.push({ eventId: ev.eventId, result: 'failed_recorded' });
            continue;
          }

          // dedupe layer 2: unique provider_ref per connection inside recordPayment
          const r = await recordPayment(c, {
            customerId: inv.customer_id, invoiceId: ev.invoiceId, amount: parseScaled(ev.amount, 2), method: 'gateway', currency: cur,
            providerRef: ev.providerPaymentId, connectionId: conn.id, strict: false, actor: { tenantId: conn.tenant_id, userId: null }
          });
          if (ev.linkId) await c.query(`UPDATE payment_requests SET status=$3 WHERE connection_id=$1 AND provider_link_id=$2 AND status IN ('created','partially_paid')`,
            [conn.id, ev.linkId, ev.linkFinal ? 'paid' : 'partially_paid']);
          out.push({ eventId: ev.eventId, result: r.duplicate ? 'duplicate' : 'captured' });
        }
        return out;
      });
      return reply.status(200).send({ received: true, results });
    });
  });
}

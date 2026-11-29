import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { AppError, SecretVault, badRequest, hasPermission, notFound } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { audit } from '../common/helpers.js';
import { formatScaled, parseScaled } from '../pricing/money.js';
import { GatewayApiError, type RazorpayApi } from '../integrations/razorpay.js';
import type { Inventory } from '../apps-clients/inventory.js';

const uuid = z.string().uuid();

/**
 * Payment links are created at the TENANT's own Razorpay account (BYO gateway). Creating a link records a request only;
 * the invoice becomes paid solely when the verified webhook reports the payment. The customer's browser redirect is never trusted.
 * Invoices live in the Inventory app (amount still due from there); customers and the payment request stay in core.
 */
export async function paymentLinkRoutes(app: FastifyInstance, d: { pool: DataPool; control: Pool; vault: SecretVault; razorpay: RazorpayApi; inventory: Pick<Inventory, 'getInvoice'> }): Promise<void> {
  app.post('/v1/invoices/:id/payment-link', { preHandler: requirePerm('payment.record') }, async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({
      connectionId: uuid.optional(),
      amount: z.coerce.number().positive().max(999_999_999).optional(),
      allowPartial: z.boolean().default(false)
    }).strict().parse(req.body ?? {});
    const tid = req.user.tid;

    // ---- validate: the invoice from the Inventory app, its customer's access from core (no DB lock held during the call)
    const found = await d.inventory.getInvoice(tid, id).catch((e) => { if (e instanceof AppError && e.status === 404) return undefined; throw e; });
    const check = await withTenant(d.pool, tid, async (c) => {
      const assigned = found && (await c.query<{ assigned: string | null }>('SELECT assigned_user_id AS assigned FROM customers WHERE id=$1', [found.customerId])).rows[0];
      if (!found || !assigned || (!hasPermission(req.user.perms, 'customer.all') && assigned.assigned !== req.user.sub)) throw notFound('Invoice not found');
      const inv = { id, invoice_no: found.invoiceNo, customer_id: found.customerId, status: found.status };
      if (inv.status !== 'issued' && inv.status !== 'partially_paid') throw new AppError(409, 'invoice_not_payable', `Invoice ${inv.invoice_no} is ${inv.status}`);

      const balance = parseScaled(found.due, 2);
      const amount = b.amount === undefined ? balance : parseScaled(b.amount, 2);
      if (amount > balance) throw badRequest('Amount exceeds the invoice balance');
      if (amount < balance && !b.allowPartial) throw badRequest('A partial amount needs allowPartial=true');
      if (amount < 100n) throw badRequest('Minimum payment link amount is 1.00');

      return { inv, amount };
    });

    // gateway connection: platform (control plane) data, looked up outside the customer-database transaction
    const conn = (await withTenant(d.control, tid, (c) => c.query<{ id: string; secret_enc: Buffer; key_version: number }>(
      `SELECT id, secret_enc, key_version FROM connections
        WHERE kind='payment' AND provider='razorpay' AND status='connected' AND secret_enc IS NOT NULL AND ($1::uuid IS NULL OR id=$1)
        ORDER BY created_at LIMIT 1`, [b.connectionId ?? null]))).rows[0];
    if (!conn) throw new AppError(422, 'no_payment_gateway', 'Connect a Razorpay account first (POST /v1/connections)');

    const prep = await withTenant(d.pool, tid, async (c) => {
      const cur = (await c.query<{ currency: string }>('SELECT currency FROM tenants WHERE id=$1', [tid])).rows[0]!.currency;
      const row = (await c.query<{ id: string }>(
        `INSERT INTO payment_requests (tenant_id, invoice_id, customer_id, connection_id, amount, currency, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [tid, id, check.inv.customer_id, conn.id, formatScaled(check.amount, 2), cur, req.user.sub])).rows[0]!;
      await audit(c, tid, req.user.sub, 'payment_link.create', 'invoice', id, { requestId: row.id, amount: formatScaled(check.amount, 2) });
      return { requestId: row.id, conn, invoiceNo: check.inv.invoice_no, amount: check.amount, currency: cur };
    });

    // ---- external call (outside any transaction)
    const secrets = JSON.parse(d.vault.decrypt(prep.conn.secret_enc, prep.conn.key_version, `${tid}:${prep.conn.id}`)) as { keyId?: string; keySecret?: string };
    const fail = async (message: string) => withTenant(d.pool, tid, (c) => c.query(`UPDATE payment_requests SET status='failed', error=$2 WHERE id=$1`, [prep.requestId, message.slice(0, 200)]));
    if (!secrets.keyId || !secrets.keySecret) {
      await fail('gateway credentials incomplete');
      throw new AppError(422, 'gateway_credentials_incomplete', 'The connection needs keyId and keySecret to create payment links');
    }
    let link: { id: string; shortUrl: string };
    try {
      link = await d.razorpay.createPaymentLink({ keyId: secrets.keyId, keySecret: secrets.keySecret }, {
        amountMinor: Number(prep.amount), currency: prep.currency, referenceId: prep.requestId, // reference_id must be unique per link
        description: `Invoice ${prep.invoiceNo}`, notes: { invoice_id: id }, acceptPartial: b.allowPartial
      });
    } catch (e) {
      const msg = e instanceof GatewayApiError ? e.message : 'gateway error';
      await fail(msg);
      throw new AppError(502, 'gateway_error', `Could not create the payment link: ${msg}`);
    }

    const row = await withTenant(d.pool, tid, async (c) =>
      (await c.query(`UPDATE payment_requests SET status='created', provider_link_id=$2, short_url=$3 WHERE id=$1 RETURNING id, status, short_url, amount, currency`, [prep.requestId, link.id, link.shortUrl])).rows[0]);
    return reply.status(201).send(row);
  });

  app.get('/v1/invoices/:id/payment-requests', { preHandler: requirePerm('payment.read') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    // the invoice must exist in this workspace's Inventory app, and its customer must be one this person may see
    const found = await d.inventory.getInvoice(req.user.tid, id).catch((e) => { if (e instanceof AppError && e.status === 404) return undefined; throw e; });
    if (!found) throw notFound('Invoice not found');
    return { data: await withTenant(d.pool, req.user.tid, async (c) => {
      const ok = await c.query('SELECT 1 FROM customers WHERE id=$1 AND ($2 OR assigned_user_id=$3)', [found.customerId, hasPermission(req.user.perms, 'customer.all'), req.user.sub]);
      if (!ok.rowCount) throw notFound('Invoice not found');
      return (await c.query('SELECT id, status, short_url, amount, currency, error, created_at FROM payment_requests WHERE invoice_id=$1 ORDER BY created_at DESC', [id])).rows;
    }) };
  });
}

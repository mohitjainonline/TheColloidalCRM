import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { badRequest, hasPermission, notFound } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { assertInTenant } from '../common/helpers.js';
import { formatScaled, parseScaled } from '../pricing/money.js';
import type { Actor } from '../orders/service.js';
import { createInvoiceForOrder, loadInvoice, voidInvoice } from './invoices.js';
import { recordPayment } from './payments.js';
import { renderInvoicePdf } from './pdf.js';
import { createHash } from 'node:crypto';
import type { StoragePort } from '@crm/ports';

const uuid = z.string().uuid();
const actorOf = (u: { tid: string; sub: string; perms: string[] }): Actor => ({ tenantId: u.tid, userId: u.sub, perms: u.perms });

export async function billingRoutes(app: FastifyInstance, pool: DataPool, storage: StoragePort): Promise<void> {
  // Record-level access (same rule as customers/orders): without 'customer.all' only assigned customers are visible.
  const visible = async (c: import('pg').PoolClient, u: { perms: string[]; sub: string }, customerId: string) => {
    const r = hasPermission(u.perms, 'customer.all')
      ? await c.query('SELECT 1 FROM customers WHERE id=$1 AND deleted_at IS NULL', [customerId])
      : await c.query('SELECT 1 FROM customers WHERE id=$1 AND deleted_at IS NULL AND assigned_user_id=$2', [customerId, u.sub]);
    if (!r.rowCount) throw notFound('Customer not found');
  };

  // ------------------------------------------------------------------ invoices
  app.post('/v1/orders/:id/invoice', { preHandler: requirePerm('invoice.write') }, async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ placeOfSupply: z.string().regex(/^\d{2}$/).optional() }).strict().parse(req.body ?? {});
    const inv = await withTenant(pool, req.user.tid, (c) => createInvoiceForOrder(c, actorOf(req.user), id, b));
    return reply.status(201).send(inv);
  });

  app.get('/v1/invoices', { preHandler: requirePerm('invoice.read') }, async (req) => {
    const q = z.object({
      status: z.enum(['issued', 'partially_paid', 'paid', 'void']).optional(), customerId: uuid.optional(), overdue: z.enum(['true']).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0)
    }).parse(req.query);
    const scoped = !hasPermission(req.user.perms, 'customer.all');
    return { data: await withTenant(pool, req.user.tid, async (c) =>
      (await c.query(
        `SELECT i.id, i.invoice_no, i.order_id, i.customer_id, cu.business_name, i.status, i.issue_date, i.due_date, i.total, i.amount_paid, (i.total - i.amount_paid) AS balance
           FROM invoices i JOIN customers cu ON cu.id=i.customer_id
          WHERE ($1::text IS NULL OR i.status=$1) AND ($2::uuid IS NULL OR i.customer_id=$2)
            AND (NOT $5 OR cu.assigned_user_id=$6)
            AND ($7::boolean IS NULL OR (i.status IN ('issued','partially_paid') AND i.due_date < (now() AT TIME ZONE (SELECT timezone FROM tenants WHERE id=i.tenant_id))::date))
          ORDER BY i.issue_date DESC, i.invoice_no DESC LIMIT $3 OFFSET $4`,
        [q.status ?? null, q.customerId ?? null, q.limit, q.offset, scoped, req.user.sub, q.overdue ? true : null])).rows) };
  });

  app.get('/v1/invoices/:id', { preHandler: requirePerm('invoice.read') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return withTenant(pool, req.user.tid, async (c) => {
      const inv = await loadInvoice(c, id);
      if (!inv) throw notFound('Invoice not found');
      await visible(c, req.user, inv.customer_id).catch(() => { throw notFound('Invoice not found'); });
      return inv;
    });
  });

  // PDF is rendered from the immutable snapshot and cached in file storage (storage_key is tenant-prefixed and relative, so
  // the same code works on local disk, MinIO or S3). Void invoices are rendered with a VOID mark and never cached.
  app.get('/v1/invoices/:id/pdf', { preHandler: requirePerm('invoice.read') }, async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const out = await withTenant(pool, req.user.tid, async (c) => {
      const lock = (await c.query('SELECT customer_id, pdf_file_id, status, invoice_no FROM invoices WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!lock) throw notFound('Invoice not found');
      await visible(c, req.user, lock.customer_id).catch(() => { throw notFound('Invoice not found'); });
      if (lock.status !== 'void' && lock.pdf_file_id) {
        const f = (await c.query('SELECT storage_key FROM files WHERE id=$1', [lock.pdf_file_id])).rows[0];
        if (f) return { buf: await storage.get(f.storage_key), name: lock.invoice_no };
      }
      const inv = await loadInvoice(c, id);
      const buf = await renderInvoicePdf(inv);
      if (lock.status !== 'void') {
        const key = `${req.user.tid}/invoices/${id}.pdf`;
        await storage.put(key, buf, 'application/pdf');
        const file = (await c.query(
          `INSERT INTO files (tenant_id, storage_key, filename, mime_type, size_bytes, sha256, purpose, scan_status, created_by)
           VALUES ($1,$2,$3,'application/pdf',$4,$5,'invoice_pdf','clean',$6)
           ON CONFLICT (tenant_id, storage_key) DO UPDATE SET size_bytes=EXCLUDED.size_bytes, sha256=EXCLUDED.sha256 RETURNING id`,
          [req.user.tid, key, `${lock.invoice_no}.pdf`, buf.length, createHash('sha256').update(buf).digest('hex'), req.user.sub])).rows[0];
        await c.query('UPDATE invoices SET pdf_file_id=$2 WHERE id=$1', [id, file.id]);
      }
      return { buf, name: lock.invoice_no };
    });
    return reply.type('application/pdf').header('content-disposition', `inline; filename="${out.name}.pdf"`).header('cache-control', 'private, no-store').send(out.buf);
  });

  app.post('/v1/invoices/:id/void', { preHandler: requirePerm('invoice.write') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().min(3).max(300) }).strict().parse(req.body);
    return withTenant(pool, req.user.tid, async (c) => {
      const inv = await loadInvoice(c, id);
      if (!inv) throw notFound('Invoice not found');
      await visible(c, req.user, inv.customer_id).catch(() => { throw notFound('Invoice not found'); });
      return voidInvoice(c, actorOf(req.user), id, reason);
    });
  });

  // ------------------------------------------------------------------ manual receipts (permission + audit)
  // There is deliberately NO endpoint that marks something "paid" from a client claim (redirect/screenshot).
  // Gateway payments only arrive through the verified webhook path.
  app.post('/v1/payments/manual', { preHandler: requirePerm('payment.record') }, async (req, reply) => {
    const b = z.object({
      customerId: uuid, invoiceId: uuid.optional(),
      amount: z.coerce.number().positive().max(999_999_999),
      method: z.enum(['cash', 'bank_transfer', 'cheque']),
      paidAt: z.string().datetime().optional()
    }).strict().parse(req.body);
    const result = await withTenant(pool, req.user.tid, async (c) => {
      await visible(c, req.user, b.customerId);
      await assertInTenant(c, 'customers', b.customerId, 'customer');
      const cur = (await c.query<{ currency: string }>('SELECT currency FROM tenants WHERE id=$1', [req.user.tid])).rows[0]!.currency;
      return recordPayment(c, {
        customerId: b.customerId, invoiceId: b.invoiceId, amount: parseScaled(b.amount, 2), method: b.method, currency: cur,
        recordedBy: req.user.sub, paidAt: b.paidAt, strict: true, actor: { tenantId: req.user.tid, userId: req.user.sub }
      });
    });
    return reply.status(201).send(result);
  });

  app.get('/v1/payments', { preHandler: requirePerm('payment.read') }, async (req) => {
    const q = z.object({ customerId: uuid.optional(), limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
    const scoped = !hasPermission(req.user.perms, 'customer.all');
    return { data: await withTenant(pool, req.user.tid, async (c) =>
      (await c.query(
        `SELECT p.id, p.customer_id, p.method, p.amount, p.status, p.provider_ref, p.paid_at,
                p.amount - COALESCE((SELECT SUM(amount) FROM payment_allocations WHERE payment_id=p.id),0) AS unallocated
           FROM payments p JOIN customers cu ON cu.id=p.customer_id
          WHERE ($1::uuid IS NULL OR p.customer_id=$1) AND (NOT $4 OR cu.assigned_user_id=$5)
          ORDER BY p.created_at DESC LIMIT $2 OFFSET $3`, [q.customerId ?? null, q.limit, q.offset, scoped, req.user.sub])).rows) };
  });

  // ------------------------------------------------------------------ ledger / outstanding / ageing
  app.get('/v1/customers/:id/ledger', { preHandler: requirePerm('ledger.read') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return withTenant(pool, req.user.tid, async (c) => {
      await visible(c, req.user, id);
      const opening = (await c.query<{ opening_balance: string }>('SELECT opening_balance::text FROM customers WHERE id=$1', [id])).rows[0]!.opening_balance;
      const rows = (await c.query(
        `SELECT id, entry_type, debit::text, credit::text, ref_type, ref_id, entry_date, narration FROM ledger_entries WHERE customer_id=$1 ORDER BY entry_date, id`, [id])).rows;
      let bal = parseScaled(opening, 2);
      const entries = rows.map((r) => { bal += parseScaled(r.debit, 2) - parseScaled(r.credit, 2); return { ...r, balance: formatScaled(bal, 2) }; });
      return { openingBalance: opening, entries, closingBalance: formatScaled(bal, 2) };
    });
  });

  app.get('/v1/customers/:id/outstanding', { preHandler: requirePerm('ledger.read') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return withTenant(pool, req.user.tid, async (c) => {
      await visible(c, req.user, id);
      const row = (await c.query(
        `WITH today AS (SELECT (now() AT TIME ZONE (SELECT timezone FROM tenants WHERE id=$2))::date AS d),
              open AS (SELECT total - amount_paid AS bal, due_date FROM invoices
                        WHERE customer_id=$1 AND type='invoice' AND status IN ('issued','partially_paid'))
         SELECT
           (SELECT opening_balance + COALESCE((SELECT SUM(debit-credit) FROM ledger_entries WHERE customer_id=$1),0) FROM customers WHERE id=$1)::text AS outstanding,
           COALESCE((SELECT SUM(amount) FROM payments WHERE customer_id=$1 AND status='captured'),0)
             - COALESCE((SELECT SUM(pa.amount) FROM payment_allocations pa JOIN payments p ON p.id=pa.payment_id WHERE p.customer_id=$1),0) AS unallocated,
           COALESCE(SUM(bal) FILTER (WHERE due_date IS NULL OR due_date >= (SELECT d FROM today)),0) AS current,
           COALESCE(SUM(bal) FILTER (WHERE (SELECT d FROM today) - due_date BETWEEN 1 AND 30),0) AS d1_30,
           COALESCE(SUM(bal) FILTER (WHERE (SELECT d FROM today) - due_date BETWEEN 31 AND 60),0) AS d31_60,
           COALESCE(SUM(bal) FILTER (WHERE (SELECT d FROM today) - due_date BETWEEN 61 AND 90),0) AS d61_90,
           COALESCE(SUM(bal) FILTER (WHERE (SELECT d FROM today) - due_date > 90),0) AS d90_plus
         FROM open`, [id, req.user.tid])).rows[0];
      return {
        outstanding: formatScaled(parseScaled(row.outstanding, 2), 2),
        unallocatedCredit: formatScaled(parseScaled(row.unallocated, 2), 2),
        ageing: Object.fromEntries(([['current', row.current], ['1-30', row.d1_30], ['31-60', row.d31_60], ['61-90', row.d61_90], ['90+', row.d90_plus]] as const)
          .map(([k, v]) => [k, formatScaled(parseScaled(v, 2), 2)]))
      };
    });
  });
}

void badRequest;

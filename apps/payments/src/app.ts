import { fileURLToPath } from 'node:url';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, StoreManager, createAppServer, requirePerm, uuidv7, type CoreClient, type KeyInput, type StoreResolver, type TenantContext } from '@crm/app-sdk';
import { manifest } from './manifest.js';
import { formatScaled, parseScaled } from './money.js';
import { GatewayApiError, InvalidSignature, RazorpayHttpApi, razorpayAdapter, type PaymentGatewayAdapter, type RazorpayApi } from './razorpay.js';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
export const UI_DIR = fileURLToPath(new URL('../ui', import.meta.url));

export function buildStores(resolver: StoreResolver, maxStores?: number): StoreManager {
  return new StoreManager({ manifest, resolver, migrationsDir: MIGRATIONS_DIR, maxStores });
}

const uuid = z.string().uuid();
const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found`);
const can = (ctx: TenantContext, perm: string) => ctx.perms.includes('*') || ctx.perms.includes(perm);

/** What the Inventory app tells about one invoice (its get_invoice operation). */
interface InvoiceInfo { invoiceId: string; invoiceNo: string; customerId: string; status: string; total: string; amountPaid: string; due: string; currency: string }

/**
 * The Online payments app. Payment links are created at the WORKSPACE's own Razorpay account (keys from core's vault). Creating
 * a link records a request only: an invoice is paid solely when Razorpay's signed webhook reports the payment, which core
 * forwards here (`webhook` operation). The customer's browser redirect is never trusted. Payments are recorded by the
 * Inventory app (record_payment), once per Razorpay payment id.
 */
export function buildPaymentsApp(o: { corePublicKey: KeyInput; stores: StoreManager; core: CoreClient; razorpay?: RazorpayApi; adapters?: Record<string, PaymentGatewayAdapter>; logger?: boolean }) {
  const { core, stores } = o;
  const razorpay = o.razorpay ?? new RazorpayHttpApi();
  const adapters = o.adapters ?? { razorpay: razorpayAdapter };

  const invoice = (tenantId: string, invoiceId: string) => core.call<InvoiceInfo>('inventory', '/get_invoice', { tenantId, method: 'POST', body: { invoiceId } })
    .catch((e) => { if (e instanceof HttpError && e.status === 404) return undefined; throw e; });
  /** The invoice, only if this person may see its customer (record-level access, as everywhere). */
  const invoiceFor = async (req: FastifyRequest) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const inv = await invoice(req.ctx.tenantId, id);
    if (!inv) throw notFound('Invoice');
    if (req.ctx.userId && !can(req.ctx, 'customer.all')) {
      const c = await core.customers.get(req.ctx.tenantId, inv.customerId).catch(() => null);
      if (!c || c.assigned_user_id !== req.ctx.userId) throw notFound('Invoice');
    }
    return inv;
  };

  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores, logger: o.logger, uiDir: UI_DIR,
    api: {
      // Razorpay's webhook, forwarded by core from its public address with the raw body (signatures are over the raw bytes)
      webhook: async (req) => {
        if (req.ctx.caller !== 'core') throw new HttpError(403, 'forbidden', 'Only the platform forwards webhooks.');
        const b = z.object({ connectionId: uuid, body: z.string().max(1_000_000), headers: z.record(z.string().max(500)) }).parse(req.body);
        const tid = req.ctx.tenantId;
        const conn = (await core.connections.list(tid, 'payment', b.connectionId))[0];
        const adapter = conn && adapters[conn.provider];
        if (!conn || !adapter) throw notFound('Connection');
        let events;
        try { events = adapter.parse(b.body, b.headers, conn.secrets); }
        catch (e) {
          if (e instanceof InvalidSignature) throw new HttpError(401, 'invalid_signature', 'Signature verification failed');
          throw new HttpError(400, 'bad_payload', 'Could not parse webhook payload');
        }
        const store = await req.store();
        const ws = await core.workspace.get(tid);
        const results: { eventId: string; result: string }[] = [];
        for (const ev of events) {
          // seen before: nothing to do. Recorded only AFTER processing, so a failure part-way lets Razorpay's retry finish
          // the job; a payment can never count twice anyway (Inventory records one per Razorpay payment id).
          const seen = await store.tx(({ db }) => db.query<{ result: string }>('SELECT result FROM pay_gateway_events WHERE connection_id = $1 AND event_id = $2', [conn.id, ev.eventId]));
          if (seen.length) { results.push({ eventId: ev.eventId, result: 'duplicate' }); continue; }
          const linkStatus = (status: string, where = `status IN ('created','partially_paid')`) => ev.linkId
            ? store.tx(({ db }) => db.execute(`UPDATE pay_requests SET status = $3, updated_at = $4 WHERE connection_id = $1 AND provider_link_id = $2 AND ${where}`, [conn.id, ev.linkId, status, new Date()]))
            : Promise.resolve(0);

          let result: string;
          if (ev.type === 'link_expired' || ev.type === 'link_cancelled') {
            await linkStatus(ev.type === 'link_expired' ? 'expired' : 'cancelled');
            result = 'link_updated';
          } else if (!ev.providerPaymentId) {
            result = 'ignored_no_payment_id';
          } else {
            // the invoice must be one of THIS workspace's (asked of its own Inventory app)
            const inv = ev.invoiceId && uuid.safeParse(ev.invoiceId).success ? await invoice(tid, ev.invoiceId) : undefined;
            if (!inv) result = 'ignored_unknown_invoice';
            else if (ev.currency.toUpperCase() !== ws.currency) result = 'ignored_currency_mismatch';
            else if (ev.type === 'failed') {
              if (ev.linkId) await store.tx(({ db }) => db.execute(`UPDATE pay_requests SET error = 'payment attempt failed', updated_at = $3 WHERE connection_id = $1 AND provider_link_id = $2`, [conn.id, ev.linkId, new Date()]));
              result = 'failed_recorded';   // nothing reaches the books
            } else {
              const r = await core.call<{ duplicate: boolean }>('inventory', '/record_payment', { tenantId: tid, method: 'POST', body: {
                customerId: inv.customerId, invoiceId: inv.invoiceId, amount: formatScaled(parseScaled(ev.amount, 2), 2), currency: ws.currency,
                provider: `conn:${conn.id}`, providerRef: ev.providerPaymentId } });
              await linkStatus(ev.linkFinal ? 'paid' : 'partially_paid');
              result = r.duplicate ? 'duplicate' : 'captured';
            }
          }
          await store.tx(({ db }) => db.execute('INSERT INTO pay_gateway_events (connection_id, event_id, event_type, result, received_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING',
            [conn.id, ev.eventId, ev.type, result, new Date()]));
          results.push({ eventId: ev.eventId, result });
        }
        return { received: true, results };
      }
    },
    routes: (app) => {
      // a payment link for one invoice, at the workspace's own Razorpay account
      app.post('/invoices/:id/link', async (req, reply) => {
        requirePerm(req.ctx, 'payment.record');
        const b = z.object({ connectionId: uuid.optional(), amount: z.coerce.number().positive().max(999_999_999).optional(), allowPartial: z.boolean().default(false) }).strict().parse(req.body ?? {});
        const inv = await invoiceFor(req);
        if (inv.status !== 'issued' && inv.status !== 'partially_paid') throw new HttpError(409, 'invoice_not_payable', `Invoice ${inv.invoiceNo} is ${inv.status}`);
        const balance = parseScaled(inv.due, 2);
        const amount = b.amount === undefined ? balance : parseScaled(String(b.amount), 2);
        if (amount > balance) throw new HttpError(400, 'bad_request', 'Amount exceeds the invoice balance');
        if (amount < balance && !b.allowPartial) throw new HttpError(400, 'bad_request', 'A partial amount needs allowPartial=true');
        if (amount < 100n) throw new HttpError(400, 'bad_request', 'Minimum payment link amount is 1.00');

        const conn = (await core.connections.list(req.ctx.tenantId, 'payment', b.connectionId)).find((c) => c.provider === 'razorpay');
        if (!conn) throw new HttpError(422, 'no_payment_gateway', 'Connect a Razorpay account first (App Store → Online payments → Finish setup).');
        const store = await req.store();
        const id = uuidv7(); const now = new Date();
        await store.tx(({ db }) => db.execute(
          `INSERT INTO pay_requests (id, invoice_id, invoice_no, customer_id, connection_id, amount, currency, status, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'creating', $8, $9, $9)`,
          [id, inv.invoiceId, inv.invoiceNo, inv.customerId, conn.id, formatScaled(amount, 2), inv.currency, req.ctx.userId ?? null, now]));

        // the call to Razorpay happens outside any transaction
        const fail = (message: string) => store.tx(({ db }) => db.execute(`UPDATE pay_requests SET status = 'failed', error = $2, updated_at = $3 WHERE id = $1`, [id, message.slice(0, 200), new Date()]));
        const { keyId, keySecret } = conn.secrets;
        if (!keyId || !keySecret) {
          await fail('gateway credentials incomplete');
          throw new HttpError(422, 'gateway_credentials_incomplete', 'The Razorpay connection needs the key id and key secret to create payment links.');
        }
        let link: { id: string; shortUrl: string };
        try {
          link = await razorpay.createPaymentLink({ keyId, keySecret }, {
            amountMinor: Number(amount), currency: inv.currency, referenceId: id,   // reference_id must be unique per link
            description: `Invoice ${inv.invoiceNo}`, notes: { invoice_id: inv.invoiceId }, acceptPartial: b.allowPartial
          });
        } catch (e) {
          const msg = e instanceof GatewayApiError ? e.message : 'gateway error';
          await fail(msg);
          throw new HttpError(502, 'gateway_error', `Could not create the payment link: ${msg}`);
        }
        const row = await store.tx(async ({ db }) => {
          await db.execute(`UPDATE pay_requests SET status = 'created', provider_link_id = $2, short_url = $3, updated_at = $4 WHERE id = $1`, [id, link.id, link.shortUrl, new Date()]);
          return (await db.query('SELECT id, status, short_url, amount, currency FROM pay_requests WHERE id = $1', [id]))[0];
        });
        return reply.code(201).send(row);
      });

      app.get('/invoices/:id/requests', async (req) => {
        requirePerm(req.ctx, 'payment.read');
        const inv = await invoiceFor(req);
        return { data: await (await req.store()).tx(({ db }) => db.query(
          'SELECT id, status, short_url, provider_link_id, amount, currency, error, created_at FROM pay_requests WHERE invoice_id = $1 ORDER BY created_at DESC', [inv.invoiceId])) };
      });

      // the app's own screen: recent payment links (only those of customers this person may see)
      app.get('/requests', async (req) => {
        requirePerm(req.ctx, 'payment.read');
        const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) }).parse(req.query);
        const rows = await (await req.store()).tx(({ db }) => db.query<{ customer_id: string }>(
          `SELECT id, invoice_id, invoice_no, customer_id, amount, currency, status, short_url, error, created_at FROM pay_requests ORDER BY created_at DESC LIMIT ${q.limit}`));
        if (!req.ctx.userId || can(req.ctx, 'customer.all')) return { data: rows };
        const mine = new Set((await core.customers.list(req.ctx.tenantId, { assignedTo: req.ctx.userId, limit: 100 })).map((c) => c.id));
        return { data: rows.filter((r) => mine.has(r.customer_id)) };
      });

      app.get('/status', async (req) => {
        requirePerm(req.ctx, 'payment.read');
        const conns = await core.connections.list(req.ctx.tenantId, 'payment');
        return { connected: conns.some((c) => c.provider === 'razorpay'), connections: conns.map((c) => ({ id: c.id, provider: c.provider, label: c.label })) };
      });
    }
  });
}

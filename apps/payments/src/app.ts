import { fileURLToPath } from 'node:url';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, StoreManager, createAppServer, requirePerm, uuidv7, type CoreClient, type KeyInput, type Row, type StoreManagerOptions, type StoreResolver, type TenantContext } from '@crm/app-sdk';
import { manifest } from './manifest.js';
import { schema } from './schema.js';
import { formatScaled, parseScaled } from './money.js';
import { GatewayApiError, GatewaySetupError, InvalidSignature, RazorpayHttpApi, razorpayAdapter, razorpayLinks, type LinkApi, type PaymentGatewayAdapter, type RazorpayApi } from './razorpay.js';
import { CashfreeHttpApi, cashfreeAdapter } from './cashfree.js';
import { PayuHttpApi, payuAdapter } from './payu.js';

/** The gateways a workspace can connect (one or more; a link uses the one asked for, else the first connected). */
export const GATEWAYS = { razorpay: 'Razorpay', cashfree: 'Cashfree', payu: 'PayU' } as const;

export const UI_DIR = fileURLToPath(new URL('../ui', import.meta.url));

/** The app's stores: tables (or Sheet tabs) come from the records schema, so any engine works (R5). */
export function buildStores(resolver: StoreResolver, maxStores?: number, more: Partial<StoreManagerOptions> = {}): StoreManager {
  return new StoreManager({ manifest, schema, resolver, migrationsDir: '/nonexistent', maxStores, ...more });
}
const only = (r: Row, cols: readonly string[]) => Object.fromEntries(cols.map((k) => [k, r[k] ?? null]));

const uuid = z.string().uuid();
const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found`);
const can = (ctx: TenantContext, perm: string) => ctx.perms.includes('*') || ctx.perms.includes(perm);

/** What the Inventory app tells about one invoice (its get_invoice operation). */
interface InvoiceInfo { invoiceId: string; invoiceNo: string; customerId: string; status: string; total: string; amountPaid: string; due: string; currency: string }

/**
 * The Online payments app. Payment links are created at the WORKSPACE's own gateway account: Razorpay, Cashfree or PayU (keys
 * from core's vault). Creating a link records a request only: an invoice is paid solely when the gateway's signed webhook reports the payment, which core
 * forwards here (`webhook` operation). The customer's browser redirect is never trusted. Payments are recorded by the
 * Inventory app (record_payment), once per Razorpay payment id.
 */
export function buildPaymentsApp(o: { corePublicKey: KeyInput; stores: StoreManager; core: CoreClient; razorpay?: RazorpayApi; links?: Partial<Record<keyof typeof GATEWAYS, LinkApi>>; adapters?: Record<string, PaymentGatewayAdapter>; logger?: boolean }) {
  const { core, stores } = o;
  const links: Record<string, LinkApi> = { razorpay: razorpayLinks(o.razorpay ?? new RazorpayHttpApi()), cashfree: new CashfreeHttpApi(), payu: new PayuHttpApi(), ...o.links };
  const adapters: Record<string, PaymentGatewayAdapter> = { razorpay: razorpayAdapter, cashfree: cashfreeAdapter, payu: payuAdapter, ...o.adapters };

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
          const seen = await store.records(({ rec }) => rec.count('gateway_events', { connection_id: conn.id, event_id: ev.eventId }));
          if (seen) { results.push({ eventId: ev.eventId, result: 'duplicate' }); continue; }
          const linkStatus = (status: string) => ev.linkId
            ? store.records(({ rec }) => rec.update('requests', { connection_id: conn.id, provider_link_id: ev.linkId!, status: { in: ['created', 'partially_paid'] } }, { status, updated_at: new Date() }))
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
              if (ev.linkId) await store.records(({ rec }) => rec.update('requests', { connection_id: conn.id, provider_link_id: ev.linkId! }, { error: 'payment attempt failed', updated_at: new Date() }));
              result = 'failed_recorded';   // nothing reaches the books
            } else {
              const r = await core.call<{ duplicate: boolean }>('inventory', '/record_payment', { tenantId: tid, method: 'POST', body: {
                customerId: inv.customerId, invoiceId: inv.invoiceId, amount: formatScaled(parseScaled(ev.amount, 2), 2), currency: ws.currency,
                provider: `conn:${conn.id}`, providerRef: ev.providerPaymentId } });
              // the gateway says whether the link is now fully paid; when it does not (PayU), the invoice's balance does
              const final = ev.linkFinal ?? (ev.linkId ? parseScaled((await invoice(tid, inv.invoiceId))?.due ?? '1', 2) <= 0n : false);
              await linkStatus(final ? 'paid' : 'partially_paid');
              result = r.duplicate ? 'duplicate' : 'captured';
            }
          }
          await store.records(({ rec }) => rec.insertIfAbsent('gateway_events', { connection_id: conn.id, event_id: ev.eventId, event_type: ev.type, result, received_at: new Date() }));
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

        const conn = (await core.connections.list(req.ctx.tenantId, 'payment', b.connectionId)).find((c) => c.provider in links);
        if (!conn) throw new HttpError(422, 'no_payment_gateway', 'Connect a payment gateway first: Razorpay, Cashfree or PayU (App Store → Online payments → Finish setup).');
        const gwName = GATEWAYS[conn.provider as keyof typeof GATEWAYS] ?? conn.provider;
        const store = await req.store();
        const id = uuidv7(); const now = new Date();
        await store.records(({ rec }) => rec.insert('requests', { id, invoice_id: inv.invoiceId, invoice_no: inv.invoiceNo, customer_id: inv.customerId, connection_id: conn.id,
          amount: formatScaled(amount, 2), currency: inv.currency, status: 'creating', provider_link_id: null, short_url: null, error: null,
          created_by: req.ctx.userId ?? null, created_at: now, updated_at: now }));

        // the call to the gateway happens outside any transaction
        const fail = (message: string) => store.records(({ rec }) => rec.update('requests', { id }, { status: 'failed', error: message.slice(0, 200), updated_at: new Date() }));
        // a customer's details go to a gateway only when it insists (Cashfree needs the mobile number)
        const cust = conn.provider === 'cashfree' ? await core.customers.get(req.ctx.tenantId, inv.customerId).catch(() => null) : null;
        let link: { id: string; shortUrl: string };
        try {
          link = await links[conn.provider]!.createLink({ secrets: conn.secrets, config: conn.config ?? {} }, {
            amountMinor: Number(amount), currency: inv.currency, referenceId: id,   // unique per link
            description: `Invoice ${inv.invoiceNo}`, invoiceId: inv.invoiceId, acceptPartial: b.allowPartial,
            customer: { name: cust?.business_name ?? null, phone: cust?.whatsapp_number ?? null, email: null }
          });
        } catch (e) {
          const msg = e instanceof GatewayApiError ? e.message : 'gateway error';
          await fail(msg);
          if (e instanceof GatewaySetupError) throw new HttpError(422, 'gateway_credentials_incomplete', msg);
          throw new HttpError(502, 'gateway_error', `Could not create the ${gwName} payment link: ${msg}`);
        }
        const row = await store.records(async ({ rec }) => {
          await rec.update('requests', { id }, { status: 'created', provider_link_id: link.id, short_url: link.shortUrl, updated_at: new Date() });
          return (await rec.get('requests', id))!;
        });
        return reply.code(201).send(only(row, ['id', 'status', 'short_url', 'amount', 'currency']));
      });

      app.get('/invoices/:id/requests', async (req) => {
        requirePerm(req.ctx, 'payment.read');
        const inv = await invoiceFor(req);
        return { data: (await (await req.store()).records(({ rec }) => rec.find('requests', { invoice_id: inv.invoiceId }, { orderBy: [['created_at', 'desc']] })))
          .map((r) => only(r, ['id', 'status', 'short_url', 'provider_link_id', 'amount', 'currency', 'error', 'created_at'])) };
      });

      // the app's own screen: recent payment links (only those of customers this person may see)
      app.get('/requests', async (req) => {
        requirePerm(req.ctx, 'payment.read');
        const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) }).parse(req.query);
        const rows = (await (await req.store()).records(({ rec }) => rec.find('requests', {}, { orderBy: [['created_at', 'desc']], limit: q.limit })))
          .map((r) => only(r, ['id', 'invoice_id', 'invoice_no', 'customer_id', 'amount', 'currency', 'status', 'short_url', 'error', 'created_at']) as { customer_id: string });
        if (!req.ctx.userId || can(req.ctx, 'customer.all')) return { data: rows };
        const mine = new Set((await core.customers.list(req.ctx.tenantId, { assignedTo: req.ctx.userId, limit: 100 })).map((c) => c.id));
        return { data: rows.filter((r) => mine.has(r.customer_id)) };
      });

      app.get('/status', async (req) => {
        requirePerm(req.ctx, 'payment.read');
        const conns = await core.connections.list(req.ctx.tenantId, 'payment');
        return { connected: conns.some((c) => c.provider in links), connections: conns.map((c) => ({ id: c.id, provider: c.provider, label: c.label })) };
      });
    }
  });
}

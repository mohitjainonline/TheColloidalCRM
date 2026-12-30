import { fileURLToPath } from 'node:url';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, StoreManager, createAppServer, requirePerm, type CoreClient, type KeyInput, type StoreManagerOptions, type StoreResolver } from '@crm/app-sdk';
import { manifest } from './manifest.js';
import { schema } from './schema.js';
import { actorOf, businessDay, can, notFound, seesAllCustomers, seesCustomer, setSetting, stockTrackingOn, type Actor } from './common.js';
import { customerSummary, invoicesFor } from './reports.js';
import { changeStatus, createOrder, listOrders, loadOrder, outstanding } from './orders.js';
import { createInvoiceForOrder, invoiceContext, listInvoices, loadInvoice, voidInvoice } from './invoices.js';
import { ledger, listPayments, recordPayment } from './payments.js';
import { adjustStock, ensureLevel, level, levels, movements } from './stock.js';
import { formatScaled, parseScaled } from './money.js';
import { renderInvoicePdf } from './pdf.js';

export const UI_DIR = fileURLToPath(new URL('../ui', import.meta.url));

const uuid = z.string().uuid();
const page = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0) });
const lineIn = z.object({ productId: uuid, qty: z.coerce.number().positive().max(999_999_999) });
const orderIn = z.object({ customerId: uuid, lines: z.array(lineIn).min(1).max(200), shippingCharge: z.coerce.number().min(0).max(999_999_999).optional(), notes: z.string().max(2000).optional() }).strict();
const money = z.union([z.string().regex(/^\d+(\.\d{1,2})?$/), z.number().positive()]);
const paymentIn = z.object({
  customerId: uuid, invoiceId: uuid.nullable().optional(), amount: money,
  method: z.enum(['manual', 'upi', 'bank_transfer', 'cash', 'cheque']).default('manual'), reference: z.string().max(100).optional(), paidAt: z.string().datetime().optional()
}).strict();

/** The app's stores: tables (or Sheet tabs) come from the records schema, so any engine works (R8). */
export function buildStores(resolver: StoreResolver, maxStores?: number, more: Partial<StoreManagerOptions> = {}): StoreManager {
  return new StoreManager({ manifest, schema, resolver, migrationsDir: '/nonexistent', maxStores, ...more });
}

/**
 * The Inventory app: stock + orders + GST invoices + payments + customer ledger, in one container and one database.
 * People reach it through core's gateway (/v1/apps/inventory/*); other apps through core's internal API (provides).
 */
export function buildInventoryApp(o: { corePublicKey: KeyInput; stores: StoreManager; core: CoreClient; logger?: boolean }) {
  const { core, stores } = o;

  /** Customers a person may see (N1b: own / team / chain / all): asked of core for that person; null = all. */
  const visibleCustomers = async (a: Actor): Promise<Set<string> | null> => {
    if (seesAllCustomers(a)) return null;
    const ids = new Set<string>();
    for (let offset = 0; offset < 2000; offset += 100) {
      const batch = await core.customers.list(a.tenantId, { limit: 100, offset }, { asUser: a.userId });
      // core answers within the person's scope; checked here too (a second line, also when talking to an older core)
      batch.forEach((c) => { if (seesCustomer(a, c.assigned_user_id)) ids.add(c.id); });
      if (batch.length < 100) break;
    }
    return ids;
  };
  const customerVisible = async (a: Actor, customerId: string) => {
    if (seesAllCustomers(a)) return true;
    const c = await core.customers.get(a.tenantId, customerId).catch(() => null);
    return !!c && seesCustomer(a, c.assigned_user_id);
  };
  const orderFor = async (req: FastifyRequest, a: Actor) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const s = await req.store();
    const ord = await s.records(({ rec: db }) => loadOrder(db, id));
    if (!ord || !(await customerVisible(a, ord.customer_id as string))) throw notFound('Order');
    return { s, ord, id };
  };

  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores, logger: o.logger, uiDir: UI_DIR,
    recordEvents: {
      // a new product gets its stock row right away (stock is also created on first use)
      // core's product events carry the product id as entityId (bridged from core's outbox)
      'product.created': async ({ rec }, e) => {
        const p = e.payload as { entityId?: string; productId?: string };
        const productId = p.entityId ?? p.productId;
        if (productId) await ensureLevel(rec, productId);
      }
    },
    api: {
      // WhatsApp ordering and other channels: the order is placed for the customer (no person acting).
      // fieldsales (N18): an order a salesman took at a shop visit (the Field sales app checked the shop is theirs; uid names them;
      // externalRef = the visit, so one order per visit even when the phone retries).
      // crm_sales: an order a person confirmed in core (an AI draft); core checked their rights, uid names them, and the
      // approval limit still applies (no order.approve here).
      create_order: async (req) => {
        const b = z.object({ customerId: uuid, lines: z.array(lineIn).min(1).max(200), source: z.enum(['whatsapp', 'api', 'crm_sales', 'fieldsales']), externalRef: z.string().max(200), notes: z.string().max(2000).optional() }).parse(req.body);
        const a: Actor = { tenantId: req.ctx.tenantId, userId: b.source === 'crm_sales' || b.source === 'fieldsales' ? req.ctx.userId ?? null : null, perms: ['customer.all'] };
        return createOrder(core, await req.store(), a, { customerId: b.customerId, lines: b.lines, source: b.source, externalRef: b.externalRef, notes: b.notes }, `${b.source}:${b.externalRef}`);
      },
      // a verified gateway payment (Online payments app): the money really arrived, so it is never refused
      record_payment: async (req) => {
        const b = z.object({ customerId: uuid, invoiceId: uuid.nullable().optional(), amount: money, currency: z.string().length(3).default('INR'), provider: z.string().max(100), providerRef: z.string().max(200), paidAt: z.string().datetime().optional(),
          method: z.enum(['gateway', 'upi', 'cash', 'cheque']).default('gateway') }).parse(req.body);   // upi: a UPI payment the merchant verified (UTR as providerRef); cash / cheque: collected at a field visit (N18, provider 'fieldsales', the visit as providerRef)
        const ws = await core.workspace.get(req.ctx.tenantId);
        return (await req.store()).records((t) => recordPayment(t, { customerId: b.customerId, invoiceId: b.invoiceId ?? null, amount: parseScaled(String(b.amount), 2), method: b.method, currency: b.currency,
          provider: b.provider, providerRef: b.providerRef, recordedBy: req.ctx.userId ?? null, paidAt: b.paidAt ? new Date(b.paidAt) : null, strict: false, timezone: ws.timezone }));
      },
      // an order's status, moved by another app (e.g. an AI proposal a person confirmed); the person is named in uid
      change_order_status: async (req) => {
        const b = z.object({ orderId: uuid, to: z.enum(['confirmed', 'processing', 'dispatched', 'delivered', 'completed', 'cancelled']), reason: z.string().max(500).optional() }).parse(req.body);
        const a: Actor = { tenantId: req.ctx.tenantId, userId: req.ctx.userId ?? null, perms: ['*'] };
        return (await req.store()).records((t) => changeStatus(t, a, b.orderId, b.to, { reason: b.reason }));
      },
      recent_orders: async (req) => {
        const b = z.object({ customerId: uuid.optional(), orderNo: z.string().trim().min(1).max(40).optional(), limit: z.number().int().min(1).max(50).default(5) }).parse(req.body ?? {});
        return { data: await (await req.store()).records(({ rec: db }) => listOrders(db, { customerId: b.customerId, orderNo: b.orderNo, limit: b.limit, offset: 0 })) };
      },
      // what a person (or the AI assistant) wants to know about one customer
      customer_summary: async (req) => {
        const { customerId } = z.object({ customerId: uuid }).parse(req.body);
        const [c, ws] = await Promise.all([core.customers.get(req.ctx.tenantId, customerId), core.workspace.get(req.ctx.tenantId)]);
        return (await req.store()).records(async ({ rec: db }) => ({ customerId, ...(await customerSummary(db, customerId, c.opening_balance, businessDay(ws.timezone))) }));
      },
      list_invoices: async (req) => {
        const b = z.object({ customerId: uuid.optional(), status: z.enum(['issued', 'partially_paid', 'paid', 'void', 'unpaid', 'overdue']).optional(), limit: z.number().int().min(1).max(100).default(25) }).parse(req.body ?? {});
        const ws = b.status === 'overdue' ? await core.workspace.get(req.ctx.tenantId) : null;
        return { data: await (await req.store()).records(({ rec: db }) => invoicesFor(db, { ...b, today: ws ? businessDay(ws.timezone) : undefined })) };
      },
      // what a payment link needs: how much is still due on one invoice
      get_invoice: async (req) => {
        const { invoiceId } = z.object({ invoiceId: uuid }).parse(req.body);
        const inv = await (await req.store()).records(({ rec: db }) => loadInvoice(db, invoiceId));
        if (!inv) throw notFound('Invoice');
        const due = parseScaled(String(inv.total), 2) - parseScaled(String(inv.amount_paid), 2);
        return { invoiceId, invoiceNo: inv.invoice_no, customerId: inv.customer_id, status: inv.status, total: inv.total, amountPaid: inv.amount_paid, due: formatScaled(due, 2), currency: 'INR' };
      },
      // the Marketing app (N5): what each customer bought (orders not cancelled) and what they owe on the ledger, for
      // segments ("no order for 60 days", "bought paint", "spent over 50,000") and a campaign's result (orders since it went out)
      customer_stats: async (req) => {
        const b = z.object({ customerIds: z.array(uuid).max(5000).optional(), since: z.string().datetime().optional(), until: z.string().datetime().optional() }).strict().parse(req.body ?? {});
        return (await req.store()).records(async ({ rec }) => {
          const where: Record<string, unknown> = { status: { ne: 'cancelled' } };
          if (b.customerIds) where.customer_id = { in: b.customerIds.length ? b.customerIds : ['00000000-0000-0000-0000-000000000000'] };
          let orders = await rec.find('orders', where as never);
          if (b.since) orders = orders.filter((o) => new Date(o.created_at as Date).getTime() >= Date.parse(b.since!));
          if (b.until) orders = orders.filter((o) => new Date(o.created_at as Date).getTime() < Date.parse(b.until!));
          const lines = orders.length ? await rec.find('order_lines', { order_id: { in: orders.map((o) => o.id) } }) : [];
          const byOrder = new Map<string, Set<string>>();
          for (const l of lines) { const set = byOrder.get(l.order_id as string) ?? new Set<string>(); set.add(l.product_id as string); byOrder.set(l.order_id as string, set); }
          const out = new Map<string, { customerId: string; orders: number; total: bigint; lastOrderAt: string | null; productIds: Set<string> }>();
          for (const o of orders) {
            const c = out.get(o.customer_id as string) ?? { customerId: o.customer_id as string, orders: 0, total: 0n, lastOrderAt: null, productIds: new Set<string>() };
            c.orders++; c.total += parseScaled(String(o.total), 2);
            const at = new Date(o.created_at as Date).toISOString();
            if (!c.lastOrderAt || at > c.lastOrderAt) c.lastOrderAt = at;
            for (const p of byOrder.get(o.id as string) ?? []) c.productIds.add(p);
            out.set(o.customer_id as string, c);
          }
          // the ledger (invoices − payments); the customer's opening balance is added by the caller
          const lw: Record<string, unknown> = b.customerIds ? { customer_id: { in: b.customerIds.length ? b.customerIds : ['00000000-0000-0000-0000-000000000000'] } } : {};
          const due = new Map<string, bigint>();
          for (const e of await rec.find('ledger_entries', lw as never)) due.set(e.customer_id as string, (due.get(e.customer_id as string) ?? 0n) + parseScaled(String(e.debit), 2) - parseScaled(String(e.credit), 2));
          const ids = new Set([...out.keys(), ...due.keys()]);
          return { data: [...ids].map((id) => { const c = out.get(id); return { customerId: id, orders: c?.orders ?? 0, total: formatScaled(c?.total ?? 0n, 2), lastOrderAt: c?.lastOrderAt ?? null, productIds: [...(c?.productIds ?? [])], ledgerDue: formatScaled(due.get(id) ?? 0n, 2) }; }) };
        });
      },
      counts: async (req) => (await req.store()).records(async ({ rec }) => ({
        orders: await rec.count('orders'),
        invoices: await rec.count('invoices', { type: 'invoice' })
      })),
      outstanding: async (req) => {
        const { customerId } = z.object({ customerId: uuid }).parse(req.body);
        const c = await core.customers.get(req.ctx.tenantId, customerId);
        const owed = await (await req.store()).records(({ rec: db }) => outstanding(db, customerId, c.opening_balance));
        return { customerId, outstanding: formatScaled(owed, 2) };
      }
    },
    routes: (app) => {
      // ---------------------------------------------------------------- orders
      app.get('/orders', async (req) => {
        requirePerm(req.ctx, 'order.read');
        const q = page.extend({ customerId: uuid.optional(), status: z.string().max(30).optional() }).parse(req.query);
        const vis = await visibleCustomers(actorOf(req.ctx));
        if (vis && q.customerId && !vis.has(q.customerId)) return { data: [] };
        const rows = await (await req.store()).records(({ rec: db }) => listOrders(db, q));
        return { data: vis ? rows.filter((r) => vis.has((r as { customer_id: string }).customer_id)) : rows };
      });
      app.get('/orders/:id', async (req) => { requirePerm(req.ctx, 'order.read'); return (await orderFor(req, actorOf(req.ctx))).ord; });
      app.post('/orders', async (req, reply) => {
        requirePerm(req.ctx, 'order.create');
        // the key comes as a header, or in the body from the app's own screen (the shell's bridge sends no headers)
        const { idempotencyKey, ...body } = (req.body ?? {}) as Record<string, unknown>;
        const key = req.headers['idempotency-key'] ?? idempotencyKey;
        if (typeof key !== 'string' || key.length < 8 || key.length > 200) throw new HttpError(400, 'idempotency_key_required', 'Send an Idempotency-Key header (8-200 characters)');
        const a = actorOf(req.ctx);
        const r = await createOrder(core, await req.store(), a, { ...orderIn.parse(body), source: req.ctx.caller?.startsWith('api:') ? 'api' : can(a, 'order.approve') ? 'crm_admin' : 'crm_sales' }, key);
        return reply.code(r.replayed ? 200 : 201).header('idempotent-replay', String(r.replayed)).send(r.order);
      });
      const move = (to: string, perm: string) => async (req: FastifyRequest) => {
        requirePerm(req.ctx, perm);
        const a = actorOf(req.ctx);
        const { s, id } = await orderFor(req, a);
        const body = z.object({ reason: z.string().trim().min(3).max(500).optional() }).parse(req.body ?? {});
        return s.records((t) => changeStatus(t, a, id, to, body));
      };
      app.post('/orders/:id/approve', move('confirmed', 'order.approve'));
      app.post('/orders/:id/cancel', move('cancelled', 'order.cancel'));
      app.post('/orders/:id/status', async (req) => {
        requirePerm(req.ctx, 'order.update');
        const { to } = z.object({ to: z.enum(['processing', 'dispatched', 'delivered', 'completed']) }).parse(req.body);
        const a = actorOf(req.ctx); const { s, id } = await orderFor(req, a);
        return s.records((t) => changeStatus(t, a, id, to));
      });

      // ---------------------------------------------------------------- invoices
      app.post('/orders/:id/invoice', async (req, reply) => {
        requirePerm(req.ctx, 'invoice.write');
        const a = actorOf(req.ctx); const { s, ord, id } = await orderFor(req, a);
        const b = z.object({ placeOfSupply: z.string().regex(/^\d{2}$/).optional() }).parse(req.body ?? {});
        const ctx = await invoiceContext(core, a.tenantId, ord.customer_id as string);
        return reply.code(201).send(await s.records((t) => createInvoiceForOrder(t, a, id, ctx, b)));
      });
      app.get('/invoices', async (req) => {
        requirePerm(req.ctx, 'invoice.read');
        const q = page.extend({ customerId: uuid.optional(), status: z.string().max(30).optional() }).parse(req.query);
        const vis = await visibleCustomers(actorOf(req.ctx));
        const rows = await (await req.store()).records(({ rec: db }) => listInvoices(db, q));
        return { data: vis ? rows.filter((r) => vis.has((r as { customer_id: string }).customer_id)) : rows };
      });
      const invoiceFor = async (req: FastifyRequest) => {
        const { id } = z.object({ id: uuid }).parse(req.params);
        const s = await req.store();
        const inv = await s.records(({ rec: db }) => loadInvoice(db, id));
        if (!inv || !(await customerVisible(actorOf(req.ctx), inv.customer_id as string))) throw notFound('Invoice');
        return { s, inv, id };
      };
      app.get('/invoices/:id', async (req) => { requirePerm(req.ctx, 'invoice.read'); return (await invoiceFor(req)).inv; });
      app.post('/invoices/:id/void', async (req) => {
        requirePerm(req.ctx, 'invoice.write');
        const { s, id } = await invoiceFor(req);
        const { reason } = z.object({ reason: z.string().trim().min(3).max(500) }).parse(req.body);
        const ws = await core.workspace.get(req.ctx.tenantId);
        return s.records((t) => voidInvoice(t, id, reason, ws.timezone));
      });
      app.get('/invoices/:id/pdf', async (req, reply) => {
        requirePerm(req.ctx, 'invoice.read');
        const { inv } = await invoiceFor(req);
        const pdf = await renderInvoicePdf(inv as unknown as Parameters<typeof renderInvoicePdf>[0]);
        return reply.type('application/pdf').header('content-disposition', `attachment; filename="${String(inv.invoice_no).replace(/[^A-Za-z0-9-]/g, '_')}.pdf"`).send(pdf);
      });

      // ---------------------------------------------------------------- payments and ledger
      app.post('/payments', async (req, reply) => {
        requirePerm(req.ctx, 'payment.record');
        const b = paymentIn.parse(req.body); const a = actorOf(req.ctx);
        if (!(await customerVisible(a, b.customerId))) throw notFound('Customer');
        const ws = await core.workspace.get(a.tenantId);
        const r = await (await req.store()).records((t) => recordPayment(t, { customerId: b.customerId, invoiceId: b.invoiceId ?? null, amount: parseScaled(String(b.amount), 2),
          method: b.method, currency: ws.currency, providerRef: b.reference ?? null, provider: b.reference ? 'manual' : null, recordedBy: a.userId, paidAt: b.paidAt ? new Date(b.paidAt) : null, strict: true, timezone: ws.timezone }));
        return reply.code(201).send(r);
      });
      app.get('/payments', async (req) => {
        requirePerm(req.ctx, 'payment.read');
        const q = page.extend({ customerId: uuid.optional() }).parse(req.query);
        const vis = await visibleCustomers(actorOf(req.ctx));
        const rows = await (await req.store()).records(({ rec: db }) => listPayments(db, q));
        return { data: vis ? rows.filter((r) => vis.has((r as { customer_id: string }).customer_id)) : rows };
      });
      const customerLedger = async (req: FastifyRequest) => {
        requirePerm(req.ctx, 'ledger.read');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const a = actorOf(req.ctx);
        const c = await core.customers.get(a.tenantId, id).catch(() => null);
        if (!c || !seesCustomer(a, c.assigned_user_id)) throw notFound('Customer');
        return { c, s: await req.store() };
      };
      app.get('/customers/:id/ledger', async (req) => {
        const { c, s } = await customerLedger(req);
        return s.records(async ({ rec: db }) => ({ customerId: c.id, openingBalance: c.opening_balance, outstanding: formatScaled(await outstanding(db, c.id, c.opening_balance), 2), entries: await ledger(db, c.id) }));
      });
      app.get('/customers/:id/outstanding', async (req) => {
        const { c, s } = await customerLedger(req);
        return { customerId: c.id, outstanding: formatScaled(await s.records(({ rec: db }) => outstanding(db, c.id, c.opening_balance)), 2) };
      });

      // ---------------------------------------------------------------- stock
      app.get('/stock/:productId', async (req) => {
        requirePerm(req.ctx, 'inventory.read');
        const { productId } = z.object({ productId: uuid }).parse(req.params);
        return (await req.store()).records(({ rec: db }) => level(db, productId));
      });
      app.get('/stock/:productId/movements', async (req) => {
        requirePerm(req.ctx, 'inventory.read');
        const { productId } = z.object({ productId: uuid }).parse(req.params);
        return { data: await (await req.store()).records(({ rec: db }) => movements(db, productId)) };
      });
      app.post('/stock/adjust', async (req) => {
        requirePerm(req.ctx, 'inventory.write');
        const b = z.object({ productId: uuid, qty: z.coerce.number().refine((v) => v !== 0, 'qty cannot be 0'), type: z.enum(['adjustment', 'opening']).default('adjustment'), reason: z.string().trim().min(3).max(500) }).strict().parse(req.body);
        if (b.type === 'opening') requirePerm(req.ctx, 'inventory.opening_stock');   // the app's own permission (manifest userPermissions)
        await core.products.get(req.ctx.tenantId, b.productId).catch(() => { throw notFound('Product'); });
        return (await req.store()).records(({ rec: db }) => adjustStock(db, req.ctx.userId ?? null, b.productId, String(b.qty), b.type, b.reason));
      });

      // ---------------------------------------------------------------- lookups for the app's own screens
      // The screen runs in the shell's sandbox and can reach only this app, so customers and products (core's master data)
      // are looked up here, with the same record-level access as everywhere else.
      app.get('/lookup/customers', async (req) => {
        requirePerm(req.ctx, 'order.read');
        const q = z.object({ q: z.string().trim().max(100).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }).parse(req.query);
        const a = actorOf(req.ctx);
        const rows = await core.customers.list(a.tenantId, { q: q.q || undefined, limit: q.limit }, { asUser: seesAllCustomers(a) ? null : a.userId });
        return { data: rows.filter((c) => c.status !== 'archived' && seesCustomer(a, c.assigned_user_id)).map((c) => ({ id: c.id, code: c.code, business_name: c.business_name })) };
      });
      // products with their stock: the order form (what can be sold) and the Stock screen (what is on hand)
      app.get('/lookup/products', async (req) => {
        if (!can(actorOf(req.ctx), 'order.read')) requirePerm(req.ctx, 'inventory.read');
        const q = z.object({ q: z.string().trim().max(100).optional(), active: z.enum(['true', 'false']).optional(), limit: z.coerce.number().int().min(1).max(100).default(100) }).parse(req.query);
        const rows = await core.products.list(req.ctx.tenantId, { q: q.q || undefined, active: q.active === undefined ? undefined : q.active === 'true', limit: q.limit });
        const s = await req.store();
        const [stock, tracking] = await s.records(async ({ rec: db }) => [await levels(db, rows.map((p) => p.id)), await stockTrackingOn(db)] as const);
        return { stockTracking: tracking, data: rows.map((p) => ({ id: p.id, sku: p.sku, name: p.name, uom: p.uom, base_price: p.base_price, tax_rate: p.tax_rate,
          track_stock: p.track_stock, is_active: p.is_active, ...(stock.get(p.id) ?? { onHand: '0.000', reserved: '0.000', available: '0.000' }) })) };
      });

      // ---------------------------------------------------------------- settings
      app.get('/settings', async (req) => ({ stockTracking: await (await req.store()).records(({ rec: db }) => stockTrackingOn(db)) }));
      app.put('/settings', async (req) => {
        requirePerm(req.ctx, 'settings.manage');
        const b = z.object({ stockTracking: z.boolean() }).strict().parse(req.body);
        await (await req.store()).records(({ rec: db }) => setSetting(db, 'stock_tracking', String(b.stockTracking)));
        return b;
      });
    }
  });
}

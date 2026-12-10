import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import qrcode from 'qrcode-generator';
import { HttpError, requirePerm, uuidv7, type CoreClient, type Records, type Row, type StoreManager, type TenantContext } from '@crm/app-sdk';
import { formatScaled, parseScaled } from './money.js';

/**
 * Free UPI collection (2026-12-10). Every workspace collects straight into its OWN UPI ID: no gateway, no fee, One never
 * holds money. A UPI link / QR gives the server no confirmation, so a request is marked paid only when the merchant
 * approves the UTR after checking the bank statement (automatic verification by an authorised provider can be added
 * later through `method`). Never paid because the customer pressed the button, came back from the UPI app, or sent a
 * screenshot.
 *
 * Staff routes (through core's gateway: login, subscription, permissions):
 *   GET/PUT /upi/settings · POST /upi/generate · GET /upi/transactions[?filters] · GET /upi/transactions/:id
 *   POST /upi/transactions/:id/approve · POST /upi/transactions/:id/reject · POST /upi/transactions/:id/send · GET /upi/dashboard
 * Operations core calls for the public payment page (the link is signed by core; it names workspace + request only):
 *   checkout {transactionId} · submit_utr {transactionId, utr}
 */

export const UPI_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,255}@[a-zA-Z][a-zA-Z0-9]{1,63}$/;
export const UTR = /^\d{12}$/;                       // UPI transaction reference (RRN / UTR): 12 digits
const OPEN = ['pending', 'utr_submitted', 'rejected'];   // rejected: the customer may give a corrected UTR
const SETTINGS_ID = 'default';

interface InvoiceInfo { invoiceId: string; invoiceNo: string; customerId: string; status: string; total: string; amountPaid: string; due: string; currency: string }
export interface UpiDeps {
  core: CoreClient; stores: StoreManager;
  invoice: (tenantId: string, invoiceId: string) => Promise<InvoiceInfo | undefined>;
  now?: () => Date;
}

const enc = encodeURIComponent;
/** The UPI deep link (NPCI linking spec): pa, pn, am, cu, tn, tr. Opens GPay / PhonePe / Paytm / any UPI app. */
export function upiUri(s: { upi_id: string; merchant_name: string }, t: { amount: string; reference: string; invoice_no: string }): string {
  const note = `${t.invoice_no} ${t.reference}`.slice(0, 60);
  return `upi://pay?pa=${enc(s.upi_id)}&pn=${enc(s.merchant_name.slice(0, 50))}&am=${t.amount}&cu=INR&tn=${enc(note)}&tr=${enc(t.reference)}`;
}
export function qrSvg(text: string): string {
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  return q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
}
const newReference = () => {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';                // no 0/O, 1/I: easy to read out on the phone
  return `PAY-${[...randomBytes(8)].map((b) => A[b % A.length]).join('')}`;
};
const maskMobile = (v: string | null | undefined) => { const d = (v ?? '').replace(/\D/g, ''); return d.length >= 4 ? `••••••${d.slice(-4)}` : null; };
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ?? null);
const can = (ctx: TenantContext, perm: string) => ctx.perms.includes('*') || ctx.perms.includes(perm);
const uuid = z.string().uuid();

const PUBLIC_TXN = ['id', 'invoice_id', 'invoice_no', 'customer_id', 'customer_name', 'reference', 'amount', 'currency', 'method', 'upi_txn_id', 'status',
  'initiated_at', 'utr_submitted_at', 'verified_at', 'verified_by', 'expires_at', 'created_at', 'updated_at'] as const;
const pub = (r: Row) => Object.fromEntries(PUBLIC_TXN.map((k) => [k, iso(r[k])]));

const settingsBody = z.object({
  merchantName: z.string().trim().min(2).max(50),
  upiId: z.string().trim().regex(UPI_ID, 'UPI ID looks like name@bank'),
  businessName: z.string().trim().min(2).max(100),
  instructions: z.string().trim().max(500).nullable().optional(),
  linkDays: z.number().int().min(1).max(90).default(7),
  isActive: z.boolean().default(true)
}).strict();

export function upiModule(d: UpiDeps) {
  const { core, stores } = d;
  const now = () => d.now?.() ?? new Date();

  const log = (rec: Records, t: { id: string; status?: string | null }, action: string, next: string, by: string, remarks?: string | null) =>
    rec.insert('verification_logs', { id: uuidv7(), transaction_id: t.id, action, previous_status: t.status ?? null, new_status: next, remarks: remarks ?? null, action_by: by, created_at: now() });

  /** A pending request past its time becomes expired (checked whenever it is read; no background job needed). */
  const fresh = async (rec: Records, t: Row): Promise<Row> => {
    if (t.status === 'pending' && new Date(t.expires_at as Date).getTime() <= now().getTime()) {
      await rec.update('transactions', { id: t.id as string, status: 'pending' }, { status: 'expired', updated_at: now() });
      await log(rec, { id: t.id as string, status: 'pending' }, 'expired', 'expired', 'system');
      return { ...t, status: 'expired' };
    }
    return t;
  };
  const settingsOf = (rec: Records) => rec.get('merchant_settings', SETTINGS_ID);

  /** A UTR is used once per workspace (a request already submitted or paid with it): asked under the UTR's lock. */
  const utrTaken = async (rec: Records, utr: string, exceptId: string) =>
    (await rec.find('transactions', { upi_txn_id: utr, status: { in: ['utr_submitted', 'paid'] } })).some((x) => x.id !== exceptId);

  /** The person may see this customer's money (salespeople: only their customers, as everywhere). */
  const visible = async (ctx: TenantContext, customerId: string) => {
    if (!ctx.userId || can(ctx, 'customer.all')) return true;
    const c = await core.customers.get(ctx.tenantId, customerId).catch(() => null);
    return !!c && c.assigned_user_id === ctx.userId;
  };
  const txnFor = async (req: FastifyRequest) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const store = await req.store();
    const t = await store.records(async ({ rec }) => { const r = await rec.get('transactions', id); return r ? fresh(rec, r) : null; });
    if (!t || !(await visible(req.ctx, t.customer_id as string))) throw new HttpError(404, 'not_found', 'Payment request not found');
    return { store, t };
  };

  /** What a person (or the WhatsApp message) needs to send: the payment page, the UPI link, the QR. */
  const shareable = async (tenantId: string, s: Row, t: Row) => {
    const link = await core.payLinks.sign(tenantId, t.id as string);
    const uri = upiUri(s as { upi_id: string; merchant_name: string }, t as { amount: string; reference: string; invoice_no: string });
    return { url: link.url, upiUri: uri, qrSvg: qrSvg(uri) };
  };
  const messageFor = (s: Row, t: Row, customerName: string, url: string) =>
    `Hello ${customerName},\nYour payment of ₹${t.amount} is pending.\nInvoice: ${t.invoice_no}\nPlease complete your payment here:\n${url}\nThank you,\n${s.merchant_name}`;

  // ------------------------------------------------------------------ operations for core (public payment page)
  const ops = {
    /** The payment page: only what the customer needs for THIS request, nothing else of the merchant. */
    checkout: async (req: FastifyRequest) => {
      if (req.ctx.caller !== 'core') throw new HttpError(403, 'forbidden', 'Only the platform asks for this.');
      const { transactionId } = z.object({ transactionId: uuid }).parse(req.body);
      const tid = req.ctx.tenantId;
      const store = await stores.forTenant(tid);
      let { s, t } = await store.records(async ({ rec }) => {
        const r = await rec.get('transactions', transactionId);
        return { s: await settingsOf(rec), t: r ? await fresh(rec, r) : null };
      });
      if (!t) throw new HttpError(404, 'not_found', 'This payment link is not valid.');
      // settled or cancelled some other way meanwhile: nothing more to pay here
      if (t.status === 'pending') {
        const inv = await d.invoice(tid, t.invoice_id as string);
        if (!inv || (inv.status !== 'issued' && inv.status !== 'partially_paid')) {
          const before = t;
          await store.records(async ({ rec }) => {
            await rec.update('transactions', { id: before.id as string, status: 'pending' }, { status: 'expired', updated_at: now() });
            await log(rec, { id: before.id as string, status: 'pending' }, 'expired', 'expired', 'system', inv ? `invoice is ${inv.status}` : 'invoice not found');
          });
          t = { ...t, status: 'expired' };
        }
      }
      const payable = !!s?.is_active && t.status !== 'paid' && t.status !== 'expired' && t.status !== 'failed';
      const cust = await core.customers.get(tid, t.customer_id as string).catch(() => null);
      const uri = s && payable ? upiUri(s as { upi_id: string; merchant_name: string }, t as { amount: string; reference: string; invoice_no: string }) : null;
      return {
        businessName: (s?.business_name as string) ?? null, merchantName: (s?.merchant_name as string) ?? null,
        upiId: payable ? (s!.upi_id as string) : null, instructions: (s?.instructions as string | null) ?? null,
        invoiceNo: t.invoice_no, amount: t.amount, currency: t.currency, reference: t.reference,
        customerName: t.customer_name, customerMobile: maskMobile(cust?.whatsapp_number), status: s?.is_active ? t.status : 'unavailable',
        expiresAt: iso(t.expires_at), upiUri: uri, qrSvg: uri ? qrSvg(uri) : null
      };
    },
    /** The customer says they paid: the UTR waits for the merchant's check. Nothing is booked here. */
    submit_utr: async (req: FastifyRequest) => {
      if (req.ctx.caller !== 'core') throw new HttpError(403, 'forbidden', 'Only the platform asks for this.');
      const b = z.object({ transactionId: uuid, utr: z.string().trim() }).parse(req.body);
      if (!UTR.test(b.utr)) throw new HttpError(400, 'bad_utr', 'The UPI transaction ID (UTR) has 12 digits. You find it in your UPI app under the payment.');
      const tid = req.ctx.tenantId;
      const store = await stores.forTenant(tid);
      const t = await store.records(async ({ rec }) => {
        await rec.lock(`upi-utr:${b.utr}`);
        const r = await rec.get('transactions', b.transactionId, { forUpdate: true });
        if (!r) throw new HttpError(404, 'not_found', 'This payment link is not valid.');
        const cur = await fresh(rec, r);
        if (cur.status === 'utr_submitted' && cur.upi_txn_id === b.utr) return cur;                       // the same again: fine
        if (cur.status !== 'pending' && cur.status !== 'rejected') throw new HttpError(409, 'not_open', cur.status === 'paid' ? 'This payment is already confirmed.' : cur.status === 'utr_submitted' ? 'A transaction ID was already sent; the merchant is checking it.' : 'This payment link has expired. Ask the merchant for a new one.');
        if (await utrTaken(rec, b.utr, cur.id as string)) throw new HttpError(409, 'utr_already_used', 'This transaction ID was already used for another payment.');
        await rec.update('transactions', { id: cur.id as string }, { upi_txn_id: b.utr, status: 'utr_submitted', utr_submitted_at: now(), updated_at: now() });
        await log(rec, { id: cur.id as string, status: cur.status as string }, 'utr_submitted', 'utr_submitted', 'customer', `UTR ${b.utr}`);
        return { ...cur, status: 'utr_submitted', upi_txn_id: b.utr };
      });
      await core.notifications.notify(tid, { kind: 'payments.utr_submitted', title: `Check UPI payment ₹${t.amount} · ${t.invoice_no}`,
        body: `${t.customer_name} says they paid (UTR ${b.utr}). Check your bank statement, then approve or reject.`, link: `/app/x/payments/upi/${t.id}`,
        perm: 'payment.record', groupKey: `upi-utr:${t.id}` }).catch(() => {});
      return { status: t.status };
    }
  };

  // ------------------------------------------------------------------ staff routes
  const routes = (app: FastifyInstance) => {
    app.get('/upi/settings', async (req) => {
      requirePerm(req.ctx, 'payment.read');
      const s = await (await req.store()).records(({ rec }) => settingsOf(rec));
      return s ? { merchantName: s.merchant_name, upiId: s.upi_id, businessName: s.business_name, instructions: s.instructions ?? null, linkDays: s.link_days, isActive: s.is_active, updatedAt: iso(s.updated_at) } : null;
    });
    app.put('/upi/settings', async (req) => {
      requirePerm(req.ctx, 'settings.manage');
      const b = settingsBody.parse(req.body);
      const t = now();
      await (await req.store()).records(async ({ rec }) => {
        const row = { merchant_name: b.merchantName, upi_id: b.upiId.toLowerCase(), business_name: b.businessName, instructions: b.instructions ?? null, link_days: b.linkDays, is_active: b.isActive, updated_at: t };
        if (await rec.get('merchant_settings', SETTINGS_ID, { forUpdate: true })) await rec.update('merchant_settings', { id: SETTINGS_ID }, row);
        else await rec.insert('merchant_settings', { id: SETTINGS_ID, tenant_id: req.ctx.tenantId, qr_code_path: null, created_at: t, ...row });
      });
      return { ok: true };
    });

    // a payment request for one invoice: amount = what is still due, or less if the merchant allows a part payment
    app.post('/upi/generate', async (req, reply) => {
      requirePerm(req.ctx, 'payment.record');
      const b = z.object({ invoiceId: uuid, amount: z.coerce.number().positive().max(999_999_999).optional() }).strict().parse(req.body);
      const tid = req.ctx.tenantId;
      const inv = await d.invoice(tid, b.invoiceId);
      if (!inv || !(await visible(req.ctx, inv.customerId))) throw new HttpError(404, 'not_found', 'Invoice not found');
      if (inv.status !== 'issued' && inv.status !== 'partially_paid') throw new HttpError(409, 'invoice_not_payable', `Invoice ${inv.invoiceNo} is ${inv.status}`);
      if (inv.currency !== 'INR') throw new HttpError(422, 'currency_not_supported', 'UPI takes payments in rupees only.');
      const due = parseScaled(inv.due, 2);
      const amount = b.amount === undefined ? due : parseScaled(b.amount.toFixed(2), 2);
      if (amount > due) throw new HttpError(400, 'bad_request', 'Amount is more than the invoice balance');
      if (amount < 100n) throw new HttpError(400, 'bad_request', 'The smallest UPI request is ₹1.00');
      const cust = await core.customers.get(tid, inv.customerId);
      const store = await req.store();
      const t0 = now();
      const { s, t, created } = await store.records(async ({ rec }) => {
        const s = await settingsOf(rec);
        if (!s || !s.is_active) throw new HttpError(422, 'upi_not_configured', 'Add your UPI ID first: Online payments → UPI settings.');
        await rec.lock(`upi-inv:${inv.invoiceId}`);
        // the same open request again (same amount): reuse it; a different amount replaces the waiting one
        const open = await rec.find('transactions', { invoice_id: inv.invoiceId, status: 'pending' });
        for (const o of open) {
          const cur = await fresh(rec, o);
          if (cur.status !== 'pending') continue;
          if (parseScaled(String(cur.amount), 2) === amount) return { s, t: cur, created: false };
          await rec.update('transactions', { id: cur.id as string }, { status: 'expired', updated_at: t0 });
          await log(rec, { id: cur.id as string, status: 'pending' }, 'replaced', 'expired', req.ctx.userId ?? 'system', 'a new request with another amount was made');
        }
        let reference = newReference();
        while (await rec.count('transactions', { reference })) reference = newReference();
        const row = { id: uuidv7(), tenant_id: tid, invoice_id: inv.invoiceId, invoice_no: inv.invoiceNo, customer_id: inv.customerId, customer_name: cust.business_name,
          reference, amount: formatScaled(amount, 2), currency: 'INR', method: 'upi_direct', upi_txn_id: null, status: 'pending', payment_id: null,
          initiated_at: t0, utr_submitted_at: null, verified_at: null, verified_by: null, expires_at: new Date(t0.getTime() + (s.link_days as number) * 86_400_000),
          created_by: req.ctx.userId ?? null, created_at: t0, updated_at: t0 };
        await rec.insert('transactions', row);
        await log(rec, { id: row.id, status: null }, 'created', 'pending', req.ctx.userId ?? 'system', `₹${row.amount} for ${inv.invoiceNo}`);
        return { s, t: row as Row, created: true };
      });
      const share = await shareable(tid, s, t);
      return reply.code(created ? 201 : 200).send({ transaction: pub(t), ...share,
        whatsapp: { text: messageFor(s, t, cust.business_name, share.url), customerNumber: cust.whatsapp_number ?? null } });
    });

    app.get('/upi/transactions', async (req) => {
      requirePerm(req.ctx, 'payment.read');
      const q = z.object({ status: z.string().max(20).optional(), customerId: uuid.optional(), invoiceNo: z.string().trim().max(40).optional(), method: z.string().max(30).optional(),
        from: z.string().date().optional(), to: z.string().date().optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }).parse(req.query);
      const where: Record<string, unknown> = {};
      if (q.status) where.status = q.status;
      if (q.customerId) where.customer_id = q.customerId;
      if (q.invoiceNo) where.invoice_no = q.invoiceNo;
      if (q.method) where.method = q.method;
      if (q.from || q.to) where.created_at = { ...(q.from ? { gte: new Date(`${q.from}T00:00:00+05:30`) } : {}), ...(q.to ? { lt: new Date(new Date(`${q.to}T00:00:00+05:30`).getTime() + 86_400_000) } : {}) };
      const rows = await (await req.store()).records(async ({ rec }) => {
        const found = await rec.find('transactions', where as never, { orderBy: [['created_at', 'desc']], limit: q.limit });
        return Promise.all(found.map((r) => fresh(rec, r)));
      });
      let out = rows;
      if (req.ctx.userId && !can(req.ctx, 'customer.all')) {
        const mine = new Set((await core.customers.list(req.ctx.tenantId, { assignedTo: req.ctx.userId, limit: 100 })).map((c) => c.id));
        out = rows.filter((r) => mine.has(r.customer_id as string));
      }
      return { data: out.map(pub) };
    });

    app.get('/upi/transactions/:id', async (req) => {
      requirePerm(req.ctx, 'payment.read');
      const { store, t } = await txnFor(req);
      const logs = await store.records(({ rec }) => rec.find('verification_logs', { transaction_id: t.id as string }, { orderBy: [['created_at', 'asc'], ['id', 'asc']] }));
      return { ...pub(t), history: logs.map((l) => ({ action: l.action, previousStatus: l.previous_status ?? null, newStatus: l.new_status, remarks: l.remarks ?? null, actionBy: l.action_by, at: iso(l.created_at) })) };
    });

    app.get('/upi/transactions/:id/share', async (req) => {
      requirePerm(req.ctx, 'payment.read');
      const { store, t } = await txnFor(req);
      const s = await store.records(({ rec }) => settingsOf(rec));
      if (!s) throw new HttpError(422, 'upi_not_configured', 'Add your UPI ID first.');
      const share = await shareable(req.ctx.tenantId, s, t);
      const cust = await core.customers.get(req.ctx.tenantId, t.customer_id as string).catch(() => null);
      return { ...share, whatsapp: { text: messageFor(s, t, (cust?.business_name ?? t.customer_name) as string, share.url), customerNumber: cust?.whatsapp_number ?? null } };
    });

    // the merchant checked the bank statement: the money is there. Only now is the invoice paid (once per UTR).
    app.post('/upi/transactions/:id/approve', async (req) => {
      requirePerm(req.ctx, 'payment.record');
      const b = z.object({ utr: z.string().trim().optional(), remarks: z.string().trim().max(300).optional() }).strict().parse(req.body ?? {});
      const { store, t } = await txnFor(req);
      const utr = b.utr || (t.upi_txn_id as string | null);
      if (!utr || !UTR.test(utr)) throw new HttpError(400, 'bad_utr', 'Enter the 12-digit UPI transaction ID (UTR) you see in your bank statement.');
      if (!['pending', 'utr_submitted', 'rejected'].includes(t.status as string)) throw new HttpError(409, 'not_open', `This request is ${t.status}.`);
      // claim it first (no second approval can pass), then book it at the Inventory app; the UTR is the payment's reference there
      await store.records(async ({ rec }) => {
        await rec.lock(`upi-utr:${utr}`);
        const cur = (await rec.get('transactions', t.id as string, { forUpdate: true }))!;
        if (!OPEN.includes(cur.status as string)) throw new HttpError(409, 'not_open', `This request is ${cur.status}.`);
        if (await utrTaken(rec, utr, cur.id as string)) throw new HttpError(409, 'utr_already_used', 'This UTR was already used for another payment.');
        await rec.update('transactions', { id: cur.id as string }, { status: 'approving', upi_txn_id: utr, updated_at: now() });
      });
      let paymentId: string | null = null;
      try {
        const r = await core.call<{ duplicate: boolean; paymentId?: string }>('inventory', '/record_payment', { tenantId: req.ctx.tenantId, method: 'POST', userId: req.ctx.userId, body: {
          customerId: t.customer_id, invoiceId: t.invoice_id, amount: t.amount, currency: 'INR', method: 'upi', provider: 'upi_direct', providerRef: utr } });
        if (r.duplicate) throw new HttpError(409, 'utr_already_used', 'A payment with this UTR is already recorded.');
        paymentId = r.paymentId ?? null;
      } catch (e) {
        await store.records(({ rec }) => rec.update('transactions', { id: t.id as string, status: 'approving' }, { status: t.status as string, upi_txn_id: t.upi_txn_id ?? null, updated_at: now() }));
        throw e;
      }
      const at = now();
      await store.records(async ({ rec }) => {
        await rec.update('transactions', { id: t.id as string }, { status: 'paid', payment_id: paymentId, verified_at: at, verified_by: req.ctx.userId ?? null, updated_at: at });
        await log(rec, { id: t.id as string, status: t.status as string }, 'approved', 'paid', req.ctx.userId ?? 'system', [`UTR ${utr}`, b.remarks].filter(Boolean).join(' · '));
      });
      return pub({ ...t, status: 'paid', upi_txn_id: utr, verified_at: at, verified_by: req.ctx.userId ?? null, updated_at: at });
    });

    app.post('/upi/transactions/:id/reject', async (req) => {
      requirePerm(req.ctx, 'payment.record');
      const b = z.object({ reason: z.string().trim().min(3).max(300) }).strict().parse(req.body);
      const { store, t } = await txnFor(req);
      if (t.status !== 'utr_submitted') throw new HttpError(409, 'not_open', 'Only a request with a transaction ID waiting for your check can be rejected.');
      const at = now();
      await store.records(async ({ rec }) => {
        const n = await rec.update('transactions', { id: t.id as string, status: 'utr_submitted' }, { status: 'rejected', verified_at: at, verified_by: req.ctx.userId ?? null, updated_at: at });
        if (!n) throw new HttpError(409, 'not_open', 'This request changed meanwhile; reload.');
        await log(rec, { id: t.id as string, status: 'utr_submitted' }, 'rejected', 'rejected', req.ctx.userId ?? 'system', `UTR ${t.upi_txn_id}: ${b.reason}`);
      });
      return pub({ ...t, status: 'rejected', verified_at: at, verified_by: req.ctx.userId ?? null, updated_at: at });
    });

    // send the payment page by WhatsApp: through the WhatsApp app when the customer wrote in the last 24 hours, else the
    // person gets a wa.me link that opens their own WhatsApp with the message ready (no Meta template needed)
    app.post('/upi/transactions/:id/send', async (req) => {
      requirePerm(req.ctx, 'payment.record');
      const { store, t } = await txnFor(req);
      if (!['pending', 'rejected'].includes(t.status as string)) throw new HttpError(409, 'not_open', `This request is ${t.status}.`);
      const s = await store.records(({ rec }) => settingsOf(rec));
      if (!s) throw new HttpError(422, 'upi_not_configured', 'Add your UPI ID first.');
      const cust = await core.customers.get(req.ctx.tenantId, t.customer_id as string);
      const { url } = await core.payLinks.sign(req.ctx.tenantId, t.id as string);
      const text = messageFor(s, t, cust.business_name, url);
      const digits = (cust.whatsapp_number ?? '').replace(/\D/g, '');
      const waMe = digits ? `https://wa.me/${digits}?text=${enc(text)}` : null;
      if (!digits) return { sent: false, reason: 'no_whatsapp_number', waMe: null, text };
      try {
        const r = await core.call<{ status: string; error?: string | null }>('whatsapp', '/send_text', { tenantId: req.ctx.tenantId, method: 'POST', userId: req.ctx.userId, body: { customerId: t.customer_id, text } });
        if (r.status === 'sent' || r.status === 'queued') return { sent: true, status: r.status, waMe, text };
        return { sent: false, reason: r.error ?? r.status, waMe, text };
      } catch (e) {
        // no WhatsApp app, number not connected, or the 24-hour window is closed: the person sends it from their own WhatsApp
        return { sent: false, reason: e instanceof HttpError ? e.code : 'whatsapp_unavailable', waMe, text };
      }
    });

    app.get('/upi/dashboard', async (req) => {
      requirePerm(req.ctx, 'payment.read');
      const q = z.object({ from: z.string().date().optional(), to: z.string().date().optional() }).parse(req.query);
      const day0 = (v: Date) => { const t = new Date(v.getTime() + 330 * 60_000); return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()) - 330 * 60_000); };
      const today = day0(now());
      const month = (() => { const t = new Date(now().getTime() + 330 * 60_000); return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1) - 330 * 60_000); })();
      const range: Record<string, unknown> = q.from || q.to ? { created_at: { ...(q.from ? { gte: new Date(`${q.from}T00:00:00+05:30`) } : {}), ...(q.to ? { lt: new Date(new Date(`${q.to}T00:00:00+05:30`).getTime() + 86_400_000) } : {}) } } : {};
      const mine = req.ctx.userId && !can(req.ctx, 'customer.all')
        ? new Set((await core.customers.list(req.ctx.tenantId, { assignedTo: req.ctx.userId, limit: 100 })).map((c) => c.id)) : null;
      return (await req.store()).records(async ({ rec }) => {
        const all = await rec.find('transactions', range as never, { orderBy: [['created_at', 'desc']], limit: 5000 });
        const rows = (await Promise.all(all.map((r) => fresh(rec, r)))).filter((r) => !mine || mine.has(r.customer_id as string));
        const sum = (xs: Row[]) => formatScaled(xs.reduce((n, r) => n + parseScaled(String(r.amount), 2), 0n), 2);
        const by = (f: (r: Row) => boolean) => { const xs = rows.filter(f); return { count: xs.length, amount: sum(xs) }; };
        const paidSince = (t: Date) => by((r) => r.status === 'paid' && new Date(r.verified_at as Date) >= t);
        return {
          requested: by(() => true), received: by((r) => r.status === 'paid'),
          pending: by((r) => r.status === 'pending' || r.status === 'utr_submitted'), toVerify: by((r) => r.status === 'utr_submitted'),
          failedOrExpired: by((r) => ['failed', 'expired', 'rejected'].includes(r.status as string)),
          today: paidSince(today), thisMonth: paidSince(month)
        };
      });
    });
  };

  return { ops, routes };
}

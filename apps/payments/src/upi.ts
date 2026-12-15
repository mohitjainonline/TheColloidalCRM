import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import qrcode from 'qrcode-generator';
import { HttpError, requirePerm, seesUser, uuidv7, type CoreClient, type Records, type Row, type StoreManager, type TenantContext } from '@crm/app-sdk';
import { formatScaled, parseScaled } from './money.js';

/**
 * Free UPI collection (2026-12-10). Every workspace collects straight into its OWN UPI ID: no gateway, no fee, One never
 * holds money. A UPI link / QR gives the server no confirmation, so a request is marked paid only when the merchant
 * approves the UTR after checking the bank statement (automatic verification by an authorised provider can be added
 * later through `method`). Never paid because the customer pressed the button, came back from the UPI app, or sent a
 * screenshot.
 *
 * Staff routes (through core's gateway: login, subscription, permissions):
 *   GET/PUT /upi/settings · GET/POST /upi/accounts · PUT/DELETE /upi/accounts/:id · POST /upi/accounts/:id/default
 *   POST /upi/generate {invoiceId, amount?, accountId?} · GET /upi/transactions[?filters] · GET /upi/transactions/:id
 *   POST /upi/transactions/:id/approve · POST /upi/transactions/:id/reject · POST /upi/transactions/:id/send · GET /upi/dashboard
 * Operations core calls for the public payment page (the link is signed by core; it names workspace + request only):
 *   checkout {transactionId} · submit_utr {transactionId, utr}
 */

export const UPI_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,255}@[a-zA-Z][a-zA-Z0-9]{1,63}$/;
export const UTR = /^\d{12}$/;                       // UPI transaction reference (RRN / UTR): 12 digits
const OPEN = ['pending', 'utr_submitted', 'rejected'];   // rejected: the customer may give a corrected UTR
const SETTINGS_ID = 'default';
export const MAX_UPI_ACCOUNTS = 10;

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

const PUBLIC_TXN = ['id', 'invoice_id', 'invoice_no', 'customer_id', 'customer_name', 'reference', 'amount', 'currency', 'method', 'upi_txn_id', 'status', 'upi_account_id', 'payee_upi_id', 'payee_name',
  'initiated_at', 'utr_submitted_at', 'verified_at', 'verified_by', 'expires_at', 'created_at', 'updated_at'] as const;
const pub = (r: Row) => Object.fromEntries(PUBLIC_TXN.map((k) => [k, iso(r[k])]));

const merchantName = z.string().trim().min(2).max(50);
const upiIdField = z.string().trim().regex(UPI_ID, 'UPI ID looks like name@bank');
// merchantName + upiId here set the DEFAULT UPI ID (kept for the first version of the screen); more IDs: /upi/accounts
const settingsBody = z.object({
  merchantName: merchantName.optional(),
  upiId: upiIdField.optional(),
  businessName: z.string().trim().min(2).max(100),
  instructions: z.string().trim().max(500).nullable().optional(),
  linkDays: z.number().int().min(1).max(90).default(7),
  isActive: z.boolean().default(true)
}).strict().refine((b) => !b.merchantName === !b.upiId, 'Give both the UPI ID and the name, or neither');
const accountBody = z.object({ label: z.string().trim().min(1).max(40).optional(), merchantName, upiId: upiIdField, isDefault: z.boolean().optional() }).strict();
const accountPatch = z.object({ label: z.string().trim().min(1).max(40).optional(), merchantName: merchantName.optional(), upiId: upiIdField.optional() }).strict();
const accountOut = (a: Row) => ({ id: a.id, label: a.label, merchantName: a.merchant_name, upiId: a.upi_id, isDefault: !!a.is_default });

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

  /**
   * The workspace's active UPI IDs, default first. A store from before several IDs existed has its one ID in the settings:
   * it becomes the first (default) entry the first time the list is read.
   */
  const accountsOf = async (rec: Records): Promise<Row[]> => {
    let list = await rec.find('upi_accounts', { is_active: true }, { orderBy: [['created_at', 'asc'], ['id', 'asc']] });
    if (!list.length) {
      const s = await settingsOf(rec);
      if (s?.upi_id) {
        await rec.lock('upi-accounts');
        list = await rec.find('upi_accounts', { is_active: true }, { orderBy: [['created_at', 'asc'], ['id', 'asc']] });
        if (!list.length) {
          const t = now();
          const row = { id: uuidv7(), label: 'Main', merchant_name: s.merchant_name as string, upi_id: s.upi_id as string, is_default: true, is_active: true, created_at: t, updated_at: t };
          await rec.insert('upi_accounts', row);
          list = [row];
        }
      }
    }
    return [...list.filter((a) => a.is_default), ...list.filter((a) => !a.is_default)];
  };
  /** Exactly one default among the active IDs; the settings row mirrors it (older readers use it). */
  const settleDefault = async (rec: Records, preferId?: string) => {
    const list = await rec.find('upi_accounts', { is_active: true }, { orderBy: [['created_at', 'asc'], ['id', 'asc']] });
    const def = list.find((a) => a.id === preferId) ?? list.find((a) => a.is_default) ?? list[0];
    for (const a of list) if (!!a.is_default !== (a.id === def?.id)) await rec.update('upi_accounts', { id: a.id as string }, { is_default: a.id === def?.id, updated_at: now() });
    if (def && await settingsOf(rec)) await rec.update('merchant_settings', { id: SETTINGS_ID }, { merchant_name: def.merchant_name as string, upi_id: def.upi_id as string, updated_at: now() });
    return def;
  };
  /** The settings row must exist before an ID is added (business name, link validity). */
  const ensureSettings = async (rec: Records, tenantId: string, a: { merchant_name: string; upi_id: string }) => {
    if (await settingsOf(rec)) return;
    const t = now();
    await rec.insert('merchant_settings', { id: SETTINGS_ID, tenant_id: tenantId, merchant_name: a.merchant_name, upi_id: a.upi_id, business_name: a.merchant_name,
      qr_code_path: null, instructions: null, link_days: 7, is_active: true, created_at: t, updated_at: t });
  };
  /** Where a request's money goes: its own copy (made when it was created), or for older requests the settings' ID. */
  const payeeOf = (s: Row | null | undefined, t: Row) => ({ upi_id: (t.payee_upi_id ?? s?.upi_id) as string, merchant_name: (t.payee_name ?? s?.merchant_name) as string });

  /** A UTR is used once per workspace (a request already submitted or paid with it): asked under the UTR's lock. */
  const utrTaken = async (rec: Records, utr: string, exceptId: string) =>
    (await rec.find('transactions', { upi_txn_id: utr, status: { in: ['utr_submitted', 'paid'] } })).some((x) => x.id !== exceptId);

  /** The person may see this customer's money (salespeople: only their customers, as everywhere). */
  const visible = async (ctx: TenantContext, customerId: string) => {
    if (seesUser(ctx, null)) return true;   // N1b: they see every customer
    const c = await core.customers.get(ctx.tenantId, customerId).catch(() => null);
    return !!c && seesUser(ctx, c.assigned_user_id);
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
    const uri = upiUri(payeeOf(s, t), t as { amount: string; reference: string; invoice_no: string });
    return { url: link.url, upiUri: uri, qrSvg: qrSvg(uri) };
  };
  const messageFor = (s: Row, t: Row, customerName: string, url: string) =>
    `Hello ${customerName},\nYour payment of ₹${t.amount} is pending.\nInvoice: ${t.invoice_no}\nPlease complete your payment here:\n${url}\nThank you,\n${payeeOf(s, t).merchant_name}`;

  /** Makes (or reuses) the UPI request for an invoice: the same open request again for the same amount and UPI ID. */
  const issue = async (ctx: TenantContext, b: { invoiceId: string; amount?: number; accountId?: string }) => {
      const tid = ctx.tenantId;
      const inv = await d.invoice(tid, b.invoiceId);
      if (!inv || !(await visible(ctx, inv.customerId))) throw new HttpError(404, 'not_found', 'Invoice not found');
      if (inv.status !== 'issued' && inv.status !== 'partially_paid') throw new HttpError(409, 'invoice_not_payable', `Invoice ${inv.invoiceNo} is ${inv.status}`);
      if (inv.currency !== 'INR') throw new HttpError(422, 'currency_not_supported', 'UPI takes payments in rupees only.');
      const due = parseScaled(inv.due, 2);
      const amount = b.amount === undefined ? due : parseScaled(b.amount.toFixed(2), 2);
      if (amount > due) throw new HttpError(400, 'bad_request', 'Amount is more than the invoice balance');
      if (amount < 100n) throw new HttpError(400, 'bad_request', 'The smallest UPI request is ₹1.00');
      const cust = await core.customers.get(tid, inv.customerId);
      const store = await stores.forTenant(tid);
      const t0 = now();
      const { s, t, created, accounts } = await store.records(async ({ rec }) => {
        const s = await settingsOf(rec);
        const accounts = await accountsOf(rec);
        if (!s || !s.is_active || !accounts.length) throw new HttpError(422, 'upi_not_configured', 'Add your UPI ID first: Online payments → UPI settings.');
        // the UPI ID asked for, else the default
        const acc = b.accountId ? accounts.find((a) => a.id === b.accountId) : accounts[0];
        if (!acc) throw new HttpError(404, 'not_found', 'UPI ID not found');
        await rec.lock(`upi-inv:${inv.invoiceId}`);
        // the same open request again (same amount, same UPI ID): reuse it; another amount or UPI ID replaces the waiting one
        const open = await rec.find('transactions', { invoice_id: inv.invoiceId, status: 'pending' });
        for (const o of open) {
          const cur = await fresh(rec, o);
          if (cur.status !== 'pending') continue;
          const sameId = (cur.upi_account_id ?? accounts[0]!.id) === acc.id;
          if (sameId && parseScaled(String(cur.amount), 2) === amount) return { s, t: cur, created: false, accounts };
          await rec.update('transactions', { id: cur.id as string }, { status: 'expired', updated_at: t0 });
          await log(rec, { id: cur.id as string, status: 'pending' }, 'replaced', 'expired', ctx.userId ?? 'system', sameId ? 'a new request with another amount was made' : `a new request to ${acc.upi_id} was made`);
        }
        let reference = newReference();
        while (await rec.count('transactions', { reference })) reference = newReference();
        const row = { id: uuidv7(), tenant_id: tid, invoice_id: inv.invoiceId, invoice_no: inv.invoiceNo, customer_id: inv.customerId, customer_name: cust.business_name,
          reference, amount: formatScaled(amount, 2), currency: 'INR', method: 'upi_direct', upi_txn_id: null, status: 'pending', payment_id: null,
          initiated_at: t0, utr_submitted_at: null, verified_at: null, verified_by: null, expires_at: new Date(t0.getTime() + (s.link_days as number) * 86_400_000),
          upi_account_id: acc.id as string, payee_upi_id: acc.upi_id as string, payee_name: acc.merchant_name as string,
          created_by: ctx.userId ?? null, created_at: t0, updated_at: t0 };
        await rec.insert('transactions', row);
        await log(rec, { id: row.id, status: null }, 'created', 'pending', ctx.userId ?? 'system', `₹${row.amount} for ${inv.invoiceNo} to ${acc.upi_id}`);
        return { s, t: row as Row, created: true, accounts };
      });
      return { s, t, created, accounts, cust, inv };
  };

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
      const payee = payeeOf(s, t);
      const uri = s && payable ? upiUri(payee, t as { amount: string; reference: string; invoice_no: string }) : null;
      return {
        businessName: (s?.business_name as string) ?? null, merchantName: payee.merchant_name ?? null,
        upiId: payable ? payee.upi_id : null, instructions: (s?.instructions as string | null) ?? null,
        invoiceNo: t.invoice_no, amount: t.amount, currency: t.currency, reference: t.reference,
        customerName: t.customer_name, customerMobile: maskMobile(cust?.whatsapp_number), status: s?.is_active ? t.status : 'unavailable',
        expiresAt: iso(t.expires_at), upiUri: uri, qrSvg: uri ? qrSvg(uri) : null
      };
    },
    /**
     * A UTR the customer wrote in the WhatsApp chat (the WhatsApp app asks; the customer is the one the chat belongs to).
     * Goes to their one open request, or the one of the invoice they named; with several open requests and no invoice
     * named, the bot asks which. Like the payment page: the merchant still checks and approves.
     */
    chat_utr: async (req: FastifyRequest) => {
      if (req.ctx.caller === 'user') throw new HttpError(403, 'forbidden', 'Only the WhatsApp app asks for this.');
      const b = z.object({ customerId: uuid, utr: z.string().trim(), invoiceNo: z.string().trim().max(40).optional() }).strict().parse(req.body);
      if (!UTR.test(b.utr)) throw new HttpError(400, 'bad_utr', 'The UPI transaction ID (UTR) has 12 digits.');
      const store = await stores.forTenant(req.ctx.tenantId);
      const open = await store.records(async ({ rec }) => {
        const rows = await rec.find('transactions', { customer_id: b.customerId, status: { in: ['pending', 'rejected', 'utr_submitted', 'paid'] } }, { orderBy: [['created_at', 'desc']], limit: 50 });
        return Promise.all(rows.map((r) => fresh(rec, r)));
      });
      if (open.some((r) => r.upi_txn_id === b.utr && r.status === 'paid')) return { status: 'already_paid' };
      const candidates = open.filter((r) => (r.status === 'pending' || r.status === 'rejected') && (!b.invoiceNo || r.invoice_no === b.invoiceNo));
      if (!candidates.length) return { status: 'no_request' };
      const invoices = [...new Set(candidates.map((r) => r.invoice_no as string))];
      if (invoices.length > 1) return { status: 'choose_invoice', open: invoices.slice(0, 5) };
      const t = candidates[0]!;   // the newest open request of that invoice
      const r = await ops.submit_utr({ ...req, body: { transactionId: t.id, utr: b.utr }, ctx: { ...req.ctx, caller: 'core' } } as unknown as FastifyRequest);
      return { status: (r as { status: string }).status, invoiceNo: t.invoice_no, amount: t.amount };
    },
    /**
     * The payment page of an invoice for a WhatsApp template (the WhatsApp app asks, for a person who may record payments):
     * makes or reuses the UPI request for the amount due. `sample` gives only an example address (for Meta's template review).
     */
    pay_link: async (req: FastifyRequest) => {
      if (req.ctx.caller === 'user') throw new HttpError(403, 'forbidden', 'Only the WhatsApp app asks for this.');
      const b = z.union([z.object({ invoiceId: uuid }).strict(), z.object({ sample: z.literal(true) }).strict()]).parse(req.body);
      if ('sample' in b) return { url: (await core.payLinks.sign(req.ctx.tenantId, uuidv7())).url, sample: true };
      // the WhatsApp app already checked the person (payment.record + may see this customer); app calls carry no permissions
      const { s, t } = await issue({ ...req.ctx, perms: ['*'] }, b);
      const share = await shareable(req.ctx.tenantId, s, t);
      return { url: share.url, amount: t.amount, invoiceNo: t.invoice_no, reference: t.reference };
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
      const { s, accounts } = await (await req.store()).records(async ({ rec }) => ({ s: await settingsOf(rec), accounts: await accountsOf(rec) }));
      return s ? { merchantName: s.merchant_name, upiId: s.upi_id, businessName: s.business_name, instructions: s.instructions ?? null, linkDays: s.link_days, isActive: s.is_active,
        updatedAt: iso(s.updated_at), accounts: accounts.map(accountOut) } : null;
    });
    app.put('/upi/settings', async (req) => {
      requirePerm(req.ctx, 'settings.manage');
      const b = settingsBody.parse(req.body);
      const t = now();
      await (await req.store()).records(async ({ rec }) => {
        const cur = await rec.get('merchant_settings', SETTINGS_ID, { forUpdate: true });
        if (!cur && !b.upiId) throw new HttpError(400, 'bad_request', 'Add a UPI ID first.');
        const biz = { business_name: b.businessName, instructions: b.instructions ?? null, link_days: b.linkDays, is_active: b.isActive, updated_at: t };
        if (cur) await rec.update('merchant_settings', { id: SETTINGS_ID }, biz);
        else await rec.insert('merchant_settings', { id: SETTINGS_ID, tenant_id: req.ctx.tenantId, merchant_name: b.merchantName!, upi_id: b.upiId!.toLowerCase(), qr_code_path: null, created_at: t, ...biz });
        if (b.upiId && b.merchantName) {
          // the default UPI ID (first screen version): change it in place, or create it
          const def = (await accountsOf(rec))[0];
          if (def) await rec.update('upi_accounts', { id: def.id as string }, { merchant_name: b.merchantName, upi_id: b.upiId.toLowerCase(), updated_at: t });
          else await rec.insert('upi_accounts', { id: uuidv7(), label: 'Main', merchant_name: b.merchantName, upi_id: b.upiId.toLowerCase(), is_default: true, is_active: true, created_at: t, updated_at: t });
          await settleDefault(rec);
        }
      });
      return { ok: true };
    });

    // ---------------------------------------------------------------- several UPI IDs
    app.get('/upi/accounts', async (req) => {
      requirePerm(req.ctx, 'payment.read');
      return { data: (await (await req.store()).records(({ rec }) => accountsOf(rec))).map(accountOut) };
    });
    app.post('/upi/accounts', async (req, reply) => {
      requirePerm(req.ctx, 'settings.manage');
      const b = accountBody.parse(req.body);
      const upi = b.upiId.toLowerCase();
      const row = await (await req.store()).records(async ({ rec }) => {
        await rec.lock('upi-accounts');
        const list = await accountsOf(rec);
        if (list.length >= MAX_UPI_ACCOUNTS) throw new HttpError(409, 'too_many_upi_ids', `At most ${MAX_UPI_ACCOUNTS} UPI IDs.`);
        if (list.some((a) => a.upi_id === upi)) throw new HttpError(409, 'upi_id_exists', 'This UPI ID is already added.');
        const t = now();
        const r = { id: uuidv7(), label: b.label ?? `UPI ${list.length + 1}`, merchant_name: b.merchantName, upi_id: upi, is_default: !list.length, is_active: true, created_at: t, updated_at: t };
        await ensureSettings(rec, req.ctx.tenantId, r);
        await rec.insert('upi_accounts', r);
        await settleDefault(rec, b.isDefault || !list.length ? r.id : undefined);
        return (await rec.get('upi_accounts', r.id))!;
      });
      return reply.code(201).send(accountOut(row));
    });
    const accountFor = async (rec: Records, id: string) => {
      const a = await rec.get('upi_accounts', id, { forUpdate: true });
      if (!a || !a.is_active) throw new HttpError(404, 'not_found', 'UPI ID not found');
      return a;
    };
    app.put('/upi/accounts/:id', async (req) => {
      requirePerm(req.ctx, 'settings.manage');
      const { id } = z.object({ id: uuid }).parse(req.params);
      const b = accountPatch.parse(req.body);
      return accountOut(await (await req.store()).records(async ({ rec }) => {
        await rec.lock('upi-accounts');
        await accountFor(rec, id);
        if (b.upiId && (await accountsOf(rec)).some((a) => a.id !== id && a.upi_id === b.upiId!.toLowerCase())) throw new HttpError(409, 'upi_id_exists', 'This UPI ID is already added.');
        // requests already sent keep their own copy of the old UPI ID: they are not changed
        await rec.update('upi_accounts', { id }, { ...(b.label ? { label: b.label } : {}), ...(b.merchantName ? { merchant_name: b.merchantName } : {}), ...(b.upiId ? { upi_id: b.upiId.toLowerCase() } : {}), updated_at: now() });
        await settleDefault(rec);
        return (await rec.get('upi_accounts', id))!;
      }));
    });
    app.post('/upi/accounts/:id/default', async (req) => {
      requirePerm(req.ctx, 'settings.manage');
      const { id } = z.object({ id: uuid }).parse(req.params);
      return accountOut(await (await req.store()).records(async ({ rec }) => {
        await rec.lock('upi-accounts');
        await accountFor(rec, id);
        await settleDefault(rec, id);
        return (await rec.get('upi_accounts', id))!;
      }));
    });
    app.delete('/upi/accounts/:id', async (req, reply) => {
      requirePerm(req.ctx, 'settings.manage');
      const { id } = z.object({ id: uuid }).parse(req.params);
      await (await req.store()).records(async ({ rec }) => {
        await rec.lock('upi-accounts');
        await accountFor(rec, id);
        if ((await accountsOf(rec)).length <= 1) throw new HttpError(409, 'last_upi_id', 'This is your only UPI ID. Add another one first, or turn UPI payments off.');
        // kept (inactive): requests made with it still show where they were paid
        await rec.update('upi_accounts', { id }, { is_active: false, is_default: false, updated_at: now() });
        await settleDefault(rec);
      });
      return reply.code(204).send();
    });

    // a payment request for one invoice: amount = what is still due, or less if the merchant allows a part payment
    app.post('/upi/generate', async (req, reply) => {
      requirePerm(req.ctx, 'payment.record');
      const b = z.object({ invoiceId: uuid, amount: z.coerce.number().positive().max(999_999_999).optional(), accountId: uuid.optional() }).strict().parse(req.body);
      const { s, t, created, accounts, cust } = await issue(req.ctx, b);
      const share = await shareable(req.ctx.tenantId, s, t);
      return reply.code(created ? 201 : 200).send({ transaction: pub(t), ...share, accounts: accounts.map(accountOut),
        whatsapp: { text: messageFor(s, t, cust.business_name, share.url), customerNumber: cust.whatsapp_number ?? null } });
    });

    app.get('/upi/transactions', async (req) => {
      requirePerm(req.ctx, 'payment.read');
      const q = z.object({ status: z.string().max(20).optional(), customerId: uuid.optional(), invoiceNo: z.string().trim().max(40).optional(), method: z.string().max(30).optional(), accountId: uuid.optional(),
        from: z.string().date().optional(), to: z.string().date().optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }).parse(req.query);
      const where: Record<string, unknown> = {};
      if (q.status) where.status = q.status;
      if (q.customerId) where.customer_id = q.customerId;
      if (q.invoiceNo) where.invoice_no = q.invoiceNo;
      if (q.method) where.method = q.method;
      if (q.accountId) where.upi_account_id = q.accountId;
      if (q.from || q.to) where.created_at = { ...(q.from ? { gte: new Date(`${q.from}T00:00:00+05:30`) } : {}), ...(q.to ? { lt: new Date(new Date(`${q.to}T00:00:00+05:30`).getTime() + 86_400_000) } : {}) };
      const rows = await (await req.store()).records(async ({ rec }) => {
        const found = await rec.find('transactions', where as never, { orderBy: [['created_at', 'desc']], limit: q.limit });
        return Promise.all(found.map((r) => fresh(rec, r)));
      });
      let out = rows;
      if (!seesUser(req.ctx, null)) {
        const mine = new Set((await core.customers.list(req.ctx.tenantId, { limit: 100 }, { asUser: req.ctx.userId })).filter((c) => seesUser(req.ctx, c.assigned_user_id)).map((c) => c.id));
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
      const q = z.object({ from: z.string().date().optional(), to: z.string().date().optional(), accountId: uuid.optional() }).parse(req.query);
      const day0 = (v: Date) => { const t = new Date(v.getTime() + 330 * 60_000); return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()) - 330 * 60_000); };
      const today = day0(now());
      const month = (() => { const t = new Date(now().getTime() + 330 * 60_000); return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1) - 330 * 60_000); })();
      const range: Record<string, unknown> = { ...(q.accountId ? { upi_account_id: q.accountId } : {}), ...(q.from || q.to ? { created_at: { ...(q.from ? { gte: new Date(`${q.from}T00:00:00+05:30`) } : {}), ...(q.to ? { lt: new Date(new Date(`${q.to}T00:00:00+05:30`).getTime() + 86_400_000) } : {}) } } : {}) };
      const mine = !seesUser(req.ctx, null)
        ? new Set((await core.customers.list(req.ctx.tenantId, { limit: 100 }, { asUser: req.ctx.userId })).filter((c) => seesUser(req.ctx, c.assigned_user_id)).map((c) => c.id)) : null;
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

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, requirePerm, seesUser, uuidv7, type CoreClient, type Records, type Row, type StoreManager, type TenantContext } from '@crm/app-sdk';
import { catalogPrice } from './catalog.js';
import {
  FIELDS, LANGUAGES, REJECTION, STARTERS, STATUS_TEXT, TemplateApiError, checkTemplate, fromComponents, render, sendComponents, slots, starterDraft, toComponents,
  type Category, type Draft, type MetaTemplate, type TemplateApi
} from './templates.js';

/**
 * Templates in the WhatsApp app (P40). Everything runs on the subscriber's own WhatsApp Business Account with the token
 * saved when they connected their number (core's vault): no shared account, nothing for the platform owner to do per
 * subscriber. One keeps a copy of the templates as Meta last reported them (refreshed on open, by "Refresh" and by Meta's
 * webhook) and what it fills in for each variable. Sending puts a `template` message in the chat; the app's sender sends it
 * (allowed outside the 24-hour window; never to a customer who wrote STOP; MARKETING only to customers who opted in).
 */
export interface TemplateEvent {
  wabaId: string; field: 'status' | 'quality' | 'category'; templateId: string; name?: string; language?: string;
  event?: string; reason?: string | null; detail?: string | null; quality?: string; category?: string;
}
export interface TemplateDeps {
  core: CoreClient; stores: StoreManager; api: TemplateApi;
  /** may this person see this customer (record-level access) */
  canSee: (ctx: TenantContext, customerId: string) => Promise<boolean>;
  /** send what is queued now (the app's flush) */
  sendNow: (tenantId: string) => Promise<unknown>;
  tick: () => Date;
}

const uuid = z.string().uuid();
const button = z.discriminatedUnion('type', [
  z.object({ type: z.literal('QUICK_REPLY'), text: z.string().max(100) }),
  z.object({ type: z.literal('URL'), text: z.string().max(100), url: z.string().max(2100), example: z.string().max(500).optional() }),
  z.object({ type: z.literal('PHONE_NUMBER'), text: z.string().max(100), phone: z.string().max(30) })
]);
const draftBody = z.object({
  name: z.string().trim().max(512), language: z.string().max(10), category: z.enum(['UTILITY', 'MARKETING', 'AUTHENTICATION']),
  header: z.object({ text: z.string().max(200), example: z.string().max(200).optional() }).nullable().optional(),
  body: z.object({ text: z.string().max(2000).default(''), examples: z.array(z.string().max(500)).max(50).default([]) }).default({ text: '', examples: [] }),
  footer: z.string().max(200).nullable().optional(),
  buttons: z.array(button).max(12).default([]),
  auth: z.object({ securityNote: z.boolean(), expiryMinutes: z.number().int().nullable().optional() }).nullable().optional()
});
const fieldsBody = z.record(z.string().regex(/^(header\.1|body\.\d{1,2}|button\.\d)$/), z.enum(FIELDS.map(([k]) => k) as [string, ...string[]])).default({});
const contextBody = z.object({ customerId: uuid, orderId: uuid.optional(), invoiceId: uuid.optional(), productId: uuid.optional(), values: z.record(z.string(), z.string().max(1000)).default({}) }).strict();

const EDITABLE = ['APPROVED', 'REJECTED', 'PAUSED'];
const fieldKey = (waba: string, name: string, language: string) => `${waba}:${name}:${language}`;
const money = (v: unknown) => (v == null || v === '' ? '' : Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const dateText = (v: unknown) => (v ? new Date(String(v)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ?? null);
const can = (ctx: TenantContext, perm: string) => ctx.perms.includes('*') || ctx.perms.includes(perm);
const asApiError = (e: unknown) => (e instanceof TemplateApiError ? new HttpError(e.status, e.code, e.message) : e);

export function templatesModule(d: TemplateDeps) {
  const { core, stores, api } = d;

  /** The workspace's WhatsApp Business Accounts (one per connected number; usually one). */
  const accounts = async (tenantId: string) => {
    const seen = new Set<string>();
    return (await core.connections.list(tenantId, 'whatsapp')).flatMap((c) => {
      const wabaId = String(c.config.wabaId ?? ''); if (!/^\d{5,25}$/.test(wabaId) || !c.secrets.accessToken || seen.has(wabaId)) return [];
      seen.add(wabaId);
      return [{ wabaId, waAccountId: String(c.config.waAccountId), token: c.secrets.accessToken, displayPhone: (c.config.displayPhone as string | undefined) ?? null }];
    });
  };
  const accountFor = async (tenantId: string, wabaId?: string) => {
    const all = await accounts(tenantId);
    const a = wabaId ? all.find((x) => x.wabaId === wabaId) : all[0];
    if (!a) throw new HttpError(422, 'whatsapp_not_connected', 'Connect your WhatsApp number first (App Store → WhatsApp Business → setup → Connect with Facebook).');
    return a;
  };

  const rowFrom = (waba: string, t: MetaTemplate, at: Date) => ({
    waba_id: waba, name: t.name, language: t.language, category: t.category, status: t.status, quality: t.quality_score?.score ?? null,
    reason: t.status === 'REJECTED' ? (t.rejected_reason ?? 'NONE') : null, detail: null, components: (t.components ?? []) as unknown as Record<string, unknown>, updated_at: t.last_updated_time ? new Date(t.last_updated_time) : at, synced_at: at
  });
  /** Meta's list -> our copy (templates gone at Meta are removed here too). */
  async function refresh(tenantId: string): Promise<number> {
    const store = await stores.forTenant(tenantId);
    let n = 0;
    for (const a of await accounts(tenantId)) {
      const list = await api.list({ accessToken: a.token, wabaId: a.wabaId });
      const at = new Date();
      await store.records(async ({ rec }) => {
        const ids = new Set(list.map((t) => String(t.id)));
        for (const old of await rec.find('templates', { waba_id: a.wabaId })) if (!ids.has(old.id as string)) await rec.delete('templates', { id: old.id as string });
        for (const t of list) {
          const prev = await rec.get('templates', String(t.id), { forUpdate: true });
          const row = rowFrom(a.wabaId, t, at);
          // keep what Meta's webhook told us (it carries the recommendation; the list does not)
          if (prev) await rec.update('templates', { id: String(t.id) }, { ...row, detail: prev.status === row.status ? (prev.detail as string | null) : null });
          else await rec.insert('templates', { id: String(t.id), ...row });
        }
      });
      n += list.length;
    }
    return n;
  }

  const fieldsOf = async (rec: Records, t: Row): Promise<Record<string, string>> => {
    const saved = await rec.get('template_fields', fieldKey(t.waba_id as string, t.name as string, t.language as string));
    if (saved) return (typeof saved.fields === 'string' ? JSON.parse(saved.fields) : saved.fields) as Record<string, string>;
    // a starter made earlier (or in another way under the same name): One knows its variables
    const dr = STARTERS.find((s) => s.key === t.name)?.drafts.find((x) => x.language === t.language);
    return dr ? Object.fromEntries(dr.fields.map((f, i) => [`body.${i + 1}`, f])) : {};
  };
  const saveFields = async (rec: Records, waba: string, name: string, language: string, fields: Record<string, string>): Promise<void> => {
    const id = fieldKey(waba, name, language);
    if (await rec.get('template_fields', id, { forUpdate: true })) await rec.update('template_fields', { id }, { fields, updated_at: new Date() });
    else await rec.insert('template_fields', { id, fields, updated_at: new Date() });
  };

  const out = (t: Row, fields: Record<string, string>) => {
    const draft = fromComponents({ name: t.name as string, language: t.language as string, category: t.category as string, components: typeof t.components === 'string' ? JSON.parse(t.components) : t.components });
    const status = t.status as string;
    return { id: t.id, wabaId: t.waba_id, name: t.name, language: t.language, category: t.category, status, statusText: STATUS_TEXT[status] ?? status,
      quality: t.quality ?? null, reason: t.reason ?? null, reasonText: t.reason ? (REJECTION[t.reason as string] ?? null) : null, detail: t.detail ?? null,
      updatedAt: iso(t.updated_at), editable: EDITABLE.includes(status), draft, slots: slots(draft), fields };
  };
  const templateById = async (tenantId: string, id: string) => {
    const store = await stores.forTenant(tenantId);
    const t = await store.records(({ rec }) => rec.get('templates', id));
    if (!t || !(await accounts(tenantId)).some((a) => a.wabaId === t.waba_id)) throw new HttpError(404, 'not_found', 'Template not found');
    return { store, t };
  };
  const templateFor = async (req: FastifyRequest) => templateById(req.ctx.tenantId, z.object({ id: z.string().regex(/^\d{1,30}$/) }).parse(req.params).id);

  /** An example address for templates with a payment link: the subscriber's real payment page address (the Online payments app gives it). */
  const samplePayLink = async (tenantId: string) => {
    try { return (await core.call<{ url: string }>('payments', '/pay_link', { tenantId, method: 'POST', body: { sample: true } })).url; }
    catch { return 'https://one.thecolloidal.com/pay/AbCdEf123456'; }   // Online payments app not added: any realistic example will do
  };
  const businessName = async (tenantId: string) => { const ws = await core.workspace.get(tenantId); return ws.displayName || ws.legalName || 'Our shop'; };

  /** One fills in each variable from the CRM (customer, order, invoice, payment link, product); a person can change any. */
  async function resolve(ctx: TenantContext, t: Row, fields: Record<string, string>, b: z.infer<typeof contextBody>) {
    const tid = ctx.tenantId;
    const draft = fromComponents({ name: t.name as string, language: t.language as string, category: t.category as string, components: typeof t.components === 'string' ? JSON.parse(t.components) : t.components });
    const need = new Set(Object.values(fields));
    const customer = await core.customers.get(tid, b.customerId).catch(() => null);
    if (!customer || !(await d.canSee(ctx, b.customerId))) throw new HttpError(404, 'not_found', 'Customer not found');
    const v: Record<string, string> = { 'customer.name': customer.business_name };
    if (need.has('business.name')) v['business.name'] = await businessName(tid);
    if ([...need].some((f) => f.startsWith('order.'))) {
      const rows = await core.call<{ data: { id: string; order_no: string; status: string; total: string }[] }>('inventory', '/recent_orders', { tenantId: tid, method: 'POST', body: { customerId: b.customerId, limit: 50 } }).then((r) => r.data, () => []);
      const o = b.orderId ? rows.find((x) => x.id === b.orderId) : rows[0];
      if (o) Object.assign(v, { 'order.no': o.order_no, 'order.total': money(o.total), 'order.status': o.status.replace(/_/g, ' ') });
    }
    let invoiceId: string | undefined = b.invoiceId;
    if ([...need].some((f) => f.startsWith('invoice.') || f === 'pay.link')) {
      const rows = await core.call<{ data: { id: string; invoice_no: string; status: string; total: string; amount_paid: string; due: string; due_date: string | null }[] }>('inventory', '/list_invoices', { tenantId: tid, method: 'POST', body: { customerId: b.customerId, limit: 100 } }).then((r) => r.data, () => []);
      const inv = b.invoiceId ? rows.find((x) => x.id === b.invoiceId) : (rows.find((x) => ['issued', 'partially_paid'].includes(x.status)) ?? rows[0]);
      if (inv) { invoiceId = inv.id; Object.assign(v, { 'invoice.no': inv.invoice_no, 'invoice.total': money(inv.total), 'invoice.due': money(inv.due), 'invoice.paid': money(inv.amount_paid), 'invoice.due_date': dateText(inv.due_date) }); }
    }
    if (need.has('pay.link') && invoiceId && can(ctx, 'payment.record')) {
      // the Online payments app makes (or reuses) the UPI request for this invoice and gives its payment page
      const r = await core.call<{ url: string }>('payments', '/pay_link', { tenantId: tid, method: 'POST', userId: ctx.userId, body: { invoiceId } }).catch(() => null);
      if (r?.url) v['pay.link'] = r.url;
    }
    if ([...need].some((f) => f.startsWith('product.')) && b.productId) {
      const p = await core.products.get(tid, b.productId).catch(() => null);
      if (p) Object.assign(v, { 'product.name': p.name, 'product.price': money(catalogPrice(p)) });
    }
    const values: Record<string, string> = {};
    const list = slots(draft).map((s) => {
      const field = fields[s.key] ?? null;
      const value = b.values[s.key] ?? (field ? v[field] ?? '' : '');
      values[s.key] = value;
      return { ...s, field, value };
    });
    return { draft, customer, values, slots: list, preview: render(draft, values), missing: list.filter((s) => !s.value.trim()).map((s) => s.label) };
  }
  const latestConsent = async (rec: Records, customerId: string) =>
    (await rec.find('consents', { customer_id: customerId }, { orderBy: [['recorded_at', 'desc'], ['id', 'desc']], limit: 1 }))[0]?.status as string | undefined;

  /** Meta's webhook (through core): status, quality and category changes. Unknown templates trigger a refresh. */
  async function applyEvents(tenantId: string, events: TemplateEvent[]): Promise<void> {
    if (!events.length) return;
    const store = await stores.forTenant(tenantId);
    let unknown = false;
    const tell: { title: string; body: string }[] = [];
    await store.records(async ({ rec }) => {
      for (const e of events) {
        const t = await rec.get('templates', e.templateId, { forUpdate: true });
        if (!t) { unknown = true; continue; }
        if (t.waba_id !== e.wabaId) continue;   // only the account the template belongs to may change it
        if (e.field === 'status' && e.event) {
          const status = e.event === 'REINSTATED' || e.event === 'UNARCHIVED' ? 'APPROVED' : e.event;
          await rec.update('templates', { id: e.templateId }, { status, reason: status === 'REJECTED' ? (e.reason || 'NONE') : ['PAUSED', 'DISABLED', 'FLAGGED', 'LOCKED'].includes(status) ? (e.reason ?? null) : null,
            detail: e.detail ?? null, updated_at: new Date() });
          if (['APPROVED', 'REJECTED', 'PAUSED', 'DISABLED'].includes(status)) tell.push({ title: `WhatsApp template ${t.name} (${t.language}): ${STATUS_TEXT[status] ?? status}`,
            body: status === 'REJECTED' ? (REJECTION[e.reason || 'NONE'] ?? REJECTION.NONE!) : status === 'APPROVED' ? 'You can send it to customers now.' : 'Messages with it will not be delivered until Meta allows it again.' });
        } else if (e.field === 'quality' && e.quality) await rec.update('templates', { id: e.templateId }, { quality: e.quality, updated_at: new Date() });
        else if (e.field === 'category' && e.category) await rec.update('templates', { id: e.templateId }, { category: e.category, updated_at: new Date() });
      }
    });
    for (const n of tell) {
      try { await core.notifications.notify(tenantId, { kind: 'whatsapp.template', groupKey: `tpl:${n.title}`, link: '/app/x/whatsapp/templates', title: n.title, body: n.body, perm: 'integration.manage' }); }
      catch { /* the bell is a convenience */ }
    }
    if (unknown) setImmediate(() => { void refresh(tenantId).catch(() => { /* next open refreshes */ }); });
  }

  /** A new template, sent to Meta for review (the person's form, or the Marketing app's AI draft, N5). */
  async function createTemplate(tenantId: string, raw: unknown) {
    const b = z.object({ draft: draftBody, wabaId: z.string().regex(/^\d{5,25}$/).optional(), fields: fieldsBody }).strict().parse(raw);
    const draft = b.draft as Draft;
      const problems = checkTemplate(draft);
      if (problems.length) throw new HttpError(422, 'template_invalid', problems[0]!.message, { problems });
      const a = await accountFor(tenantId, b.wabaId);
      const r = await api.create({ accessToken: a.token, wabaId: a.wabaId, name: draft.name, language: draft.language, category: draft.category, components: toComponents(draft) }).catch((e) => { throw asApiError(e); });
      const at = new Date();
      const store = await stores.forTenant(tenantId);
      const row = await store.records(async ({ rec }) => {
        const row = { id: r.id, waba_id: a.wabaId, name: draft.name, language: draft.language, category: r.category, status: r.status, quality: null, reason: null, detail: null,
          components: toComponents(draft) as unknown as Record<string, unknown>, updated_at: at, synced_at: at };
        if (await rec.get('templates', r.id, { forUpdate: true })) await rec.update('templates', { id: r.id }, row); else await rec.insert('templates', row);
        await saveFields(rec, a.wabaId, draft.name, draft.language, b.fields);
        return row;
      });
    return out(row as unknown as Row, b.fields);
  }

  /** One approved template to one customer (a person in a chat, or a Marketing campaign through core, N5). */
  async function sendTemplate(ctx: TenantContext, templateId: string, raw: unknown, onSendError: (e: unknown) => void = () => {}) {
    const { store, t } = await templateById(ctx.tenantId, templateId);
    const b = contextBody.parse(raw);
      if (t.status !== 'APPROVED') throw new HttpError(409, 'template_not_approved', `This template is not approved by Meta yet (${STATUS_TEXT[t.status as string] ?? t.status}).`);
      const fields = await store.records(({ rec }) => fieldsOf(rec, t));
      const r = await resolve(ctx, t, fields, b);
      if (r.missing.length) throw new HttpError(422, 'template_values_missing', `Fill in: ${r.missing.join(', ')}.`);
      const digits = String(r.customer.whatsapp_number ?? '').replace(/\D/g, '');
      if (digits.length < 8) throw new HttpError(422, 'no_whatsapp_number', 'Save this customer\'s WhatsApp number first (Customers).');
      const a = await accountFor(ctx.tenantId, t.waba_id as string);
      const phone = `+${digits}`;
      const id = uuidv7();
      await store.records(async ({ rec }) => {
        const consent = await latestConsent(rec, b.customerId);
        if (consent === 'opted_out') throw new HttpError(422, 'customer_opted_out', 'This customer asked for no messages (STOP).');
        if (t.category === 'MARKETING' && consent !== 'opted_in') throw new HttpError(422, 'no_marketing_consent', 'Offers (MARKETING templates) go only to customers who have written to you on WhatsApp, as WhatsApp\'s rules ask. Use a UTILITY template, or wait until the customer writes.');
        await rec.lock(`wa-conv:${a.waAccountId}:${phone}`);
        let conv = (await rec.find('conversations', { wa_account_id: a.waAccountId, contact_address: phone }, { limit: 1, forUpdate: true }))[0];
        const now = d.tick();
        if (!conv) {
          // the first message to this customer: a chat is opened (the 24-hour window opens only when they reply)
          conv = { id: uuidv7(), wa_account_id: a.waAccountId, contact_address: phone, customer_id: b.customerId, customer_name: r.customer.business_name, state: {}, window_expires_at: null, last_message_at: now, created_at: now };
          await rec.insert('conversations', conv);
        } else await rec.update('conversations', { id: conv.id as string }, { last_message_at: now, customer_id: b.customerId, customer_name: r.customer.business_name });
        await rec.insert('messages', { id, conversation_id: conv.id as string, direction: 'out', type: 'template', body: r.preview, status: 'queued', provider_message_id: null, error: null,
          attempts: 0, force_send: false, sent_by: ctx.userId ?? null, created_at: now,
          template: { name: t.name, language: t.language, category: t.category, components: sendComponents(r.draft, r.values) } as unknown as Record<string, unknown> });
      });
      await d.sendNow(ctx.tenantId).catch(onSendError);
      const row = (await store.records(({ rec }) => rec.get('messages', id)))!;
      const conversationId = row.conversation_id as string;
    return { id, conversationId, status: row.status, error: row.error ?? null, preview: r.preview };
  }

  const routes = (app: FastifyInstance) => {
    app.get('/templates', async (req) => {
      requirePerm(req.ctx, 'comms.read');
      const tid = req.ctx.tenantId;
      const accs = await accounts(tid);
      const store = await req.store();
      let refreshError: { code: string; message: string } | null = null;
      // first open (nothing copied yet), or asked: bring the list from Meta
      const q = z.object({ refresh: z.coerce.boolean().optional() }).parse(req.query);
      if (accs.length && (q.refresh || !(await store.records(({ rec }) => rec.count('templates', {}))))) {
        try { await refresh(tid); } catch (e) { const x = asApiError(e); if (x instanceof HttpError) refreshError = { code: x.code, message: x.message }; else throw e; }
      }
      const rows = await store.records(async ({ rec }) => {
        const all = (await rec.find('templates', {}, { orderBy: [['name', 'asc'], ['language', 'asc']] })).filter((t) => accs.some((a) => a.wabaId === t.waba_id));
        const res = [];
        for (const t of all) res.push(out(t, await fieldsOf(rec, t)));
        return res;
      });
      return { connected: accs.length > 0, accounts: accs.map((a) => ({ wabaId: a.wabaId, displayPhone: a.displayPhone })), canManage: can(req.ctx, 'integration.manage'), canSend: can(req.ctx, 'comms.send'),
        languages: LANGUAGES, fields: FIELDS, refreshError, data: rows };
    });
    app.post('/templates/refresh', async (req) => {
      requirePerm(req.ctx, 'comms.read');
      try { return { templates: await refresh(req.ctx.tenantId) }; } catch (e) { throw asApiError(e); }
    });
    // the form checks as the person types: Meta's rules in plain words, and the preview
    app.post('/templates/check', async (req) => {
      requirePerm(req.ctx, 'comms.read');
      const draft = draftBody.parse(req.body) as Draft;
      const values = Object.fromEntries(draft.body.examples.map((e, i) => [`body.${i + 1}`, e]));
      if (draft.header?.example) values['header.1'] = draft.header.example;
      (draft.buttons ?? []).forEach((b, i) => { if (b.type === 'URL' && b.example) values[`button.${i}`] = b.example; });
      return { problems: checkTemplate(draft), preview: render(draft, values), slots: slots(draft) };
    });
    app.post('/templates', async (req, reply) => {
      requirePerm(req.ctx, 'integration.manage');
      return reply.code(201).send(await createTemplate(req.ctx.tenantId, req.body));
    });
    app.put('/templates/:id', async (req) => {
      requirePerm(req.ctx, 'integration.manage');
      const { store, t } = await templateFor(req);
      const b = z.object({ draft: draftBody, fields: fieldsBody.optional() }).strict().parse(req.body);
      if (!EDITABLE.includes(t.status as string)) throw new HttpError(409, 'template_not_editable', 'Meta lets you change a template only when it is approved, rejected or paused. Wait for the review to finish.');
      const draft = { ...(b.draft as Draft), name: t.name as string, language: t.language as string };   // Meta does not allow a new name or language
      const problems = checkTemplate(draft);
      if (problems.length) throw new HttpError(422, 'template_invalid', problems[0]!.message, { problems });
      const a = await accountFor(req.ctx.tenantId, t.waba_id as string);
      await api.edit({ accessToken: a.token, templateId: t.id as string, components: toComponents(draft), ...(draft.category !== t.category ? { category: draft.category as Category } : {}) }).catch((e) => { throw asApiError(e); });
      const row = await store.records(async ({ rec }) => {
        await rec.update('templates', { id: t.id as string }, { components: toComponents(draft) as unknown as Record<string, unknown>, category: draft.category, status: 'PENDING', reason: null, detail: null, updated_at: new Date() });
        if (b.fields) await saveFields(rec, t.waba_id as string, t.name as string, t.language as string, b.fields);
        return { row: (await rec.get('templates', t.id as string))!, fields: b.fields ?? await fieldsOf(rec, t) };
      });
      return out(row.row, row.fields);
    });
    // what One fills in for each variable (no change at Meta)
    app.put('/templates/:id/fields', async (req) => {
      requirePerm(req.ctx, 'integration.manage');
      const { store, t } = await templateFor(req);
      const fields = fieldsBody.parse((req.body as { fields?: unknown } | undefined)?.fields ?? {});
      await store.records(({ rec }) => saveFields(rec, t.waba_id as string, t.name as string, t.language as string, fields));
      return out(t, fields);
    });
    app.delete('/templates/:id', async (req, reply) => {
      requirePerm(req.ctx, 'integration.manage');
      const { store, t } = await templateFor(req);
      const a = await accountFor(req.ctx.tenantId, t.waba_id as string);
      await api.remove({ accessToken: a.token, wabaId: a.wabaId, name: t.name as string, templateId: t.id as string }).catch((e) => { throw asApiError(e); });
      await store.records(async ({ rec }) => {
        await rec.delete('templates', { id: t.id as string });
        await rec.delete('template_fields', { id: fieldKey(t.waba_id as string, t.name as string, t.language as string) });
      });
      return reply.code(204).send();
    });

    // ---------------------------------------------------------------- starter library (English + Hindi)
    app.get('/templates/starters', async (req) => {
      requirePerm(req.ctx, 'comms.read');
      const store = await req.store();
      const have = await store.records(({ rec }) => rec.find('templates', {}));
      const [business, payLink] = await Promise.all([businessName(req.ctx.tenantId).catch(() => 'Our shop'), samplePayLink(req.ctx.tenantId)]);
      return { data: STARTERS.map((s) => ({ key: s.key, label: s.label, category: s.category, drafts: s.drafts.map((dr) => {
        const draft = starterDraft(s, dr, { business, payLink });
        const t = have.find((x) => x.name === s.key && x.language === dr.language);
        return { language: dr.language, preview: render(draft, Object.fromEntries(draft.body.examples.map((e, i) => [`body.${i + 1}`, e]))), fields: dr.fields, status: (t?.status as string | undefined) ?? null };
      }) })) };
    });
    // one click: these starters, in these languages, sent to Meta for approval in the subscriber's account
    app.post('/templates/starters', async (req) => {
      requirePerm(req.ctx, 'integration.manage');
      const b = z.object({ keys: z.array(z.enum(STARTERS.map((s) => s.key) as [string, ...string[]])).min(1).max(STARTERS.length), languages: z.array(z.enum(['en', 'hi'])).min(1).default(['en', 'hi']),
        wabaId: z.string().regex(/^\d{5,25}$/).optional() }).strict().parse(req.body);
      const tid = req.ctx.tenantId;
      const a = await accountFor(tid, b.wabaId);
      await refresh(tid).catch(() => { /* create still tells us if a template exists */ });
      const store = await req.store();
      const have = await store.records(({ rec }) => rec.find('templates', { waba_id: a.wabaId }));
      const [business, payLink] = await Promise.all([businessName(tid), samplePayLink(tid)]);
      const results: { key: string; language: string; status: string; error?: string }[] = [];
      for (const s of STARTERS.filter((x) => b.keys.includes(x.key))) {
        for (const dr of s.drafts.filter((x) => b.languages.includes(x.language as 'en' | 'hi'))) {
          const existing = have.find((x) => x.name === s.key && x.language === dr.language);
          if (existing) { results.push({ key: s.key, language: dr.language, status: existing.status as string }); continue; }
          const draft = starterDraft(s, dr, { business, payLink });
          try {
            const r = await api.create({ accessToken: a.token, wabaId: a.wabaId, name: draft.name, language: draft.language, category: draft.category, components: toComponents(draft) });
            const at = new Date();
            await store.records(async ({ rec }) => {
              const row = { id: r.id, waba_id: a.wabaId, name: draft.name, language: draft.language, category: r.category, status: r.status, quality: null, reason: null, detail: null,
                components: toComponents(draft) as unknown as Record<string, unknown>, updated_at: at, synced_at: at };
              if (await rec.get('templates', r.id, { forUpdate: true })) await rec.update('templates', { id: r.id }, row); else await rec.insert('templates', row);
              await saveFields(rec, a.wabaId, draft.name, draft.language, Object.fromEntries(dr.fields.map((f, i) => [`body.${i + 1}`, f])));
            });
            results.push({ key: s.key, language: dr.language, status: r.status });
          } catch (e) {
            const x = asApiError(e);
            if (!(x instanceof HttpError)) throw e;
            results.push({ key: s.key, language: dr.language, status: 'FAILED', error: x.message });
            if (x.code === 'meta_token_invalid' || x.code === 'meta_no_permission') break;
          }
        }
      }
      return { results };
    });

    // ---------------------------------------------------------------- sending an approved template to a customer
    // whom to send to (only customers this person may see) and what about (their orders, invoices; a product)
    app.get('/templates/customers', async (req) => {
      requirePerm(req.ctx, 'comms.send');
      const { q } = z.object({ q: z.string().trim().max(100).default('') }).parse(req.query);
      // N1b: only the customers this person sees (core decides for the person)
      const rows = await core.customers.list(req.ctx.tenantId, { ...(q ? { q } : {}), limit: 20 }, { asUser: seesUser(req.ctx, null) ? null : req.ctx.userId });
      return { data: rows.filter((c) => seesUser(req.ctx, c.assigned_user_id)).map((c) => ({ id: c.id, name: c.business_name, code: c.code, whatsapp: c.whatsapp_number ?? null })) };
    });
    // one customer, for the "Send template" buttons on the customer / order pages (deep link /send/<customerId>/...)
    app.get('/templates/customers/:customerId', async (req) => {
      requirePerm(req.ctx, 'comms.send');
      const { customerId } = z.object({ customerId: uuid }).parse(req.params);
      const c = await core.customers.get(req.ctx.tenantId, customerId).catch(() => null);
      if (!c || !(await d.canSee(req.ctx, customerId))) throw new HttpError(404, 'not_found', 'Customer not found');
      return { id: c.id, name: c.business_name, code: c.code, whatsapp: c.whatsapp_number ?? null };
    });
    app.get('/templates/context/:customerId', async (req) => {
      requirePerm(req.ctx, 'comms.send');
      const { customerId } = z.object({ customerId: uuid }).parse(req.params);
      const { productQ } = z.object({ productQ: z.string().trim().max(100).default('') }).parse(req.query);
      if (!(await d.canSee(req.ctx, customerId))) throw new HttpError(404, 'not_found', 'Customer not found');
      const tid = req.ctx.tenantId;
      const [orders, invoices, products] = await Promise.all([
        core.call<{ data: { id: string; order_no: string; status: string; total: string }[] }>('inventory', '/recent_orders', { tenantId: tid, method: 'POST', body: { customerId, limit: 10 } }).then((r) => r.data, () => []),
        core.call<{ data: { id: string; invoice_no: string; status: string; due: string }[] }>('inventory', '/list_invoices', { tenantId: tid, method: 'POST', body: { customerId, limit: 10 } }).then((r) => r.data, () => []),
        core.products.list(tid, { ...(productQ ? { q: productQ } : {}), active: true, limit: 20 }).catch(() => [])
      ]);
      return { orders: orders.map((o) => ({ id: o.id, label: `${o.order_no} · ₹${money(o.total)} · ${o.status.replace(/_/g, ' ')}` })),
        invoices: invoices.map((i) => ({ id: i.id, label: `${i.invoice_no} · due ₹${money(i.due)} · ${i.status.replace(/_/g, ' ')}` })),
        products: products.map((p) => ({ id: p.id, label: `${p.name} (${p.sku})` })) };
    });
    app.post('/templates/:id/prepare', async (req) => {
      requirePerm(req.ctx, 'comms.send');
      const { store, t } = await templateFor(req);
      const b = contextBody.parse(req.body);
      const fields = await store.records(({ rec }) => fieldsOf(rec, t));
      const r = await resolve(req.ctx, t, fields, b);
      const consent = await store.records(({ rec }) => latestConsent(rec, b.customerId));
      return { template: out(t, fields), slots: r.slots, preview: r.preview, missing: r.missing, customer: { id: r.customer.id, name: r.customer.business_name, whatsapp: r.customer.whatsapp_number ?? null }, consent: consent ?? null };
    });
    app.post('/templates/:id/send', async (req, reply) => {
      requirePerm(req.ctx, 'comms.send');
      const { t } = await templateFor(req);
      return reply.code(202).send(await sendTemplate(req.ctx, t.id as string, req.body, (e) => req.log.error({ err: e }, 'whatsapp send failed')));
    });
  };

  /** For the Marketing app (N5): the approved templates with their variable slots and what One fills in. */
  async function approved(tenantId: string) {
    const accs = await accounts(tenantId);
    const store = await stores.forTenant(tenantId);
    return store.records(async ({ rec }) => {
      const all = (await rec.find('templates', { status: 'APPROVED' }, { orderBy: [['name', 'asc'], ['language', 'asc']] })).filter((t) => accs.some((a) => a.wabaId === t.waba_id));
      const res = [];
      for (const t of all) res.push(out(t, await fieldsOf(rec, t)));
      return res;
    });
  }

  return { routes, refresh, applyEvents, createTemplate, sendTemplate, approved, latestConsent };
}

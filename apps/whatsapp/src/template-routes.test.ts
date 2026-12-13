// WhatsApp templates (P40) in the app, on every engine (Postgres, MySQL, Google Sheet): the list from the subscriber's own
// WhatsApp account, a new template checked and sent for approval, Meta's webhook (rejected with the reason, approved,
// unknown -> refresh), edit and delete, the English + Hindi starters in one click (not twice), sending outside the 24-hour
// window with values One fills in (customer, invoice, payment link), STOP and marketing consent respected, permissions,
// one workspace never reaching another's templates. Core, Inventory, Payments and Meta are stand-ins.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HttpError, generateKeyPair, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines, userToken } from '@crm/app-sdk/testing';
import { buildStores, buildWhatsAppApp } from './app.js';
import { TemplateApiError, type MetaTemplate, type TemplateApi } from './templates.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);

for (const eng of engines) {
  test(`WhatsApp templates on ${eng.name}: list, create, webhook, edit, delete, starters, send with values, consent, permissions, isolation`, { skip: eng.skip }, async () => {
    // one store per workspace, as in production
    const cfg = await eng.config(), cfg2 = await eng.config();
    const stores = buildStores(staticResolver((tid) => (tid.startsWith('T2-') ? cfg2 : cfg)), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const run = randomUUID().slice(0, 8);
    const T1 = `T1-${run}`, T2 = `T2-${run}`;
    const WABA1 = '1111' + String(Date.now()).slice(-9), WABA2 = '2222' + String(Date.now()).slice(-9);
    const WA1 = randomUUID(), WA2 = randomUUID();
    const CUST = randomUUID(), STOPPER = randomUUID(), QUIET = randomUUID(), OTHERS = randomUUID();
    const INV = randomUUID();
    const nums: Record<string, string> = { [CUST]: '+919810000001', [STOPPER]: '+919810000002', [QUIET]: '+919810000003', [OTHERS]: '+919810000004' };
    const customer = (id: string) => ({ id, code: 'C1', business_name: id === CUST ? 'Sharma Stores' : id === STOPPER ? 'Gupta Traders' : id === QUIET ? 'Verma Mart' : 'Others Co', whatsapp_number: nums[id], assigned_user_id: id === OTHERS ? 'someone-else' : 'sales-1' });
    const notified: { title: string }[] = [];
    const appCalls: { app: string; path: string; body: unknown }[] = [];
    const core = {
      customers: {
        list: async (_t: string, o: { whatsapp?: string; q?: string; assignedTo?: string }) => {
          if (o.whatsapp) { const id = Object.keys(nums).find((k) => nums[k] === o.whatsapp); return id ? [customer(id)] : []; }
          return Object.keys(nums).map(customer).filter((c) => !o.assignedTo || c.assigned_user_id === o.assignedTo);
        },
        get: async (_t: string, id: string) => { if (!nums[id]) throw new HttpError(404, 'not_found', 'no'); return customer(id); }
      },
      connections: { list: async (t: string) => [{ id: randomUUID(), provider: 'meta_whatsapp', secrets: { accessToken: t === T1 ? 'EAAB-one' : 'EAAB-two' },
        config: { waAccountId: t === T1 ? WA1 : WA2, wabaId: t === T1 ? WABA1 : WABA2, phoneNumberId: t === T1 ? '111' : '222', displayPhone: '+91 98100 12345' } }] },
      workspace: { get: async () => ({ currency: 'INR', legalName: 'Sharma Traders Pvt Ltd', displayName: 'Sharma Traders' }) },
      notifications: { notify: async (_t: string, n: { title: string }) => { notified.push(n); return { id: randomUUID() }; } },
      products: { list: async () => [], get: async () => { throw new HttpError(404, 'not_found', 'no'); } },
      call: async (app: string, path: string, o: { body: Record<string, unknown> }) => {
        appCalls.push({ app, path, body: o.body });
        if (app === 'inventory' && path === '/list_invoices') return { data: [{ id: INV, invoice_no: 'INV-00007', status: 'issued', total: '2360.00', amount_paid: '0.00', due: '2360.00', due_date: '2027-01-15' }] };
        if (app === 'inventory' && path === '/recent_orders') return { data: [{ id: randomUUID(), order_no: 'ORD-00012', status: 'confirmed', total: '1250.00' }] };
        if (app === 'payments' && path === '/pay_link') return o.body.sample ? { url: 'https://one.example/pay/SAMPLE' } : { url: `https://one.example/pay/TOKEN-${o.body.invoiceId}` };
        throw new Error(`${app}${path}`);
      }
    } as unknown as CoreClient;

    // Meta, per WhatsApp account
    const meta: Record<string, MetaTemplate[]> = { [WABA1]: [{ id: `9${run.replace(/\D/g, '').slice(0, 3) || '1'}001`, name: 'hello_world', language: 'en_US', category: 'UTILITY', status: 'APPROVED',
      components: [{ type: 'BODY', text: 'Hello World' }] }], [WABA2]: [] };
    let nextId = Number(`7${String(Date.now()).slice(-8)}`);
    const created: { wabaId: string; token: string; name: string; language: string; category: string; components: unknown[] }[] = [];
    let lists = 0;
    const api: TemplateApi = {
      list: async (a) => { lists++; return meta[a.wabaId] ?? []; },
      create: async (a) => {
        if ((meta[a.wabaId] ?? []).some((t) => t.name === a.name && t.language === a.language)) throw new TemplateApiError('template_exists', 'exists', 409);
        created.push({ wabaId: a.wabaId, token: a.accessToken, name: a.name, language: a.language, category: a.category, components: a.components });
        const t = { id: String(nextId++), name: a.name, language: a.language, category: a.category, status: 'PENDING', components: a.components };
        (meta[a.wabaId] ??= []).push(t);
        return { id: t.id, status: 'PENDING', category: a.category };
      },
      edit: async (a) => { for (const l of Object.values(meta)) for (const t of l) if (t.id === a.templateId) { t.components = a.components; t.status = 'PENDING'; } },
      remove: async (a) => { meta[a.wabaId] = (meta[a.wabaId] ?? []).filter((t) => t.id !== a.templateId); }
    };
    const sent: { to: string; template: { name: string; language: string; components: any[] } }[] = [];
    const app = await buildWhatsAppApp({ corePublicKey: keys.publicKey, stores, core, templateApi: api,
      sender: { sendText: async () => ({ messageId: `wamid.t.${randomUUID()}` }), sendTemplate: async (a) => { sent.push({ to: a.to, template: a.template as never }); return { messageId: `wamid.tpl.${randomUUID()}` }; } } });
    cleanup.push(() => app.close());
    const as = (tid: string, perms = ['*'], userId = 'owner-1') => (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
      app.inject({ method, url, payload, headers: { 'x-crm-internal': userToken(keys.privateKey, { app: 'whatsapp', tenantId: tid, perms, userId }) } });
    const owner = as(T1);
    const inbound = async (tid: string, body: object) => {
      const r = await app.inject({ method: 'POST', url: '/_api/inbound', payload: body, headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'whatsapp', sub: 'core', tid, mode: 'full', scopes: ['whatsapp:inbound'] }) } });
      assert.equal(r.statusCode, 200, r.body); return r.json();
    };
    // Meta changes a template's status (its list says so too) and tells core, which forwards it here
    const metaStatus = async (tid: string, wabaId: string, templateId: string, event: string, reason?: string) => {
      for (const x of meta[wabaId] ?? []) if (x.id === templateId) { x.status = event; if (reason) x.rejected_reason = reason; }
      return inbound(tid, { templates: [{ wabaId, field: 'status', templateId, event, ...(reason ? { reason } : {}) }] });
    };
    const byName = async (name: string, language: string) => ((await owner('GET', '/templates')).json().data as { name: string; language: string }[]).find((t) => t.name === name && t.language === language) as any;

    // 1. first open: the templates already in the subscriber's WhatsApp account come in (with their token, their account)
    let r = await owner('GET', '/templates');
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual([r.json().connected, r.json().data.map((t: { name: string }) => t.name)], [true, ['hello_world']]);
    assert.equal(lists, 1);

    // 2. a new template: Meta's rules first (422 with the problems, nothing sent to Meta), then sent for approval
    const draft = { name: 'order_ready', language: 'en', category: 'UTILITY', body: { text: 'Hello {{1}}, your order {{2}} is ready for pickup today.', examples: ['Sharma Stores', 'ORD-00012'] }, buttons: [] };
    assert.match((await owner('POST', '/templates/check', { ...draft, body: { text: '{{1}} ready', examples: [] } })).json().problems[0].message, /cannot start with a variable/);
    r = await owner('POST', '/templates', { draft: { ...draft, name: 'Order Ready' }, fields: {} });
    assert.deepEqual([r.statusCode, r.json().error.code], [422, 'template_invalid']);
    assert.ok(r.json().error.details.problems.length);
    assert.equal(created.length, 0);
    r = await owner('POST', '/templates', { draft, fields: { 'body.1': 'customer.name', 'body.2': 'order.no' } });
    assert.equal(r.statusCode, 201, r.body);
    assert.deepEqual([r.json().status, r.json().editable, created[0]!.wabaId, created[0]!.token], ['PENDING', false, WABA1, 'EAAB-one']);
    const orderReady = r.json().id as string;
    // not editable while Meta reviews it
    assert.equal((await owner('PUT', `/templates/${orderReady}`, { draft })).json().error.code, 'template_not_editable');

    // 3. Meta's webhook (through core): rejected, with the reason in plain words and the team told
    await metaStatus(T1, WABA1, orderReady, 'REJECTED', 'INCORRECT_CATEGORY');
    let t = await byName('order_ready', 'en');
    assert.deepEqual([t.status, t.reason, t.editable], ['REJECTED', 'INCORRECT_CATEGORY', true]);
    assert.match(t.reasonText, /category does not match/);
    assert.match(notified.at(-1)!.title, /order_ready \(en\): Rejected/);
    // edit -> reviewed again; approved by the webhook; quality reported
    r = await owner('PUT', `/templates/${orderReady}`, { draft: { ...draft, name: 'ignored', body: { ...draft.body, text: 'Hello {{1}}, your order {{2}} is packed and ready for pickup today.' } } });
    assert.deepEqual([r.statusCode, r.json().status, r.json().name], [200, 'PENDING', 'order_ready']);
    await metaStatus(T1, WABA1, orderReady, 'APPROVED');
    await inbound(T1, { templates: [{ wabaId: WABA1, field: 'quality', templateId: orderReady, quality: 'GREEN' }] });
    t = await byName('order_ready', 'en');
    assert.deepEqual([t.status, t.quality, t.reason], ['APPROVED', 'GREEN', null]);
    // a template made elsewhere (WhatsApp Manager): the webhook does not know it, so the list is brought again
    meta[WABA1]!.push({ id: '123450001', name: 'made_in_meta', language: 'hi', category: 'MARKETING', status: 'APPROVED', components: [{ type: 'BODY', text: 'नमस्ते' }] });
    await inbound(T1, { templates: [{ wabaId: WABA1, field: 'status', templateId: '123450001', event: 'APPROVED' }] });
    for (let i = 0; i < 50 && !(await byName('made_in_meta', 'hi')); i++) await new Promise((res) => setTimeout(res, 20));
    assert.ok(await byName('made_in_meta', 'hi'));

    // 4. the starters, English + Hindi, in one click: in the subscriber's account, with realistic examples; never twice
    r = await owner('POST', '/templates/starters', { keys: ['invoice_payment_link', 'back_in_stock'], languages: ['en', 'hi'] });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().results.map((x: { key: string; language: string; status: string }) => `${x.key}:${x.language}:${x.status}`),
      ['invoice_payment_link:en:PENDING', 'invoice_payment_link:hi:PENDING', 'back_in_stock:en:PENDING', 'back_in_stock:hi:PENDING']);
    const inv = created.find((c) => c.name === 'invoice_payment_link' && c.language === 'hi')!;
    assert.equal(inv.category, 'UTILITY');
    assert.deepEqual((inv.components as any[])[0].example.body_text[0], ['Sharma Stores', '2,360.00', 'INV-00007', 'https://one.example/pay/SAMPLE', 'Sharma Traders']);
    assert.equal(created.find((c) => c.name === 'back_in_stock')!.category, 'MARKETING');
    const before = created.length;
    r = await owner('POST', '/templates/starters', { keys: ['invoice_payment_link'], languages: ['en', 'hi'] });
    assert.deepEqual(r.json().results.map((x: { status: string }) => x.status), ['PENDING', 'PENDING']);
    assert.equal(created.length, before);
    const starters = (await owner('GET', '/templates/starters')).json().data;
    assert.equal(starters.find((s: { key: string }) => s.key === 'invoice_payment_link').drafts[1].status, 'PENDING');

    // 5. send: only approved templates; values filled in from the CRM; outside the 24-hour window; a chat is opened
    const payHi = await byName('invoice_payment_link', 'hi');
    assert.equal((await owner('POST', `/templates/${payHi.id}/send`, { customerId: CUST })).json().error.code, 'template_not_approved');
    await metaStatus(T1, WABA1, payHi.id, 'APPROVED');
    r = await owner('POST', `/templates/${payHi.id}/prepare`, { customerId: CUST });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().slots.map((s: { value: string }) => s.value), ['Sharma Stores', '2,360.00', 'INV-00007', `https://one.example/pay/TOKEN-${INV}`, 'Sharma Traders']);
    assert.match(r.json().preview, /^नमस्ते Sharma Stores, ₹2,360.00 का बिल INV-00007 तैयार है/);
    assert.deepEqual(appCalls.filter((c) => c.path === '/pay_link').at(-1)!.body, { invoiceId: INV });
    r = await owner('POST', `/templates/${payHi.id}/send`, { customerId: CUST, values: { 'body.1': 'Sharma ji' } });
    assert.equal(r.statusCode, 202, r.body);
    assert.equal(r.json().status, 'sent');
    assert.deepEqual(sent.at(-1), { to: '919810000001', template: { name: 'invoice_payment_link', language: 'hi', components: [{ type: 'body', parameters: [
      { type: 'text', text: 'Sharma ji' }, { type: 'text', text: '2,360.00' }, { type: 'text', text: 'INV-00007' }, { type: 'text', text: `https://one.example/pay/TOKEN-${INV}` }, { type: 'text', text: 'Sharma Traders' }] }] } });
    const conv = r.json().conversationId as string;
    const msgs = (await owner('GET', `/conversations/${conv}/messages`)).json().data;
    assert.deepEqual([msgs.at(-1).type, msgs.at(-1).status], ['template', 'sent']);
    assert.match(msgs.at(-1).body, /नमस्ते Sharma ji/);
    // missing values are refused, not sent half-filled
    const ready = await byName('order_ready', 'en');
    assert.equal((await owner('POST', `/templates/${ready.id}/send`, { customerId: CUST, values: { 'body.2': ' ' } })).json().error.code, 'template_values_missing');

    // 6. STOP is respected; offers (MARKETING) only to customers who wrote to the business
    await inbound(T1, { messages: [{ id: `wamid.in.${randomUUID()}`, from: '919810000002', waAccountId: WA1, type: 'text', text: 'STOP' }] });
    assert.equal((await owner('POST', `/templates/${payHi.id}/send`, { customerId: STOPPER })).json().error.code, 'customer_opted_out');
    const stockEn = await byName('back_in_stock', 'en');
    await metaStatus(T1, WABA1, stockEn.id, 'APPROVED');
    const offer = { values: { 'body.2': 'Basmati Rice 5 kg' } };
    await inbound(T1, { messages: [{ id: `wamid.in.${randomUUID()}`, from: '919810000001', waAccountId: WA1, type: 'text', text: 'START' }] });   // Sharma Stores writes: opted in
    assert.equal((await owner('POST', `/templates/${stockEn.id}/send`, { customerId: QUIET, ...offer })).json().error.code, 'no_marketing_consent');
    assert.equal((await owner('POST', `/templates/${stockEn.id}/send`, { customerId: CUST, ...offer })).statusCode, 202);

    // 7. permissions: making templates needs integration.manage, sending needs comms.send, and only to one's own customers
    const sales = as(T1, ['comms.read', 'comms.send'], 'sales-1');
    assert.equal((await sales('POST', '/templates', { draft, fields: {} })).statusCode, 403);
    assert.equal((await sales('POST', '/templates/starters', { keys: ['order_confirmed'] })).statusCode, 403);
    assert.equal((await sales('DELETE', `/templates/${ready.id}`)).statusCode, 403);
    assert.equal((await as(T1, ['comms.read'])('POST', `/templates/${ready.id}/send`, { customerId: CUST })).statusCode, 403);
    assert.equal((await sales('POST', `/templates/${ready.id}/send`, { customerId: OTHERS })).statusCode, 404);
    assert.deepEqual((await sales('GET', '/templates/customers')).json().data.map((c: { id: string }) => c.id).includes(OTHERS), false);
    assert.equal((await sales('POST', `/templates/${ready.id}/send`, { customerId: CUST })).statusCode, 202);
    // one customer for the "Send template" buttons (customer / order pages): own customers only
    const one = await sales('GET', `/templates/customers/${CUST}`);
    assert.equal(one.statusCode, 200, one.body);
    assert.equal(one.json().id, CUST);
    assert.equal((await sales('GET', `/templates/customers/${OTHERS}`)).statusCode, 404);
    assert.equal((await as(T1, ['comms.read'])('GET', `/templates/customers/${CUST}`)).statusCode, 403);

    // 8. another workspace (its own WhatsApp account) never sees or touches these templates
    const other = as(T2);
    r = await other('GET', '/templates');
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().data, []);
    for (const [m, u, p] of [['PUT', `/templates/${ready.id}`, { draft }], ['DELETE', `/templates/${ready.id}`, undefined], ['POST', `/templates/${ready.id}/send`, { customerId: CUST }], ['POST', `/templates/${ready.id}/prepare`, { customerId: CUST }]] as const)
      assert.equal((await other(m, u, p as object | undefined)).statusCode, 404, `${m} ${u}`);
    // its webhook for our template id is not applied to ours
    await inbound(T2, { templates: [{ wabaId: WABA2, field: 'status', templateId: ready.id, event: 'DISABLED' }] });
    assert.equal((await byName('order_ready', 'en')).status, 'APPROVED');

    // 9. delete: removed at Meta (that one language) and here
    assert.equal((await owner('DELETE', `/templates/${ready.id}`)).statusCode, 204);
    assert.equal(meta[WABA1]!.some((x) => x.id === ready.id), false);
    assert.equal(await byName('order_ready', 'en'), undefined);
  });
}

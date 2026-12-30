// The Workflow app (N21) on every engine: Postgres, MySQL and a Google Sheet (in-memory Google). Other apps' operations are
// fakes that record what was asked (and as whom). Triggers, conditions, every step type, delay, schedule, invoice due,
// loop guard, rate limit, cool-down, dry run, scope / permission, recipes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { HttpError, generateKeyPair, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines, userToken } from '@crm/app-sdk/testing';
import { buildStores, buildWorkflowApp, MAX_DEPTH, type Ops } from './app.js';
import { RECIPES, check, dueSlot, fill, fromEvent, workflowBody } from './engine.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);

test('engine: conditions, placeholders, schedule slots, events', () => {
  const c = { trigger: 'message.in', message: { text: 'Bhai RATE kya hai?', channel: 'whatsapp' }, customer: { name: 'Ravi', group: 'Wholesale' }, amount: 1500, lead: { custom: { city: 'Pune' } } };
  assert.ok(check({ field: 'message.text', op: 'contains', value: 'price|rate' }, c));
  assert.ok(!check({ field: 'message.text', op: 'starts_with', value: 'rate' }, c));
  assert.ok(check({ field: 'message.text', op: 'starts_with', value: 'hello|bhai' }, c));
  assert.ok(check({ field: 'customer.group', op: 'equals', value: 'wholesale' }, c));
  assert.ok(check({ field: 'amount', op: 'gt', value: '1000' }, c) && !check({ field: 'amount', op: 'lt', value: '1000' }, c));
  assert.ok(check({ field: 'lead.custom.city', op: 'in', value: 'pune, mumbai' }, c));
  assert.equal(fill('Hi {{customer.name}}, {{ missing.x }}!', c), 'Hi Ravi, !');
  const t = { type: 'schedule' as const, every: 'day' as const, at: '09:00', weekday: null };
  assert.equal(dueSlot(t, new Date('2026-12-28T03:00:00Z'), 'Asia/Kolkata', null), null);                       // 08:30 IST
  assert.equal(dueSlot(t, new Date('2026-12-28T03:31:00Z'), 'Asia/Kolkata', null), '2026-12-28 09:00');
  assert.equal(dueSlot(t, new Date('2026-12-28T03:31:00Z'), 'Asia/Kolkata', '2026-12-28 09:00'), null);
  assert.equal(fromEvent('lead.updated', { leadId: 'l', fields: ['name'] }), null);
  assert.deepEqual(fromEvent('lead.updated', { leadId: 'l', fields: ['stage'] })!.types, ['lead.stage_changed']);
  assert.equal(workflowBody.safeParse({ name: 'x', trigger: { type: 'nope' }, steps: [] }).success, false);
  for (const r of RECIPES) assert.ok(workflowBody.safeParse(r.body).success, r.key);                              // recipes are valid
  assert.equal(RECIPES.length, 5);
});

for (const eng of engines) {
  test(`workflow on ${eng.name}: triggers, conditions, steps, delay, schedule, due, loop, limits, dry run, scope`, { skip: eng.skip }, async () => {
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const T = 'T1';
    const C = randomUUID(); const LEAD = randomUUID();
    let clock = new Date('2026-12-28T04:35:00Z');           // 10:05 in India
    let leadStage = 'new';
    const calls: { app: string; op: string; as: string; body: any }[] = [];
    const bells: any[] = []; const hooks: { headers: Record<string, string>; body: string }[] = [];
    const chanSent: { threadId: string; text: string; userId?: string }[] = [];
    const ops: Ops = async (app, op, _tid, as, body: any) => {
      calls.push({ app, op, as, body });
      if (app === 'whatsapp' && op === 'send_text' && String(body.text).includes('GONE')) throw new HttpError(403, 'user_inactive', 'This person is switched off');
      if (app === 'ai') throw new HttpError(409, 'not_configured', 'No AI key');
      if (app === 'leads' && body.action === 'get') return { lead: { id: body.leadId, number: 'L-1', name: 'Asha', phone: '+919900000001', stage: leadStage, source: 'form', assigned_user_id: 'u-sales', custom: { city: 'Pune' } } } as never;
      if (app === 'leads' && body.action === 'create') return { lead: { id: randomUUID(), number: 'L-2' }, duplicate: false } as never;
      if (app === 'leads') return { lead: { id: body.leadId, number: 'L-1', stage: body.patch.stage } } as never;
      if (app === 'helpdesk') return { ticket: { id: randomUUID(), number: 'T-9' }, existing: false } as never;
      if (op === 'list_invoices') return { data: [{ id: 'inv-1', invoice_no: 'INV-1', customer_id: C, due_date: '2026-12-31', due: '500.00', total: '500.00' }, { id: 'inv-2', invoice_no: 'INV-2', customer_id: C, due_date: '2027-01-09', due: '9.00', total: '9.00' }] } as never;
      if (op === 'get_invoice') return { invoiceNo: 'INV-7', due: '700.00', due_date: '2027-01-02' } as never;
      if (op === 'pay_link') return { url: 'https://pay.example/p/1', amount: '500.00' } as never;
      return { ok: true } as never;
    };
    const fakeCore = {
      workspace: { get: async () => ({ timezone: 'Asia/Kolkata', displayName: 'Shop', legalName: 'Shop' }) },
      customers: { get: async (_t: string, id: string) => ({ id, code: 'C1', business_name: 'Ravi Traders', group_id: 'g', group_name: 'Wholesale', whatsapp_number: '+919900000002', email: 'ravi@example.com', assigned_user_id: 'u-sales' }) },
      notifications: { notify: async (_t: string, n: unknown) => { bells.push(n); return { id: 'n' }; } },
      channel: { send: async (_t: string, m: { threadId: string; text: string }, userId?: string) => { chanSent.push({ ...m, userId }); return { id: 'm', status: 'sent' }; } },
      vault: { seal: async (_t: string, name: string, v: string) => `s:${name}:${v}`, open: async (_t: string, name: string, s: string) => { assert.ok(s.startsWith(`s:${name}:`)); return s.slice(`s:${name}:`.length); } }
    } as unknown as CoreClient;
    const app = await buildWorkflowApp({ corePublicKey: keys.publicKey, stores, core: fakeCore, ops, autoRun: false, now: () => clock, lookup: async () => ['93.184.216.34'],
      send: async (_u, headers, body) => { hooks.push({ headers, body }); return { status: 200 }; } });
    cleanup.push(() => app.close());

    const as = (perms: string[] = ['*'], userId = 'user-1') => ({ 'x-crm-internal': userToken(keys.privateKey, { app: 'workflow', tenantId: T, userId, perms }) });
    const user = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object, h = as()) => app.inject({ method, url, payload, headers: h });
    const emit = (type: string, payload: object, eventId = randomUUID()) => app.inject({ method: 'POST', url: '/_events', payload: { eventId, tenantId: T, type, source: 'x', payload },
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'workflow', sub: 'core', tid: T, mode: 'full' }) } });
    const tick = () => app.inject({ method: 'POST', url: '/_api/tick', payload: {}, headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'workflow', sub: 'core', tid: T, mode: 'full', scopes: ['workflow:tick'] }) } })
      .then((r) => { assert.equal(r.statusCode, 200, r.body); return r.json() as { started: number; ran: number }; });
    const make = async (b: object) => { const r = await user('POST', '/workflows', { enabled: true, ...b }); assert.equal(r.statusCode, 201, r.body); return r.json(); };
    const runsOf = async (wid: string) => (await user('GET', `/runs?workflowId=${wid}`)).json().data as { status: string; log: { type: string; status: string; note: string }[]; depth: number }[];
    const sent = (op: string) => calls.filter((c) => c.op === op);

    // permission
    assert.equal((await user('GET', '/workflows', undefined, as(['leads.read']))).statusCode, 403);
    assert.equal((await user('POST', '/workflows', { name: 'x', trigger: { type: 'lead.created' }, steps: [{ type: 'webhook', url: 'https://10.0.0.1/x' }] })).statusCode, 400);

    // recipes: one click each; template recipes stay off until a template is chosen
    const recipes = (await user('GET', '/recipes')).json().data;
    assert.equal(recipes.length, 5);
    const added = [];
    for (const r of recipes) { const x = await user('POST', `/recipes/${r.key}`); assert.equal(x.statusCode, 201, x.body); added.push(x.json()); }
    assert.ok(added.every((w) => w.enabled === false && w.recipe));
    const reminder = added.find((w) => w.recipe === 'invoice_reminder');
    assert.equal((await user('PATCH', `/workflows/${reminder.id}`, { enabled: true })).statusCode, 400);           // no template yet
    for (const w of added) assert.equal((await user('DELETE', `/workflows/${w.id}`)).statusCode, 204);

    // message.in: words, customer group, WhatsApp text + bell + AI (no key → skipped, logged); runs as the maker
    const price = await make({ name: 'Price', trigger: { type: 'message.in' }, cooldownHours: 1,
      conditions: [{ field: 'message.text', op: 'contains', value: 'price|rate' }, { field: 'customer.group', op: 'equals', value: 'Wholesale' }],
      steps: [{ type: 'whatsapp_text', text: 'Hi {{customer.name}}, prices: ...' }, { type: 'bell', title: '{{customer.name}} asked: {{message.text}}' }, { type: 'ai_reply', mode: 'draft' }] });
    const ev = randomUUID();
    await emit('whatsapp.message_in', { customerId: C, text: 'Rate kya hai?', phone: '+919900000002' }, ev);
    await emit('whatsapp.message_in', { customerId: C, text: 'Rate kya hai?', phone: '+919900000002' }, ev);    // same event: once
    await emit('whatsapp.message_in', { customerId: C, text: 'hello' });                                          // words do not match
    assert.equal((await tick()).ran, 2);
    let rs = await runsOf(price.id);
    assert.deepEqual(rs.map((r) => r.status).sort(), ['ok', 'skipped']);
    assert.deepEqual(sent('send_text').map((c) => [c.body.text, c.as]), [['Hi Ravi Traders, prices: ...', 'user-1']]);
    assert.equal(bells.at(-1).title, 'Ravi Traders asked: Rate kya hai?');
    const ok = rs.find((r) => r.status === 'ok')!;
    assert.ok(ok.log.find((l) => l.type === 'ai_reply' && l.status === 'skipped' && l.note.includes('AI')));
    // cool-down: one run per customer per hour
    await emit('whatsapp.message_in', { customerId: C, text: 'price?' });
    await tick();
    assert.ok((await runsOf(price.id))[0]!.log.some((l) => l.type === 'cooldown'));
    await user('PATCH', `/workflows/${price.id}`, { enabled: false });

    // N9b External channel: message.in from the business's own tool (channel 'external') -> reply on the same chat
    const ext = await make({ name: 'Ext reply', trigger: { type: 'message.in', channel: 'external' }, steps: [{ type: 'channel_reply', text: 'Got it: {{message.text}}' }] });
    await emit('whatsapp.message_in', { customerId: C, text: 'not from the tool', phone: '+919900000002' });           // WhatsApp: not this trigger
    await emit('channel.message_in', { channel: 'external', threadId: 'th-1', customerId: null, phone: '+919900000003', text: 'hello tool' });
    await tick();
    assert.deepEqual(chanSent.map((m) => [m.threadId, m.text, m.userId]), [['th-1', 'Got it: hello tool', 'user-1']]);
    assert.equal((await runsOf(ext.id)).filter((r) => r.status === 'ok').length, 1);
    await user('PATCH', `/workflows/${ext.id}`, { enabled: false });

    // rate limit: 2 an hour
    const lim = await make({ name: 'Limited', trigger: { type: 'payment.received' }, maxPerHour: 2, conditions: [{ field: 'amount', op: 'gt', value: '100' }], steps: [{ type: 'bell', title: 'Paid {{amount}}' }] });
    for (let i = 0; i < 3; i++) await emit('payment.received', { paymentId: randomUUID(), customerId: C, amount: '500' });
    await emit('payment.received', { paymentId: randomUUID(), customerId: C, amount: '50' });                     // amount condition
    await tick();
    rs = await runsOf(lim.id);
    assert.equal(rs.filter((r) => r.status === 'ok').length, 2);
    assert.ok(rs.some((r) => r.log.some((l) => l.type === 'limit')));
    assert.ok(rs.some((r) => r.log.some((l) => l.type === 'conditions')));

    // lead.created → bell for the salesperson + lead stage (lead op, as the maker); lead.stage_changed loop stops at MAX_DEPTH
    const welcome = await make({ name: 'Lead', trigger: { type: 'lead.created' }, steps: [{ type: 'bell', title: 'New lead {{lead.name}}', to: 'owner_of_subject' }, { type: 'lead_update', stage: 'contacted' }] });
    await emit('lead.created', { leadId: LEAD, number: 'L-1', source: 'form' });
    await tick();
    assert.equal((await runsOf(welcome.id))[0]!.status, 'ok');
    assert.equal(bells.at(-1).userId, 'u-sales');
    assert.deepEqual(sent('wf_lead').filter((c) => c.body.action === 'update').map((c) => c.body.patch), [{ stage: 'contacted' }]);
    const loop = await make({ name: 'Loop', trigger: { type: 'lead.stage_changed' }, steps: [{ type: 'lead_update', stage: 'qualified' }] });
    for (let i = 0; i < MAX_DEPTH + 1; i++) { await emit('lead.updated', { leadId: LEAD, fields: ['stage'] }); await tick(); }
    rs = await runsOf(loop.id);
    assert.ok(rs.some((r) => r.log.some((l) => l.type === 'loop')), JSON.stringify(rs.map((r) => [r.status, r.depth])));
    await user('PATCH', `/workflows/${loop.id}`, { enabled: false });
    await user('PATCH', `/workflows/${welcome.id}`, { enabled: false });
    leadStage = 'won';
    const won = await make({ name: 'Won', trigger: { type: 'lead.stage_changed', stage: 'won' }, steps: [{ type: 'whatsapp_text', text: 'Thanks {{lead.name}}' }] });
    clock = new Date(clock.getTime() + 5 * 60_000);
    await emit('lead.won', { leadId: LEAD, fields: ['stage'] });
    await tick();
    assert.equal((await runsOf(won.id))[0]!.status, 'ok');
    assert.equal(sent('lead_send').at(-1)!.body.text, 'Thanks Asha');                                              // no customer: the lead's phone

    // order delivered → wait 1 day → template (delay)
    const tpl = randomUUID();
    const rate = await make({ name: 'Rate', trigger: { type: 'order.status_changed', to: 'delivered' }, steps: [{ type: 'delay', minutes: 1440 }, { type: 'whatsapp_template', templateId: tpl, values: ['{{order.number}}'] }] });
    await emit('order.status_changed', { orderId: randomUUID(), from: 'shipped', to: 'packed', customerId: C, orderNo: 'SO-1' });
    await emit('order.status_changed', { orderId: randomUUID(), from: 'shipped', to: 'delivered', customerId: C, orderNo: 'SO-2' });
    await tick();
    rs = await runsOf(rate.id);
    assert.deepEqual(rs.map((r) => r.status).sort(), ['skipped', 'waiting']);
    assert.equal(sent('mkt_send').length, 0);
    clock = new Date(clock.getTime() + 1441 * 60_000);
    await tick();
    assert.deepEqual(sent('mkt_send').map((c) => c.body), [{ kind: 'customer', templateId: tpl, customerId: C, values: ['SO-2'] }]);
    assert.ok((await runsOf(rate.id)).some((r) => r.status === 'ok'));

    // invoice due in 3 days → reminder with the pay link (once per invoice), at the set time
    clock = new Date('2026-12-28T04:35:00Z');
    const due = await make({ name: 'Due', trigger: { type: 'invoice.due', offsetDays: -3, at: '10:00' }, steps: [{ type: 'whatsapp_text', text: '{{invoice.number}} ({{invoice.due}}) pay: {{pay_link}}' }] });
    const before = sent('send_text').length;
    assert.equal((await tick()).started, 1);
    assert.equal((await tick()).started, 0);
    assert.equal(sent('send_text').length, before + 1);
    assert.equal(sent('send_text').at(-1)!.body.text, 'INV-1 (500.00) pay: https://pay.example/p/1');
    await user('PATCH', `/workflows/${due.id}`, { enabled: false });

    // schedule: every day at 11:00 → bell; invoice.created, order.created, ticket triggers; email, lead, ticket, webhook steps
    const daily = await make({ name: 'Daily', trigger: { type: 'schedule', every: 'day', at: '11:00' }, steps: [{ type: 'bell', title: 'Good morning' }] });
    assert.equal((await tick()).started, 0);
    clock = new Date('2026-12-28T05:31:00Z');
    assert.equal((await tick()).started, 1);
    assert.equal((await runsOf(daily.id))[0]!.status, 'ok');
    const hookWf = await make({ name: 'Hook', trigger: { type: 'invoice.created' }, steps: [{ type: 'email', subject: 'Invoice {{invoice.number}}', text: 'Total {{invoice.total}}' }, { type: 'webhook', url: 'https://hooks.example.com/x' }] });
    assert.ok(hookWf.webhookSecret.startsWith('wfsec_'));
    await emit('invoice.created', { invoiceId: 'inv-7', invoiceNo: 'INV-7', orderId: 'o', customerId: C, total: '700.00' });
    const ord = await make({ name: 'Order', trigger: { type: 'order.created' }, conditions: [{ field: 'time.hour', op: 'gt', value: '9' }], steps: [{ type: 'lead_create', name: '{{customer.name}}' }] });
    await emit('order.created', { orderId: randomUUID(), orderNo: 'SO-3', customerId: C, total: '10', status: 'confirmed' });
    const tk = await make({ name: 'Ticket', trigger: { type: 'ticket.created' }, steps: [{ type: 'ticket_create', title: 'Follow up {{ticket.number}}' }] });
    const closed = await make({ name: 'Closed', trigger: { type: 'ticket.closed' }, steps: [{ type: 'whatsapp_text', text: 'Ticket {{ticket.number}} solved' }] });
    await emit('ticket.created', { ticketId: randomUUID(), number: 'T-1', source: 'form', customerId: C });
    await emit('ticket.solved', { ticketId: randomUUID(), fields: ['status'], status: 'resolved', number: 'T-2', customerId: C });
    await tick();
    for (const w of [hookWf, ord, tk, closed]) assert.equal((await runsOf(w.id))[0]!.status, 'ok', w.name);
    assert.deepEqual(sent('ticket_send').at(-1)!.body, { to: 'ravi@example.com', subject: 'Invoice INV-7', text: 'Total 700.00' });
    const h = hooks.at(-1)!;
    const [ts, v1] = h.headers['x-crm-signature']!.split(',').map((x) => x.split('=')[1]!);
    assert.equal(v1, createHmac('sha256', hookWf.webhookSecret).update(`${ts}.${h.body}`).digest('hex'));
    assert.equal(sent('wf_lead').at(-1)!.body.lead.name, 'Ravi Traders');
    assert.equal(sent('wf_ticket').at(-1)!.body.title, 'Follow up T-1');
    assert.equal(sent('send_text').at(-1)!.body.text, 'Ticket T-2 solved');

    // dry run: says what would happen, sends nothing
    const n = calls.length; const nb = bells.length;
    const dry = (await user('POST', `/workflows/${price.id}/dry-run`, { sample: { customerId: C, message: { text: 'price please', channel: 'whatsapp' } } })).json();
    assert.equal(dry.status, 'dry');
    assert.ok(dry.log.some((l: { note: string }) => l.note.startsWith('Would send WhatsApp')));
    assert.equal(calls.length, n); assert.equal(bells.length, nb);

    // the maker can no longer act → the step fails and the workflow switches itself off
    const gone = await make({ name: 'Gone', trigger: { type: 'message.in' }, steps: [{ type: 'whatsapp_text', text: 'GONE' }] });
    await emit('whatsapp.message_in', { customerId: randomUUID(), text: 'x' });
    await tick();
    assert.equal((await runsOf(gone.id))[0]!.status, 'failed');
    assert.equal((await user('GET', `/workflows/${gone.id}`)).json().enabled, false);
    // whoever switches it on is who it runs as
    await user('PATCH', `/workflows/${gone.id}`, { enabled: true }, as(['workflow.manage'], 'user-2'));
    assert.equal((await user('GET', `/workflows/${gone.id}`)).json().created_by, 'user-2');
  });
}

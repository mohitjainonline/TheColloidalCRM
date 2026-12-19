// The Helpdesk app on every engine (Postgres, MySQL, a Google Sheet): categories + SLA, a ticket by hand, who sees what
// (own / team / unassigned), assignment (the category's team in turn, a rule least-busy), WhatsApp (keyword ticket, a
// message on the open ticket, "Make ticket"), email (rules, a reply from the same sender), the public form (honeypot,
// per-IP limit), replies on WhatsApp / email from the ticket, CSAT after a solved ticket and after delivery (bad rating →
// ticket, good → review link), SLA breach + escalation, auto-close, expired questions, AI help, dashboard.
// Core, the WhatsApp / Email / AI apps are stand-ins.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { generateKeyPair, packVisible, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines } from '@crm/app-sdk/testing';
import { buildHelpdeskApp, buildStores } from './app.js';
import { parseRating } from './service.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);

const OWNER = randomUUID(), TL = randomUUID(), SP1 = randomUUID(), SP2 = randomUUID(), ACC = randomUUID();
const TEAM_S = randomUUID(), TEAM_A = randomUUID();
const CUST = randomUUID(), CUST2 = randomUUID(), ORDER = randomUUID();

test('ratings: numbers, stars, thumbs, words; NPS 0–10; anything else is not an answer', () => {
  assert.deepEqual(parseRating('4'), { rating: 4, comment: null });
  assert.deepEqual(parseRating('2 - delivery late'), { rating: 2, comment: 'delivery late' });
  assert.equal(parseRating('⭐⭐⭐')?.rating, 3);
  assert.equal(parseRating('👍')?.rating, 5);
  assert.equal(parseRating('👎 bekar')?.rating, 1);
  assert.equal(parseRating('bahut accha')?.rating, 5);
  assert.equal(parseRating('7'), null);
  assert.equal(parseRating('9', true)?.rating, 9);
  assert.equal(parseRating('when will my order come?'), null);
});

for (const eng of engines) {
  test(`helpdesk on ${eng.name}: tickets, scope, assignment, WhatsApp, email, form, replies, CSAT, SLA, AI, dashboard`, { skip: eng.skip }, async () => {
    const T = `T-helpdesk-${eng.name}`;
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const notes: Record<string, unknown>[] = [];
    const calls: { app: string; path: string; userId?: string; body: Record<string, unknown> }[] = [];
    let waConnected = true;
    const core = {
      team: { list: async () => ({
        members: [
          { userId: OWNER, name: 'Owner', role: 'owner', reportsTo: null, teamIds: [], active: true },
          { userId: TL, name: 'Tara TL', role: 'sales_manager', reportsTo: OWNER, teamIds: [TEAM_S], active: true },
          { userId: SP1, name: 'Ravi', role: 'support', reportsTo: TL, teamIds: [TEAM_S], active: true },
          { userId: SP2, name: 'Sita', role: 'support', reportsTo: TL, teamIds: [TEAM_S], active: true },
          { userId: ACC, name: 'Anil', role: 'accounts', reportsTo: OWNER, teamIds: [TEAM_A], active: true }],
        teams: [{ id: TEAM_S, name: 'Support', kind: 'other', leadUserId: TL }, { id: TEAM_A, name: 'Accounts', kind: 'other', leadUserId: null }] }) },
      notifications: { notify: async (_t: string, n: Record<string, unknown>) => { notes.push(n); return { id: randomUUID() }; } },
      customers: {
        get: async (_t: string, id: string, o: { asUser?: string | null } = {}) => {
          if (o.asUser === SP2 && id === CUST) throw Object.assign(new Error('not found'), { status: 404 });   // a customer Sita does not see
          return id === CUST ? { id: CUST, code: 'CUS-00001', business_name: 'Sharma Traders', whatsapp_number: '+919811100001', email: 'sharma@traders.example.com' }
            : { id: CUST2, code: 'CUS-00002', business_name: 'Gupta Stores', whatsapp_number: '+919811100002', email: null };
        },
        list: async (_t: string, q: { whatsapp?: string }) => (q.whatsapp === '+919811100001' ? [{ id: CUST, code: 'CUS-00001', business_name: 'Sharma Traders', whatsapp_number: '+919811100001', email: null }] : [])
      },
      workspace: { get: async () => ({ displayName: 'Colloidal Paints' }) },
      call: async (app: string, path: string, o: { userId?: string; body: Record<string, unknown> }) => {
        calls.push({ app, path, userId: o.userId, body: o.body });
        if (app === 'whatsapp' && path === '/ticket_thread') return waConnected ? { connected: true, windowOpen: true, messages: [{ id: 'm1', direction: 'in', type: 'text', body: 'paint damaged', at: new Date().toISOString() }], templates: [] } : { connected: false };
        if (app === 'whatsapp' && path === '/ticket_send') return { id: randomUUID(), status: 'sent', error: null, preview: String(o.body.text ?? `template ${o.body.templateId}`), conversationId: randomUUID() };
        if (app === 'whatsapp' && path === '/ticket_templates') return { connected: true, data: [{ id: '111', name: 'rating_ask', language: 'en' }] };
        if (app === 'email' && path === '/ticket_threads') return { connected: true, threads: [], templates: [] };
        if (app === 'email' && path === '/ticket_send') return { sent: true, messageId: '<x@y>', threadId: randomUUID() };
        if (app === 'ai' && path === '/helpdesk_assist') return o.body.task === 'trends' ? { text: 'Mostly delivery delays (about 60%).' } : { text: 'Namaste! Hum dekh rahe hain.' };
        if (app === 'inventory') return { data: [] };
        throw new Error(`unexpected ${app}${path}`);
      }
    } as unknown as CoreClient;
    let clock = new Date('2026-12-19T09:00:00Z');
    const app = await buildHelpdeskApp({ corePublicKey: keys.publicKey, stores, core, now: () => clock, publicUrl: 'https://one.example.com' });
    cleanup.push(() => app.close());

    const token = (uid: string, perms: string[], vis?: string[] | '*', vsw: string[] = []) =>
      signToken(keys.privateKey, { iss: 'core', aud: 'helpdesk', sub: `user:${uid}`, tid: T, uid, perms, ...(vis ? { vis: { helpdesk: vis === '*' ? '*' : packVisible(vis) } } : {}), vsw, mode: 'full' });
    const OWN = token(OWNER, ['*']);
    const TLT = token(TL, ['helpdesk.read', 'helpdesk.write', 'helpdesk.assign', 'ai.use', 'comms.send'], [TL, SP1, SP2]);
    const AG1 = token(SP1, ['helpdesk.read', 'helpdesk.write', 'ai.use', 'comms.send', 'email.send'], [SP1]);
    const AG2 = token(SP2, ['helpdesk.read', 'helpdesk.write'], [SP2]);
    const as = (tok: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object | string) => app.inject({ method, url, payload, headers: { 'x-crm-internal': tok } });
    const op = (name: string, payload: object, scope: string, uid?: string, perms: string[] = []) => app.inject({ method: 'POST', url: `/_api/${name}`, payload,
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'helpdesk', sub: uid ? 'app:whatsapp' : 'core', tid: T, scopes: [scope], ...(uid ? { uid, perms, vis: { helpdesk: packVisible([uid]) } } : {}), mode: 'full' }) } });
    const ev = (type: string, payload: object) => app.inject({ method: 'POST', url: '/_events', payload: { eventId: randomUUID(), tenantId: T, type, source: type.split('.')[0] === 'order' ? 'inventory' : 'whatsapp', payload },
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'helpdesk', sub: 'core', tid: T, mode: 'full' }) } });

    // ---- categories with SLA from the start; only managers change settings; the Support team handles quality
    const meta = (await as(OWN, 'GET', '/meta')).json();
    assert.deepEqual(meta.categories.map((c: { key: string }) => c.key), ['delivery', 'quality', 'billing', 'return', 'question', 'other']);
    assert.equal((await as(AG1, 'GET', '/meta')).json().settings, null);
    assert.equal((await as(AG1, 'PUT', '/settings', { closeAfterDays: 2 })).statusCode, 403);
    const cats = meta.categories.map((c: { key: string; label: string; firstReplyHours: number; solveHours: number }) => ({ key: c.key, label: c.label, firstReplyHours: c.firstReplyHours, solveHours: c.solveHours, teamId: c.key === 'quality' ? TEAM_S : null }));
    assert.equal((await as(OWN, 'PUT', '/categories', cats.map((c: Record<string, unknown>) => (c.key === 'billing' ? { ...c, solveHours: 1, firstReplyHours: 4 } : c)))).json().error.code, 'bad_sla');
    assert.equal((await as(OWN, 'PUT', '/categories', cats)).statusCode, 200);
    assert.equal((await as(OWN, 'PUT', '/settings', { csatTemplateId: '111', reviewEnabled: true, reviewLink: 'https://g.page/r/colloidal', whatsappKeywords: ['complaint'], mailWords: ['damaged'] })).statusCode, 200);

    // ---- by hand: the agent keeps the ticket they open; SLA from the category; the customer must be one they see
    const t1 = await as(AG1, 'POST', '/tickets', { title: 'Late delivery of 20 L', customerId: CUST, category: 'delivery', orderId: ORDER, orderNo: 'ORD-00007' });
    assert.equal(t1.statusCode, 201, t1.body);
    const k1 = t1.json().ticket;
    assert.deepEqual([k1.number, k1.assigned_user_id, k1.customer_name, k1.phone, k1.status, k1.sla.state], ['TK-00001', SP1, 'Sharma Traders', '+919811100001', 'new', 'on_time']);
    assert.equal(new Date(k1.first_reply_due).getTime() - clock.getTime(), 4 * 3600_000);
    assert.equal((await as(AG2, 'POST', '/tickets', { title: 'x', customerId: CUST })).statusCode, 404);
    assert.equal((await as(AG1, 'POST', '/tickets', { title: 'x', customerName: 'Walk-in', assignedUserId: SP2 })).statusCode, 403);   // needs helpdesk.assign

    // ---- the category's team in turn (the TL hands out, does not get them); the bell for the one who gets it
    const q1 = (await as(OWN, 'POST', '/tickets', { title: 'Paint peeling', customerId: CUST2, category: 'quality' })).json().ticket;
    const q2 = (await as(OWN, 'POST', '/tickets', { title: 'Colour mismatch', customerId: CUST2, category: 'quality' })).json().ticket;
    assert.deepEqual([q1.assigned_user_id, q2.assigned_user_id].sort(), [SP1, SP2].sort());
    const qa = [q1, q2].find((x) => x.assigned_user_id === SP1)!, qb = [q1, q2].find((x) => x.assigned_user_id === SP2)!;
    assert.ok(notes.some((n) => n.userId === q1.assigned_user_id && String(n.title).includes('Paint peeling')));
    // a rule wins over the category's team: billing → Accounts
    assert.equal((await as(OWN, 'POST', '/rules', { name: 'Billing to accounts', conditions: { categories: ['billing'] }, teamId: TEAM_A, method: 'least_load' })).statusCode, 201);
    const b1 = (await as(OWN, 'POST', '/tickets', { title: 'Wrong GST', customerName: 'Mehta', phone: '9822200003', category: 'billing' })).json().ticket;
    assert.equal(b1.assigned_user_id, ACC);
    const un = (await as(OWN, 'POST', '/tickets', { title: 'General question', customerName: 'Walk-in', category: 'question' })).json().ticket;
    assert.equal(un.assigned_user_id, null);

    // ---- who sees what: own only; the TL their team; unassigned only with the switch
    const ids = (tok: string) => as(tok, 'GET', '/tickets?limit=50').then((r) => r.json().data.map((x: { id: string }) => x.id));
    assert.ok(!(await ids(AG2)).includes(k1.id));
    assert.equal((await as(AG2, 'GET', `/tickets/${k1.id}`)).statusCode, 404);
    assert.equal((await as(AG2, 'PATCH', `/tickets/${k1.id}`, { status: 'resolved' })).statusCode, 404);
    assert.ok((await ids(TLT)).includes(k1.id) && !(await ids(TLT)).includes(un.id));
    assert.ok((await ids(token(TL, ['helpdesk.read'], [TL, SP1, SP2], ['helpdesk_unassigned']))).includes(un.id));
    assert.equal((await as(TLT, 'PATCH', `/tickets/${un.id}`, { assignedUserId: ACC })).statusCode, 404);     // not seen
    assert.equal((await as(TLT, 'PATCH', `/tickets/${q1.id}`, { assignedUserId: ACC })).statusCode, 403);    // not in their team

    // ---- replies from the ticket page: WhatsApp (the WhatsApp app keeps its rules), email; the first reply counts for the SLA
    const comms = (await as(AG1, 'GET', `/tickets/${k1.id}/comms`)).json();
    assert.equal(comms.whatsapp.connected, true);
    assert.equal(comms.values['customer.name'], 'Sharma Traders');
    const wa = await as(AG1, 'POST', `/tickets/${k1.id}/whatsapp`, { text: 'Kal tak pahunch jayega.' });
    assert.equal(wa.statusCode, 200, wa.body);
    const sendCall = calls.filter((c) => c.path === '/ticket_send').at(-1)!;
    assert.deepEqual([sendCall.app, sendCall.userId, sendCall.body.phone, sendCall.body.ticketId], ['whatsapp', SP1, '+919811100001', k1.id]);
    let k1v = (await as(AG1, 'GET', `/tickets/${k1.id}`)).json();
    assert.equal(k1v.status, 'open');
    assert.ok(k1v.first_replied_at);
    assert.ok(k1v.activities.some((a: { kind: string; body: string }) => a.kind === 'whatsapp' && a.body === 'Kal tak pahunch jayega.'));
    const em = await as(AG1, 'POST', `/tickets/${k1.id}/email`, { text: 'Details attached soon.' });
    assert.equal(em.statusCode, 200, em.body);
    assert.equal(calls.filter((c) => c.path === '/ticket_send' && c.app === 'email').at(-1)!.body.subject, '[TK-00001] Late delivery of 20 L');
    assert.equal((await as(AG2, 'POST', `/tickets/${qb.id}/whatsapp`, { text: 'x' })).statusCode, 200);       // their own ticket
    assert.equal((await as(OWN, 'POST', `/tickets/${qa.id}/notes`, { body: 'Check the batch number' })).statusCode, 200);   // a note is not a reply

    // ---- WhatsApp: a message of a customer with an open ticket goes on it; a keyword opens a new one; "Make ticket"
    await ev('whatsapp.message_in', { customerId: CUST, customerName: 'Sharma Traders', phone: '+919811100001', text: 'Abhi tak nahi aaya', messageId: 'wamid.1', conversationId: randomUUID() });
    k1v = (await as(OWN, 'GET', `/tickets/${k1.id}`)).json();
    assert.ok(k1v.activities.some((a: { kind: string; body: string }) => a.kind === 'customer' && a.body === 'Abhi tak nahi aaya'));
    await ev('whatsapp.message_in', { customerId: null, customerName: 'New Shop', phone: '+919811100009', text: 'hello', messageId: 'wamid.2' });
    await ev('whatsapp.message_in', { customerId: null, customerName: 'New Shop', phone: '+919811100009', text: 'I have a complaint: tin was leaking', messageId: 'wamid.3' });
    const kw = (await as(OWN, 'GET', '/tickets?q=leaking')).json().data;
    assert.deepEqual([kw.length, kw[0]?.source, kw[0]?.phone], [1, 'whatsapp', '+919811100009']);
    await ev('whatsapp.message_in', { customerId: null, customerName: 'New Shop', phone: '+919811100009', text: 'I have a complaint: tin was leaking', messageId: 'wamid.3' });   // same message again
    assert.equal((await as(OWN, 'GET', '/tickets?q=leaking')).json().total, 1);
    const fw = await op('from_whatsapp', { phone: '+919811100010', name: 'Verma', text: 'Need a bill copy', messageId: 'wamid.4' }, 'helpdesk:create', SP2, ['helpdesk.write']);
    assert.equal(fw.statusCode, 200, fw.body);
    assert.equal((await as(AG2, 'GET', `/tickets/${fw.json().ticket.id}`)).json().assigned_user_id, SP2);
    assert.equal((await op('from_whatsapp', { phone: '+919811100010', text: 'x' }, 'helpdesk:create', SP2, ['helpdesk.read'])).statusCode, 403);

    // ---- email: words in the subject open a ticket; the same sender again goes on it; a mail without the words: nothing
    assert.deepEqual((await op('mail_rules', {}, 'helpdesk:mail')).json(), { enabled: true, words: ['damaged'] });
    assert.equal((await op('mail_in', { from: { address: 'buyer@shop.example.com', name: 'Buyer' }, subject: 'Order 12 arrived', text: 'thanks', messageId: '<a1>' }, 'helpdesk:mail')).json().status, 'no_rule');
    const m1 = (await op('mail_in', { from: { address: 'Buyer@Shop.example.com', name: 'Buyer' }, subject: 'Damaged tins in order 12', text: '3 tins dented', messageId: '<a2>' }, 'helpdesk:mail')).json();
    assert.equal(m1.status, 'created');
    assert.equal((await op('mail_in', { from: { address: 'buyer@shop.example.com', name: 'Buyer' }, subject: 'Re: Damaged tins', text: 'photos attached', messageId: '<a3>' }, 'helpdesk:mail')).json().status, 'added');

    // ---- the public form: honeypot (nothing saved), per-IP limit, a ticket on the known customer
    const f = (await as(OWN, 'POST', '/forms', { name: 'Support form' })).json();
    assert.match(f.link, /^https:\/\/one\.example\.com\/api\/public\/helpdesk\/.+\/form\//);
    assert.match((await op('form_page', { formId: f.id, action: f.link }, 'helpdesk:inbound')).json().html, /What is the problem\?/);
    const before = (await as(OWN, 'GET', '/tickets?limit=500')).json().total;
    assert.equal((await op('form_submit', { formId: f.id, fields: { name: 'Bot', phone: '9811100001', message: 'spam', website: 'http://x' }, ip: '1.1.1.1' }, 'helpdesk:inbound')).json().spam, true);
    const fs = await op('form_submit', { formId: f.id, fields: { name: 'Sharma', phone: '98111 00001', message: 'Wrong shade delivered', category: 'quality' }, ip: '1.1.1.2' }, 'helpdesk:inbound');
    assert.match(fs.json().html, /TK-\d{5}/);
    const ft = (await as(OWN, 'GET', '/tickets?q=Wrong shade')).json().data[0];
    assert.deepEqual([ft.source, ft.customer_id, ft.category], ['form', CUST, 'quality']);
    assert.equal((await as(OWN, 'GET', '/tickets?limit=500')).json().total, before + 1);
    for (let i = 0; i < 5; i++) await op('form_submit', { formId: f.id, fields: { name: 'X', phone: '9811100099', message: `m${i}` }, ip: '1.1.1.3' }, 'helpdesk:inbound');
    assert.equal((await op('form_submit', { formId: f.id, fields: { name: 'X', phone: '9811100099', message: 'm5' }, ip: '1.1.1.3' }, 'helpdesk:inbound')).json().error.code, 'rate_limited');

    // ---- CSAT: solved → the rating question goes on WhatsApp (the chosen template); a bad answer opens a ticket
    const solved = await as(AG1, 'PATCH', `/tickets/${k1.id}`, { status: 'resolved' });
    assert.equal(solved.json().status, 'resolved');
    const ask = calls.filter((c) => c.path === '/ticket_send' && c.body.templateId === '111').at(-1)!;
    assert.deepEqual([ask.body.phone, (ask.body.fill as Record<string, string>)['ticket.number'], (ask.body.fill as Record<string, string>)['business.name']], ['+919811100001', 'TK-00001', 'Colloidal Paints']);
    assert.equal((await as(AG1, 'PATCH', `/tickets/${k1.id}`, { status: 'open' })).json().reopened, 1);
    await as(AG1, 'PATCH', `/tickets/${k1.id}`, { status: 'resolved' });
    assert.equal(calls.filter((c) => c.path === '/ticket_send' && c.body.templateId === '111' && c.body.ticketId === k1.id).length, 1);   // asked once per ticket
    await ev('whatsapp.message_in', { customerId: CUST, customerName: 'Sharma Traders', phone: '+919811100001', text: '2 - bahut der hui', messageId: 'wamid.5' });
    const fbList = (await as(OWN, 'GET', '/feedback')).json().data;
    const fb1 = fbList.find((x: { ticketId: string }) => x.ticketId === k1.id);
    assert.deepEqual([fb1.status, fb1.rating, fb1.comment], ['answered', 2, 'bahut der hui']);
    const bad = (await as(OWN, 'GET', `/tickets/${fb1.followupTicketId}`)).json();
    assert.deepEqual([bad.source, bad.priority, bad.category, bad.customer_id], ['feedback', 'high', 'quality', CUST]);

    // ---- an order delivered: a rating question for the customer; a good answer → the Google review link
    await ev('order.status_changed', { orderId: randomUUID(), from: 'dispatched', to: 'delivered', customerId: CUST2, orderNo: 'ORD-00009' });
    await ev('order.status_changed', { orderId: randomUUID(), from: 'confirmed', to: 'dispatched', customerId: CUST2, orderNo: 'ORD-00010' });   // not delivered: nothing
    let tk = await op('tick', {}, 'helpdesk:tick');
    assert.equal(tk.statusCode, 200, tk.body);
    assert.ok(calls.some((c) => c.path === '/ticket_send' && c.body.phone === '+919811100002' && c.body.templateId === '111'));
    await ev('whatsapp.message_in', { customerId: CUST2, customerName: 'Gupta Stores', phone: '+919811100002', text: '5', messageId: 'wamid.6' });
    await op('tick', {}, 'helpdesk:tick');
    assert.ok(calls.some((c) => c.path === '/ticket_send' && c.body.phone === '+919811100002' && String(c.body.text).includes('https://g.page/r/colloidal')));
    assert.equal((await as(OWN, 'GET', '/feedback')).json().data.filter((x: { kind: string; orderNo: string; rating: number }) => x.kind === 'order' && x.orderNo === 'ORD-00009' && x.rating === 5).length, 1);

    // ---- SLA: a ticket past its first-reply time is late; the owner and the person above are told once; solved long ago → closed
    clock = new Date(clock.getTime() + 5 * 3600_000);
    notes.length = 0;
    tk = await op('tick', {}, 'helpdesk:tick');
    assert.ok(tk.json().escalated >= 1, tk.body);
    const qav = (await as(OWN, 'GET', `/tickets/${qa.id}`)).json();
    assert.deepEqual([qav.sla_breached, qav.sla.state], [true, 'breached']);
    assert.ok(notes.some((n) => n.kind === 'ticket_escalation' && n.userId === TL && String(n.link).includes(qa.id)));
    assert.equal((await as(OWN, 'GET', `/tickets/${qb.id}`)).json().sla.state, 'on_time');                  // answered in time; solve time not up yet
    const late = (await as(OWN, 'GET', '/tickets?breached=1&open=1&limit=50')).json().data.map((x: { id: string }) => x.id);
    assert.ok(late.includes(qa.id) && !late.includes(qb.id));
    notes.length = 0;
    await op('tick', {}, 'helpdesk:tick');
    assert.ok(!notes.some((n) => n.kind === 'ticket_escalation' && String(n.link).includes(qa.id)));       // once
    clock = new Date(clock.getTime() + 8 * 86400_000);
    tk = await op('tick', {}, 'helpdesk:tick');
    assert.equal((await as(OWN, 'GET', `/tickets/${k1.id}`)).json().status, 'closed');
    assert.ok(tk.json().expired >= 0);

    // ---- AI help: the person's own scope and key; a ticket they do not see is refused before the AI is asked
    const ai = await as(AG1, 'POST', `/tickets/${qa.id}/ai`, { task: 'reply', language: 'hinglish' });
    assert.equal(ai.statusCode, 200, ai.body);
    assert.equal(calls.filter((c) => c.path === '/helpdesk_assist').at(-1)!.userId, SP1);
    const n0 = calls.filter((c) => c.path === '/helpdesk_assist').length;
    assert.equal((await as(AG1, 'POST', `/tickets/${un.id}/ai`, { task: 'summary' })).statusCode, 404);
    assert.equal(calls.filter((c) => c.path === '/helpdesk_assist').length, n0);
    assert.equal((await as(AG2, 'POST', `/tickets/${qb.id}/ai`, { task: 'summary' })).statusCode, 403);   // no ai.use
    assert.match((await as(OWN, 'POST', '/dashboard/ai', { days: 30 })).json().text, /delivery/);

    // ---- dashboard (the person's scope)
    const d = (await as(OWN, 'GET', '/dashboard')).json();
    assert.ok(d.created >= 8 && d.open >= 1, JSON.stringify(d));
    assert.equal(d.csat.answers, 2);
    assert.equal(d.csat.average, 3.5);
    assert.equal(d.unhappy.length, 1);
    const d1 = (await as(AG1, 'GET', '/dashboard')).json();
    assert.ok(d1.created < d.created);
    assert.equal((await op('count', {}, 'helpdesk:read')).statusCode, 200);

    // ---- WhatsApp not connected: the ticket page says so (not an error)
    waConnected = false;
    assert.equal((await as(OWN, 'GET', `/tickets/${q1.id}/comms`)).json().whatsapp.connected, false);
  });
}

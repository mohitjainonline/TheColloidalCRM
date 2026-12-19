// WhatsApp from a lead's page (Leads app, 2026-12-17), on every engine: the lead's chat by number (marked with the
// lead in the inbox), free text only inside the 24-hour window, an approved template outside it (values given, the
// blanks checked), MARKETING only to a number that wrote, STOP from a number that is not a customer respected, no
// "not registered" auto-reply on a lead's chat, and a business without WhatsApp told plainly. Core and Meta are stand-ins.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { generateKeyPair, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines, userToken } from '@crm/app-sdk/testing';
import { buildStores, buildWhatsAppApp } from './app.js';
import type { MetaTemplate, TemplateApi } from './templates.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);

for (const eng of engines) {
  test(`WhatsApp lead chat on ${eng.name}: by number, 24h window, template, STOP, marketing, inbox label`, { skip: eng.skip }, async () => {
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const run = randomUUID().slice(0, 8);
    const T = `T-lc-${run}`, NOWA = `T-nowa-${run}`;
    const WABA = '3333' + String(Date.now()).slice(-9), WA = randomUUID();
    const LEAD = randomUUID(), LEAD2 = randomUUID();
    const core = {
      customers: { list: async () => [], get: async () => { throw new Error('no customers here'); } },
      connections: { list: async (t: string) => (t === T ? [{ id: randomUUID(), provider: 'meta_whatsapp', secrets: { accessToken: 'EAAB-lc' }, config: { waAccountId: WA, wabaId: WABA, phoneNumberId: '333', displayPhone: '+91 98100 33333' } }] : []) },
      workspace: { get: async () => ({ currency: 'INR', displayName: 'Colloidal Paints' }) },
      notifications: { notify: async () => ({ id: randomUUID() }) },
      products: { list: async () => [] },
      call: async () => { throw new Error('unexpected'); }
    } as unknown as CoreClient;
    const meta: MetaTemplate[] = [
      { id: '81001', name: 'lead_hello', language: 'en', category: 'UTILITY', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hello {{1}}, thanks for asking about {{2}}. {{3}} team' }] },
      { id: '81002', name: 'lead_offer', language: 'en', category: 'MARKETING', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hi {{1}}, 10% off this week.' }] },
      { id: '81003', name: 'lead_pending', language: 'en', category: 'UTILITY', status: 'PENDING', components: [{ type: 'BODY', text: 'Pending {{1}}' }] }];
    const api: TemplateApi = { list: async () => meta, create: async () => ({ id: '1', status: 'PENDING', category: 'UTILITY' }), edit: async () => {}, remove: async () => {} };
    const sentText: { to: string; body: string }[] = [], sentTpl: { to: string; name: string; components: any[] }[] = [];
    const app = await buildWhatsAppApp({ corePublicKey: keys.publicKey, stores, core, templateApi: api,
      sender: { sendText: async (a) => { sentText.push({ to: a.to, body: a.body }); return { messageId: `wamid.t.${randomUUID()}` }; },
        sendTemplate: async (a) => { sentTpl.push({ to: a.to, name: a.template.name, components: a.template.components as any[] }); return { messageId: `wamid.tpl.${randomUUID()}` }; } } });
    cleanup.push(() => app.close());
    // the Leads app's calls (scope whatsapp:lead, the person signed in)
    const op = (tid: string, name: string, body: object, perms = ['comms.send', 'leads.write']) => app.inject({ method: 'POST', url: `/_api/${name}`, payload: body,
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'whatsapp', sub: 'app:leads', tid, uid: 'sales-1', perms, scopes: ['whatsapp:lead'], mode: 'full' }) } });
    const inbound = async (body: object) => {
      const r = await app.inject({ method: 'POST', url: '/_api/inbound', payload: body, headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'whatsapp', sub: 'core', tid: T, mode: 'full', scopes: ['whatsapp:inbound'] }) } });
      assert.equal(r.statusCode, 200, r.body); return r.json();
    };
    const owner = (method: 'GET' | 'POST', url: string) => app.inject({ method, url, headers: { 'x-crm-internal': userToken(keys.privateKey, { app: 'whatsapp', tenantId: T, perms: ['*'], userId: 'owner-1' }) } });
    await owner('GET', '/templates');   // the approved templates come in from "Meta"

    const ref = { phone: '+919811100099', leadId: LEAD, leadName: 'Mehta Builders' };
    // no WhatsApp connected: said plainly
    assert.deepEqual((await op(NOWA, 'lead_thread', ref)).json(), { connected: false });
    // a lead who never wrote: no chat yet, only templates; free text refused (outside the window)
    let th = (await op(T, 'lead_thread', ref)).json();
    assert.deepEqual([th.connected, th.conversationId, th.windowOpen, th.optedOut, th.wrote], [true, null, false, false, false]);
    assert.deepEqual(th.templates.map((t: { name: string }) => t.name).sort(), ['lead_hello', 'lead_offer']);
    assert.deepEqual(th.templates.find((t: { name: string }) => t.name === 'lead_hello').slots.map((s: { key: string }) => s.key), ['body.1', 'body.2', 'body.3']);
    let r = await op(T, 'lead_send', { ...ref, text: 'Hello!' });
    assert.deepEqual([r.statusCode, r.json().error.code], [422, 'outside_24h_window']);
    // a template: every blank filled, else refused; sent to the number; the chat is opened and marked with the lead
    r = await op(T, 'lead_send', { ...ref, templateId: '81001', values: { 'body.1': 'Mehta Builders' } });
    assert.deepEqual([r.statusCode, r.json().error.code], [422, 'template_values_missing']);
    r = await op(T, 'lead_send', { ...ref, templateId: '81001', values: { 'body.1': 'Mehta Builders', 'body.2': 'exterior paint', 'body.3': 'Colloidal Paints' } });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().status, 'sent');
    assert.equal(r.json().preview, 'Hello Mehta Builders, thanks for asking about exterior paint. Colloidal Paints team');
    assert.deepEqual([sentTpl.at(-1)!.to, sentTpl.at(-1)!.name], ['919811100099', 'lead_hello']);
    // offers only to a number that wrote; a template still in review is refused
    assert.equal((await op(T, 'lead_send', { ...ref, templateId: '81002', values: { 'body.1': 'x' } })).json().error.code, 'no_marketing_consent');
    assert.equal((await op(T, 'lead_send', { ...ref, templateId: '81003', values: { 'body.1': 'x' } })).json().error.code, 'template_not_approved');
    // sending needs comms.send
    assert.equal((await op(T, 'lead_send', { ...ref, templateId: '81001', values: { 'body.1': 'a', 'body.2': 'b', 'body.3': 'c' } }, ['leads.write'])).statusCode, 403);

    // the lead writes back: no "not registered" auto-reply on a lead's chat; the window opens; free text goes
    const before = sentText.length;
    await inbound({ messages: [{ id: `wamid.in.${randomUUID()}`, from: '919811100099', waAccountId: WA, type: 'text', text: 'Please send the rate list' }] });
    assert.equal(sentText.length, before, 'auto-reply sent to a lead');
    th = (await op(T, 'lead_thread', ref)).json();
    assert.deepEqual([th.windowOpen, th.wrote], [true, true]);
    assert.deepEqual(th.messages.map((m: { direction: string }) => m.direction), ['out', 'in']);
    r = await op(T, 'lead_send', { ...ref, text: 'Sending it now 🙏' });
    assert.deepEqual([r.statusCode, r.json().status], [200, 'sent']);
    assert.equal(sentText.at(-1)!.body, 'Sending it now 🙏');
    // now that they wrote, offers may go
    assert.equal((await op(T, 'lead_send', { ...ref, templateId: '81002', values: { 'body.1': 'Mehta' } })).statusCode, 200);
    // the inbox shows whose chat it is
    const convs = (await owner('GET', '/conversations')).json().data;
    assert.equal(convs.find((c: { contact_address: string }) => c.contact_address === '+919811100099').lead_name, 'Mehta Builders');

    // STOP from a number that is not a customer: kept for the number; nothing more goes, text or template
    const ref2 = { phone: '+919822200088', leadId: LEAD2, leadName: 'Quiet Lead' };
    await inbound({ messages: [{ id: `wamid.in.${randomUUID()}`, from: '919822200088', waAccountId: WA, type: 'text', text: 'STOP' }] });
    assert.equal((await op(T, 'lead_thread', ref2)).json().optedOut, true);
    assert.equal((await op(T, 'lead_send', { ...ref2, text: 'hi' })).json().error.code, 'customer_opted_out');
    assert.equal((await op(T, 'lead_send', { ...ref2, templateId: '81001', values: { 'body.1': 'a', 'body.2': 'b', 'body.3': 'c' } })).json().error.code, 'customer_opted_out');
    // START lets messages go again
    await inbound({ messages: [{ id: `wamid.in.${randomUUID()}`, from: '919822200088', waAccountId: WA, type: 'text', text: 'START' }] });
    assert.equal((await op(T, 'lead_thread', ref2)).json().optedOut, false);

    // the Helpdesk app (N10, scope whatsapp:ticket): the same chat without marking it as a lead's; an automatic rating
    // question fills the template's blanks by itself (name, then ticket number, then business)
    const opT = (name: string, body: object) => app.inject({ method: 'POST', url: `/_api/${name}`, payload: body,
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'whatsapp', sub: 'app:helpdesk', tid: T, scopes: ['whatsapp:ticket'], mode: 'full' }) } });
    const tref = { phone: '+919833300077', ticketId: randomUUID(), ticketTitle: 'Tin leaking' };
    await inbound({ messages: [{ id: `wamid.in.${randomUUID()}`, from: '919833300077', waAccountId: WA, type: 'text', text: 'tin leaking' }] });
    assert.equal((await opT('ticket_thread', tref)).json().windowOpen, true);
    const tq = await opT('ticket_send', { ...tref, templateId: '81001', fill: { 'customer.name': 'Sharma Traders', 'ticket.number': 'TK-00009', 'order.number': '', 'business.name': 'Colloidal Paints' } });
    assert.equal(tq.statusCode, 200, tq.body);
    assert.equal(tq.json().preview, 'Hello Sharma Traders, thanks for asking about TK-00009. Colloidal Paints team');
    const tconv = (await owner('GET', '/conversations')).json().data.find((c: { contact_address: string }) => c.contact_address === '+919833300077');
    assert.equal(tconv.lead_name, null);
    assert.equal((await opT('ticket_templates', {})).json().data.some((x: { id: string }) => x.id === '81001'), true);
    assert.equal((await opT('ticket_send', { ...tref, text: 'x', templateId: '81001' })).statusCode, 400);
  });
}

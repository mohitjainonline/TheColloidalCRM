// Lead page actions (2026-12-17) on every engine: what the page knows (call / WhatsApp / email, each "not connected"
// when that app is missing), click-to-call through Exotel (the official Connect Two Numbers request, the per-call
// status callback with its secret, the result on the timeline), a call logged by hand, WhatsApp and email sent through
// those apps (the lead's number / address, the person signed in, the timeline), the AI call note, and the scope: a
// person who does not see the lead can neither read its messages nor act on it. Core, Exotel and the apps are stand-ins.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HttpError, generateKeyPair, packVisible, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines } from '@crm/app-sdk/testing';
import { buildLeadsApp, buildStores } from './app.js';
import { exotelStatus, outcomeOf } from './comms.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);

test('Exotel status callback: JSON or form, talk time and recording; outcomes', () => {
  const j = exotelStatus(JSON.stringify({ CallSid: 'abc', Status: 'completed', RecordingUrl: 'https://s3.example/rec.mp3', ConversationDuration: 320, EventType: 'terminal' }), 'application/json');
  assert.deepEqual(j, { ref: 'abc', status: 'completed', durationSec: 320, recordingUrl: 'https://s3.example/rec.mp3' });
  const f = exotelStatus('CallSid=xyz&Status=no-answer&RecordingUrl=', 'multipart/form-data');
  assert.deepEqual([f.ref, f.status, f.recordingUrl], ['xyz', 'no-answer', null]);
  assert.equal(exotelStatus('{"Status":"completed","RecordingUrl":"javascript:alert(1)"}', null).recordingUrl, null);
  assert.deepEqual([outcomeOf('completed', 320), outcomeOf('completed', 0), outcomeOf('busy', null), outcomeOf('no-answer', null), outcomeOf('failed', null)], ['connected', 'no_answer', 'busy', 'no_answer', 'failed']);
});

const OWNER = randomUUID(), SP1 = randomUUID(), SP2 = randomUUID();

for (const eng of engines) {
  test(`lead page actions on ${eng.name}: comms, click-to-call, call log, WhatsApp, email, AI note, scope`, { skip: eng.skip }, async () => {
    const T = `T-acts-${eng.name}-${randomUUID().slice(0, 6)}`;
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const calls: { app: string; path: string; userId?: string; body: Record<string, unknown> }[] = [];
    let haveWhatsApp = true; let waReply: Record<string, unknown> | HttpError = { id: 'wm-1', status: 'sent', error: null, preview: 'Hello Mehta', conversationId: 'conv-1' };
    const core = {
      team: { list: async () => ({ members: [
        { userId: OWNER, name: 'Owner', role: 'owner', reportsTo: null, teamIds: [], active: true },
        { userId: SP1, name: 'Ravi', role: 'salesperson', reportsTo: OWNER, teamIds: [], active: true },
        { userId: SP2, name: 'Sita', role: 'salesperson', reportsTo: OWNER, teamIds: [], active: true }], teams: [] }) },
      vault: { seal: async (_t: string, ref: string, v: string) => `sealed:${ref}:${Buffer.from(v).toString('base64')}`,
        open: async (_t: string, ref: string, s: string) => { assert.ok(s.startsWith(`sealed:${ref}:`), 'opened with another ref'); return Buffer.from(s.split(':').pop()!, 'base64').toString(); } },
      notifications: { notify: async () => ({ id: randomUUID() }) },
      customers: { create: async () => ({ id: randomUUID(), code: 'CUS-1' }) },
      workspace: { get: async () => ({ displayName: 'Colloidal Paints' }) },
      facebookPages: { list: async () => ({ data: [] }) },
      call: async (app: string, path: string, o: { userId?: string; body: Record<string, unknown> }) => {
        calls.push({ app, path, userId: o.userId, body: o.body });
        if (app === 'whatsapp') {
          if (!haveWhatsApp) throw new HttpError(403, 'app_not_subscribed', 'This workspace does not have WhatsApp Business');
          if (path === '/lead_thread') return { connected: true, conversationId: 'conv-1', windowOpen: false, optedOut: false, wrote: true, messages: [{ id: 'wm-in', direction: 'in', type: 'text', body: 'Rate please', status: 'delivered', at: '2026-12-17T08:00:00Z', byUser: null }], templates: [] };
          if (path === '/lead_send') { if (waReply instanceof HttpError) throw waReply; return waReply; }
        }
        if (app === 'email') {
          if (path === '/lead_threads') return { connected: true, mailbox: 'sales@colloidal.example', threads: [{ id: 'th-1', subject: 'Quote', lastDate: '2026-12-17T07:00:00Z', messageCount: 1, messages: [{ id: 'em-1', messageId: '<m1@x>', subject: 'Quote', date: '2026-12-17T07:00:00Z', snippet: 'Need a quote', outgoing: false }] }], templates: [{ id: randomUUID(), name: 'Rate list' }] };
          if (path === '/lead_send') return { sent: true, messageId: '<sent-1@colloidal.example>', threadId: 'th-1' };
          if (path === '/lead_fill') return { subject: `Rates for ${(o.body.values as Record<string, string>)['customer.name']}`, body: 'Hello', missing: [] };
        }
        if (app === 'ai' && path === '/lead_assist') return { text: 'Wants 200 L.\nNext step: send rates today.' };
        throw new Error(`unexpected ${app}${path}`);
      }
    } as unknown as CoreClient;
    const exo: { url: string; auth: string; form: URLSearchParams }[] = [];
    let exoMode: 'ok' | 'bad' = 'ok';
    const fetchImpl = (async (url: string, init: RequestInit) => {
      exo.push({ url: String(url), auth: String((init.headers as Record<string, string>).authorization), form: new URLSearchParams(String(init.body)) });
      if (exoMode === 'bad') return new Response(JSON.stringify({ RestException: { Status: 401, Message: 'Authentication failed. Verify your API key and token.' } }), { status: 401 });
      return new Response(JSON.stringify({ Call: { Sid: 'exo-sid-1', Status: 'in-progress' } }), { status: 200 });
    }) as unknown as typeof fetch;
    const app = await buildLeadsApp({ corePublicKey: keys.publicKey, stores, core, fetchImpl, publicUrl: 'https://one.example.com' });
    cleanup.push(() => app.close());
    const token = (uid: string, perms: string[], vis?: string[]) => signToken(keys.privateKey, { iss: 'core', aud: 'leads', sub: `user:${uid}`, tid: T, uid, perms, ...(vis ? { vis: { leads: packVisible(vis) } } : {}), mode: 'full' });
    const OWN = token(OWNER, ['*']);
    const AG1 = token(SP1, ['leads.read', 'leads.write', 'comms.send', 'email.send', 'ai.use'], [SP1]);
    const AG2 = token(SP2, ['leads.read', 'leads.write', 'comms.send', 'email.send'], [SP2]);
    const as = (tok: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, payload, headers: { 'x-crm-internal': tok } });
    const op = (name: string, payload: object) => app.inject({ method: 'POST', url: `/_api/${name}`, payload, headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'leads', sub: 'core', tid: T, scopes: ['leads:inbound'], mode: 'full' }) } });

    // a lead of Ravi's (SP1)
    const made = await as(OWN, 'POST', '/leads', { name: 'Mehta Builders', phone: '9811100099', email: 'mehta@builders.example.com', assignedUserId: SP1 });
    assert.equal(made.statusCode, 201, made.body);
    const L = made.json().lead.id as string;

    // ---- what the page knows: WhatsApp + email connected, no click-to-call yet; values from the lead + business
    let c = (await as(AG1, 'GET', `/leads/${L}/comms`)).json();
    assert.deepEqual([c.call.phone, c.call.clickToCall, c.whatsapp.connected, c.email.connected, c.email.mailbox], ['+919811100099', null, true, true, 'sales@colloidal.example']);
    assert.deepEqual(c.values.whatsapp, { 'customer.name': 'Mehta Builders', 'business.name': 'Colloidal Paints', 'product.name': '' });
    assert.deepEqual(calls.find((x) => x.path === '/lead_thread')!.body, { phone: '+919811100099', leadId: L, leadName: 'Mehta Builders' });
    assert.equal(calls.find((x) => x.path === '/lead_thread')!.userId, SP1);
    // WhatsApp app not added: "not connected", not an error
    haveWhatsApp = false;
    c = (await as(AG1, 'GET', `/leads/${L}/comms`)).json();
    assert.deepEqual(c.whatsapp, { connected: false, app: false });
    assert.equal((await as(AG1, 'POST', `/leads/${L}/whatsapp`, { text: 'hi' })).json().error.code, 'whatsapp_not_added');
    haveWhatsApp = true;

    // ---- scope: Sita does not see Ravi's lead → 404 everywhere, and no app is asked
    const before = calls.length;
    for (const [m, u, p] of [['GET', `/leads/${L}/comms`, undefined], ['POST', `/leads/${L}/call`, {}], ['POST', `/leads/${L}/call-log`, { outcome: 'connected' }], ['POST', `/leads/${L}/whatsapp`, { text: 'hi' }],
      ['POST', `/leads/${L}/email`, { subject: 's', text: 't' }], ['GET', `/leads/${L}/call-qr`, undefined]] as const)
      assert.equal((await as(AG2, m, u, p as object | undefined)).statusCode, 404, `${m} ${u}`);
    assert.equal(calls.length, before, 'an app was asked for a lead the person does not see');

    // ---- click-to-call: not set up → plain message; set up on the Exotel call source (manager only; key + token sealed)
    assert.equal((await as(AG1, 'POST', `/leads/${L}/call`, {})).json().error.code, 'no_dialer');
    const src = (await as(OWN, 'POST', '/sources', { kind: 'call', name: 'Calls (Exotel)', config: { provider: 'exotel' } })).json();
    const dial = { provider: 'exotel', subdomain: 'api.in.exotel.com', accountSid: 'colloidal1', callerId: '08047100000', apiKey: 'KEY-abc', apiToken: 'TOKEN-xyz', record: true };
    assert.equal((await as(AG1, 'POST', `/sources/${src.id}/dial`, dial)).statusCode, 403);
    assert.equal((await as(OWN, 'POST', `/sources/${src.id}/dial`, { ...dial, subdomain: 'evil.example.com' })).statusCode, 400);
    const d = await as(OWN, 'POST', `/sources/${src.id}/dial`, dial);
    assert.equal(d.statusCode, 200, d.body);
    assert.ok(!JSON.stringify((await as(OWN, 'GET', '/sources')).json()).includes('TOKEN-xyz'), 'the token came back');
    // the person's own phone rings first: asked once
    assert.equal((await as(AG1, 'POST', `/leads/${L}/call`, {})).json().error.code, 'no_my_phone');
    assert.equal((await as(AG1, 'PUT', '/me/phone', { phone: '98xx' })).statusCode, 400);
    assert.equal((await as(AG1, 'PUT', '/me/phone', { phone: '9822200011' })).json().phone, '+919822200011');
    c = (await as(AG1, 'GET', `/leads/${L}/comms`)).json();
    assert.deepEqual([c.call.clickToCall.provider, c.call.myPhone], ['exotel', '+919822200011']);
    const call = await as(AG1, 'POST', `/leads/${L}/call`, {});
    assert.equal(call.statusCode, 202, call.body);
    const req = exo.at(-1)!;
    assert.equal(req.url, 'https://api.in.exotel.com/v1/Accounts/colloidal1/Calls/connect');
    assert.equal(req.auth, `Basic ${Buffer.from('KEY-abc:TOKEN-xyz').toString('base64')}`);
    assert.deepEqual([req.form.get('From'), req.form.get('To'), req.form.get('CallerId'), req.form.get('Record'), req.form.get('StatusCallbackContentType')], ['+919822200011', '+919811100099', '08047100000', 'true', 'application/json']);
    const statusUrl = new URL(req.form.get('StatusCallback')!);
    assert.match(statusUrl.pathname, new RegExp(`^/api/public/leads/${T}/call/[0-9a-f-]{36}$`));
    const sessionId = statusUrl.pathname.split('/').pop()!, k = statusUrl.searchParams.get('k')!;
    let lead = (await as(AG1, 'GET', `/leads/${L}`)).json();
    assert.deepEqual([lead.activities[0].kind, lead.activities[0].detail.status, lead.activities[0].byUser], ['call', 'dialing', SP1]);
    // the status callback: a wrong secret / another call id is refused; the real one puts the result on the timeline
    assert.equal((await op('call_status', { sessionId, key: 'wrong', body: '{}' })).statusCode, 404);
    assert.equal((await op('call_status', { sessionId, key: k, contentType: 'application/json', body: JSON.stringify({ CallSid: 'someone-else', Status: 'completed' }) })).statusCode, 404);
    const st = await op('call_status', { sessionId, key: k, contentType: 'application/json', body: JSON.stringify({ CallSid: 'exo-sid-1', Status: 'completed', ConversationDuration: 320, RecordingUrl: 'https://s3.example/rec.mp3' }) });
    assert.equal(st.statusCode, 200, st.body);
    lead = (await as(AG1, 'GET', `/leads/${L}`)).json();
    assert.deepEqual([lead.activities[0].detail.outcome, lead.activities[0].detail.durationSec, lead.activities[0].detail.recordingUrl], ['connected', 320, 'https://s3.example/rec.mp3']);
    // Exotel refuses (wrong key): a plain message, the attempt marked failed
    exoMode = 'bad';
    const bad = await as(AG1, 'POST', `/leads/${L}/call`, {});
    assert.deepEqual([bad.statusCode, bad.json().error.code], [502, 'call_failed']);
    assert.match(bad.json().error.message, /Exotel did not accept/);
    lead = (await as(AG1, 'GET', `/leads/${L}`)).json();
    assert.equal(lead.activities[0].detail.status, 'failed');
    exoMode = 'ok';

    // ---- a call logged by hand: outcome, note, minutes, next follow-up
    const fu = '2026-12-20T10:00:00.000Z';
    assert.equal((await as(AG1, 'POST', `/leads/${L}/call-log`, { outcome: 'callback', note: 'Call after 5', durationMin: 2, nextFollowupAt: fu })).statusCode, 200);
    lead = (await as(AG1, 'GET', `/leads/${L}`)).json();
    assert.deepEqual([lead.activities[0].kind, lead.activities[0].detail.outcome, lead.activities[0].detail.durationSec, lead.activities[0].body], ['call', 'callback', 120, 'Call after 5']);
    assert.equal(new Date(lead.next_followup_at).toISOString(), fu);

    // ---- WhatsApp through the WhatsApp app: the lead's number and name, the person; on the timeline once
    const wa = await as(AG1, 'POST', `/leads/${L}/whatsapp`, { templateId: '81001', values: { 'body.1': 'Mehta Builders' } });
    assert.equal(wa.statusCode, 200, wa.body);
    const sent = calls.filter((x) => x.path === '/lead_send' && x.app === 'whatsapp').at(-1)!;
    assert.deepEqual([sent.body.phone, sent.body.leadId, sent.body.leadName, sent.body.templateId, sent.userId], ['+919811100099', L, 'Mehta Builders', '81001', SP1]);
    lead = (await as(AG1, 'GET', `/leads/${L}`)).json();
    assert.deepEqual([lead.activities[0].kind, lead.activities[0].body, lead.activities[0].detail.messageId], ['whatsapp', 'Hello Mehta', 'wm-1']);
    // WhatsApp's own refusal (outside the 24-hour window) reaches the person as it is; nothing logged
    waReply = new HttpError(422, 'outside_24h_window', 'More than 24 hours since this lead wrote: send an approved template instead.');
    const out = await as(AG1, 'POST', `/leads/${L}/whatsapp`, { text: 'hello' });
    assert.deepEqual([out.statusCode, out.json().error.code], [422, 'outside_24h_window']);
    assert.equal((await as(AG1, 'GET', `/leads/${L}`)).json().activities.filter((a: { kind: string }) => a.kind === 'whatsapp').length, 1);

    // ---- email through the Email app: a template filled with the lead's values; sent; on the timeline
    const fill = (await as(AG1, 'POST', `/leads/${L}/email/fill`, { templateId: randomUUID() })).json();
    assert.equal(fill.subject, 'Rates for Mehta Builders');
    const em = await as(AG1, 'POST', `/leads/${L}/email`, { subject: 'Rates', text: 'Please find the rates.', replyTo: randomUUID() });
    assert.equal(em.statusCode, 200, em.body);
    const es = calls.filter((x) => x.app === 'email' && x.path === '/lead_send').at(-1)!;
    assert.deepEqual([es.body.to, es.body.leadId, es.userId], [{ address: 'mehta@builders.example.com', name: 'Mehta Builders' }, L, SP1]);
    lead = (await as(AG1, 'GET', `/leads/${L}`)).json();
    assert.deepEqual([lead.activities[0].kind, lead.activities[0].detail.messageId], ['email', '<sent-1@colloidal.example>']);
    // newest first, everything by whom
    const at = lead.activities.map((a: { at: string }) => new Date(a.at).getTime());
    assert.deepEqual(at, [...at].sort((x: number, y: number) => y - x));

    // ---- the AI call note (the person's key) and the QR of the number
    const note = await as(AG1, 'POST', `/leads/${L}/ai`, { task: 'call_note', instruction: 'spoke 200L send rates' });
    assert.match(note.json().text, /Next step/);
    assert.equal(calls.filter((x) => x.app === 'ai').at(-1)!.body.task, 'call_note');
    assert.match((await as(AG1, 'GET', `/leads/${L}/call-qr`)).json().svg, /^<svg/);
  });
}

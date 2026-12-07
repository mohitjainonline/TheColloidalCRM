// The WhatsApp app on every engine (R7): the same flow on Postgres, MySQL and a Google Sheet (in-memory Google).
// Inbound messages once each, one conversation per number, the bot's cart kept between messages, replies sent with the
// workspace token, delivery receipts only moving forward, STOP / START, unknown senders, the team's inbox and replies,
// a failed send retried by flush. Core, Inventory and Meta are stand-ins; core's own tests cover the real ones.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { generateKeyPair, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines, userToken } from '@crm/app-sdk/testing';
import { buildStores, buildWhatsAppApp } from './app.js';
import { TransientSendError } from './meta.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);
const WA = randomUUID(), CUST = randomUUID(), RICE = randomUUID(), CONN = randomUUID();
const KNOWN = '919810000001', STRANGER = '919810000002';

for (const eng of engines) {
  test(`whatsapp on ${eng.name}: once per message, one conversation, cart kept, receipts forward, STOP/START, unknown sender, inbox, retry`, { skip: eng.skip }, async () => {
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const notes: Record<string, unknown>[] = [];
    const core = {
      customers: {
        list: async (_t: string, o: { whatsapp?: string }) => (o.whatsapp === `+${KNOWN}` ? [{ id: CUST, business_name: 'Sharma Stores', assigned_user_id: 'user-1' }] : []),
        get: async () => ({ id: CUST })
      },
      connections: { list: async () => [{ id: CONN, provider: 'meta_whatsapp', secrets: { accessToken: 'EAAB-ws-token' }, config: { waAccountId: WA, phoneNumberId: '111222333', displayPhone: '+91 98100 00000' } }] },
      workspace: { get: async () => ({ currency: 'INR' }) },
      notifications: { notify: async (_t: string, n: Record<string, unknown>) => { notes.push(n); return { id: randomUUID() }; } },
      products: { list: async (_t: string, o: { skus?: string[] }) => (o.skus?.[0]?.toUpperCase() === 'RICE-1' ? [{ id: RICE, sku: 'RICE-1', name: 'Basmati Rice' }] : []) },
      pricing: { quote: async () => [{ ok: true, productId: RICE, sku: 'RICE-1', name: 'Basmati Rice', unitPrice: '100.00', lineTotal: '1000.00', taxRate: '5', unit: 'kg' }] },
      call: async () => ({ data: [] })
    } as unknown as CoreClient;
    let mode: 'ok' | 'transient' = 'ok';
    const sent: { to: string; body: string; token: string; id: string }[] = [];
    const sender = { sendText: async (a: { accessToken: string; to: string; body: string }) => {
      if (mode === 'transient') throw new TransientSendError('meta busy');
      const id = `wamid.out.${randomUUID()}`; sent.push({ to: a.to, body: a.body, token: a.accessToken, id }); return { messageId: id };
    } };
    const app = await buildWhatsAppApp({ corePublicKey: keys.publicKey, stores, core, sender });
    cleanup.push(() => app.close());
    const T = 'T1';
    const coreTok = (scope: string) => signToken(keys.privateKey, { iss: 'core', aud: 'whatsapp', sub: 'core', tid: T, mode: 'full', scopes: [scope] });
    const inbound = async (body: object) => {
      const r = await app.inject({ method: 'POST', url: '/_api/inbound', payload: body, headers: { 'x-crm-internal': coreTok('whatsapp:inbound') } });
      assert.equal(r.statusCode, 200, r.body); return r.json().results as string[];
    };
    const msg = (from: string, text: string, id = `wamid.in.${randomUUID()}`) => ({ id, from, waAccountId: WA, type: 'text', text });
    const say = (from: string, text: string, id?: string) => inbound({ messages: [msg(from, text, id)] });
    const user = (method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, payload, headers: { 'x-crm-internal': userToken(keys.privateKey, { app: 'whatsapp', tenantId: T }) } });
    const last = () => sent.at(-1)!;

    // once per message id, also when Meta re-delivers; the reply goes with the workspace's token
    const id1 = 'wamid.in.first';
    assert.deepEqual(await say(KNOWN, 'menu', id1), ['handled']);
    assert.deepEqual(await say(KNOWN, 'menu', id1), ['duplicate']);
    assert.equal(sent.length, 1);
    assert.deepEqual([last().to, last().token], [KNOWN, 'EAAB-ws-token']);
    assert.match(last().body, /Sharma Stores/);
    // the team's bell: one notification per new message (core collapses them per chat), not for the re-delivery
    assert.equal(notes.length, 1);
    assert.deepEqual([notes[0]!.kind, notes[0]!.title, notes[0]!.perm, notes[0]!.allPerm, notes[0]!.userId], ['whatsapp.message', 'WhatsApp: Sharma Stores', 'comms.read', 'customer.all', 'user-1']);
    assert.match(String(notes[0]!.link), /^\/app\/x\/whatsapp\/c\//);

    // the bot's cart is kept between messages (state in the conversation row)
    await say(KNOWN, 'add RICE-1 10');
    assert.match(last().body, /Added 10 × Basmati Rice/);
    await say(KNOWN, 'cart');
    assert.match(last().body, /RICE-1/);

    // the inbox: one conversation for the number, messages in order, a reply from the team
    let convs = (await user('GET', '/conversations')).json().data as { id: string; customer_id: string; business_name: string; window_open: boolean }[];
    assert.equal(convs.length, 1);
    assert.deepEqual([convs[0]!.customer_id, convs[0]!.business_name, convs[0]!.window_open], [CUST, 'Sharma Stores', true]);
    const msgs = (await user('GET', `/conversations/${convs[0]!.id}/messages`)).json().data as { direction: string; status: string; body: string }[];
    assert.deepEqual(msgs.map((m) => m.direction), ['in', 'out', 'in', 'out', 'in', 'out']);
    const r = await user('POST', `/conversations/${convs[0]!.id}/messages`, { text: 'Thank you, sending today.' });
    assert.deepEqual([r.statusCode, r.json().status], [202, 'sent']);

    // delivery receipts only move forward; a failure after "read" changes nothing
    const wid = last().id;
    await inbound({ statuses: [{ id: wid, status: 'read' }] });
    await inbound({ statuses: [{ id: wid, status: 'delivered' }, { id: wid, status: 'failed', errorTitle: 'x' }] });
    let mine = (await user('GET', `/conversations/${convs[0]!.id}/messages`)).json().data.at(-1);
    assert.deepEqual([mine.body, mine.status], ['Thank you, sending today.', 'read']);

    // STOP: confirmation goes out, then silence (the team's messages are refused too) until START
    assert.deepEqual(await say(KNOWN, 'STOP'), ['opted_out']);
    assert.match(last().body, /unsubscribed/);
    const before = sent.length;
    assert.deepEqual(await say(KNOWN, 'menu'), ['ignored_opted_out']);
    const refused = await user('POST', `/conversations/${convs[0]!.id}/messages`, { text: 'hello?' });
    assert.deepEqual([refused.json().status, refused.json().error], ['failed', 'customer_opted_out']);
    assert.equal(sent.length, before);
    assert.deepEqual(await say(KNOWN, 'START'), ['opted_in']);
    assert.match(last().body, /Welcome back/);

    // an unknown sender: a polite reply, no customer, a second conversation
    assert.deepEqual(await say(STRANGER, 'price rice'), ['unknown_contact']);
    assert.match(last().body, /not registered/);
    convs = (await user('GET', '/conversations')).json().data;
    assert.equal(convs.length, 2);

    // Meta busy: the reply stays queued, the next flush sends it once
    mode = 'transient';
    await say(KNOWN, 'menu');
    mode = 'ok';
    const n = sent.length;
    const f = await app.inject({ method: 'POST', url: '/_api/flush', payload: {}, headers: { 'x-crm-internal': coreTok('whatsapp:flush') } });
    assert.deepEqual([f.statusCode, f.json().sent], [200, 1]);
    assert.equal(sent.length, n + 1);
    assert.equal((await app.inject({ method: 'POST', url: '/_api/flush', payload: {}, headers: { 'x-crm-internal': coreTok('whatsapp:flush') } })).json().sent, 0);
  });
}

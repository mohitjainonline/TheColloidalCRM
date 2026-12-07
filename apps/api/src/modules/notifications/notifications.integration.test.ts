// Integration tests: the notification center with core and the real WhatsApp app. A customer's message becomes ONE
// notification per chat (counted), visible to the owner and to the salesperson the customer is assigned to, never to
// another salesperson; an unknown number only to people who see every customer; read / unread per person; a new message
// makes it unread again; only apps with core:notify may send; links stay inside the shell.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { coreWithInventory, type CoreWithInventory } from '../../test-support/core-with-inventory.js';
import { hashPassword } from '../identity/password.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL && !!process.env.DATABASE_OWNER_URL && !!process.env.META_APP_SECRET;
const skip = enabled ? false : 'no database / META_APP_SECRET configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const sender = { sent: [] as unknown[], async sendText() { return { messageId: `wamid.out.${randomUUID()}` }; } };
let h: CoreWithInventory; let app: FastifyInstance;
before(async () => { if (!enabled) return; h = await coreWithInventory({ whatsapp: { sender } }); app = h.core; });
after(async () => { if (h) await h.close(); });

const call = (method: 'GET' | 'POST', url: string, tok: string, payload?: unknown) => app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('').replace(/^0/, '7');
async function member(tenantId: string, role: string, name: string) {
  const email = `${name}-${run}@t.example`;
  const u = (await h.admin.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, await hashPassword(PW), name])).rows[0];
  await h.admin.query(`INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name=$3))`, [tenantId, u.id, role]);
  return { id: u.id as string, token: (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PW } })).json().accessToken as string };
}
const hook = (phoneNumberId: string, from: string, text: string) => {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'W', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '1', phone_number_id: phoneNumberId },
    contacts: [{ profile: { name: 'X' }, wa_id: from }], messages: [{ from, id: `wamid.in.${randomUUID()}`, timestamp: '1', type: 'text', text: { body: text } }] } }] }] });
  return app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + createHmac('sha256', process.env.META_APP_SECRET!).update(raw).digest('hex') } });
};
const bell = async (tok: string) => (await call('GET', '/v1/notifications', tok)).json() as { unread: number; data: { id: string; title: string; body: string; link: string; count: number; read: boolean; kind: string }[] };

test('NOTIFY: WhatsApp messages reach the bell once per chat, for the right people only; read / unread per person', { skip }, async () => {
  const s = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `nt-owner-${run}@t.example`, password: PW, fullName: 'Owner', businessName: `Notify Co ${run}` } });
  const owner = s.json() as { accessToken: string; tenantId: string };
  const T = owner.tenantId;
  assert.equal((await call('POST', '/v1/marketplace/apps/whatsapp/subscribe', owner.accessToken, { withDependencies: true })).statusCode, 200);
  const priya = await member(T, 'salesperson', 'nt-priya'); const ravi = await member(T, 'salesperson', 'nt-ravi');
  const phone = digits(15);
  assert.equal((await call('POST', '/v1/whatsapp/accounts', owner.accessToken, { phoneNumberId: phone, wabaId: digits(12), accessToken: `EAAB-${randomUUID()}` })).statusCode, 201);
  const from = '91' + digits(10);
  const cust = (await call('POST', '/v1/customers', owner.accessToken, { businessName: 'Sharma Stores', whatsappNumber: `+${from}`, assignedUserId: priya.id })).json();
  assert.ok(cust.id, JSON.stringify(cust));

  // two messages from the same customer: ONE notification with a count, a link to that chat
  assert.equal((await hook(phone, from, 'hi')).statusCode, 200);
  assert.equal((await hook(phone, from, 'price rice please')).statusCode, 200);
  let b = await bell(owner.accessToken);
  const n = b.data.find((x) => x.kind === 'whatsapp.message')!;
  assert.deepEqual([b.unread, n.title, n.body, n.count, n.read], [1, 'WhatsApp: Sharma Stores', 'price rice please', 2, false]);
  assert.match(n.link, /^\/app\/x\/whatsapp\/c\/[0-9a-f-]{36}$/);

  // the assigned salesperson sees it, another salesperson does not
  assert.equal((await bell(priya.token)).data.filter((x) => x.kind === 'whatsapp.message').length, 1);
  assert.equal((await bell(ravi.token)).data.length, 0);

  // an unknown number: only people who see every customer
  await hook(phone, '91' + digits(10), 'who is this');
  assert.equal((await bell(owner.accessToken)).data.filter((x) => x.title.startsWith('WhatsApp: new number')).length, 1);
  assert.equal((await bell(priya.token)).data.filter((x) => x.title.startsWith('WhatsApp: new number')).length, 0);

  // read is per person; a new message makes it unread again; mark all read
  assert.equal((await call('POST', '/v1/notifications/read', priya.token, { ids: [n.id] })).statusCode, 200);
  assert.equal((await bell(priya.token)).unread, 0);
  assert.equal((await bell(owner.accessToken)).unread, 2);
  await hook(phone, from, 'confirm');
  b = await bell(priya.token);
  assert.deepEqual([b.unread, b.data[0]!.count, b.data[0]!.body], [1, 3, 'confirm']);
  await call('POST', '/v1/notifications/read', owner.accessToken, { all: true });
  assert.equal((await bell(owner.accessToken)).unread, 0);
  // a person cannot mark (or see) what is not theirs: Ravi marking Sharma's notification changes nothing for Priya
  await call('POST', '/v1/notifications/read', ravi.token, { ids: [n.id] });
  assert.equal((await h.admin.query('SELECT count(*)::int n FROM notification_reads WHERE user_id=$1', [ravi.id])).rows[0].n, 0);
});

test('NOTIFY: no app key = refused; links only inside the shell; text limits; workspaces never mix', { skip }, async () => {
  const s = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `nt2-${run}@t.example`, password: PW, fullName: 'O2', businessName: `Notify Two ${run}` } });
  const t = s.json() as { accessToken: string; tenantId: string };
  const bad = await app.inject({ method: 'POST', url: '/internal/core/notifications', payload: { kind: 'x.y', title: 't', perm: 'comms.read' } });
  assert.equal(bad.statusCode, 401);
  assert.equal((await bell(t.accessToken)).data.length, 0);   // nothing from the other workspace's chats
  const { notifyBody } = await import('./routes.js');
  const ok = { kind: 'whatsapp.message', title: 'Hi', perm: 'comms.read' };
  assert.equal(notifyBody.safeParse({ ...ok, link: '/app/x/whatsapp/c/0b7c2f1e-9a52-4f3e-8b1a-2d6f8c9e1a23' }).success, true);
  for (const link of ['https://evil.example', '//evil.example/app', '/login', 'javascript:alert(1)', '/app/<script>']) assert.equal(notifyBody.safeParse({ ...ok, link }).success, false, link);
  assert.equal(notifyBody.safeParse({ ...ok, title: 'x'.repeat(121) }).success, false);
  assert.equal(notifyBody.safeParse({ ...ok, perm: 'everything' }).success, false);
});

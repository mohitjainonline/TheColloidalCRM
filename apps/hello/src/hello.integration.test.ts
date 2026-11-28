import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, OutboxPoller, staticResolver, INTERNAL_HEADER, type OutgoingEvent } from '@crm/app-sdk';
import { coreToken, hasDatabase, scratchDatabase, userToken } from '@crm/app-sdk/testing';
import { buildHelloApp, buildStores } from './app.js';

const core = generateKeyPair(), stranger = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });

async function setup() {
  const a = await scratchDatabase('hello_a'), b = await scratchDatabase('hello_b');
  cleanup.push(a.drop, b.drop);
  const urls: Record<string, string> = { TA: a.url, TB: b.url };
  const stores = buildStores(staticResolver((tid) => ({ id: tid, engine: 'postgres', connection: urls[tid]! })));
  const app = await buildHelloApp({ corePublicKey: core.publicKey, stores });
  cleanup.push(() => stores.close(), () => app.close());
  return { app, stores };
}
const as = (tenantId: string, mode: 'full' | 'read_only' = 'full') => ({ [INTERNAL_HEADER]: userToken(core.privateKey, { app: 'hello', tenantId, mode }) });

test('hello: health is open; everything else needs a core token for THIS app', { skip: !hasDatabase }, async () => {
  const { app } = await setup();
  assert.equal((await app.inject({ url: '/_health' })).json().app, 'hello');
  const tries = [
    {},
    { [INTERNAL_HEADER]: 'nonsense' },
    { [INTERNAL_HEADER]: userToken(core.privateKey, { app: 'orders', tenantId: 'TA' }) },     // token for another app
    { [INTERNAL_HEADER]: userToken(stranger.privateKey, { app: 'hello', tenantId: 'TA' }) }   // not signed by core
  ];
  for (const headers of tries) {
    const r = await app.inject({ method: 'POST', url: '/greetings', headers, payload: { name: 'x' } });
    assert.equal(r.statusCode, 401);
    assert.equal(r.json().error.code, 'unauthenticated');
  }
});

test('hello: greetings are stored per tenant store, validated, and read-only mode blocks writes', { skip: !hasDatabase }, async () => {
  const { app } = await setup();
  const r = await app.inject({ method: 'POST', url: '/greetings', headers: as('TA'), payload: { name: 'Asha' } });
  assert.equal(r.statusCode, 201);
  assert.equal(r.json().message, 'Hello, Asha!');
  assert.equal((await app.inject({ method: 'POST', url: '/greetings', headers: as('TA'), payload: { name: '' } })).json().error.code, 'invalid_input');
  assert.deepEqual((await app.inject({ url: '/greetings', headers: as('TA') })).json().items.map((g: { name: string }) => g.name), ['Asha']);
  assert.deepEqual((await app.inject({ url: '/greetings', headers: as('TB') })).json().items, []);

  const ro = await app.inject({ method: 'POST', url: '/greetings', headers: as('TA', 'read_only'), payload: { name: 'Ravi' } });
  assert.equal(ro.statusCode, 403);
  assert.equal(ro.json().error.code, 'app_read_only');
  assert.equal((await app.inject({ url: '/greetings', headers: as('TA', 'read_only') })).statusCode, 200);
});

test('hello: event round trip (outbox -> core -> /_events) is applied once and only core may deliver', { skip: !hasDatabase }, async () => {
  const { app, stores } = await setup();
  await app.inject({ method: 'POST', url: '/greetings', headers: as('TA'), payload: { name: 'Asha' } });
  await app.inject({ method: 'POST', url: '/greetings', headers: as('TA'), payload: { name: 'Asha' } });

  const bus: OutgoingEvent[] = [];
  assert.equal(await new OutboxPoller({ stores, send: async (b) => { bus.push(...b); } }).runOnce(), 2);
  assert.deepEqual(bus.map((e) => [e.tenantId, e.type]), [['TA', 'greeting.created'], ['TA', 'greeting.created']]);

  const deliver = (e: OutgoingEvent, headers: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/_events', headers, payload: { eventId: e.eventId, tenantId: e.tenantId, type: e.type, source: 'hello', payload: e.payload } });
  const coreHdr = { [INTERNAL_HEADER]: coreToken(core.privateKey, { app: 'hello', tenantId: 'TA' }) };
  assert.equal((await deliver(bus[0]!, coreHdr)).json().status, 'processed');
  assert.equal((await deliver(bus[0]!, coreHdr)).json().status, 'duplicate');
  assert.equal((await deliver(bus[1]!, coreHdr)).json().status, 'processed');
  assert.deepEqual((await app.inject({ url: '/stats', headers: as('TA') })).json().items, [{ name: 'Asha', count: 2 }]);

  assert.equal((await deliver(bus[0]!, as('TA'))).statusCode, 403);                                     // a user cannot inject events
  const wrongTenant = { [INTERNAL_HEADER]: coreToken(core.privateKey, { app: 'hello', tenantId: 'TB' }) };
  assert.equal((await deliver(bus[0]!, wrongTenant)).statusCode, 403);                                  // event of TA under TB's token
  const unknown = await app.inject({ method: 'POST', url: '/_events', headers: coreHdr, payload: { eventId: 'z', tenantId: 'TA', type: 'order.created', source: 'orders', payload: {} } });
  assert.equal(unknown.statusCode, 202);
});

test('hello: the UI bundle is served to the shell (through the gateway, with a token), nothing outside the ui folder', { skip: !hasDatabase }, async () => {
  const { app } = await setup();
  const r = await app.inject({ url: '/ui/app.js', headers: as('TA') });
  assert.deepEqual([r.statusCode, r.headers['content-type']], [200, 'text/javascript; charset=utf-8']);
  assert.match(r.body, /crm\.ready/);
  assert.equal((await app.inject({ url: '/ui/app.js' })).statusCode, 401);
  for (const p of ['/ui/../package.json', '/ui/%2e%2e/package.json', '/ui/missing.js', '/ui/app.ts']) assert.equal((await app.inject({ url: p, headers: as('TA') })).statusCode, 404, p);
});

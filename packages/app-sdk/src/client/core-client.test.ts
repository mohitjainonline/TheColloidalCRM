import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPair, verifyToken } from '../auth/tokens.js';
import { CoreClient, coreResolver } from './core-client.js';

const appKeys = generateKeyPair();
const seen: { method: string; url: string; claims: ReturnType<typeof verifyToken>; body: string }[] = [];
let storeCalls = 0;

const read = (req: IncomingMessage) => new Promise<string>((ok) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => ok(b)); });
const fakeCore = createServer(async (req, res) => {
  const body = await read(req);
  const claims = verifyToken(appKeys.publicKey, (req.headers.authorization ?? '').replace(/^Bearer /, ''), { aud: 'core', iss: (i) => i.startsWith('app:') });
  seen.push({ method: req.method!, url: req.url!, claims, body });
  res.setHeader('content-type', 'application/json');
  if (req.url === '/internal/apps/inventory/reserve') { res.statusCode = 409; return res.end(JSON.stringify({ error: { code: 'insufficient_stock', message: 'Only 2 left' } })); }
  if (req.url?.startsWith('/internal/datastores/')) { storeCalls++; return res.end(JSON.stringify({ id: 's1', engine: 'postgres', connection: 'postgres://x' })); }
  res.end(JSON.stringify({ ok: true, echo: body ? JSON.parse(body) : null }));
});
await new Promise<void>((ok) => fakeCore.listen(0, '127.0.0.1', ok));
after(() => new Promise<void>((ok) => fakeCore.close(() => ok())));
const url = `http://127.0.0.1:${(fakeCore.address() as AddressInfo).port}`;
const client = new CoreClient({ coreUrl: url, appSlug: 'orders', privateKey: appKeys.privateKey });

test('core client: calls go through core, signed as the app, for one tenant', async () => {
  const r = await client.call<{ echo: unknown }>('customers', '/lookup', { tenantId: 'T1', method: 'POST', body: { id: 'c1' }, userId: 'u9' });
  assert.deepEqual(r.echo, { id: 'c1' });
  const last = seen.at(-1)!;
  assert.equal(last.url, '/internal/apps/customers/lookup');
  assert.deepEqual([last.claims.iss, last.claims.sub, last.claims.aud, last.claims.tid, last.claims.uid], ['app:orders', 'app:orders', 'core', 'T1', 'u9']);
});

test('core client: errors keep their status and code; bad input and a dead core are clear', async () => {
  await assert.rejects(client.call('inventory', '/reserve', { tenantId: 'T1', method: 'POST', body: {} }), { status: 409, code: 'insufficient_stock', message: 'Only 2 left' });
  assert.throws(() => client.call('../core', '/x', { tenantId: 'T1' }), /bad app slug/);
  assert.throws(() => client.call('inventory', 'x', { tenantId: 'T1' }), /must start/);
  const dead = new CoreClient({ coreUrl: 'http://127.0.0.1:1', appSlug: 'orders', privateKey: appKeys.privateKey, timeoutMs: 500 });
  await assert.rejects(dead.call('customers', '/x', { tenantId: 'T1' }), { status: 503, code: 'core_unavailable' });
});

test('core client: events are published per tenant; store config is cached', async () => {
  await client.publishEvents([{ eventId: 'e1', tenantId: 'T1', type: 'order.created', payload: {}, createdAt: new Date().toISOString() }]);
  assert.equal(seen.at(-1)!.url, '/internal/events');
  assert.equal(JSON.parse(seen.at(-1)!.body).source, 'orders');
  await assert.rejects(client.publishEvents([
    { eventId: 'a', tenantId: 'T1', type: 'x.y', payload: {}, createdAt: '' }, { eventId: 'b', tenantId: 'T2', type: 'x.y', payload: {}, createdAt: '' }]), /exactly one tenant/);
  const resolver = coreResolver(client);
  assert.equal((await resolver.resolve('T1', 'orders')).engine, 'postgres');
  await resolver.resolve('T1', 'orders');
  assert.equal(storeCalls, 1);
});

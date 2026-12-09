// The Webhooks app on every engine (R4): the same flow on Postgres, MySQL and a Google Sheet (in-memory Google).
// Endpoint create/list/patch/delete, fan-out once per event, signed delivery, retry with backoff, auto-disable.
// Postgres needs DATABASE_OWNER_URL, MySQL needs MYSQL_TEST_URL; the Sheet always runs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { generateKeyPair, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines, userToken } from '@crm/app-sdk/testing';
import { buildStores, buildWebhooksApp, AUTO_DISABLE_AFTER, MAX_ATTEMPTS, PURGED } from './app.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);

// core's vault, as the app sees it: seal/open bound to workspace and name
const fakeCore = { vault: {
  seal: async (tid: string, name: string, v: string) => `v1.${Buffer.from(JSON.stringify([tid, name, v])).toString('base64')}`,
  open: async (tid: string, name: string, s: string) => { const [t, n, v] = JSON.parse(Buffer.from(s.slice(3), 'base64').toString()); assert.deepEqual([t, n], [tid, name]); return v as string; }
} } as unknown as CoreClient;

for (const eng of engines) {
  test(`webhooks on ${eng.name}: endpoints, fan-out once, signed delivery, backoff, give up, auto-disable, delete`, { skip: eng.skip }, async () => {
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    let reply = 200; const got: { url: string; headers: Record<string, string>; body: string }[] = [];
    const app = await buildWebhooksApp({ corePublicKey: keys.publicKey, stores, core: fakeCore, lookup: async () => ['93.184.216.34'], tidyEveryMs: 0,
      send: async (url, headers, body) => { got.push({ url, headers, body }); return { status: reply }; } });
    cleanup.push(() => app.close());
    const T = 'T1';
    const user = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
      app.inject({ method, url, payload, headers: { 'x-crm-internal': userToken(keys.privateKey, { app: 'webhooks', tenantId: T }) } });
    const emit = (type: string, eventId = randomUUID()) => app.inject({ method: 'POST', url: '/_events',
      payload: { eventId, tenantId: T, type, source: 'core', payload: { entityId: 'o-1', total: '118.00' } },
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'webhooks', sub: 'core', tid: T, mode: 'full' }) } });
    const op = (name: string, body: object = {}) => app.inject({ method: 'POST', url: `/_api/${name}`, payload: body,
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'webhooks', sub: 'core', tid: T, mode: 'full', scopes: [`webhooks:${name === 'deliver' ? 'deliver' : 'read'}`] }) } }).then((r) => { assert.equal(r.statusCode, 200, r.body); return r.json(); });
    const deliveries = async (id: string) => (await user('GET', `/endpoints/${id}/deliveries`)).json().data as { status: string; attempts: number; error: string | null; next_attempt_at: string; event_type: string }[];

    // endpoints
    const a = (await user('POST', '/endpoints', { url: 'https://hooks.example.com/a', events: ['order.created'] })).json();
    assert.ok(a.secret.startsWith('whsec_') && a.active === true && a.events[0] === 'order.created');
    const b = (await user('POST', '/endpoints', { url: 'https://hooks.example.com/b', description: 'all' })).json();
    assert.equal((await user('POST', '/endpoints', { url: 'http://hooks.example.com/x' })).statusCode, 400);
    const list = (await user('GET', '/endpoints')).json().data;
    assert.deepEqual(list.map((e: { id: string }) => e.id), [b.id, a.id]);                                 // newest first
    assert.deepEqual((await op('counts')), { endpoints: 2 });

    // fan-out: once per event, only subscribed endpoints
    const ev = randomUUID();
    assert.equal((await emit('order.created', ev)).json().status, 'processed');
    assert.equal((await emit('order.created', ev)).json().status, 'duplicate');
    await emit('invoice.created');
    assert.equal((await deliveries(a.id)).length, 1);
    assert.equal((await deliveries(b.id)).length, 2);
    assert.equal((await user('GET', '/endpoints')).json().data.find((e: { id: string }) => e.id === b.id).pending, 2);

    // signed delivery
    assert.deepEqual(await op('deliver', { endpointId: a.id }), { delivered: 1, failed: 0 });
    const sent = got.at(-1)!;
    const [t, v1] = sent.headers['x-crm-signature']!.split(',').map((x) => x.split('=')[1]!);
    assert.equal(v1, createHmac('sha256', a.secret).update(`${t}.${sent.body}`).digest('hex'));
    assert.deepEqual(JSON.parse(sent.body).data, { entity_id: 'o-1', total: '118.00' });
    assert.equal((await deliveries(a.id))[0]!.status, 'delivered');
    const payloadOf = async (endpointId: string) => (await (await stores.forTenant(T)).records(({ rec }) => rec.find('deliveries', { endpoint_id: endpointId }))).map((x) => x.payload);
    assert.deepEqual(await payloadOf(a.id), [PURGED]);                                                     // P29: sent = the business data is not kept
    assert.deepEqual(await op('deliver', { endpointId: a.id }), { delivered: 0, failed: 0 });            // nothing twice

    // failures: backoff, then give up after the last attempt
    reply = 500;
    const ping = (await user('POST', `/endpoints/${b.id}/test`)).json().deliveryId as string;
    assert.ok(ping);
    assert.deepEqual(await op('deliver', { endpointId: b.id }), { delivered: 0, failed: 3 });
    let d = await deliveries(b.id);
    assert.ok(d.every((x) => x.status === 'pending' && x.attempts === 1 && x.error === 'HTTP 500' && new Date(x.next_attempt_at).getTime() > Date.now() + 30_000));
    // make the rows due again by moving their time back, as the clock would
    for (let i = 2; i <= MAX_ATTEMPTS; i++) {
      await (await stores.forTenant(T)).records(({ rec }) => rec.update('deliveries', { endpoint_id: b.id, status: 'pending' }, { next_attempt_at: new Date(Date.now() - 1000) }));
      await op('deliver', { endpointId: b.id });
    }
    d = await deliveries(b.id);
    assert.ok(d.every((x) => x.status === 'failed' && x.attempts === MAX_ATTEMPTS));
    assert.ok((await payloadOf(b.id)).every((p) => JSON.stringify(p) === JSON.stringify(PURGED)));       // given up: payload removed too

    // auto-disable after too many consecutive failures; re-enabling resets the counter
    await (await stores.forTenant(T)).records(({ rec }) => rec.update('endpoints', { id: a.id }, { consecutive_failures: AUTO_DISABLE_AFTER - 1 }));
    await emit('order.created');
    await op('deliver', { endpointId: a.id });
    const off = (await user('GET', '/endpoints')).json().data.find((e: { id: string }) => e.id === a.id);
    assert.deepEqual([off.active, off.consecutive_failures], [false, AUTO_DISABLE_AFTER]);
    const on = (await user('PATCH', `/endpoints/${a.id}`, { active: true, description: 'back' })).json();
    assert.deepEqual([on.active, on.consecutive_failures, on.description, on.url], [true, 0, 'back', 'https://hooks.example.com/a']);
    assert.equal((await user('PATCH', `/endpoints/${randomUUID()}`, { active: true })).statusCode, 404);

    // rotate the secret; delete removes the endpoint and its deliveries
    const rot = (await user('POST', `/endpoints/${a.id}/rotate-secret`)).json();
    assert.ok(rot.secret.startsWith('whsec_') && rot.secret !== a.secret);
    assert.equal((await user('DELETE', `/endpoints/${b.id}`)).statusCode, 204);
    assert.equal((await user('DELETE', `/endpoints/${b.id}`)).statusCode, 404);
    assert.equal(await (await stores.forTenant(T)).records(({ rec }) => rec.count('deliveries', { endpoint_id: b.id })), 0);
    assert.deepEqual((await op('counts')), { endpoints: 1 });

    // P29: a delivery still pending after 72 hours is given up without its payload; finished ones go after 30 days
    await emit('order.created');
    const st = await stores.forTenant(T);
    await st.records(({ rec }) => rec.update('deliveries', { endpoint_id: a.id, status: 'pending' }, { created_at: new Date(Date.now() - 73 * 3600_000), next_attempt_at: new Date(Date.now() + 3600_000) }));
    await op('deliver', { endpointId: a.id });
    const old = (await st.records(({ rec }) => rec.find('deliveries', { endpoint_id: a.id, error: 'expired' })));
    // two: this one and the one still retrying since the endpoint switched itself off above
    assert.deepEqual(old.map((x) => [x.status, JSON.stringify(x.payload)]), [['failed', JSON.stringify(PURGED)], ['failed', JSON.stringify(PURGED)]]);
    const before = await st.records(({ rec }) => rec.count('deliveries', { endpoint_id: a.id }));
    await st.records(({ rec }) => rec.update('deliveries', { id: old[0]!.id as string }, { created_at: new Date(Date.now() - 31 * 24 * 3600_000) }));
    await op('deliver', { endpointId: a.id });
    assert.equal(await st.records(({ rec }) => rec.count('deliveries', { endpoint_id: a.id })), before - 1);   // only the one older than 30 days
  });
}

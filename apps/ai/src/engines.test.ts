// The AI assistant app on every engine (R6): the same flow on Postgres, MySQL and a Google Sheet (in-memory Google).
// An order draft from a message (AI extract -> products matched -> proposal), confirm once (an order at Inventory),
// reject, list, usage per day, status for the last 24 hours, the workspace's limits. Core, Inventory and the AI
// provider are stand-ins; core's own integration tests cover the real ones on Postgres.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HttpError, generateKeyPair, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines, userToken } from '@crm/app-sdk/testing';
import { buildAiApp, buildStores } from './app.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);
const CUST = randomUUID(), RICE = randomUUID(), DAL = randomUUID(), CONN = randomUUID();

for (const eng of engines) {
  test(`ai on ${eng.name}: order draft, confirm once, reject, list, usage per day, status, limits`, { skip: eng.skip }, async () => {
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const orders: unknown[] = [];
    let limits: Record<string, number> = {};
    const core = {
      connections: { list: async () => [{ id: CONN, provider: 'openai', label: 'OpenAI', secrets: { apiKey: 'sk-test-0000000000' }, config: { model: 'gpt-test', role: 'primary' } }], health: async () => {} },
      workspace: { get: async () => ({ currency: 'INR', settings: { aiLimits: limits } }) },
      customers: { get: async (_t: string, id: string) => { if (id !== CUST) throw new HttpError(404, 'not_found', 'no'); return { id: CUST, code: 'CUS-1', business_name: 'Sharma Stores', assigned_user_id: 'user-1' }; } },
      products: {
        match: async (_t: string, name: string) => (/rice/i.test(name) ? [{ id: RICE, sku: 'RICE-1', name: 'Basmati Rice', exact: false, sim: '0.9' }] : /dal/i.test(name) ? [{ id: DAL, sku: 'DAL-1', name: 'Toor Dal', exact: false, sim: '0.8' }] : []),
        list: async (_t: string, o: { ids: string[] }) => o.ids.map((id) => ({ id }))
      },
      call: async (app: string, path: string, o: { body: Record<string, unknown> }) => {
        assert.equal(app, 'inventory');
        if (path === '/create_order') { orders.push(o.body); return { order: { id: randomUUID(), order_no: `ORD-${orders.length}`, status: 'confirmed', total: '1180.00' } }; }
        throw new Error(path);
      }
    } as unknown as CoreClient;
    const aiFetch = (async () => new Response(JSON.stringify({ model: 'gpt-test', choices: [{ message: { content: '{"items":[{"name":"rice","qty":10,"unit":"kg"},{"name":"dal","qty":null,"unit":null},{"name":"unknown thing","qty":2,"unit":null}]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const app = await buildAiApp({ corePublicKey: keys.publicKey, stores, core, aiFetch, aiSleep: async () => {} });
    cleanup.push(() => app.close());
    const T = 'T1';
    const as = (who: string, method: 'GET' | 'POST', url: string, payload?: object) =>
      app.inject({ method, url, payload, headers: { 'x-crm-internal': userToken(keys.privateKey, { app: 'ai', tenantId: T, userId: who }) } });

    // an order draft: the AI reads the message, products are matched; nothing is ordered yet
    const d = await as('user-1', 'POST', '/order-drafts', { customerId: CUST, text: 'bhaiya 10 kg rice aur thoda dal bhej do' });
    assert.equal(d.statusCode, 201, d.body);
    const p = d.json().proposal;
    assert.equal(p.status, 'proposed');
    assert.deepEqual(p.payload.items.map((i: { status: string }) => i.status), ['matched', 'needs_qty', 'unmatched']);
    assert.equal(orders.length, 0);

    // only the person who asked sees it; unresolved items must be resolved or skipped
    assert.equal((await as('user-2', 'GET', `/proposals/${p.id}`)).statusCode, 404);
    assert.equal((await as('user-1', 'POST', `/proposals/${p.id}/confirm`, {})).statusCode, 422);
    const ok = await as('user-1', 'POST', `/proposals/${p.id}/confirm`, { resolutions: [{ index: 1, qty: 5 }], skipUnresolved: true });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual([ok.json().status, ok.json().result.orderNo, ok.json().result.skippedItems], ['confirmed', 'ORD-1', [2]]);
    assert.deepEqual((orders[0] as { lines: unknown[] }).lines, [{ productId: RICE, qty: 10 }, { productId: DAL, qty: 5 }]);
    assert.equal((await as('user-1', 'POST', `/proposals/${p.id}/confirm`, { skipUnresolved: true })).statusCode, 409);   // once only
    assert.equal(orders.length, 1);
    const stored = (await as('user-1', 'GET', `/proposals/${p.id}`)).json();
    assert.equal(stored.result.orderNo, 'ORD-1');

    // a second draft, rejected; the list (newest first, filter by status)
    const d2 = (await as('user-1', 'POST', '/order-drafts', { customerId: CUST, text: '2 kg rice' })).json().proposal;
    const rej = await as('user-1', 'POST', `/proposals/${d2.id}/reject`);
    assert.equal(rej.json().status, 'rejected');
    assert.equal((await as('user-1', 'POST', `/proposals/${d2.id}/reject`)).statusCode, 409);
    const list = (await as('user-1', 'GET', '/proposals')).json().data as { id: string; status: string }[];
    assert.deepEqual(list.map((x) => x.id), [d2.id, p.id]);
    assert.deepEqual((await as('user-1', 'GET', '/proposals?status=confirmed')).json().data.map((x: { id: string }) => x.id), [p.id]);

    // usage: metadata only, per day; status counts the last 24 hours
    const usage = (await as('user-1', 'GET', '/usage?days=7')).json().data as { day: string; feature: string; model: string; requests: number; input_tokens: number; output_tokens: number }[];
    assert.deepEqual(usage.map((u) => [u.feature, u.model, u.requests, u.input_tokens, u.output_tokens]), [['order_extract', 'gpt-test', 2, 200, 40]]);
    assert.equal(usage[0]!.day, new Date().toISOString().slice(0, 10));
    const st = (await as('user-1', 'GET', '/status')).json();
    assert.deepEqual([st.configured, st.last24h], [true, { requests: 2, tokens: 240, errors: 0 }]);

    // the workspace's limits stop the next call before anything is sent
    limits = { dailyRequests: 2 };
    const over = await as('user-1', 'POST', '/order-drafts', { customerId: CUST, text: '1 kg rice' });
    assert.deepEqual([over.statusCode, over.json().error.code], [429, 'ai_quota_exceeded']);
  });
}

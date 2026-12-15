// The Customers app on every engine (N2 step 3): the same operations on Postgres, MySQL and a Google Sheet (in-memory
// Google). Customers (codes CUS-00001, unique code, one live customer per WhatsApp number, filters, update, delete),
// groups with their price list, name matching, the role scope (without customer.all only one's own customers: others
// 404, empty lists), events in the outbox (core's names and payloads), and the scope of each operation.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { generateKeyPair, signToken, staticResolver } from '@crm/app-sdk';
import { testEngines } from '@crm/app-sdk/testing';
import { buildCustomersApp, buildStores } from './app.js';
import { scopeLimit, similarity } from './service.js';
import { OPS } from './manifest.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);
const RAVI = randomUUID(), SITA = randomUUID();

test('the scope rule: everything with customer.all or *, else only one\'s own; no person = no limit', () => {
  assert.equal(scopeLimit({ userId: null, perms: [] }), null);
  assert.equal(scopeLimit({ userId: RAVI, perms: ['*'] }), null);
  assert.equal(scopeLimit({ userId: RAVI, perms: ['customer.read', 'customer.all'] }), null);
  assert.deepEqual(scopeLimit({ userId: RAVI, perms: ['customer.read'] }), { assignedTo: [RAVI] });
  assert.equal(similarity('Sharma Traders', 'sharma traders'), 1);
});

for (const eng of engines) {
  test(`customers on ${eng.name}: codes, WhatsApp lookup, filters, groups, matching, role scope, events, scopes`, { skip: eng.skip }, async () => {
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const app = await buildCustomersApp({ corePublicKey: keys.publicKey, stores });
    cleanup.push(() => app.close());
    const T = `T-${randomUUID()}`;
    const scopeOf = (name: string) => OPS.find((o) => o.name === name)!.scope;
    const op = (name: string, payload: object = {}, o: { scope?: string; uid?: string; perms?: string[]; tid?: string } = {}) => app.inject({ method: 'POST', url: `/_api/${name}`, payload,
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'customers', sub: 'core', tid: o.tid ?? T, uid: o.uid, perms: o.perms, scopes: [o.scope ?? scopeOf(name)], mode: 'full' }) } });
    const owner = { uid: randomUUID(), perms: ['*'] };
    const ok = async (name: string, payload: object = {}, who: { uid?: string; perms?: string[] } = owner) => { const r = await op(name, payload, who); assert.ok(r.statusCode < 300, `${name}: ${r.statusCode} ${r.body}`); return r.json(); };

    // ---- groups (each with a price list of the Products app; core checks the list exists)
    const LIST = randomUUID();
    const wholesale = await ok('group_create', { name: 'Wholesale', priceListId: LIST });
    assert.deepEqual([wholesale.name, wholesale.price_list_id], ['Wholesale', LIST]);
    const retail = await ok('group_create', { name: 'Retail' });
    assert.equal((await op('group_create', { name: 'wholesale' }, owner)).statusCode, 409);
    assert.deepEqual((await ok('groups')).data.map((g: { name: string }) => g.name), ['Retail', 'Wholesale']);
    assert.equal((await ok('group_update', { id: retail.id, patch: { priceListId: LIST } })).price_list_id, LIST);
    assert.equal((await op('group_update', { id: randomUUID(), patch: { priceListId: null } }, owner)).statusCode, 404);

    // ---- customers: codes from the series, a given code, unique codes and WhatsApp numbers
    const sharma = await ok('create', { input: { businessName: 'Sharma Stores', whatsappNumber: '+919810000001', groupId: wholesale.id, assignedUserId: RAVI, creditLimit: 50000, paymentTermsDays: 30, gstin: '27ABCDE1234F1Z5' } });
    assert.deepEqual([sharma.code, sharma.credit_limit, sharma.opening_balance, sharma.payment_terms_days, sharma.status, sharma.group_id, sharma.price_list_id],
      ['CUS-00001', '50000.00', '0.00', 30, 'active', wholesale.id, null]);
    const gupta = await ok('create', { input: { businessName: 'Gupta Traders', assignedUserId: SITA, whatsappNumber: '+919810000002' } });
    assert.equal(gupta.code, 'CUS-00002');
    const vip = await ok('create', { input: { businessName: 'Agarwal & Sons', code: 'VIP-1', priceListId: LIST } });
    assert.deepEqual([vip.code, vip.price_list_id], ['VIP-1', LIST]);
    assert.equal((await op('create', { input: { businessName: 'X', code: 'VIP-1' } }, owner)).statusCode, 409);
    const wa = await op('create', { input: { businessName: 'Copy', whatsappNumber: '+919810000001' } }, owner);
    assert.deepEqual([wa.statusCode, wa.json().error.code], [409, 'conflict']);
    assert.equal((await op('create', { input: { businessName: 'Bad', groupId: randomUUID() } }, owner)).statusCode, 400);   // "Unknown group", as core
    assert.equal((await op('create', { input: { businessName: 'Bad', whatsappNumber: '9810' } }, owner)).statusCode, 400);

    // ---- the WhatsApp app's lookup (no person: the app's own scope), filters, paging
    const byWa = await ok('list', { whatsapp: '+919810000002' }, {});
    assert.deepEqual(byWa.data.map((c: { id: string }) => c.id), [gupta.id]);
    const names = async (q: object, who: { uid?: string; perms?: string[] } = owner) => (await ok('list', q, who)).data.map((c: { business_name: string }) => c.business_name);
    assert.deepEqual(await names({}), ['Agarwal & Sons', 'Gupta Traders', 'Sharma Stores']);
    assert.deepEqual(await names({ q: 'sharma' }), ['Sharma Stores']);
    assert.deepEqual(await names({ q: 'cus-0000' }), ['Gupta Traders', 'Sharma Stores']);   // code starts with
    assert.deepEqual(await names({ q: '%' }), []);
    assert.deepEqual(await names({ groupId: wholesale.id }), ['Sharma Stores']);
    assert.deepEqual(await names({ ids: [gupta.id, vip.id] }), ['Agarwal & Sons', 'Gupta Traders']);
    assert.deepEqual(await names({ assignedTo: RAVI }), ['Sharma Stores']);
    assert.deepEqual(await names({ limit: 1, offset: 1 }), ['Gupta Traders']);

    const one = await ok('get', { id: sharma.id });
    assert.deepEqual([one.group_name, one.group_price_list_id, one.whatsapp_number], ['Wholesale', LIST, '+919810000001']);
    const up = await ok('update', { id: gupta.id, patch: { creditLimit: 1234.5, groupId: retail.id } });
    assert.deepEqual([up.credit_limit, up.group_id], ['1234.50', retail.id]);
    assert.equal((await op('update', { id: gupta.id, patch: { whatsappNumber: '+919810000001' } }, owner)).statusCode, 409);
    assert.equal((await op('update', { id: gupta.id, patch: { code: 'NEW' } }, owner)).statusCode, 400);   // the code never changes

    // ---- matching names as people type them
    const m = (await ok('match', { q: 'sharma store' })).data;
    assert.equal(m[0].id, sharma.id);
    assert.deepEqual((await ok('match', { q: 'vip-1' })).data.map((x: { exact: boolean }) => x.exact), [true]);
    assert.deepEqual((await ok('match', { q: 'sharma', assignedTo: SITA })).data, []);

    // ---- the role scope: a salesperson (no customer.all) sees and changes only their own customers
    const ravi = { uid: RAVI, perms: ['customer.read', 'customer.write'] };
    assert.deepEqual(await names({}, ravi), ['Sharma Stores']);
    assert.deepEqual(await names({ assignedTo: SITA }, ravi), []);
    assert.equal((await op('get', { id: gupta.id }, ravi)).statusCode, 404);
    assert.equal((await op('update', { id: gupta.id, patch: { businessName: 'Mine now' } }, ravi)).statusCode, 404);
    assert.equal((await op('delete', { id: gupta.id }, ravi)).statusCode, 404);
    assert.equal((await ok('get', { id: sharma.id }, ravi)).id, sharma.id);
    assert.deepEqual((await ok('match', { q: 'gupta traders' }, ravi)).data, []);
    assert.deepEqual(await ok('count', {}, ravi), { customers: 1 });
    assert.deepEqual(await names({}, { uid: SITA, perms: ['customer.read', 'customer.all'] }), ['Agarwal & Sons', 'Gupta Traders', 'Sharma Stores']);

    // ---- delete keeps the code taken and frees the WhatsApp number; counts; events (core's names and payloads)
    await ok('delete', { id: gupta.id });
    assert.equal((await op('get', { id: gupta.id }, owner)).statusCode, 404);
    assert.equal((await op('create', { input: { businessName: 'Again', code: 'CUS-00002' } }, owner)).statusCode, 409);
    assert.equal((await ok('create', { input: { businessName: 'New Gupta', whatsappNumber: '+919810000002' } })).code, 'CUS-00003');
    assert.deepEqual(await ok('count'), { customers: 3 });
    const events = await (await stores.forTenant(T)).records(({ rec }) => rec.find('outbox', {}, { orderBy: [['id', 'asc']] }));
    const types = events.map((e) => e.event_type);
    assert.equal(types.filter((x) => x === 'customer.created').length, 4);
    assert.ok(types.includes('customer.deleted') && types.includes('customer.updated'));
    assert.deepEqual(events.find((e) => e.event_type === 'customer.created')!.payload, { customerId: sharma.id, code: 'CUS-00001', businessName: 'Sharma Stores', groupId: wholesale.id, status: 'active' });
    assert.deepEqual((events.find((e) => e.event_type === 'customer.updated')!.payload as { fields: string[] }).fields.sort(), ['creditLimit', 'groupId']);
    const audit = await (await stores.forTenant(T)).records(({ rec }) => rec.find('audit', { action: 'customer.update' }));
    assert.equal(audit[0]!.actor, owner.uid);

    // ---- scopes: each operation needs its own scope; people never call operations directly
    assert.equal((await op('create', { input: { businessName: 'Z' } }, { scope: 'customers:read' })).statusCode, 403);
    const person = await app.inject({ method: 'POST', url: '/_api/list', payload: {}, headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'customers', sub: 'user:u1', tid: T, uid: RAVI, scopes: ['customers:read'], mode: 'full' }) } });
    assert.equal(person.statusCode, 403);
    const other = await op('list', {}, { tid: `T-${randomUUID()}`, uid: owner.uid, perms: ['*'] });
    assert.ok(other.statusCode >= 400 && !other.body.includes('Sharma'), other.body);
  });
}

// N2 step 3: customers in the Customers app (container). A NEW workspace (MASTER_DATA_IN_NEW=app) keeps customers and
// groups in the Customers app's store and products and price lists in the Products app's, through the SAME addresses as
// before: people (/v1/customers, /v1/customer-groups, the price of a product for a customer), apps (/internal/core/
// customers: the WhatsApp app finds a sender by number, an Inventory order is priced with the group's list that lives
// with the customer), the role scope (a salesperson sees only their own customers, also through Inventory and WhatsApp
// templates; Payments uses the same addresses), customer.* events from the app reach webhooks through core's bus, home counts.
// An OLD workspace (no customersIn) keeps customers in core's database, unchanged.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';

const skip = inventoryTestsEnabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';

let h: CoreWithInventory;
before(async () => { if (!skip) h = await coreWithInventory({ config: { MASTER_DATA_IN_NEW: 'app' } }); });
after(async () => { if (h) await h.close(); });

type Auth = { accessToken: string; tenantId: string };
const call = (tok: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  h.core.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${tok}` } });
async function signup(name: string): Promise<Auth> {
  const r = await h.core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
/** A salesperson (employee code + PIN, N1): customer.read without customer.all. */
async function salesperson(tok: string): Promise<{ id: string; token: string }> {
  const roles = (await call(tok, 'GET', '/v1/roles')).json();
  const sp = (roles.data ?? roles.roles).find((r: { name: string }) => r.name === 'salesperson');
  const m = await call(tok, 'POST', '/v1/team', { name: 'Ravi Sales', roleId: sp.id, method: 'ecode', pin: '4826' });
  assert.equal(m.statusCode, 201, m.body);
  const member = m.json().member;
  const l = await h.core.inject({ method: 'POST', url: '/v1/auth/login', payload: { identifier: member.employeeCode, pin: '4826' } });
  assert.equal(l.statusCode, 200, l.body);
  return { id: member.id, token: l.json().accessToken };
}
const coreCustomers = async (tid: string) => (await h.admin.query('SELECT code FROM customers WHERE tenant_id=$1', [tid])).rows.map((r) => r.code);

test('CUSTOMERS APP: a new workspace keeps customers and groups in the app; same addresses; the role scope; orders, WhatsApp lookup, events', { skip }, async () => {
  const a = await signup('cus-new');
  const tid = a.tenantId; const tok = a.accessToken;
  const s = (await h.admin.query(`SELECT settings->>'productsIn' AS p, settings->>'customersIn' AS c FROM tenants WHERE id=$1`, [tid])).rows[0];
  assert.deepEqual([s.p, s.c], ['app', 'app']);
  const ravi = await salesperson(tok);

  // ---- a product and a group's price list (Products app); a group with that list (Customers app: one place for it)
  const p = (await call(tok, 'POST', '/v1/products', { sku: 'RICE-5', name: 'Basmati Rice 5kg', basePrice: 500, taxRate: 5 })).json();
  const list = (await call(tok, 'POST', '/v1/price-lists', { name: 'Wholesale', type: 'group' })).json();
  assert.equal((await call(tok, 'POST', `/v1/price-lists/${list.id}/items`, { productId: p.id, price: 480 })).statusCode, 201);
  const grp = await call(tok, 'POST', '/v1/customer-groups', { name: 'Wholesale buyers', priceListId: list.id });
  assert.equal(grp.statusCode, 201, grp.body);
  assert.equal(grp.json().price_list_id, list.id);
  assert.deepEqual((await h.storeQuery<{ name: string; price_list_id: string }>(tid, 'SELECT name, price_list_id FROM cus_groups')).map((r) => [r.name, r.price_list_id]), [['Wholesale buyers', list.id]]);
  assert.equal((await call(tok, 'POST', '/v1/customer-groups', { name: 'Bad', priceListId: tid })).statusCode, 400);   // not a price list
  assert.deepEqual((await call(tok, 'GET', '/v1/customer-groups')).json().data.map((g: { name: string }) => g.name), ['Wholesale buyers']);

  // ---- customers: stored in the app's store, not in core's table; one for Ravi, one for nobody
  const c1 = await call(tok, 'POST', '/v1/customers', { businessName: 'Sharma Stores', whatsappNumber: '+919810000101', groupId: grp.json().id, assignedUserId: ravi.id });
  assert.equal(c1.statusCode, 201, c1.body);
  const sharma = c1.json();
  assert.deepEqual([sharma.code, sharma.group_id, sharma.assigned_user_id], ['CUS-00001', grp.json().id, ravi.id]);
  const gupta = (await call(tok, 'POST', '/v1/customers', { businessName: 'Gupta Traders', whatsappNumber: '+919810000102' })).json();
  assert.equal((await call(tok, 'POST', '/v1/customers', { businessName: 'Copy', whatsappNumber: '+919810000101' })).statusCode, 409);
  assert.deepEqual(await coreCustomers(tid), []);
  assert.deepEqual((await h.storeQuery<{ code: string }>(tid, 'SELECT code FROM cus_customers ORDER BY code')).map((r) => r.code), ['CUS-00001', 'CUS-00002']);
  assert.deepEqual((await call(tok, 'GET', '/v1/customers?q=sharma')).json().data.map((c: { id: string }) => c.id), [sharma.id]);
  assert.equal((await call(tok, 'PATCH', `/v1/customers/${gupta.id}`, { creditLimit: 25000 })).json().credit_limit, '25000.00');
  assert.equal((await call(tok, 'PATCH', `/v1/customers/${gupta.id}`, { priceListId: tid })).statusCode, 400);

  // ---- prices: the group's list that lives with the customer prices the product, for people and for an Inventory order
  const price = (await call(tok, 'GET', `/v1/customers/${sharma.id}/price?productId=${p.id}&qty=1`)).json();
  assert.deepEqual([price.ok, price.unitPrice, price.priceSource], [true, '480.00', 'group_list']);
  const order = await h.invCall('POST', '/orders', tid, { customerId: sharma.id, lines: [{ productId: p.id, qty: 2 }] });
  assert.equal(order.statusCode, 201, order.body);
  assert.equal(order.json().lines[0].unit_price, '480.00');
  assert.equal((await h.invCall('POST', '/orders', tid, { customerId: gupta.id, lines: [{ productId: p.id, qty: 1 }] })).json().lines[0].unit_price, '500.00');
  assert.equal((await call(tok, 'POST', '/v1/customer-prices', { customerId: gupta.id, productId: p.id, price: 470 })).statusCode, 201);
  assert.equal((await call(tok, 'POST', '/v1/customer-prices', { customerId: tid, productId: p.id, price: 1 })).statusCode, 400);   // unknown customer

  // ---- the WhatsApp app finds the sender by number; the AI app matches a name; both through core's address, from the app
  const wa = h.appClient('whatsapp');
  assert.deepEqual((await wa.customers.list(tid, { whatsapp: '+919810000102' })).map((c) => c.id), [gupta.id]);
  assert.equal((await wa.customers.get(tid, sharma.id)).group_name, 'Wholesale buyers');
  assert.equal((await h.appClient('ai').customers.match(tid, 'sharma store'))[0]?.id, sharma.id);

  // ---- the role scope: a salesperson sees and opens only their own customers, everywhere
  assert.deepEqual((await call(ravi.token, 'GET', '/v1/customers')).json().data.map((c: { id: string }) => c.id), [sharma.id]);
  assert.equal((await call(ravi.token, 'GET', `/v1/customers/${gupta.id}`)).statusCode, 404);
  assert.equal((await call(ravi.token, 'GET', `/v1/customers/${gupta.id}/price?productId=${p.id}`)).statusCode, 404);
  assert.equal((await call(ravi.token, 'GET', `/v1/customers/${sharma.id}/price?productId=${p.id}`)).json().unitPrice, '480.00');
  const raviPerms = ['customer.read', 'order.read', 'order.create', 'comms.send', 'comms.read'];
  assert.equal((await h.invCall('POST', '/orders', tid, { customerId: gupta.id, lines: [{ productId: p.id, qty: 1 }] }, { userId: ravi.id, perms: raviPerms })).statusCode, 404);
  const tpl = await call(ravi.token, 'GET', '/v1/apps/whatsapp/templates/customers');
  assert.equal(tpl.statusCode, 200, tpl.body);
  assert.deepEqual(tpl.json().data.map((c: { id: string }) => c.id), [sharma.id]);
  // (Payments filters "my customers" with the same two addresses: customers.list({ assignedTo }) and customers.get, covered above)

  // ---- events: customer.* from the app's outbox reach the bus (webhooks consume them); home counts
  assert.ok((await h.drainCustomers()) >= 2);
  const ev = (await h.admin.query(`SELECT event_type FROM app_events WHERE tenant_id=$1 AND source='customers'`, [tid])).rows.map((r) => r.event_type);
  assert.ok(ev.includes('customer.created') && ev.includes('customer.updated'), JSON.stringify(ev));
  assert.equal((await call(tok, 'GET', '/v1/workspace')).json().counts?.customers, 2);

  // ---- delete; the per-app database choice is open for Customers (its data is in the app)
  assert.equal((await call(tok, 'DELETE', `/v1/customers/${gupta.id}`)).statusCode, 204);
  assert.equal((await call(tok, 'GET', `/v1/customers/${gupta.id}`)).statusCode, 404);
  assert.notEqual((await call(tok, 'POST', '/v1/data-stores/apps/customers', {})).json().error?.code, 'app_uses_workspace_store');
});

test('CUSTOMERS IN CORE: an existing workspace (no customersIn) keeps customers in core\'s database, unchanged', { skip }, async () => {
  const b = await signup('cus-old');
  await h.admin.query(`UPDATE tenants SET settings = settings - 'customersIn' - 'productsIn' WHERE id=$1`, [b.tenantId]);   // as made before this step
  const tok = b.accessToken;
  const cust = (await call(tok, 'POST', '/v1/customers', { businessName: 'Old Customer', whatsappNumber: '+919810000201' })).json();
  assert.deepEqual(await coreCustomers(b.tenantId), [cust.code]);
  assert.deepEqual(await h.storeQuery(b.tenantId, `SELECT 1 FROM information_schema.tables WHERE table_name='cus_customers'`), []);
  assert.deepEqual((await h.appClient('whatsapp').customers.list(b.tenantId, { whatsapp: '+919810000201' })).map((c) => c.id), [cust.id]);
  const db = await call(tok, 'POST', '/v1/data-stores/apps/customers', {});
  assert.deepEqual([db.statusCode, db.json().error.code], [409, 'app_uses_workspace_store']);
});

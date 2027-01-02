// N1b: the team's hierarchy and "who sees what", in the subscriber's hands. A business with custom roles Agent (own),
// TL (team), AM (chain) and Manager (chain, then all): each person sees exactly the customers of the people in their
// scope, through core (/v1/customers), the Customers app, Inventory orders, WhatsApp templates and the bell. Teams,
// a per-person override, reporting-line rules (no cycles, not themselves, not the owner), a role's scope changed takes
// effect at once, the old customer.all rule still works (and a ready-made role's scope can be narrowed), and the
// person's scope travels in core's calls to apps (gateway, app → app).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { unpackVisible } from '@crm/app-sdk';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';
import { notify } from '../notifications/routes.js';

const skip = inventoryTestsEnabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const PIN = '4826';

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
const PERMS = ['customer.read', 'customer.write', 'order.read', 'order.create', 'invoice.read', 'comms.read', 'comms.send'];
async function role(tok: string, name: string, scope: string) {
  const r = await call(tok, 'POST', '/v1/roles', { name, permissions: PERMS, visibility: { scopes: { customers: scope } } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json().id as string;
}
async function member(tok: string, name: string, roleId: string) {
  const m = await call(tok, 'POST', '/v1/team', { name, roleId, method: 'ecode', pin: PIN });
  assert.equal(m.statusCode, 201, m.body);
  return { id: m.json().member.id as string, code: m.json().member.employeeCode as string };
}
const login = async (code: string) => {
  const l = await h.core.inject({ method: 'POST', url: '/v1/auth/login', payload: { identifier: code, pin: PIN } });
  assert.equal(l.statusCode, 200, l.body);
  return l.json().accessToken as string;
};
const names = async (tok: string) => (await call(tok, 'GET', '/v1/customers?limit=100')).json().data.map((c: { business_name: string }) => c.business_name).sort();

test('HIERARCHY: Agent → TL → AM → Manager; teams; per-person override; through Customers, Inventory, WhatsApp templates, the bell', { skip }, async () => {
  const o = await signup('hier');
  const tid = o.tenantId; const tok = o.accessToken;
  const agentR = await role(tok, 'Agent', 'own'), tlR = await role(tok, 'TL', 'team'), amR = await role(tok, 'AM', 'chain'), mgrR = await role(tok, 'Manager', 'chain');
  const a1 = await member(tok, 'Asha Agent', agentR), a2 = await member(tok, 'Bala Agent', agentR), a3 = await member(tok, 'Chetan Agent', agentR);
  const tl = await member(tok, 'Tara TL', tlR), am = await member(tok, 'Amit AM', amR), mgr = await member(tok, 'Mona Manager', mgrR);
  // reporting line: a1, a2 → tl → am → mgr; a3 → am
  for (const [who, to] of [[a1, tl], [a2, tl], [tl, am], [am, mgr], [a3, am]] as const) {
    const r = await call(tok, 'PATCH', `/v1/team/${who.id}`, { reportsTo: to.id });
    assert.equal(r.statusCode, 200, r.body);
  }
  // a product-wise team: a1, a2, led by tl
  const paints = await call(tok, 'POST', '/v1/teams', { name: 'Paints', kind: 'product', leadUserId: tl.id, members: [a1.id, a2.id] });
  assert.equal(paints.statusCode, 201, paints.body);
  assert.deepEqual([paints.json().kind, paints.json().leadUserId, paints.json().members.sort()], ['product', tl.id, [a1.id, a2.id].sort()]);
  assert.equal((await call(tok, 'POST', '/v1/teams', { name: 'paints' })).statusCode, 409);   // same name, any case
  assert.equal((await call(tok, 'POST', '/v1/teams', { name: 'X', members: [tid] })).statusCode, 400);   // not a member here

  // customers: one per person, one unassigned
  for (const [n, who] of [['C1 Asha', a1], ['C2 Bala', a2], ['C3 Chetan', a3], ['C4 Tara', tl], ['C5 Nobody', null]] as const) {
    const r = await call(tok, 'POST', '/v1/customers', { businessName: n, ...(who ? { assignedUserId: who.id } : {}) });
    assert.equal(r.statusCode, 201, r.body);
  }
  const [ta1, ttl, tam, tmgr, ta3] = await Promise.all([login(a1.code), login(tl.code), login(am.code), login(mgr.code), login(a3.code)]);
  assert.deepEqual(await names(ta1), ['C1 Asha']);                                        // own
  assert.deepEqual(await names(ttl), ['C1 Asha', 'C2 Bala', 'C4 Tara']);                 // team (members + lead)
  assert.deepEqual(await names(tam), ['C1 Asha', 'C2 Bala', 'C3 Chetan', 'C4 Tara']);    // chain: everyone below, any depth
  assert.deepEqual(await names(tmgr), ['C1 Asha', 'C2 Bala', 'C3 Chetan', 'C4 Tara']);
  assert.equal((await names(tok)).length, 5);                                             // owner: everything
  // one customer outside the scope: 404, the same as a customer that does not exist
  const c3 = (await call(tok, 'GET', '/v1/customers?q=Chetan')).json().data[0];
  assert.equal((await call(ttl, 'GET', `/v1/customers/${c3.id}`)).statusCode, 404);
  assert.equal((await call(tam, 'GET', `/v1/customers/${c3.id}`)).statusCode, 200);

  // the Manager role's scope changed to "all": at once (no new sign-in), the unassigned customer too
  const roles = (await call(tok, 'GET', '/v1/roles')).json();
  assert.equal(roles.roles.find((r: { id: string }) => r.id === mgrR).visibility.scopes.customers, 'chain');
  assert.equal(roles.roles.find((r: { name: string }) => r.name === 'salesperson').visibility.scopes.customers, 'own');   // defaults shown
  assert.equal(roles.roles.find((r: { name: string }) => r.name === 'sales_manager').visibility.scopes.customers, 'all');
  assert.equal((await call(tok, 'PATCH', `/v1/roles/${mgrR}`, { visibility: { scopes: { customers: 'all' } } })).statusCode, 200);
  assert.equal((await names(tmgr)).length, 5);
  assert.equal((await call(tok, 'PATCH', `/v1/roles/${mgrR}`, { visibility: { scopes: { customers: 'sideways' } } })).statusCode, 400);
  assert.equal((await call(tok, 'PATCH', `/v1/roles/${mgrR}`, { visibility: { scopes: { gold: 'all' } } })).statusCode, 400);

  // a per-person override: Chetan (own) also sees the Paints team
  const pid = paints.json().id;
  assert.equal((await call(tok, 'PATCH', `/v1/team/${a3.id}`, { visibility: { scopes: { customers: 'team' }, teams: [pid] } })).statusCode, 200);
  assert.deepEqual(await names(ta3), ['C1 Asha', 'C2 Bala', 'C3 Chetan', 'C4 Tara']);
  assert.equal((await call(tok, 'PATCH', `/v1/team/${a3.id}`, { visibility: { teams: [tid] } })).statusCode, 400);   // unknown team
  assert.equal((await call(tok, 'PATCH', `/v1/team/${a3.id}`, { visibility: null })).statusCode, 200);               // cleared
  assert.deepEqual(await names(ta3), ['C3 Chetan']);

  // reporting-line rules
  const cyc = await call(tok, 'PATCH', `/v1/team/${am.id}`, { reportsTo: a1.id });   // a1 → tl → am → a1
  assert.deepEqual([cyc.statusCode, cyc.json().error.code], [400, 'reports_to_cycle']);
  assert.equal((await call(tok, 'PATCH', `/v1/team/${am.id}`, { reportsTo: am.id })).json().error.code, 'reports_to_self');
  const ownerId = (await h.admin.query('SELECT owner_user_id FROM tenants WHERE id=$1', [tid])).rows[0].owner_user_id;
  assert.equal((await call(tok, 'PATCH', `/v1/team/${ownerId}`, { reportsTo: mgr.id })).statusCode, 403);
  const other = await signup('hier-other');
  assert.equal((await call(tok, 'PATCH', `/v1/team/${a1.id}`, { reportsTo: (await h.admin.query('SELECT owner_user_id FROM tenants WHERE id=$1', [other.tenantId])).rows[0].owner_user_id })).statusCode, 400);
  // the team list shows the structure (no other business ever)
  const team = (await call(tok, 'GET', '/v1/team')).json();
  assert.equal(team.members.find((m: { id: string }) => m.id === a1.id).reportsTo, tl.id);
  assert.deepEqual(team.members.find((m: { id: string }) => m.id === a1.id).teams, [pid]);
  assert.deepEqual(team.visibility.modules.map((m: { key: string }) => m.key), ['customers', 'email', 'leads', 'helpdesk', 'fieldsales', 'calls']);   // N12: core's Phone calls module; Email (N7), Helpdesk (N10), Leads (N4) and Field sales (N18) declare their own modules
  assert.ok(team.visibility.switches.some((s: { key: string }) => s.key === 'export'));
  assert.ok(!JSON.stringify(team).includes(other.tenantId));
  // every change is in the activity log
  const acts = (await call(tok, 'GET', '/v1/team/activity')).json().data.map((x: { action: string }) => x.action);
  for (const want of ['team.reports_to_changed', 'team.team_created', 'team.visibility_changed', 'role.visibility_changed']) assert.ok(acts.includes(want), want);
  // a salesperson cannot touch any of it
  assert.equal((await call(ttl, 'GET', '/v1/teams')).statusCode, 403);

  // ---- the same scope through the apps
  const p = (await call(tok, 'POST', '/v1/products', { sku: 'PNT-1', name: 'Paint 1L', basePrice: 100, taxRate: 18 })).json();
  const all = (await call(tok, 'GET', '/v1/customers?limit=100')).json().data as { id: string; business_name: string }[];
  const id = (n: string) => all.find((c) => c.business_name.startsWith(n))!.id;
  for (const c of ['C1', 'C3', 'C5']) assert.equal((await h.invCall('POST', '/orders', tid, { customerId: id(c), lines: [{ productId: p.id, qty: 1 }] })).statusCode, 201);
  const orderCustomers = async (t: string) => (await call(t, 'GET', '/v1/apps/inventory/orders')).json().data.map((x: { customer_id: string }) => all.find((c) => c.id === x.customer_id)!.business_name.slice(0, 2)).sort();
  assert.deepEqual(await orderCustomers(ttl), ['C1']);
  assert.deepEqual(await orderCustomers(tam), ['C1', 'C3']);
  assert.deepEqual(await orderCustomers(tmgr), ['C1', 'C3', 'C5']);
  assert.equal((await call(ttl, 'GET', `/v1/apps/inventory/orders?customerId=${id('C3')}`)).json().data.length, 0);
  // WhatsApp: whom a template can go to
  const tpl = async (t: string) => (await call(t, 'GET', '/v1/apps/whatsapp/templates/customers')).json().data.map((c: { name: string }) => c.name.slice(0, 2)).sort();
  assert.deepEqual(await tpl(ttl), ['C1', 'C2', 'C4']);
  assert.deepEqual(await tpl(ta1), ['C1']);
  assert.equal((await call(ttl, 'GET', `/v1/apps/whatsapp/templates/customers/${id('C3')}`)).statusCode, 404);
  // the bell: a message from Asha's customer reaches Asha, her TL and AM, not another agent
  await notify(h.admin, tid, 'whatsapp', { kind: 'whatsapp.message', title: 'WhatsApp: C1 Asha', perm: 'comms.read', allPerm: 'customer.all', userId: a1.id });
  const bell = async (t: string) => (await call(t, 'GET', '/v1/notifications')).json().data.map((n: { title: string }) => n.title);
  assert.deepEqual(await bell(ta1), ['WhatsApp: C1 Asha']);
  assert.deepEqual(await bell(ttl), ['WhatsApp: C1 Asha']);
  assert.deepEqual(await bell(tam), ['WhatsApp: C1 Asha']);
  assert.deepEqual(await bell(ta3), []);

  // ---- deleting a team: its members' scope shrinks at once
  assert.equal((await call(tok, 'DELETE', `/v1/teams/${pid}`)).statusCode, 204);
  assert.deepEqual(await names(ttl), ['C4 Tara']);
});

test('HIERARCHY back-compat: no setting = the old rule (customer.all sees all); a ready-made role can be narrowed and customer.all follows', { skip }, async () => {
  const o = await signup('hier-bc');
  const tok = o.accessToken;
  const roles = (await call(tok, 'GET', '/v1/roles')).json().roles as { id: string; name: string }[];
  const rid = (n: string) => roles.find((r) => r.name === n)!.id;
  const sm = (await call(tok, 'POST', '/v1/team', { name: 'Sam Manager', roleId: rid('sales_manager'), method: 'ecode', pin: PIN })).json().member;
  const sp = (await call(tok, 'POST', '/v1/team', { name: 'Sid Sales', roleId: rid('salesperson'), method: 'ecode', pin: PIN })).json().member;
  for (const [n, who] of [['Mine', sp.id], ['Theirs', null]] as const) await call(tok, 'POST', '/v1/customers', { businessName: n, ...(who ? { assignedUserId: who } : {}) });
  const tsm = await login(sm.employeeCode), tsp = await login(sp.employeeCode);
  assert.deepEqual(await names(tsm), ['Mine', 'Theirs']);   // sales_manager holds customer.all
  assert.deepEqual(await names(tsp), ['Mine']);             // salesperson: their own
  // a ready-made role: permissions fixed, its visibility the subscriber's
  assert.equal((await call(tok, 'PATCH', `/v1/roles/${rid('sales_manager')}`, { permissions: ['customer.read'] })).statusCode, 403);
  assert.equal((await call(tok, 'PATCH', `/v1/roles/${rid('sales_manager')}`, { visibility: { scopes: { customers: 'own' } } })).statusCode, 200);
  assert.deepEqual(await names(tsm), []);
  // a fresh sign-in: customer.all left their permissions (older checks agree with the scope)
  const again = await h.core.inject({ method: 'POST', url: '/v1/auth/login', payload: { identifier: sm.employeeCode, pin: PIN } });
  const perms = JSON.parse(Buffer.from(again.json().accessToken.split('.')[1], 'base64url').toString()).perms as string[];
  assert.ok(!perms.includes('customer.all'));
  // the owner role cannot be narrowed
  assert.equal((await call(tok, 'PATCH', `/v1/roles/${rid('owner')}`, { visibility: { scopes: { customers: 'own' } } })).statusCode, 403);
});

test('HIERARCHY travels: core signs the person\'s scope into its calls to apps (callAppOp), owner = everything', { skip }, async () => {
  const o = await signup('hier-tok');
  const roles = (await call(o.accessToken, 'GET', '/v1/roles')).json().roles as { id: string; name: string }[];
  const sp = (await call(o.accessToken, 'POST', '/v1/team', { name: 'Tok Sales', roleId: roles.find((r) => r.name === 'salesperson')!.id, method: 'ecode', pin: PIN })).json().member;
  const { memberAccess } = await import('../identity/perms.js');
  const ownerId = (await h.admin.query('SELECT owner_user_id FROM tenants WHERE id=$1', [o.tenantId])).rows[0].owner_user_id;
  const own = await memberAccess(h.admin, o.tenantId, ownerId, { fresh: true });
  assert.equal(own!.vis.customers, '*');
  assert.ok(own!.vsw.includes('export'));
  const s = await memberAccess(h.admin, o.tenantId, sp.id, { fresh: true });
  assert.deepEqual([...(unpackVisible(s!.vis.customers!) as Set<string>)], [sp.id]);
  assert.ok(!s!.vsw.includes('export'));
});

test('HIERARCHY in a business whose customers are still in core: the same team scope on core\'s own tables', { skip }, async () => {
  const o = await signup('hier-core');
  const tok = o.accessToken;
  await h.admin.query(`UPDATE tenants SET settings = settings - 'productsIn' - 'customersIn' WHERE id=$1`, [o.tenantId]);
  await new Promise((r) => setTimeout(r, 11_000));   // core caches "where are this business's customers" for 10 s
  const tlR = await role(tok, 'TL', 'team'), agentR = await role(tok, 'Agent', 'own');
  const tl = await member(tok, 'Core TL', tlR), a1 = await member(tok, 'Core Agent', agentR), a2 = await member(tok, 'Core Other', agentR);
  assert.equal((await call(tok, 'POST', '/v1/teams', { name: 'North', kind: 'area', leadUserId: tl.id, members: [a1.id] })).statusCode, 201);
  for (const [n, who] of [['K1', a1], ['K2', a2], ['K3', tl]] as const) assert.equal((await call(tok, 'POST', '/v1/customers', { businessName: n, assignedUserId: who.id })).statusCode, 201);
  assert.equal((await h.admin.query('SELECT count(*)::int AS n FROM customers WHERE tenant_id=$1', [o.tenantId])).rows[0].n, 3);   // core's table
  const ttl = await login(tl.code);
  assert.deepEqual(await names(ttl), ['K1', 'K3']);
  const k2 = (await call(tok, 'GET', '/v1/customers?q=K2')).json().data[0];
  assert.ok(k2);
  assert.equal((await call(ttl, 'GET', `/v1/customers/${k2.id}`)).statusCode, 404);
});

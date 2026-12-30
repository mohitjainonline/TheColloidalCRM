// The Field sales app on every engine (Postgres, MySQL, SQL Server, MongoDB, a Google Sheet): beats planned by the team
// lead (scope, reorder), the salesman's day (attendance with location, check-in with the distance from the shop's saved
// place, one open visit at a time), the order at the visit through Inventory's create_order (source fieldsales, once per
// visit), cash / UPI / cheque through Inventory's record_payment, check-out outcomes, a new shop, targets + achievement,
// the leaderboard, the manager's live view (missed visits, attendance), CSV (formula-safe), who sees what (N1b), events.
// Core and the Inventory app are stand-ins.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { OutboxPoller, generateKeyPair, packVisible, signToken, staticResolver, type CoreClient, type OutgoingEvent } from '@crm/app-sdk';
import { testEngines } from '@crm/app-sdk/testing';
import { buildFieldSalesApp, buildStores } from './app.js';
import { cell, dayIn, metres, weekdayOf } from './service.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);

const OWNER = randomUUID(), TL = randomUUID(), S1 = randomUUID(), S2 = randomUUID(), OTHER = randomUUID();
const C1 = randomUUID(), C2 = randomUUID(), C3 = randomUUID(), C4 = randomUUID(), HIDDEN = randomUUID(), P1 = randomUUID();
const NAMES: Record<string, string> = { [C1]: 'Sharma Traders', [C2]: 'Gupta Stores', [C3]: 'Verma Paints', [C4]: '=HYPERLINK("http://x")' };
const SHOP = { lat: 28.6562, lng: 77.2410 };                       // Chandni Chowk-ish

test('days in the business\'s time zone, weekdays, distances, CSV cells', () => {
  assert.equal(dayIn('Asia/Kolkata', new Date('2026-12-20T19:00:00Z')), '2026-12-21');   // 00:30 IST is already Monday
  assert.equal(weekdayOf('2026-12-21'), 1);
  assert.ok(Math.abs(metres(SHOP, { lat: SHOP.lat + 0.001, lng: SHOP.lng }) - 111) <= 1);
  assert.equal(cell('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(cell('a,"b"'), '"a,""b"""');
});

for (const eng of engines) {
  test(`fieldsales on ${eng.name}: beats, day, check-in, order, payment, targets, manager view, scope, events`, { skip: eng.skip }, async () => {
    const T = `T-fs-${eng.name}`;
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const notes: Record<string, unknown>[] = [];
    const calls: { app: string; path: string; userId?: string; body: Record<string, unknown> }[] = [];
    const created: Record<string, unknown>[] = [];
    const core = {
      team: { list: async () => ({
        members: [
          { userId: OWNER, name: 'Owner', role: 'owner', reportsTo: null, teamIds: [], active: true },
          { userId: TL, name: 'Tara TL', role: 'sales_manager', reportsTo: OWNER, teamIds: [], active: true },
          { userId: S1, name: 'Ravi', role: 'salesperson', reportsTo: TL, teamIds: [], active: true },
          { userId: S2, name: 'Sita', role: 'salesperson', reportsTo: TL, teamIds: [], active: true },
          { userId: OTHER, name: 'Anil', role: 'salesperson', reportsTo: OWNER, teamIds: [], active: true }], teams: [] }) },
      workspace: { get: async () => ({ timezone: 'Asia/Kolkata', displayName: 'Colloidal Paints' }) },
      notifications: { notify: async (_t: string, n: Record<string, unknown>) => { notes.push(n); return { id: randomUUID() }; } },
      customers: {
        get: async (_t: string, id: string) => { if (!NAMES[id]) throw Object.assign(new Error('not found'), { status: 404 }); return { id, code: 'CUS-1', business_name: NAMES[id] }; },
        list: async () => Object.entries(NAMES).map(([id, n]) => ({ id, code: 'CUS-1', business_name: n, whatsapp_number: null })),
        create: async (_t: string, input: Record<string, unknown>, uid: string) => { created.push({ ...input, uid }); return { id: randomUUID(), code: 'CUS-00099', business_name: input.businessName }; }
      },
      products: { list: async () => [{ id: P1, sku: 'PNT-1', name: 'Paint 1L', uom: 'ltr', min_order_qty: '1' }] },
      pricing: { quote: async (_t: string, _c: string, lines: { productId: string; qty: number }[]) => lines.map((l) => ({ productId: l.productId, qty: l.qty, ok: true, unitPrice: '100.00', lineTotal: (118 * l.qty).toFixed(2) })) },
      call: async (app: string, path: string, o: { userId?: string; body: Record<string, unknown> }) => {
        calls.push({ app, path, userId: o.userId, body: o.body });
        if (app === 'inventory' && path === '/create_order') return { order: { id: randomUUID(), order_no: 'ORD-00007', total: (118 * Number((o.body.lines as { qty: number }[])[0]!.qty)).toFixed(2), status: 'confirmed', approval_status: 'not_required' }, replayed: false };
        if (app === 'inventory' && path === '/record_payment') return { duplicate: false, paymentId: randomUUID(), allocations: [], unallocated: String(o.body.amount) };
        if (app === 'inventory' && path === '/customer_summary') return { outstanding: '2500.00', overdue: '0.00' };
        if (app === 'inventory' && path === '/recent_orders') return { data: [] };
        throw new Error(`unexpected ${app}${path}`);
      }
    } as unknown as CoreClient;
    let clock = new Date('2026-12-21T04:00:00Z');                      // Monday 09:30 in India
    const app = await buildFieldSalesApp({ corePublicKey: keys.publicKey, stores, core, now: () => clock });
    cleanup.push(() => app.close());

    const token = (uid: string, perms: string[], vis?: string[]) =>
      signToken(keys.privateKey, { iss: 'core', aud: 'fieldsales', sub: `user:${uid}`, tid: T, uid, perms, ...(vis ? { vis: { fieldsales: packVisible(vis) } } : {}), mode: 'full' });
    const OWN = token(OWNER, ['*']);
    const TLT = token(TL, ['fieldsales.use', 'fieldsales.plan', 'fieldsales.report'], [TL, S1, S2]);
    const R = token(S1, ['fieldsales.use'], [S1]);
    const SI = token(S2, ['fieldsales.use'], [S2]);
    const as = (tok: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, payload, headers: { 'x-crm-internal': tok } });
    const at = (dLat = 0, accuracy = 12) => ({ lat: SHOP.lat + dLat, lng: SHOP.lng, accuracy });

    // ---- settings: only the admin; defaults
    assert.equal((await as(R, 'GET', '/meta')).json().settings.maxDistanceM, 200);
    assert.equal((await as(TLT, 'PUT', '/settings', { maxDistanceM: 150 })).statusCode, 403);
    assert.equal((await as(OWN, 'PUT', '/settings', { maxDistanceM: 150 })).json().maxDistanceM, 150);

    // ---- beats: the TL plans for their team only; reorder; the salesman sees their own
    assert.equal((await as(R, 'POST', '/beats', { name: 'x' })).statusCode, 403);
    assert.equal((await as(TLT, 'POST', '/beats', { name: 'Not mine', salesmanId: OTHER })).statusCode, 403);
    const shops = [C1, C2, C3].map((id) => ({ customerId: id, name: NAMES[id]! }));
    const b1 = await as(TLT, 'POST', '/beats', { name: 'Monday – Sadar Bazar', weekday: 1, salesmanId: S1, shops });
    assert.equal(b1.statusCode, 201, b1.body);
    const beat = b1.json();
    assert.equal((await as(TLT, 'POST', '/beats', { name: 'Dup', shops: [shops[0], shops[0]] })).json().error.code, 'duplicate_shop');
    const re = (await as(TLT, 'PUT', `/beats/${beat.id}`, { name: beat.name, weekday: 1, salesmanId: S1, shops: [shops[1], shops[0], shops[2]] })).json();
    assert.deepEqual(re.shops.map((s: { customerId: string }) => s.customerId), [C2, C1, C3]);
    await as(TLT, 'POST', '/beats', { name: 'Tuesday', weekday: 2, salesmanId: S1, shops: [shops[2]] });
    assert.equal((await as(R, 'GET', '/beats')).json().data.length, 2);
    assert.equal((await as(SI, 'GET', '/beats')).json().data.length, 0);
    assert.equal((await as(R, 'PUT', `/beats/${beat.id}`, { name: 'mine now' })).statusCode, 403);

    // ---- the day: today's beat only (Monday); nothing before the day starts; location needed
    let day = (await as(R, 'GET', '/today')).json();
    assert.deepEqual([day.day, day.weekday, day.beats.length, day.beats[0].shops.map((s: { state: string }) => s.state)], ['2026-12-21', 'Monday', 1, ['pending', 'pending', 'pending']]);
    assert.equal((await as(R, 'POST', '/visits', { customerId: C2, location: at() })).json().error.code, 'day_not_started');
    assert.equal((await as(R, 'POST', '/day/start', {})).json().error.code, 'location_required');
    const start = (await as(R, 'POST', '/day/start', { location: { ...at(), accuracy: 30 } })).json();
    assert.deepEqual([start.day, start.start.accuracy, typeof start.start.map], ['2026-12-21', 30, 'string']);
    assert.equal((await as(R, 'POST', '/day/start', { location: at() })).json().startAt, start.startAt);      // once a day

    // ---- check-in at the first shop: no saved place yet → this good location saves it
    const v1 = await as(R, 'POST', '/visits', { customerId: C2, location: at() });
    assert.equal(v1.statusCode, 201, v1.body);
    const V1 = v1.json();
    assert.deepEqual([V1.planned, V1.beatId, V1.distanceM, V1.far, V1.status], [true, beat.id, null, false, 'open']);
    assert.match(V1.map, /^https:\/\/www\.openstreetmap\.org\/\?mlat=28\.656200&mlon=77\.241000#map=18\//);
    assert.equal((await as(R, 'POST', '/visits', { customerId: C1, location: at() })).json().error.code, 'visit_open');
    assert.equal((await as(R, 'POST', '/day/end', { location: at() })).json().error.code, 'visit_open');

    // ---- the order: the customer's prices, through Inventory (the salesman named, one per visit)
    const q = (await as(R, 'POST', `/visits/${V1.id}/quote`, { lines: [{ productId: P1, qty: 10 }] })).json();
    assert.equal(q.total, '1180.00');
    const ord = await as(R, 'POST', `/visits/${V1.id}/order`, { lines: [{ productId: P1, qty: 10 }] });
    assert.equal(ord.statusCode, 200, ord.body);
    const oc = calls.find((c) => c.path === '/create_order')!;
    assert.deepEqual([oc.userId, oc.body.source, oc.body.externalRef, oc.body.customerId], [S1, 'fieldsales', `visit:${V1.id}`, C2]);
    assert.equal((await as(R, 'POST', `/visits/${V1.id}/order`, { lines: [{ productId: P1, qty: 1 }] })).json().error.code, 'order_exists');
    assert.equal((await as(SI, 'POST', `/visits/${V1.id}/order`, { lines: [{ productId: P1, qty: 1 }] })).statusCode, 404);      // not hers

    // ---- payment: UPI needs the UTR; cash goes to Inventory's ledger once
    assert.equal((await as(R, 'POST', `/visits/${V1.id}/payment`, { amount: 500, method: 'upi' })).statusCode, 400);
    const pay = (await as(R, 'POST', `/visits/${V1.id}/payment`, { amount: 500, method: 'cash' })).json();
    assert.equal(pay.amount, '500.00');
    const pc = calls.find((c) => c.path === '/record_payment')!;
    assert.deepEqual([pc.userId, pc.body.method, pc.body.provider, pc.body.providerRef, pc.body.amount], [S1, 'cash', 'fieldsales', `visit:${V1.id}`, '500.00']);
    assert.equal((await as(R, 'POST', `/visits/${V1.id}/payment`, { amount: 5, method: 'cash' })).json().error.code, 'payment_exists');
    assert.equal((await as(R, 'GET', `/visits/${V1.id}/customer`)).json().summary.outstanding, '2500.00');

    // ---- check-out: the outcome must fit
    assert.equal((await as(R, 'POST', `/visits/${V1.id}/checkout`, { outcome: 'no_order' })).json().error.code, 'reason_required');
    clock = new Date('2026-12-21T04:20:00Z');
    const out1 = (await as(R, 'POST', `/visits/${V1.id}/checkout`, { outcome: 'order', note: 'Wants blue next time', location: at() })).json();
    assert.deepEqual([out1.status, out1.outcome, out1.order.number, out1.payment.method], ['done', 'order', 'ORD-00007', 'cash']);
    assert.equal((await as(R, 'POST', `/visits/${V1.id}/checkout`, { outcome: 'note', note: 'x' })).json().error.code, 'visit_closed');

    // ---- the next shop has a place set by the TL; a check-in 300 m away is flagged and managers are told
    assert.equal((await as(R, 'PUT', `/shops/${C1}/location`, { location: at() })).statusCode, 403);
    assert.equal((await as(TLT, 'PUT', `/shops/${C1}/location`, { location: at() })).json().hasLocation, true);
    const V2 = (await as(R, 'POST', '/visits', { customerId: C1, location: at(0.0027) })).json();
    assert.equal(V2.far, true);
    assert.ok(V2.distanceM > 290 && V2.distanceM < 310, String(V2.distanceM));
    assert.ok(notes.some((n) => n.kind === 'fieldsales_far' && n.perm === 'fieldsales.report'));
    assert.equal((await as(R, 'POST', `/visits/${V2.id}/checkout`, { outcome: 'order' })).json().error.code, 'no_order');
    assert.equal((await as(R, 'POST', `/visits/${V2.id}/checkout`, { outcome: 'no_order', reason: 'Shop closed' })).json().reason, 'Shop closed');

    // ---- a shop not on the beat (a customer they see); one they do not see is "not found"
    assert.equal((await as(R, 'POST', '/visits', { customerId: HIDDEN, location: at() })).statusCode, 404);
    const V3 = (await as(R, 'POST', '/visits', { customerId: C4, location: at() })).json();
    assert.deepEqual([V3.planned, V3.beatId, V3.distanceM], [false, null, null]);
    await as(R, 'POST', `/visits/${V3.id}/checkout`, { outcome: 'note', note: 'Owner will call' });

    // ---- a new shop from the field: a customer given to the salesman; counts as a new shop
    const ns = await as(R, 'POST', '/shops', { name: 'Naya Hardware', phone: '9811100009', location: at(0.01) });
    assert.equal(ns.statusCode, 201, ns.body);
    assert.deepEqual([created[0]!.assignedUserId, created[0]!.whatsappNumber, created[0]!.uid, ns.json().hasLocation], [S1, '+919811100009', S1, true]);

    // ---- who sees what: the salesman only their own; the TL their team
    assert.equal((await as(SI, 'GET', `/visits/${V1.id}`)).statusCode, 404);
    assert.equal((await as(TLT, 'GET', `/visits/${V1.id}`)).statusCode, 200);
    assert.equal((await as(SI, 'GET', `/today?userId=${S1}`)).statusCode, 404);
    assert.equal((await as(TLT, 'GET', `/today?userId=${S1}`)).json().visits.length, 3);
    assert.equal((await as(R, 'GET', '/team/today')).statusCode, 403);

    // ---- targets: the TL for their team (not for themselves); the salesman cannot
    assert.equal((await as(R, 'PUT', '/targets', { userId: S1, month: '2026-12', visits: 99 })).statusCode, 403);
    assert.equal((await as(TLT, 'PUT', '/targets', { userId: TL, month: '2026-12', visits: 99 })).statusCode, 403);
    assert.equal((await as(TLT, 'PUT', '/targets', { userId: OTHER, month: '2026-12', visits: 99 })).statusCode, 403);
    assert.equal((await as(TLT, 'PUT', '/targets', { userId: S1, month: '2026-12', ordersValue: 11800, visits: 30, newShops: 2 })).statusCode, 200);
    assert.equal((await as(TLT, 'PUT', '/targets', { userId: S1, month: '2026-12', ordersValue: 23600, visits: 30, newShops: 2 })).statusCode, 200);   // changed, not doubled
    day = (await as(R, 'GET', '/today')).json();
    assert.deepEqual([day.today.visits, day.today.ordersValue, day.today.collected, day.today.newShops], [3, 1180, 500, 1]);
    assert.deepEqual([day.month.target.ordersValue, day.month.pct.ordersValue, day.month.pct.visits, day.month.pct.newShops], [23600, 5, 10, 50]);
    assert.deepEqual(day.beats[0].shops.map((s: { state: string }) => s.state), ['visited', 'visited', 'pending']);
    assert.equal((await as(SI, 'GET', '/targets')).json().data.length, 0);

    // ---- end of day
    clock = new Date('2026-12-21T12:30:00Z');
    const end = (await as(R, 'POST', '/day/end', { location: at() })).json();
    assert.equal(end.hours, 8.5);

    // ---- manager: leaderboard, live list, missed shop, attendance, CSV
    const board = (await as(TLT, 'GET', '/leaderboard')).json();
    assert.equal(board.month, '2026-12');
    assert.deepEqual(board.data.map((x: { name: string }) => x.name), ['Ravi']);                  // only people with beats or targets, in scope
    assert.deepEqual([board.data[0].rank, board.data[0].ordersValue, board.data[0].visits, board.data[0].newShops, board.data[0].pct.ordersValue], [1, 1180, 3, 1, 5]);
    const live = (await as(TLT, 'GET', '/team/today')).json();
    assert.equal(live.checkins.length, 3);
    assert.ok(live.checkins.every((c: { name: string }) => c.name === 'Ravi'));
    assert.deepEqual(live.missed.map((m: { customerId: string }) => m.customerId), [C3]);
    assert.deepEqual([live.attendance.length, live.attendance[0].visits, live.attendance[0].far, live.attendance[0].hours], [1, 3, 1, 8.5]);
    assert.equal((await as(OWN, 'GET', '/team/today')).json().checkins.length, 3);
    const tomorrow = (await as(TLT, 'GET', '/team/today?day=2026-12-22')).json();
    assert.deepEqual([tomorrow.checkins.length, tomorrow.missed.length], [0, 0]);                  // the future is not "missed"
    const rep = (await as(TLT, 'GET', '/reports/attendance?from=2026-12-01&to=2026-12-31')).json();
    assert.deepEqual([rep.data.length, rep.data[0].name, rep.data[0].visits, rep.data[0].orders], [1, 'Ravi', 3, 1]);
    assert.equal((await as(TLT, 'GET', '/reports/attendance?from=2026-01-01&to=2026-12-31')).statusCode, 400);   // at most 3 months
    const file = await as(TLT, 'GET', '/reports/visits.csv?from=2026-12-21&to=2026-12-21');
    assert.match(String(file.headers['content-type']), /^text\/csv/);
    const lines = file.body.trim().split('\r\n');
    assert.equal(lines.length, 4);
    assert.ok(lines[0]!.startsWith('Day,Salesman,Shop'));
    assert.ok(file.body.includes(`"'=HYPERLINK(""http://x"")"`));                                   // a formula never runs in Excel
    assert.ok(file.body.includes('ORD-00007,1180.00,500.00,cash'));
    assert.equal((await as(TLT, 'GET', '/reports/attendance.csv?from=2026-12-21&to=2026-12-21')).body.split('\r\n')[1]!.split(',')[1], 'Ravi');
    assert.equal((await as(R, 'GET', '/reports/visits.csv?from=2026-12-21&to=2026-12-21')).statusCode, 403);

    // ---- beat delete; the summary op; events through the outbox
    assert.equal((await as(TLT, 'DELETE', `/beats/${beat.id}`)).json().deleted, true);
    assert.equal((await as(R, 'GET', '/beats')).json().data.length, 1);
    const sum = await app.inject({ method: 'POST', url: '/_api/summary', payload: { userId: S1 },
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'fieldsales', sub: 'core', tid: T, scopes: ['fieldsales:read'], mode: 'full' }) } });
    assert.deepEqual([sum.json().visits, sum.json().orders, sum.json().ordersValue], [3, 1, '1180.00']);
    const bus: OutgoingEvent[] = [];
    await new OutboxPoller({ stores, send: async (b) => { bus.push(...b); }, tenants: async () => [T] }).runOnce();
    const types = bus.map((e) => e.type);
    assert.equal(types.filter((t) => t === 'visit.checked_in').length, 3);
    assert.equal(types.filter((t) => t === 'visit.completed').length, 3);
    const done = bus.find((e) => e.type === 'visit.completed' && (e.payload as { outcome: string }).outcome === 'order')!.payload as Record<string, unknown>;
    assert.deepEqual([done.orderNo, done.orderTotal, done.minutes, (done.payment as { method: string }).method], ['ORD-00007', '1180.00', 20, 'cash']);
  });
}

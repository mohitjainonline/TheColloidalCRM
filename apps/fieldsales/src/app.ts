import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, RecordConflict, StoreManager, createAppServer, uuidv7, type CoreClient, type CoreTeam, type KeyInput, type Records, type Row, type StoreManagerOptions, type StoreResolver, type TenantContext } from '@crm/app-sdk';
import { manifest } from './manifest.js';
import { schema } from './schema.js';
import {
  DAY, MONTH, WEEKDAYS, achieved, attendanceOut, audit, beatBody, beatOut, can, csv, dayIn, locCols, locationIn, mapLink, metres, monthEnd, need, notFound, num, pct,
  saveBeat, saveSettings, scopeOf, sees, seesBeat, settings, settingsBody, targetBody, visitOut, weekdayOf, type Ctx, type Loc, type Settings
} from './service.js';

export function buildStores(resolver: StoreResolver, maxStores?: number, more: Partial<StoreManagerOptions> = {}): StoreManager {
  return new StoreManager({ manifest, schema, resolver, migrationsDir: '/nonexistent', maxStores, ...more });
}

const uuid = z.string().uuid();
const TTL_MS = 60_000;
const money = z.union([z.string().regex(/^\d+(\.\d{1,2})?$/), z.number().positive()]);
const lineIn = z.object({ productId: uuid, qty: z.union([z.number().positive(), z.string().regex(/^\d+(\.\d{1,3})?$/)]) }).strict();

export interface FieldSalesAppOptions { corePublicKey: KeyInput; stores: StoreManager; core: CoreClient; now?: () => Date; logger?: boolean }

/**
 * Field sales (N18). People reach the routes through core's gateway with their permissions and "Kya dikhe" → Field sales
 * signed in. The salesman's phone gives its location through the shell (crm.locate). An order at a visit is made by the
 * Inventory app (its create_order op, source "fieldsales", the customer's own prices from core's pricing engine, one order
 * per visit); a payment at a visit goes into the Inventory ledger (record_payment op, cash / UPI / cheque, once per visit).
 */
export function buildFieldSalesApp(o: FieldSalesAppOptions) {
  const { core, stores } = o;
  const now = o.now ?? (() => new Date());

  // ------------------------------------------------------------ the business's team and time zone (cached a minute)
  const cache = new Map<string, { at: number; team: CoreTeam; tz: string }>();
  const biz = async (tid: string) => {
    const hit = cache.get(tid);
    if (hit && Date.now() - hit.at < TTL_MS) return hit;
    const [team, ws] = await Promise.all([core.team.list(tid).catch(() => ({ members: [], teams: [] }) as CoreTeam), core.workspace.get(tid).catch(() => null)]);
    const v = { at: Date.now(), team, tz: ws?.timezone || 'Asia/Kolkata' };
    cache.set(tid, v);
    return v;
  };
  const today = async (tid: string) => dayIn((await biz(tid)).tz, now());

  const ctxOf = (req: FastifyRequest): Ctx => ({ userId: req.ctx.userId ?? null, perms: req.ctx.perms ?? [], ...(req.ctx.vis ? { vis: req.ctx.vis } : {}), ...(req.ctx.vsw ? { vsw: req.ctx.vsw } : {}) });
  const person = (req: FastifyRequest, perm: string) => { if (!req.ctx.userId) throw new HttpError(403, 'forbidden', 'A person must ask'); const c = { ...ctxOf(req), userId: req.ctx.userId }; need(c, perm); return c; };
  const read = async <T>(req: FastifyRequest, fn: (rec: Records) => Promise<T>) => (await req.store()).records(({ rec }) => fn(rec));
  const people = async (tid: string, c: Ctx) => { const v = scopeOf(c); return (await biz(tid)).team.members.filter((m) => m.active && (!v || v.has(m.userId))); };
  const nameOf = async (tid: string, uid: unknown) => (await biz(tid)).team.members.find((m) => m.userId === uid)?.name ?? 'Someone';
  const needLoc = (s: Settings, l: Loc | null | undefined) => { if (!l && s.requireLocation) throw new HttpError(422, 'location_required', 'Please allow location on your phone and try again'); };

  /** Another app (Inventory) for the person: their rights go along; an app the business does not have = a clear message. */
  const appCall = async <T>(tid: string, userId: string | null, slug: string, op: string, body: unknown): Promise<T> =>
    core.call<T>(slug, op, { tenantId: tid, method: 'POST', userId: userId ?? undefined, body }).catch((e: unknown) => {
      const m = e instanceof Error ? e.message : '';
      const code = (e as { code?: string }).code, st = (e as { status?: number }).status;
      if (code === 'app_not_subscribed' || (st === 404 && /No such app|has no operation/.test(m))) throw new HttpError(409, `${slug}_not_added`, 'Add the Inventory app first (orders and payments are kept there).');
      throw new HttpError(st && st >= 400 && st < 500 ? st : 502, code ?? `${slug}_refused`, m.replace(/^.*?: /, '').slice(0, 300) || 'Inventory did not answer');
    });

  /** A visit this person may act on: theirs (or in their scope for reading). */
  const loadVisit = async (rec: Records, id: string, c: Ctx, own = false) => {
    const v = await rec.get('visits', id);
    if (!v || !(own ? v.user_id === c.userId : sees(c, v.user_id))) throw notFound();
    return v;
  };
  const openVisit = (rec: Records, uid: string) => rec.find('visits', { user_id: uid, status: 'open' }, { limit: 1 }).then((r) => r[0]);

  /** The salesman's day: attendance, today's beats with each shop's state, the open visit, today's and the month's numbers. */
  const dayOf = async (tid: string, rec: Records, uid: string, day: string) => {
    const wd = weekdayOf(day);
    const beats = (await rec.find('beats', { salesman_id: uid, deleted_at: null })).filter((b) => b.active && (b.weekday == null || num(b.weekday) === wd));
    const visits = await rec.find('visits', { user_id: uid, day }, { orderBy: [['in_at', 'asc']] });
    const byCust = new Map<string, Row>(); for (const v of visits) byCust.set(v.customer_id as string, v);
    const shopRows = new Map((await rec.find('shops', {})).map((s) => [s.customer_id as string, s]));
    const plan = [];
    for (const b of beats) {
      const out = await beatOut(rec, b);
      plan.push({ ...out, shops: out.shops.map((s) => { const v = byCust.get(s.customerId as string); const sh = shopRows.get(s.customerId as string);
        return { ...s, state: v ? (v.status === 'open' ? 'in_shop' : 'visited') : 'pending', visitId: v?.id ?? null, outcome: v?.outcome ?? null, hasLocation: sh?.lat != null, map: mapLink(sh?.lat, sh?.lng) }; }) });
    }
    const month = day.slice(0, 7);
    const { tz } = await biz(tid);
    const [d, m] = await Promise.all([achieved(rec, day, day, [uid], tz), achieved(rec, `${month}-01`, monthEnd(month), [uid], tz)]);
    const tg = (await rec.find('targets', { user_id: uid, month }, { limit: 1 }))[0];
    const mm = m.get(uid)!;
    return {
      day, weekday: WEEKDAYS[wd], attendance: attendanceOut((await rec.find('attendance', { user_id: uid, day }, { limit: 1 }))[0]),
      beats: plan, visits: visits.map(visitOut), open: visits.find((v) => v.status === 'open') ? visitOut(visits.find((v) => v.status === 'open')!) : null,
      today: d.get(uid), month: { month, ...mm, target: tg ? { ordersValue: num(tg.orders_value), visits: num(tg.visits), newShops: num(tg.new_shops) } : null,
        pct: tg ? { ordersValue: pct(mm.ordersValue, tg.orders_value), visits: pct(mm.visits, tg.visits), newShops: pct(mm.newShops, tg.new_shops) } : null }
    };
  };

  /** The manager's day: check-ins of the people they see, missed planned shops, attendance. */
  const teamDay = async (tid: string, rec: Records, c: Ctx, day: string) => {
    const ppl = await people(tid, c);
    const ids = new Set(ppl.map((p) => p.userId));
    const v = scopeOf(c);
    const visits = (await rec.find('visits', { day }, { orderBy: [['in_at', 'asc']] })).filter((x) => !v || v.has(x.user_id as string));
    const att = (await rec.find('attendance', { day })).filter((x) => !v || v.has(x.user_id as string));
    const nm = (u: unknown) => ppl.find((p) => p.userId === u)?.name ?? 'Someone';
    const missed: { userId: string; name: string; beat: string; customerId: string; customerName: string }[] = [];
    if (day <= await today(tid)) {
      const wd = weekdayOf(day);
      for (const b of await rec.find('beats', { deleted_at: null })) {
        if (!b.active || !b.salesman_id || (b.weekday != null && num(b.weekday) !== wd) || (v && !v.has(b.salesman_id as string))) continue;
        const seen = new Set(visits.filter((x) => x.user_id === b.salesman_id).map((x) => x.customer_id as string));
        for (const s of await rec.find('beat_shops', { beat_id: b.id as string }, { orderBy: [['position', 'asc']] }))
          if (!seen.has(s.customer_id as string)) missed.push({ userId: b.salesman_id as string, name: nm(b.salesman_id), beat: b.name as string, customerId: s.customer_id as string, customerName: s.customer_name as string });
      }
    }
    const fieldPeople = new Set([...att.map((a) => a.user_id as string), ...visits.map((x) => x.user_id as string), ...missed.map((m) => m.userId)]);
    return {
      day,
      checkins: visits.map((x) => ({ ...visitOut(x), name: nm(x.user_id) })),
      missed,
      attendance: [...fieldPeople].filter((u) => ids.has(u) || !v).map((u) => ({ ...(attendanceOut(att.find((a) => a.user_id === u)) ?? { startAt: null, endAt: null, start: null, end: null, hours: null }), userId: u, name: nm(u),
        visits: visits.filter((x) => x.user_id === u).length, far: visits.filter((x) => x.user_id === u && x.far).length }))
    };
  };

  const range = (q: unknown) => z.object({ from: z.string().regex(DAY), to: z.string().regex(DAY) }).refine((x) => x.from <= x.to, 'from must be before to')
    .refine((x) => new Date(x.to).getTime() - new Date(x.from).getTime() <= 92 * 86400_000, 'At most 3 months at a time').parse(q);

  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores, logger: o.logger, uiDir: new URL('../ui', import.meta.url).pathname,
    recordEvents: {},
    routes: (app) => {
      // ---------------------------------------------------- what the screens need
      app.get('/meta', async (req) => {
        const c = person(req, 'fieldsales.use');
        const all = c.perms.includes('*');
        return read(req, async (rec) => ({
          day: await today(req.ctx.tenantId), weekdays: WEEKDAYS, settings: await settings(rec),
          people: (await people(req.ctx.tenantId, c)).map((m) => ({ id: m.userId, name: m.name, role: m.role })),
          me: { id: c.userId, canPlan: all || can(c, 'fieldsales.plan'), canReport: all || can(c, 'fieldsales.report'), canManage: all || can(c, 'fieldsales.manage'), seesOthers: (scopeOf(c)?.size ?? 2) > 1 }
        }));
      });
      app.get('/today', async (req) => {
        const c = person(req, 'fieldsales.use');
        const q = z.object({ userId: uuid.optional() }).parse(req.query);
        const uid = q.userId ?? c.userId!;
        if (!sees(c, uid)) throw notFound('Person');
        return read(req, async (rec) => dayOf(req.ctx.tenantId, rec, uid, await today(req.ctx.tenantId)));
      });

      // ---------------------------------------------------- attendance
      app.post('/day/start', async (req) => {
        const c = person(req, 'fieldsales.use');
        const b = z.object({ location: locationIn.nullable().default(null) }).strict().parse(req.body ?? {});
        const day = await today(req.ctx.tenantId);
        return read(req, async (rec) => {
          needLoc(await settings(rec), b.location);
          const cur = (await rec.find('attendance', { user_id: c.userId!, day }, { limit: 1 }))[0];
          if (cur) return attendanceOut(cur);
          try { await rec.insert('attendance', { id: uuidv7(), user_id: c.userId!, day, start_at: now(), ...locCols('start', b.location), end_at: null, ...locCols('end', null) }); }
          catch (e) { if (!(e instanceof RecordConflict)) throw e; }
          return attendanceOut((await rec.find('attendance', { user_id: c.userId!, day }, { limit: 1 }))[0]);
        });
      });
      app.post('/day/end', async (req) => {
        const c = person(req, 'fieldsales.use');
        const b = z.object({ location: locationIn.nullable().default(null) }).strict().parse(req.body ?? {});
        const day = await today(req.ctx.tenantId);
        return read(req, async (rec) => {
          needLoc(await settings(rec), b.location);
          const cur = (await rec.find('attendance', { user_id: c.userId!, day }, { limit: 1 }))[0];
          if (!cur) throw new HttpError(409, 'day_not_started', 'Start the day first');
          if (await openVisit(rec, c.userId!)) throw new HttpError(409, 'visit_open', 'Check out of the shop first');
          await rec.update('attendance', { id: cur.id as string }, { end_at: now(), ...locCols('end', b.location) });
          return attendanceOut(await rec.get('attendance', cur.id as string));
        });
      });

      // ---------------------------------------------------- shops (customers) for check-in and planning
      app.get('/customers', async (req) => {
        const c = person(req, 'fieldsales.use');
        const { q } = z.object({ q: z.string().trim().max(100).default('') }).parse(req.query);
        const rows = await core.customers.list(req.ctx.tenantId, { ...(q ? { q } : {}), limit: 30 }, { asUser: c.userId }).catch(() => []);
        const shops = new Map((await read(req, (rec) => rec.find('shops', {}))).map((s) => [s.customer_id as string, s]));
        return { data: rows.map((x) => ({ id: x.id, name: x.business_name, code: x.code, phone: x.whatsapp_number ?? null, hasLocation: shops.get(x.id)?.lat != null })) };
      });
      // a new shop met in the field: a customer of the business, given to the salesman; its place = here
      app.post('/shops', async (req, reply) => {
        const c = person(req, 'fieldsales.use');
        const b = z.object({ name: z.string().trim().min(2).max(200), phone: z.string().trim().regex(/^\+?\d{10,15}$/).nullable().default(null), location: locationIn.nullable().default(null) }).strict().parse(req.body);
        const phone = b.phone ? (b.phone.startsWith('+') ? b.phone : b.phone.length === 10 ? `+91${b.phone}` : `+${b.phone}`) : null;
        const cust = await core.customers.create(req.ctx.tenantId, { businessName: b.name, whatsappNumber: phone, assignedUserId: c.userId }, c.userId!).catch((e: unknown) => {
          const st = (e as { status?: number }).status;
          throw new HttpError(st && st >= 400 && st < 500 ? st : 502, (e as { code?: string }).code ?? 'customer_refused', (e instanceof Error ? e.message : '').replace(/^.*?: /, '').slice(0, 300) || 'Could not add the shop');
        });
        const s = await read(req, async (rec) => settings(rec));
        const good = b.location && b.location.accuracy <= s.goodAccuracyM;
        await read(req, async (rec) => {
          await rec.insert('shops', { customer_id: cust.id, customer_name: cust.business_name, lat: good ? b.location!.lat.toFixed(6) : null, lng: good ? b.location!.lng.toFixed(6) : null, accuracy_m: good ? Math.round(b.location!.accuracy) : null,
            located_by: good ? c.userId : null, located_at: good ? now() : null, added_by: c.userId, added_at: now() });
          await audit(rec, 'shop.added', cust.id, c, { name: cust.business_name });
        });
        return reply.code(201).send({ id: cust.id, name: cust.business_name, code: cust.code, hasLocation: !!good });
      });
      // a planner sets (or clears) a shop's saved place, e.g. after the shop moved
      app.put('/shops/:customerId/location', async (req) => {
        const c = person(req, 'fieldsales.plan');
        const { customerId } = z.object({ customerId: uuid }).parse(req.params);
        const b = z.object({ location: locationIn.nullable(), name: z.string().trim().min(1).max(200).optional() }).strict().parse(req.body);
        return read(req, async (rec) => {
          const cur = await rec.get('shops', customerId);
          const cols = { lat: b.location ? b.location.lat.toFixed(6) : null, lng: b.location ? b.location.lng.toFixed(6) : null, accuracy_m: b.location ? Math.round(b.location.accuracy) : null, located_by: b.location ? c.userId : null, located_at: b.location ? now() : null };
          if (cur) await rec.update('shops', { customer_id: customerId }, cols);
          else {
            const cust = await core.customers.get(req.ctx.tenantId, customerId, { asUser: c.userId }).catch(() => { throw notFound('Shop'); });
            await rec.insert('shops', { customer_id: customerId, customer_name: cust.business_name, ...cols, added_by: null, added_at: null });
          }
          await audit(rec, 'shop.location', customerId, c, { cleared: !b.location });
          return { customerId, hasLocation: !!b.location, map: b.location ? mapLink(b.location.lat, b.location.lng) : null };
        });
      });

      // ---------------------------------------------------- visits: check-in, order, payment, check-out
      app.post('/visits', async (req, reply) => {
        const c = person(req, 'fieldsales.use');
        const b = z.object({ customerId: uuid, beatId: uuid.nullable().default(null), location: locationIn.nullable().default(null) }).strict().parse(req.body);
        const tid = req.ctx.tenantId, day = await today(tid), uid = c.userId!;
        const store = await req.store();
        // the shop: on one of their beats, or a customer they see (core decides, N1b customers scope)
        const onBeat = await store.records(async ({ rec }) => {
          const mine = new Set((await rec.find('beats', { salesman_id: uid, deleted_at: null })).map((x) => x.id as string));
          return (await rec.find('beat_shops', { customer_id: b.customerId })).find((s) => mine.has(s.beat_id as string) && (!b.beatId || s.beat_id === b.beatId));
        });
        let name = onBeat?.customer_name as string | undefined;
        if (!onBeat) name = (await core.customers.get(tid, b.customerId, { asUser: uid }).catch(() => { throw notFound('Shop'); })).business_name;
        const v = await store.records(async (t) => {
          const rec = t.rec;
          const s = await settings(rec);
          needLoc(s, b.location);
          if (!(await rec.find('attendance', { user_id: uid, day }, { limit: 1 })).length) throw new HttpError(409, 'day_not_started', 'Start the day first');
          await rec.lock(`visit:${uid}`);
          const open = await openVisit(rec, uid);
          if (open) throw new HttpError(409, 'visit_open', `You are still checked in at ${open.customer_name}. Check out first.`);
          // distance from the shop's saved place; the first good check-in saves it
          const shop = await rec.get('shops', b.customerId);
          let distance: number | null = null;
          if (b.location && shop?.lat != null) distance = metres(b.location, { lat: Number(shop.lat), lng: Number(shop.lng) });
          else if (b.location && s.learnShopLocation && b.location.accuracy <= s.goodAccuracyM) {
            const cols = { lat: b.location.lat.toFixed(6), lng: b.location.lng.toFixed(6), accuracy_m: Math.round(b.location.accuracy), located_by: uid, located_at: now() };
            if (shop) await rec.update('shops', { customer_id: b.customerId }, cols);
            else await rec.insert('shops', { customer_id: b.customerId, customer_name: name!, ...cols, added_by: null, added_at: null });
          }
          const id = uuidv7(), at = now();
          const row: Row = { id, user_id: uid, day, beat_id: (onBeat?.beat_id as string) ?? null, planned: !!onBeat, customer_id: b.customerId, customer_name: name!, status: 'open',
            in_at: at, in_lat: b.location ? b.location.lat.toFixed(6) : null, in_lng: b.location ? b.location.lng.toFixed(6) : null, in_acc: b.location ? Math.round(b.location.accuracy) : null,
            distance_m: distance, far: distance !== null && distance > s.maxDistanceM, out_at: null, out_lat: null, out_lng: null, out_acc: null, outcome: null, reason: null, note: null,
            order_id: null, order_no: null, order_total: null, payment_amount: null, payment_method: null, payment_ref: null, payment_id: null, photo_drive_id: null, created_at: at, updated_at: at };
          await rec.insert('visits', row);
          await t.publish('visit.checked_in', { visitId: id, userId: uid, customerId: b.customerId, customerName: name, planned: !!onBeat, far: row.far, distanceM: distance, day });
          return row;
        });
        if (v.far) await core.notifications.notify(tid, { kind: 'fieldsales_far', title: `Check-in far from the shop: ${String(v.customer_name).slice(0, 60)}`, body: `${await nameOf(tid, uid)} · ${v.distance_m} m away`,
          link: '/app/x/fieldsales/team', perm: 'fieldsales.report', groupKey: `fs-far:${day}` }).catch(() => {});
        return reply.code(201).send(visitOut(v));
      });
      app.get('/visits/:id', async (req) => {
        const c = person(req, 'fieldsales.use');
        const { id } = z.object({ id: uuid }).parse(req.params);
        return read(req, async (rec) => visitOut(await loadVisit(rec, id, c)));
      });
      app.get('/visits/:id/customer', async (req) => {
        const c = person(req, 'fieldsales.use');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const v = await read(req, (rec) => loadVisit(rec, id, c));
        const sum = await appCall<Record<string, unknown>>(req.ctx.tenantId, c.userId, 'inventory', '/customer_summary', { customerId: v.customer_id }).catch(() => null);
        const orders = await appCall<{ data: Record<string, unknown>[] }>(req.ctx.tenantId, c.userId, 'inventory', '/recent_orders', { customerId: v.customer_id, limit: 3 }).then((r) => r.data, () => []);
        return { summary: sum, orders };
      });
      app.get('/products', async (req) => {
        person(req, 'fieldsales.use');
        const { q } = z.object({ q: z.string().trim().max(100).default('') }).parse(req.query);
        const rows = await core.products.list(req.ctx.tenantId, { ...(q ? { q } : {}), active: true, limit: 30 }).catch(() => []);
        return { data: rows.map((p) => ({ id: p.id, sku: p.sku, name: p.name, uom: p.uom, minQty: p.min_order_qty })) };
      });
      // the customer's own prices (core's pricing engine) before the order is placed
      app.post('/visits/:id/quote', async (req) => {
        const c = person(req, 'fieldsales.use');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ lines: z.array(lineIn).min(1).max(200) }).strict().parse(req.body);
        const v = await read(req, (rec) => loadVisit(rec, id, c, true));
        const lines = await core.pricing.quote(req.ctx.tenantId, v.customer_id as string, b.lines.map((l) => ({ productId: l.productId, qty: Number(l.qty) })));
        const total = lines.reduce((a, l) => a + (l.ok ? Number(l.lineTotal) : 0), 0);
        return { lines, total: total.toFixed(2) };
      });
      app.post('/visits/:id/order', async (req) => {
        const c = person(req, 'fieldsales.use');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ lines: z.array(lineIn).min(1).max(200), notes: z.string().max(1000).optional() }).strict().parse(req.body);
        const v = await read(req, (rec) => loadVisit(rec, id, c, true));
        if (v.status !== 'open') throw new HttpError(409, 'visit_closed', 'This visit is over');
        if (v.order_id) throw new HttpError(409, 'order_exists', `Order ${v.order_no} is already on this visit`);
        const r = await appCall<{ order: { id: string; order_no: string; total: string; status?: string; approval_status?: string } }>(req.ctx.tenantId, c.userId, 'inventory', '/create_order',
          { customerId: v.customer_id, lines: b.lines, source: 'fieldsales', externalRef: `visit:${id}`, notes: b.notes ?? `Field visit ${v.day}` });
        await read(req, async (rec) => { await rec.update('visits', { id }, { order_id: r.order.id, order_no: r.order.order_no, order_total: String(r.order.total), updated_at: now() }); });
        return { order: { id: r.order.id, number: r.order.order_no, total: r.order.total, status: r.order.status ?? null, approval: r.order.approval_status ?? null } };
      });
      app.post('/visits/:id/payment', async (req) => {
        const c = person(req, 'fieldsales.use');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ amount: money, method: z.enum(['cash', 'upi', 'cheque']), ref: z.string().trim().max(100).nullable().default(null) }).strict()
          .refine((x) => x.method === 'cash' || !!x.ref, 'Give the UPI reference (UTR) or the cheque number').parse(req.body);
        const v = await read(req, (rec) => loadVisit(rec, id, c, true));
        if (v.status !== 'open') throw new HttpError(409, 'visit_closed', 'This visit is over');
        if (v.payment_amount != null) throw new HttpError(409, 'payment_exists', 'A payment is already on this visit');
        const amount = typeof b.amount === 'number' ? b.amount.toFixed(2) : b.amount;
        const r = await appCall<{ duplicate: boolean; paymentId?: string; allocations: unknown[]; unallocated: string }>(req.ctx.tenantId, c.userId, 'inventory', '/record_payment',
          { customerId: v.customer_id, amount, method: b.method, provider: 'fieldsales', providerRef: `visit:${id}` });
        await read(req, async (rec) => { await rec.update('visits', { id }, { payment_amount: amount, payment_method: b.method, payment_ref: b.ref, payment_id: r.paymentId ?? null, updated_at: now() }); });
        return { amount, method: b.method, ref: b.ref, allocations: r.allocations, unallocated: r.unallocated, duplicate: r.duplicate };
      });
      app.post('/visits/:id/checkout', async (req) => {
        const c = person(req, 'fieldsales.use');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ outcome: z.enum(['order', 'no_order', 'payment', 'note']), reason: z.string().trim().max(120).nullable().default(null), note: z.string().trim().max(1000).nullable().default(null),
          location: locationIn.nullable().default(null) }).strict().parse(req.body);
        const v = await (await req.store()).records(async (t) => {
          const v = await loadVisit(t.rec, id, c, true);
          if (v.status !== 'open') throw new HttpError(409, 'visit_closed', 'This visit is over');
          if (b.outcome === 'order' && !v.order_id) throw new HttpError(422, 'no_order', 'Place the order first, or pick another outcome');
          if (b.outcome === 'payment' && v.payment_amount == null) throw new HttpError(422, 'no_payment', 'Record the payment first, or pick another outcome');
          if (b.outcome === 'no_order' && !b.reason) throw new HttpError(422, 'reason_required', 'Pick why there was no order');
          if (b.outcome === 'note' && !b.note) throw new HttpError(422, 'note_required', 'Write the note');
          const at = now();
          await t.rec.update('visits', { id }, { status: 'done', outcome: b.outcome, reason: b.reason, note: b.note, out_at: at, out_lat: b.location ? b.location.lat.toFixed(6) : null, out_lng: b.location ? b.location.lng.toFixed(6) : null,
            out_acc: b.location ? Math.round(b.location.accuracy) : null, updated_at: at });
          const done = (await t.rec.get('visits', id))!;
          await t.publish('visit.completed', { visitId: id, userId: done.user_id, customerId: done.customer_id, customerName: done.customer_name, outcome: b.outcome, reason: b.reason,
            orderId: done.order_id ?? null, orderNo: done.order_no ?? null, orderTotal: done.order_total == null ? null : Number(done.order_total).toFixed(2),
            payment: done.payment_amount == null ? null : { amount: Number(done.payment_amount).toFixed(2), method: done.payment_method }, minutes: Math.round((at.getTime() - new Date(done.in_at as string).getTime()) / 60_000), day: done.day });
          return done;
        });
        return visitOut(v);
      });

      // ---------------------------------------------------- beats (plan, reorder)
      app.get('/beats', async (req) => {
        const c = person(req, 'fieldsales.use');
        return read(req, async (rec) => {
          const rows = (await rec.find('beats', { deleted_at: null }, { orderBy: [['name', 'asc']] })).filter((b) => seesBeat(c, b));
          return { data: await Promise.all(rows.map((b) => beatOut(rec, b))) };
        });
      });
      app.post('/beats', async (req, reply) => { const c = person(req, 'fieldsales.plan'); const b = beatBody.parse(req.body); return reply.code(201).send(await read(req, (rec) => saveBeat(rec, null, b, c, now()))); });
      app.put('/beats/:id', async (req) => { const c = person(req, 'fieldsales.plan'); const { id } = z.object({ id: uuid }).parse(req.params); const b = beatBody.parse(req.body); return read(req, (rec) => saveBeat(rec, id, b, c, now())); });
      app.delete('/beats/:id', async (req) => {
        const c = person(req, 'fieldsales.plan');
        const { id } = z.object({ id: uuid }).parse(req.params);
        return read(req, async (rec) => {
          const cur = await rec.get('beats', id);
          if (!cur || cur.deleted_at || !seesBeat(c, cur)) throw notFound('Beat');
          await rec.update('beats', { id }, { deleted_at: now(), updated_at: now() });
          await audit(rec, 'beat.deleted', id, c);
          return { deleted: true };
        });
      });

      // ---------------------------------------------------- targets, leaderboard
      app.get('/targets', async (req) => {
        const c = person(req, 'fieldsales.use');
        const { month } = z.object({ month: z.string().regex(MONTH).optional() }).parse(req.query);
        const m = month ?? (await today(req.ctx.tenantId)).slice(0, 7);
        return read(req, async (rec) => ({ month: m, data: (await rec.find('targets', { month: m })).filter((t) => sees(c, t.user_id))
          .map((t) => ({ userId: t.user_id, ordersValue: num(t.orders_value), visits: num(t.visits), newShops: num(t.new_shops) })) }));
      });
      app.put('/targets', async (req) => {
        const c = person(req, 'fieldsales.plan');
        const b = targetBody.parse(req.body);
        if (!sees(c, b.userId) || b.userId === c.userId && !c.perms.includes('*')) throw new HttpError(403, 'not_in_scope', 'You can set targets only for the people below you');
        return read(req, async (rec) => {
          const row = { orders_value: b.ordersValue === null ? null : b.ordersValue.toFixed(2), visits: b.visits, new_shops: b.newShops, set_by: c.userId ?? null, updated_at: now() };
          const cur = (await rec.find('targets', { user_id: b.userId, month: b.month }, { limit: 1 }))[0];
          if (cur) await rec.update('targets', { id: cur.id as string }, row); else await rec.insert('targets', { id: uuidv7(), user_id: b.userId, month: b.month, ...row });
          await audit(rec, 'target.set', b.userId, c, b);
          return { userId: b.userId, month: b.month, ordersValue: b.ordersValue, visits: b.visits, newShops: b.newShops };
        });
      });
      app.get('/leaderboard', async (req) => {
        const c = person(req, 'fieldsales.report');
        const { month } = z.object({ month: z.string().regex(MONTH).optional() }).parse(req.query);
        const tid = req.ctx.tenantId, t = await today(tid), m = month ?? t.slice(0, 7);
        const ppl = await people(tid, c);
        return read(req, async (rec) => {
          const targets = new Map((await rec.find('targets', { month: m })).map((x) => [x.user_id as string, x]));
          const beatsOf = new Set((await rec.find('beats', { deleted_at: null })).map((b) => b.salesman_id as string));
          const field = ppl.filter((p) => beatsOf.has(p.userId) || targets.has(p.userId));
          const ids = [...new Set([...field.map((p) => p.userId)])];
          const { tz } = await biz(tid);
          const [mon, day] = await Promise.all([achieved(rec, `${m}-01`, monthEnd(m), ids, tz), achieved(rec, t, t, ids, tz)]);
          const rows = ids.map((u) => { const a = mon.get(u)!, tg = targets.get(u);
            return { userId: u, name: ppl.find((p) => p.userId === u)?.name ?? 'Someone', ...a, today: day.get(u),
              target: tg ? { ordersValue: num(tg.orders_value), visits: num(tg.visits), newShops: num(tg.new_shops) } : null,
              pct: tg ? { ordersValue: pct(a.ordersValue, tg.orders_value), visits: pct(a.visits, tg.visits), newShops: pct(a.newShops, tg.new_shops) } : null }; });
          rows.sort((x, y) => y.ordersValue - x.ordersValue || y.visits - x.visits);
          return { month: m, data: rows.map((r, i) => ({ rank: i + 1, ...r })) };
        });
      });

      // ---------------------------------------------------- manager view and reports
      app.get('/team/today', async (req) => {
        const c = person(req, 'fieldsales.report');
        const { day } = z.object({ day: z.string().regex(DAY).optional() }).parse(req.query);
        const d = day ?? await today(req.ctx.tenantId);
        return read(req, (rec) => teamDay(req.ctx.tenantId, rec, c, d));
      });
      app.get('/reports/attendance', async (req) => {
        const c = person(req, 'fieldsales.report');
        const r = range(req.query);
        const ppl = await people(req.ctx.tenantId, c);
        const v = scopeOf(c);
        return read(req, async (rec) => {
          const att = (await rec.find('attendance', { day: { gte: r.from } }, { orderBy: [['day', 'asc']] })).filter((a) => (a.day as string) <= r.to && (!v || v.has(a.user_id as string)));
          const visits = (await rec.find('visits', { day: { gte: r.from } })).filter((x) => (x.day as string) <= r.to && (!v || v.has(x.user_id as string)));
          return { ...r, data: att.map((a) => ({ ...attendanceOut(a)!, name: ppl.find((p) => p.userId === a.user_id)?.name ?? 'Someone',
            visits: visits.filter((x) => x.user_id === a.user_id && x.day === a.day).length, orders: visits.filter((x) => x.user_id === a.user_id && x.day === a.day && x.order_id).length })) };
        });
      });
      app.get('/reports/visits.csv', async (req, reply) => {
        const c = person(req, 'fieldsales.report');
        const r = range(req.query);
        const ppl = await people(req.ctx.tenantId, c);
        const v = scopeOf(c);
        const rows = await read(req, async (rec) => (await rec.find('visits', { day: { gte: r.from } }, { orderBy: [['in_at', 'asc']] })).filter((x) => (x.day as string) <= r.to && (!v || v.has(x.user_id as string))));
        const nm = (u: unknown) => ppl.find((p) => p.userId === u)?.name ?? '';
        const body = csv(['Day', 'Salesman', 'Shop', 'Planned', 'Check-in', 'Check-out', 'Distance (m)', 'Far', 'Outcome', 'Reason', 'Note', 'Order', 'Order value', 'Payment', 'Payment method', 'Payment ref', 'Latitude', 'Longitude', 'Accuracy (m)', 'Map'],
          rows.map((x) => [x.day, nm(x.user_id), x.customer_name, x.planned ? 'yes' : 'no', x.in_at, x.out_at, num(x.distance_m), x.far ? 'yes' : 'no', x.outcome, x.reason, x.note, x.order_no,
            x.order_total == null ? '' : Number(x.order_total).toFixed(2), x.payment_amount == null ? '' : Number(x.payment_amount).toFixed(2), x.payment_method, x.payment_ref, num(x.in_lat), num(x.in_lng), num(x.in_acc), mapLink(x.in_lat, x.in_lng)]));
        return reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="visits-${r.from}-to-${r.to}.csv"`).send(body);
      });
      app.get('/reports/attendance.csv', async (req, reply) => {
        const c = person(req, 'fieldsales.report');
        const r = range(req.query);
        const ppl = await people(req.ctx.tenantId, c);
        const v = scopeOf(c);
        const rows = await read(req, async (rec) => (await rec.find('attendance', { day: { gte: r.from } }, { orderBy: [['day', 'asc']] })).filter((a) => (a.day as string) <= r.to && (!v || v.has(a.user_id as string))));
        const body = csv(['Day', 'Salesman', 'Start', 'End', 'Hours', 'Start map', 'End map'], rows.map((a) => { const o = attendanceOut(a)!;
          return [o.day, ppl.find((p) => p.userId === a.user_id)?.name ?? '', o.startAt, o.endAt, o.hours, o.start?.map ?? '', o.end?.map ?? '']; }));
        return reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="attendance-${r.from}-to-${r.to}.csv"`).send(body);
      });

      // ---------------------------------------------------- settings
      app.get('/settings', async (req) => { person(req, 'fieldsales.use'); return read(req, (rec) => settings(rec)); });
      app.put('/settings', async (req) => { const c = person(req, 'fieldsales.manage'); const b = settingsBody.parse(req.body); return read(req, (rec) => saveSettings(rec, b, c)); });
    },
    api: {
      // today's numbers for one person (or everyone): other apps / core (AI, onboarding) — counts only
      summary: async (req) => {
        const b = z.object({ userId: uuid.optional() }).parse(req.body ?? {});
        const tid = req.ctx.tenantId, d = await today(tid);
        return (await req.store()).records(async ({ rec }) => {
          const visits = (await rec.find('visits', { day: d })).filter((x) => !b.userId || x.user_id === b.userId);
          return { day: d, visits: visits.length, open: visits.filter((x) => x.status === 'open').length, orders: visits.filter((x) => x.order_id).length,
            ordersValue: visits.reduce((a, x) => a + Number(x.order_total ?? 0), 0).toFixed(2), beats: await rec.count('beats', { deleted_at: null }) };
        });
      }
    }
  });
}
export type { TenantContext };

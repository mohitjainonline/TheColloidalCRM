// The Marketing app on every engine (Postgres, MySQL, a Google Sheet): segments of customers (with Inventory's figures)
// and of leads, who sees whom (N1b), WhatsApp campaigns (template blanks, approval, pace, STOP / consent from the
// WhatsApp app, statuses and replies), email campaigns (placeholders, unsubscribe + suppression), A/B, results in
// orders and won leads, AI help, templates from an AI draft, cancel. Core and the other apps are stand-ins.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HttpError, generateKeyPair, packVisible, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines } from '@crm/app-sdk/testing';
import { buildMarketingApp, buildStores, fill } from './app.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);

const OWNER = randomUUID(), MGR = randomUUID(), SP1 = randomUUID(), SP2 = randomUUID();
const TEAM = randomUUID(), GROUP_D = randomUUID();
const PAINT = randomUUID(), CEMENT = randomUUID();
const C = { sharma: randomUUID(), gupta: randomUUID(), mehta: randomUUID(), stopper: randomUUID(), noPhone: randomUUID() };
const L = { ravi: randomUUID(), sita: randomUUID(), cold: randomUUID() };

test('fill: only the known placeholders', () => {
  assert.equal(fill('Hi {{customer.name}} / {{lead.name}}, {{business.name}} code {{offer.code}} {{other}}', { 'customer.name': 'Ravi', 'business.name': 'Colloidal', 'offer.code': 'D10' }), 'Hi Ravi / Ravi, Colloidal code D10 {{other}}');
});

for (const eng of engines) {
  test(`marketing on ${eng.name}: segments, scope, WhatsApp + email campaigns, approval, pace, statuses, unsubscribe, A/B, results, AI`, { skip: eng.skip }, async () => {
    const T = `T-mkt-${eng.name}`;
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const day = 86400_000;
    let clock = new Date('2027-01-10T09:00:00Z');
    const ago = (d: number) => new Date(clock.getTime() - d * day).toISOString();
    const customers = [
      { id: C.sharma, code: 'CUS-00001', business_name: 'Sharma Hardware', group_id: GROUP_D, assigned_user_id: SP1, whatsapp_number: '+919811100001', email: 'sharma@hw.example.com', created_at: ago(200), opening_balance: '0' },
      { id: C.gupta, code: 'CUS-00002', business_name: 'Gupta Paints', group_id: GROUP_D, assigned_user_id: SP2, whatsapp_number: '+919811100002', email: 'gupta@paints.example.com', created_at: ago(150), opening_balance: '500.00' },
      { id: C.mehta, code: 'CUS-00003', business_name: 'Mehta Builders', group_id: null, assigned_user_id: SP1, whatsapp_number: '+919811100003', email: null, created_at: ago(20), opening_balance: '0' },
      { id: C.stopper, code: 'CUS-00004', business_name: 'Stop Wala', group_id: GROUP_D, assigned_user_id: SP1, whatsapp_number: '+919811100004', email: 'stop@x.example.com', created_at: ago(300), opening_balance: '0' },
      { id: C.noPhone, code: 'CUS-00005', business_name: 'No Phone Traders', group_id: GROUP_D, assigned_user_id: SP2, whatsapp_number: null, email: null, created_at: ago(300), opening_balance: '0' }];
    // orders: Sharma 90 days ago (paint), Gupta 10 days ago (cement), Stopper 100 days ago (paint); Mehta, No Phone never
    const orders: { customerId: string; at: () => string; total: string; products: string[] }[] = [
      { customerId: C.sharma, at: () => ago(90), total: '12000.00', products: [PAINT] }, { customerId: C.gupta, at: () => ago(10), total: '5000.00', products: [CEMENT] },
      { customerId: C.stopper, at: () => ago(100), total: '3000.00', products: [PAINT] }];
    const leads = [
      { id: L.ravi, number: 'LD-00001', name: 'Ravi Contractor', phone: '+919822200001', email: 'ravi@build.example.com', company: null, city: 'Pune', source: 'indiamart', productId: null, productName: 'Exterior Emulsion', stage: 'interested', assignedUserId: SP1, teamId: TEAM, value: '20000.00', score: 'hot', lastActivityAt: ago(9), createdAt: ago(30), wonAt: null as string | null, customerId: null, custom: { budget: 50000, site: 'Wakad' } },
      { id: L.sita, number: 'LD-00002', name: 'Sita Interiors', phone: '+919822200002', email: 'sita@int.example.com', company: null, city: 'Mumbai', source: 'webhook', productId: null, productName: null, stage: 'contacted', assignedUserId: SP2, teamId: TEAM, value: '8000.00', score: 'warm', lastActivityAt: ago(12), createdAt: ago(40), wonAt: null as string | null, customerId: null, custom: { budget: 10000 } },
      { id: L.cold, number: 'LD-00003', name: 'Cold Lead', phone: null, email: 'cold@x.example.com', company: null, city: 'Pune', source: 'csv', productId: null, productName: null, stage: 'new', assignedUserId: SP1, teamId: TEAM, value: null, score: 'cold', lastActivityAt: ago(60), createdAt: ago(60), wonAt: null as string | null, customerId: null, custom: {} }];
    const stages = [{ key: 'new', label: 'New', kind: 'open', position: 0 }, { key: 'contacted', label: 'Contacted', kind: 'open', position: 1 }, { key: 'interested', label: 'Interested', kind: 'open', position: 2 }, { key: 'won', label: 'Won', kind: 'won', position: 4 }];
    const visOf = (uid?: string) => (uid === SP1 ? new Set([SP1]) : null);   // SP1 sees own; others all (stand-in for core's scope)
    const notes: Record<string, unknown>[] = [];
    const waSent: Record<string, unknown>[] = []; const mailSent: Record<string, unknown>[] = []; const aiCalls: { userId?: string; body: Record<string, unknown> }[] = [];
    const leadActs: Record<string, unknown>[] = []; const madeTemplates: Record<string, unknown>[] = [];
    const waStatus = new Map<string, { status: string; repliedAt: string | null; reply: string | null }>();
    let waDown = false;
    const template = { id: '111', name: 'diwali_offer', language: 'hi', category: 'MARKETING', status: 'APPROVED', slots: [{ key: 'body.1', label: '{{1}}' }, { key: 'body.2', label: '{{2}}' }], fields: { 'body.1': 'customer.name' } };
    const template2 = { id: '222', name: 'new_stock', language: 'hi', category: 'MARKETING', status: 'APPROVED', slots: [{ key: 'body.1', label: '{{1}}' }], fields: { 'body.1': 'customer.name' } };
    const core = {
      team: { list: async () => ({ members: [
        { userId: OWNER, name: 'Owner', role: 'owner', reportsTo: null, teamIds: [], active: true },
        { userId: MGR, name: 'Manju Manager', role: 'admin', reportsTo: OWNER, teamIds: [TEAM], active: true },
        { userId: SP1, name: 'Ravi SP', role: 'salesperson', reportsTo: MGR, teamIds: [TEAM], active: true },
        { userId: SP2, name: 'Sita SP', role: 'salesperson', reportsTo: MGR, teamIds: [TEAM], active: true }], teams: [{ id: TEAM, name: 'Paints', kind: 'product', leadUserId: MGR }] }) },
      workspace: { get: async () => ({ displayName: 'Colloidal Paints' }) },
      notifications: { notify: async (_t: string, n: Record<string, unknown>) => { notes.push(n); return { id: randomUUID() }; } },
      customers: { list: async (_t: string, q: { limit?: number; offset?: number }, o: { asUser?: string | null } = {}) => {
        const v = visOf(o.asUser ?? undefined);
        return customers.filter((c) => !v || (c.assigned_user_id && v.has(c.assigned_user_id))).slice(q.offset ?? 0, (q.offset ?? 0) + (q.limit ?? 25));
      } },
      products: { list: async (_t: string, q: { offset?: number }) => ((q.offset ?? 0) > 0 ? [] : [{ id: PAINT, name: 'Exterior Emulsion', category: 'Paint' }, { id: CEMENT, name: 'OPC Cement', category: 'Cement' }]) },
      call: async (app: string, path: string, o: { userId?: string; body: Record<string, unknown> }) => {
        const b = o.body ?? {};
        if (app === 'customers' && path === '/groups') return { data: [{ id: GROUP_D, name: 'Dealers' }] };
        if (app === 'inventory' && path === '/customer_stats') {
          const ids = b.customerIds as string[] | undefined; const since = b.since ? Date.parse(String(b.since)) : -Infinity; const until = b.until ? Date.parse(String(b.until)) : Infinity;
          const map = new Map<string, { customerId: string; orders: number; total: number; lastOrderAt: string | null; productIds: string[]; ledgerDue: string }>();
          for (const x of orders) {
            if (ids && !ids.includes(x.customerId)) continue;
            const at = Date.parse(x.at()); if (at < since || at >= until) continue;
            const s = map.get(x.customerId) ?? { customerId: x.customerId, orders: 0, total: 0, lastOrderAt: null, productIds: [], ledgerDue: '0.00' };
            s.orders++; s.total += Number(x.total); if (!s.lastOrderAt || x.at() > s.lastOrderAt) s.lastOrderAt = x.at(); s.productIds.push(...x.products); map.set(x.customerId, s);
          }
          if (!b.since) { const g = map.get(C.gupta); if (g) g.ledgerDue = '2000.00'; }
          return { data: [...map.values()].map((s) => ({ ...s, total: s.total.toFixed(2) })) };
        }
        if (app === 'leads' && path === '/mkt_leads') {
          const v = visOf(o.userId);
          const ids = b.ids as string[] | undefined;
          return { stages, fields: [{ key: 'budget', label: 'Budget', type: 'number', options: null }, { key: 'site', label: 'Site', type: 'text', options: null }],
            data: leads.filter((l) => (!ids || ids.includes(l.id)) && (!v || (l.assignedUserId && v.has(l.assignedUserId)))) };
        }
        if (app === 'leads' && path === '/mkt_activity') { leadActs.push(b); return { logged: (b.leadIds as string[]).length }; }
        if (app === 'whatsapp' && path === '/mkt_templates') return { connected: true, data: [template, template2] };
        if (app === 'whatsapp' && path === '/mkt_template_create') { madeTemplates.push(b); return { id: '333', status: 'PENDING' }; }
        if (app === 'whatsapp' && path === '/mkt_send') {
          if (waDown) throw new Error('connect ECONNREFUSED');
          if (b.customerId === C.stopper) throw new HttpError(422, 'customer_opted_out', 'This customer asked for no messages (STOP).');
          const id = randomUUID(); waSent.push({ ...b, id }); waStatus.set(id, { status: 'sent', repliedAt: null, reply: null });
          return { id, status: 'sent', error: null };
        }
        if (app === 'whatsapp' && path === '/mkt_status') return { data: (b.ids as string[]).map((id) => ({ id, status: waStatus.get(id)?.status ?? 'sent', error: null, repliedAt: waStatus.get(id)?.repliedAt ?? null, reply: waStatus.get(id)?.reply ?? null })) };
        if (app === 'email' && path === '/mkt_status') return { connected: true, mailbox: 'sales@colloidal.example.com' };
        if (app === 'email' && path === '/mkt_send') { mailSent.push(b); return { sent: true, messageId: `<${randomUUID()}@x>` }; }
        if (app === 'ai' && path === '/marketing_assist') {
          aiCalls.push({ userId: o.userId, body: b });
          if (b.task === 'segment') return { rules: [{ field: 'days_since_order', op: 'gte', value: 60 }], explain: 'No order for 60 days.' };
          if (b.task === 'replies') return { summary: `${(b.replies as string[]).length} replies`, followUps: [] };
          return { drafts: [{ subject: 'Hi', body: 'Hello {{customer.name}}' }] };
        }
        throw new Error(`unexpected ${app}${path}`);
      }
    } as unknown as CoreClient;
    const app = await buildMarketingApp({ corePublicKey: keys.publicKey, stores, core, now: () => clock, publicUrl: 'https://one.example.com' });
    cleanup.push(() => app.close());

    const token = (uid: string, perms: string[], vis?: string[]) =>
      signToken(keys.privateKey, { iss: 'core', aud: 'marketing', sub: `user:${uid}`, tid: T, uid, perms, ...(vis ? { vis: { customers: packVisible(vis), leads: packVisible(vis) } } : {}), mode: 'full' });
    const OWN = token(OWNER, ['*']);
    const MG = token(MGR, ['marketing.read', 'marketing.send', 'marketing.manage', 'ai.use']);
    const S1 = token(SP1, ['marketing.read', 'marketing.send'], [SP1]);
    const S1AI = token(SP1, ['marketing.read', 'marketing.send', 'ai.use'], [SP1]);
    const RO = token(SP2, ['leads.read']);
    const as = (tok: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, payload, headers: { 'x-crm-internal': tok } });
    const op = (name: string, payload: object) => app.inject({ method: 'POST', url: `/_api/${name}`, payload, headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'marketing', sub: 'core', tid: T, scopes: [name === 'tick' ? 'marketing:tick' : 'marketing:inbound'], mode: 'full' }) } });
    const tick = async () => (await op('tick', {})).json();

    // ---- the screens: channels, sources, calendar; only people with marketing.read
    const meta = (await as(OWN, 'GET', '/meta')).json();
    assert.deepEqual([meta.channels.whatsapp, meta.channels.email, meta.sources.leads, meta.templates.length], [true, true, true, 2]);
    assert.ok(meta.calendar.some((e: { name: string }) => e.name === 'Republic Day'));
    assert.equal((await as(RO, 'GET', '/meta')).statusCode, 403);
    const fields = (await as(OWN, 'GET', '/fields?source=customers')).json().fields.map((f: { key: string }) => f.key);
    assert.ok(fields.includes('days_since_order') && fields.includes('bought_category'));
    const leadF = (await as(OWN, 'GET', '/fields?source=leads')).json().fields.map((f: { key: string }) => f.key);
    assert.ok(leadF.includes('custom.budget') && leadF.includes('stage'));

    // ---- segments: no order for 60 days (never ordered counts) / bought paint / scope / custom lead field
    const names = (r: { sample: { name: string }[] }) => r.sample.map((x) => x.name).sort();
    const p60 = (await as(OWN, 'POST', '/segments/preview', { source: 'customers', rules: [{ field: 'days_since_order', op: 'gte', value: 60 }] })).json();
    assert.deepEqual(names(p60), ['Mehta Builders', 'No Phone Traders', 'Sharma Hardware', 'Stop Wala']);
    assert.equal(p60.withWhatsapp, 3);
    const paint = (await as(OWN, 'POST', '/segments/preview', { source: 'customers', rules: [{ field: 'bought_category', op: 'in', value: ['Paint'] }, { field: 'group', op: 'eq', value: GROUP_D }] })).json();
    assert.deepEqual(names(paint), ['Sharma Hardware', 'Stop Wala']);
    assert.deepEqual(names((await as(OWN, 'POST', '/segments/preview', { source: 'customers', rules: [{ field: 'outstanding', op: 'gte', value: 2000 }] })).json()), ['Gupta Paints']);
    assert.deepEqual(names((await as(S1, 'POST', '/segments/preview', { source: 'customers', rules: [] })).json()), ['Mehta Builders', 'Sharma Hardware', 'Stop Wala']);   // own customers only
    assert.equal((await as(OWN, 'POST', '/segments/preview', { source: 'customers', rules: [{ field: 'password', op: 'set' }] })).json().error.code, 'invalid_rule');
    assert.deepEqual(names((await as(OWN, 'POST', '/segments/preview', { source: 'leads', rules: [{ field: 'custom.budget', op: 'gte', value: 20000 }] })).json()), ['Ravi Contractor']);
    assert.deepEqual(names((await as(OWN, 'POST', '/segments/preview', { source: 'leads', rules: [{ field: 'city', op: 'contains', value: 'pune' }, { field: 'days_since_activity', op: 'lt', value: 30 }] })).json()), ['Ravi Contractor']);
    const seg = await as(S1, 'POST', '/segments', { name: 'No order 60 days', source: 'customers', rules: [{ field: 'days_since_order', op: 'gte', value: 60 }] });
    assert.equal(seg.statusCode, 201, seg.body);
    assert.equal((await as(RO, 'POST', '/segments', { name: 'x', source: 'customers', rules: [] })).statusCode, 403);

    // ---- WhatsApp campaign: blanks One cannot fill need the campaign's value; approval above the limit
    assert.equal((await as(OWN, 'PUT', '/settings', { approvalAbove: 1, waPerMinute: 1 })).json().approvalAbove, 1);
    assert.equal((await as(S1, 'PUT', '/settings', { approvalAbove: 0 })).statusCode, 403);
    const base = { name: 'Diwali dealers', source: 'customers', segmentId: seg.json().id, channel: 'whatsapp', templateId: '111', offerCode: 'DIWALI10' };
    assert.equal((await as(S1, 'POST', '/campaigns', base)).json().error.code, 'template_values_missing');
    const camp = await as(S1, 'POST', '/campaigns', { ...base, values: { 'body.2': '{{offer.code}}' } });
    assert.equal(camp.statusCode, 201, camp.body);
    const cid = camp.json().id;
    const prev = (await as(S1, 'POST', `/campaigns/${cid}/preview`)).json();
    assert.deepEqual([prev.count, prev.reachable, prev.noAddress], [3, 3, 0]);
    assert.equal(prev.sample[0].values['body.2'], 'DIWALI10');
    const sub = (await as(S1, 'POST', `/campaigns/${cid}/submit`)).json();
    assert.deepEqual([sub.status, sub.recipients, sub.approvalNeeded], ['pending_approval', 3, true]);
    assert.ok(notes.some((n) => n.kind === 'campaign_approval' && n.allPerm === 'marketing.manage'));
    assert.equal((await as(S1, 'POST', `/campaigns/${cid}/approve`)).statusCode, 403);
    assert.equal((await as(MG, 'POST', `/campaigns/${cid}/approve`)).json().status, 'scheduled');
    // others' campaigns: a salesperson sees only their own; a manager all
    assert.equal((await as(token(SP2, ['marketing.read'], [SP2]), 'GET', `/campaigns/${cid}`)).statusCode, 404);
    assert.equal((await as(MG, 'GET', '/campaigns')).json().data.length, 1);

    // ---- sending at the pace (1 a minute): STOP from the WhatsApp app = skipped, the rest go on; down = stays queued
    const done = async () => (await as(OWN, 'GET', `/campaigns/${cid}/recipients`)).json().data.filter((r: { status: string }) => r.status !== 'queued').length;
    await tick();
    assert.equal(await done(), 1);                                   // one a minute (sent, or skipped for STOP)
    waDown = true; clock = new Date(clock.getTime() + 60_000); await tick(); waDown = false;
    assert.equal(await done(), 1);                                   // the WhatsApp app down: nothing lost, still queued
    for (let i = 0; i < 4; i++) { clock = new Date(clock.getTime() + 60_000); await tick(); }
    const rcp = (await as(OWN, 'GET', `/campaigns/${cid}/recipients`)).json();
    assert.equal(rcp.total, 3);
    const stop = rcp.data.find((r: { refId: string }) => r.refId === C.stopper);
    assert.deepEqual([stop.status, /STOP/.test(stop.reason)], ['skipped', true]);
    assert.equal(waSent.length, 2);
    assert.deepEqual(waSent.map((x) => (x as { kind: string }).kind), ['customer', 'customer']);
    assert.equal((waSent[0] as { values: Record<string, string> }).values['body.2'], 'DIWALI10');
    assert.equal((await as(OWN, 'GET', `/campaigns/${cid}`)).json().status, 'sent');
    assert.ok(notes.some((n) => n.kind === 'campaign' && n.userId === SP1));

    // ---- statuses + replies from the WhatsApp app; results: an order after the campaign = attributed
    const [m1, m2] = waSent.map((x) => x.id as string);
    waStatus.set(m1!, { status: 'read', repliedAt: new Date(clock.getTime() + 1000).toISOString(), reply: 'Rate bhejo, 20 dabbe chahiye' });
    waStatus.set(m2!, { status: 'delivered', repliedAt: null, reply: null });
    clock = new Date(clock.getTime() + 3600_000); await tick();
    orders.push({ customerId: C.sharma, at: () => new Date(Date.parse('2027-01-10T12:00:00Z')).toISOString(), total: '9000.00', products: [PAINT] });
    const rep = (await as(OWN, 'GET', `/campaigns/${cid}/report`)).json();
    assert.deepEqual([rep.status.sent, rep.status.delivered, rep.status.read, rep.status.replied, rep.status.skipped], [2, 2, 1, 1, 1]);
    assert.deepEqual([rep.orders.buyers, rep.orders.orders, rep.orders.revenue], [1, 1, '9000.00']);
    assert.equal(rep.orders.conversion, 50);
    // the AI summary of replies gets only what the person sees
    assert.equal((await as(S1, 'POST', '/ai', { task: 'replies', campaignId: cid })).statusCode, 403);   // no ai.use
    const sum = (await as(S1AI, 'POST', '/ai', { task: 'replies', campaignId: cid })).json();
    assert.equal(sum.summary, '1 replies');
    assert.deepEqual(aiCalls.at(-1)!.body.replies, ['Rate bhejo, 20 dabbe chahiye']);
    assert.equal(aiCalls.at(-1)!.userId, SP1);

    // ---- email campaign to leads (owner: no approval), A/B, unknown placeholder refused, unsubscribe + suppression
    await as(OWN, 'PUT', '/settings', { approvalAbove: 100, emailPerMinute: 10 });
    const emBase = { name: 'Pune follow-up', source: 'leads', rules: [{ field: 'city', op: 'contains', value: 'Pune' }], channel: 'email', subject: 'Namaste {{customer.name}}', body: 'Hello {{lead.name}}, from {{business.name}}.' };
    assert.equal((await as(OWN, 'POST', '/campaigns', { ...emBase, body: 'Hi {{order.no}}' })).json().error.code, 'unknown_placeholder');
    const em = (await as(OWN, 'POST', '/campaigns', { ...emBase, variantB: { subject: 'Offer for {{customer.name}}', body: 'B text' } })).json();
    const emSub = (await as(OWN, 'POST', `/campaigns/${em.id}/submit`)).json();
    assert.deepEqual([emSub.status, emSub.recipients], ['scheduled', 2]);
    await tick();
    assert.equal(mailSent.length, 2);
    const ravi = mailSent.find((x) => (x.to as { address: string }).address === 'ravi@build.example.com')!;
    assert.match(String(ravi.subject), /Ravi Contractor/);
    assert.match(String(ravi.unsubscribeUrl), /^https:\/\/one\.example\.com\/api\/public\/marketing\/T-mkt-.*\/u\/[A-Za-z0-9_-]{20,}$/);
    assert.ok(mailSent.some((x) => String(x.subject).startsWith('Offer for')), 'variant B went to someone');
    assert.deepEqual((leadActs.at(-1)!.leadIds as string[]).sort(), [L.cold, L.ravi].sort());
    const tok = String(ravi.unsubscribeUrl).split('/u/')[1]!;
    const page = (await op('unsub_page', { token: tok })).json();
    assert.match(page.html, /Unsubscribe/);
    assert.match(page.html, /ra…@build\.example\.com/);
    assert.match((await op('unsubscribe', { token: tok })).json().html, /unsubscribed/);
    assert.match((await op('unsubscribe', { token: tok })).json().html, /unsubscribed/);   // twice is fine
    assert.equal((await op('unsub_page', { token: 'x'.repeat(30) })).json().code, 404);
    const em2 = (await as(OWN, 'POST', '/campaigns', { ...emBase, name: 'Pune again' })).json();
    const prev2 = (await as(OWN, 'POST', `/campaigns/${em2.id}/preview`)).json();
    assert.deepEqual([prev2.reachable, prev2.unsubscribed], [1, 1]);
    const emRep = (await as(OWN, 'GET', `/campaigns/${em.id}/report`)).json();
    assert.equal(emRep.status.unsubscribed, 1);
    assert.deepEqual(Object.keys(emRep.variants).sort(), ['A', 'B']);
    // a lead won after the campaign counts
    leads[0]!.stage = 'won'; leads[0]!.wonAt = new Date(clock.getTime() + 2 * day).toISOString();
    const emRep2 = (await as(OWN, 'GET', `/campaigns/${em.id}/report`)).json();
    assert.deepEqual([emRep2.leads.won, emRep2.leads.value, emRep2.leads.movedForward], [1, '20000.00', 1]);

    // ---- cancel a scheduled one: its queued people are skipped
    const later = (await as(OWN, 'POST', '/campaigns', { ...base, name: 'Later', values: { 'body.2': 'X' }, scheduledAt: '2027-02-01T09:00:00Z' })).json();
    await as(OWN, 'POST', `/campaigns/${later.id}/submit`);
    await tick();
    assert.equal((await as(OWN, 'GET', `/campaigns/${later.id}`)).json().status, 'scheduled');
    assert.equal((await as(OWN, 'POST', `/campaigns/${later.id}/cancel`)).json().status, 'cancelled');
    assert.ok((await as(OWN, 'GET', `/campaigns/${later.id}/recipients`)).json().data.every((r: { status: string }) => r.status === 'skipped'));

    // ---- WhatsApp campaign to leads: the lead's name fills the linked blank; only those with a phone
    const lw = (await as(OWN, 'POST', '/campaigns', { name: 'Leads WA', source: 'leads', rules: [], channel: 'whatsapp', templateId: '222' })).json();
    assert.equal((await as(OWN, 'POST', `/campaigns/${lw.id}/submit`)).json().recipients, 2);
    for (let i = 0; i < 3; i++) { clock = new Date(clock.getTime() + 60_000); await tick(); }
    const leadMsgs = waSent.filter((x) => x.kind === 'lead');
    assert.equal(leadMsgs.length, 2);
    assert.equal((leadMsgs.find((x) => (x.lead as { leadId: string }).leadId === L.sita)!.values as Record<string, string>)['body.1'], 'Sita Interiors');

    // ---- AI: segment from words gets the fields; templates from an AI draft go to the WhatsApp app with examples
    const segAi = (await as(MG, 'POST', '/ai', { task: 'segment', goal: 'jo 60 din se nahi aaye', source: 'customers' })).json();
    assert.equal(segAi.rules[0].field, 'days_since_order');
    assert.ok((aiCalls.at(-1)!.body.fields as { key: string }[]).some((f) => f.key === 'bought_category'));
    assert.equal((await as(MG, 'POST', '/templates', { name: 'diwali_b', category: 'MARKETING', language: 'hi', body: 'Namaste {{1}}, code {{2}} se offer.', variables: [{ n: 1, meaning: 'customer.name', example: 'Ravi' }] })).json().error.code, 'examples_required');
    const nt = await as(MG, 'POST', '/templates', { name: 'diwali_b', category: 'MARKETING', language: 'hi', body: 'Namaste {{1}}, code {{2}} se offer.', variables: [{ n: 1, meaning: 'customer.name', example: 'Ravi' }, { n: 2, meaning: 'offer.code', example: 'D10' }] });
    assert.equal(nt.statusCode, 201, nt.body);
    assert.deepEqual((madeTemplates[0]!.draft as { body: { examples: string[] } }).body.examples, ['Ravi', 'D10']);
    assert.deepEqual(madeTemplates[0]!.fields, { 'body.1': 'customer.name' });

    // ---- calendar
    const cal = (await as(OWN, 'GET', '/calendar')).json();
    assert.ok(cal.data.some((e: { name: string; date: string }) => e.name === 'Diwali' && e.date === '2027-10-29'));
  });
}

// The Leads app on every engine (Postgres, MySQL, a Google Sheet): stages, a lead by hand, who sees what (own / team /
// unassigned), dedupe, assignment rules (round-robin, least-loaded, product / team routing), the webhook link (token,
// HMAC, mapping), CSV, the public form (honeypot, per-IP limit), WhatsApp unknown numbers, IndiaMART, Facebook lead ads,
// Won → customer, follow-up reminders + escalation, AI help, export. Core, the AI app, IndiaMART and Meta are stand-ins.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HttpError, generateKeyPair, packVisible, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines } from '@crm/app-sdk/testing';
import { buildLeadsApp, buildStores } from './app.js';
import { sign } from './sources.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);

const OWNER = randomUUID(), TL = randomUUID(), SP1 = randomUUID(), SP2 = randomUUID(), SP3 = randomUUID();
const TEAM_P = randomUUID();
const PAINT = randomUUID();

for (const eng of engines) {
  test(`leads on ${eng.name}: pipeline, scope, dedupe, rules, webhook, CSV, form, WhatsApp, IndiaMART, Facebook, Won, escalation, AI, export`, { skip: eng.skip }, async () => {
    const T = `T-leads-${eng.name}`;
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const notes: Record<string, unknown>[] = [];
    const aiCalls: { userId?: string; body: Record<string, unknown> }[] = [];
    const made: Record<string, unknown>[] = [];
    let imCalls = 0; let imMode: 'ok' | 'bad_key' = 'ok';
    const core = {
      team: { list: async () => ({
        members: [
          { userId: OWNER, name: 'Owner', role: 'owner', reportsTo: null, teamIds: [], active: true },
          { userId: TL, name: 'Tara TL', role: 'sales_manager', reportsTo: OWNER, teamIds: [TEAM_P], active: true },
          { userId: SP1, name: 'Ravi', role: 'salesperson', reportsTo: TL, teamIds: [TEAM_P], active: true },
          { userId: SP2, name: 'Sita', role: 'salesperson', reportsTo: TL, teamIds: [TEAM_P], active: true },
          { userId: SP3, name: 'Gone', role: 'salesperson', reportsTo: TL, teamIds: [TEAM_P], active: false }],
        teams: [{ id: TEAM_P, name: 'Paints', kind: 'product', leadUserId: TL }] }) },
      vault: { seal: async (_t: string, ref: string, v: string) => `sealed:${ref}:${Buffer.from(v).toString('base64')}`,
        open: async (_t: string, ref: string, s: string) => { assert.ok(s.startsWith(`sealed:${ref}:`), 'opened with another ref'); return Buffer.from(s.split(':').pop()!, 'base64').toString(); } },
      notifications: { notify: async (_t: string, n: Record<string, unknown>) => { notes.push(n); return { id: randomUUID() }; } },
      customers: { create: async (_t: string, input: Record<string, unknown>, uid?: string) => { const c = { id: randomUUID(), code: `CUS-0000${made.length + 1}`, business_name: input.businessName, ...input, by: uid }; made.push(c); return c; } },
      workspace: { get: async () => ({ displayName: 'Colloidal Paints' }) },
      facebookPages: { list: async () => ({ data: [] }), connectUrl: async () => ({ available: false, url: null }), disconnect: async () => ({ ok: true }) },
      call: async (app: string, path: string, o: { userId?: string; body: Record<string, unknown> }) => {
        if (app === 'ai' && path === '/lead_assist') { aiCalls.push({ userId: o.userId, body: o.body }); return o.body.task === 'score' ? { score: 'hot', reason: 'Wants 50 litres this week.' } : { text: 'Namaste! Rate list bhej rahe hain.' }; }
        throw new Error(`unexpected ${app}${path}`);
      }
    } as unknown as CoreClient;
    const fetchImpl = (async (url: string) => {
      imCalls++;
      assert.match(String(url), /^https:\/\/mapi\.indiamart\.com\/wservce\/crm\/crmListing\/v2\/\?glusr_crm_key=IM-KEY-123456&start_time=/);
      if (imMode === 'bad_key') return new Response(JSON.stringify({ CODE: 401, STATUS: 'FAILURE', MESSAGE: 'wrong key', TOTAL_RECORDS: 0, RESPONSE: [] }));
      return new Response(JSON.stringify({ CODE: 200, STATUS: 'SUCCESS', TOTAL_RECORDS: 2, RESPONSE: [
        { UNIQUE_QUERY_ID: '2961234', QUERY_TYPE: 'W', QUERY_TIME: '2026-12-16 10:05:00', SENDER_NAME: 'Mehta Builders', SENDER_MOBILE: '+91-9811122233', SENDER_EMAIL: 'mehta@builders.example.com', QUERY_MESSAGE: 'Need 200 L exterior paint', QUERY_PRODUCT_NAME: 'Exterior Emulsion' },
        { UNIQUE_QUERY_ID: '2961235', QUERY_TYPE: 'B', QUERY_TIME: '2026-12-16 10:07:00', SENDER_NAME: 'IndiaMART Buyer', SENDER_MOBILE: '9822233344' }] }));
    }) as unknown as typeof fetch;
    let clock = new Date('2026-12-16T09:00:00Z');
    const app = await buildLeadsApp({ corePublicKey: keys.publicKey, stores, core, fetchImpl, now: () => clock, publicUrl: 'https://one.example.com' });
    cleanup.push(() => app.close());

    const token = (uid: string, perms: string[], vis?: string[] | '*', vsw: string[] = []) =>
      signToken(keys.privateKey, { iss: 'core', aud: 'leads', sub: `user:${uid}`, tid: T, uid, perms, ...(vis ? { vis: { leads: vis === '*' ? '*' : packVisible(vis) } } : {}), vsw, mode: 'full' });
    const OWN = token(OWNER, ['*']);
    const TLT = token(TL, ['leads.read', 'leads.write', 'leads.assign', 'ai.use'], [TL, SP1, SP2]);
    const AG1 = token(SP1, ['leads.read', 'leads.write', 'ai.use', 'customer.write'], [SP1]);
    const AG2 = token(SP2, ['leads.read', 'leads.write'], [SP2]);
    const as = (tok: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object | string) => app.inject({ method, url, payload, headers: { 'x-crm-internal': tok } });
    const op = (name: string, payload: object, scope = 'leads:inbound') => app.inject({ method: 'POST', url: `/_api/${name}`, payload, headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'leads', sub: 'core', tid: T, scopes: [scope], mode: 'full' }) } });

    // ---- the pipeline is there from the start; only managers change settings
    const meta = (await as(OWN, 'GET', '/meta')).json();
    assert.deepEqual(meta.stages.map((s: { key: string }) => s.key), ['new', 'contacted', 'interested', 'quotation', 'won', 'lost']);
    assert.deepEqual((await as(AG1, 'GET', '/meta')).json().people.map((p: { id: string }) => p.id), [SP1]);   // whom they may give leads to
    assert.equal((await as(AG1, 'PUT', '/settings', { escalateAfterHours: 2 })).statusCode, 403);
    assert.equal((await as(OWN, 'PUT', '/settings', { escalateAfterHours: 2 })).json().escalateAfterHours, 2);
    const badStages = await as(OWN, 'PUT', '/stages', [{ key: 'a', label: 'A', kind: 'open' }, { key: 'b', label: 'B', kind: 'open' }, { key: 'c', label: 'C', kind: 'won' }]);
    assert.equal(badStages.json().error.code, 'invalid_input');

    // ---- by hand: the person's own lead; an agent cannot give a lead to someone else; the bell for the one who gets it
    const a1 = await as(AG1, 'POST', '/leads', { name: 'Sharma Hardware', phone: '98111 22334', company: 'Sharma Hardware', value: 25000 });
    assert.equal(a1.statusCode, 201, a1.body);
    assert.deepEqual([a1.json().lead.assigned_user_id, a1.json().lead.phone, a1.json().lead.number, a1.json().lead.value], [SP1, '+919811122334', 'LD-00001', '25000.00']);
    assert.equal((await as(AG1, 'POST', '/leads', { name: 'X', assignedUserId: SP2 })).statusCode, 403);
    const t1 = await as(TLT, 'POST', '/leads', { name: 'Gupta Paints', email: 'Gupta@Paints.example.com', assignedUserId: SP2 });
    assert.equal(t1.json().lead.email, 'gupta@paints.example.com');
    assert.ok(notes.some((n) => n.userId === SP2 && String(n.title).includes('Gupta')));
    const un = await as(OWN, 'POST', '/leads', { name: 'Nobody Yet', phone: '+919800000001', assignedUserId: null });
    assert.equal(un.json().lead.assigned_user_id, null);

    // ---- who sees what: own / team / everyone; a lead nobody has: only those who see all (or with the switch)
    const names = async (tok: string) => (await as(tok, 'GET', '/leads')).json().data.map((l: { name: string }) => l.name).sort();
    assert.deepEqual(await names(AG1), ['Sharma Hardware']);
    assert.deepEqual(await names(AG2), ['Gupta Paints']);
    assert.deepEqual(await names(TLT), ['Gupta Paints', 'Sharma Hardware']);
    assert.deepEqual(await names(OWN), ['Gupta Paints', 'Nobody Yet', 'Sharma Hardware']);
    assert.deepEqual(await names(token(SP1, ['leads.read'], [SP1], ['leads_unassigned'])), ['Nobody Yet', 'Sharma Hardware']);
    assert.equal((await as(AG2, 'GET', `/leads/${a1.json().lead.id}`)).statusCode, 404);
    assert.equal((await as(AG2, 'PATCH', `/leads/${a1.json().lead.id}`, { stage: 'contacted' })).statusCode, 404);
    // the TL may give within the team, not outside it
    assert.equal((await as(TLT, 'PATCH', `/leads/${a1.json().lead.id}`, { assignedUserId: SP2 })).json().assigned_user_id, SP2);
    assert.equal((await as(TLT, 'PATCH', `/leads/${a1.json().lead.id}`, { assignedUserId: OWNER })).statusCode, 403);
    assert.equal((await as(TLT, 'PATCH', `/leads/${a1.json().lead.id}`, { assignedUserId: SP1 })).json().assigned_user_id, SP1);
    // stages: Lost needs a reason; activities; follow-up
    assert.equal((await as(AG1, 'PATCH', `/leads/${a1.json().lead.id}`, { stage: 'lost' })).json().error.code, 'lost_reason_required');
    assert.equal((await as(AG1, 'POST', `/leads/${a1.json().lead.id}/activities`, { kind: 'call', body: 'Called, wants a quote', nextFollowupAt: '2026-12-16T11:00:00Z' })).statusCode, 200);
    const detail = (await as(AG1, 'GET', `/leads/${a1.json().lead.id}`)).json();
    assert.deepEqual(detail.activities.map((x: { kind: string }) => x.kind).slice(0, 2), ['call', 'assigned']);

    // ---- dedupe: the same phone again = the same lead "came again", not a new one
    const again = await as(OWN, 'POST', '/leads', { name: 'Sharma Hardware (call)', phone: '+919811122334', message: 'called again' });
    assert.deepEqual([again.statusCode, again.json().duplicate, again.json().lead.number], [200, true, 'LD-00001']);
    assert.equal((await as(AG1, 'GET', `/leads/${a1.json().lead.id}`)).json().activities[0].kind, 'again');

    // ---- assignment rules: product "paint" → team Paints round-robin (the inactive member is skipped); least-loaded
    const rr = await as(OWN, 'POST', '/rules', { name: 'Paints', conditions: { productWords: ['paint'] }, teamId: TEAM_P, method: 'round_robin' });
    assert.equal(rr.statusCode, 201, rr.body);
    assert.equal((await as(AG1, 'POST', '/rules', { name: 'x', teamId: TEAM_P })).statusCode, 403);

    // ---- the webhook link: token in the URL (only a hash kept), mapping, routing; a signed link refuses unsigned calls
    const src = await as(OWN, 'POST', '/sources', { kind: 'webhook', name: 'Website', config: { mapping: { your_requirement: 'message', size: 'custom.site_size' } } });
    assert.equal(src.statusCode, 201, src.body);
    const { id: srcId, token: tok, url } = src.json();
    assert.ok(url.startsWith(`https://one.example.com/api/public/leads/${T}/hook/${srcId}?token=`));
    assert.equal((await op('hook', { sourceId: srcId, token: 'wrong', body: '{}', contentType: 'application/json' })).statusCode, 404);
    const h1 = await op('hook', { sourceId: srcId, token: tok, body: JSON.stringify({ full_name: 'Verma Interiors', mobile: '9811100001', product: 'Interior paint', your_requirement: '3 BHK', size: '1200 sqft', utm: 'google' }), contentType: 'application/json' });
    assert.equal(h1.statusCode, 200, h1.body);
    const h2 = await op('hook', { sourceId: srcId, token: tok, body: 'name=Kapoor+Homes&phone=9811100002&product=Wall+paint', contentType: 'application/x-www-form-urlencoded' });
    assert.equal(h2.statusCode, 200, h2.body);
    const viaHook = (await as(OWN, 'GET', '/leads?source=webhook')).json().data;
    const verma = viaHook.find((l: { name: string }) => l.name === 'Verma Interiors');
    const kapoor = viaHook.find((l: { name: string }) => l.name === 'Kapoor Homes');
    assert.equal(verma.message, '3 BHK');
    assert.equal(verma.custom._extra.utm, 'google');
    assert.equal(verma.custom.site_size, undefined);                 // not one of the business's fields yet: kept nowhere special
    assert.deepEqual(new Set([verma.assigned_user_id, kapoor.assigned_user_id]), new Set([SP1, SP2]));   // round-robin within the team
    assert.equal(verma.team_id, TEAM_P);
    assert.equal((await op('hook', { sourceId: srcId, token: tok, body: '{"foo":"bar"}', contentType: 'application/json' })).json().error.code, 'empty_lead');
    const signed = await as(OWN, 'POST', '/sources', { kind: 'webhook', name: 'Pabbly', signed: true });
    const { id: sId, token: sTok, signingSecret } = signed.json();
    assert.ok(signingSecret);
    const body = JSON.stringify({ name: 'Signed Lead', phone: '9811100003' });
    assert.equal((await op('hook', { sourceId: sId, token: sTok, body, contentType: 'application/json' })).json().error.code, 'bad_signature');
    const old = sign(body, signingSecret, Math.floor(clock.getTime() / 1000) - 600);
    assert.equal((await op('hook', { sourceId: sId, token: sTok, body, contentType: 'application/json', signature: old })).json().error.code, 'bad_signature');
    assert.equal((await op('hook', { sourceId: sId, token: sTok, body, contentType: 'application/json', signature: sign(body, signingSecret, Math.floor(clock.getTime() / 1000)) })).statusCode, 200);
    // the list shows the link without its token
    const srcList = (await as(OWN, 'GET', '/sources')).json();
    assert.ok(srcList.sources.every((s: { url?: string }) => !s.url || !s.url.includes('token=')));
    assert.ok(srcList.catalog.some((c: { kind: string }) => c.kind === 'indiamart'));

    // least-loaded: SP1 has more open leads now, so the next one goes to SP2
    await as(OWN, 'PUT', `/rules/${rr.json().id}`, { name: 'Paints', conditions: { productWords: ['paint'] }, teamId: TEAM_P, method: 'least_load' });
    const load = async (u: string) => (await as(OWN, 'GET', `/leads?assignedTo=${u}`)).json().total;
    const next = (await load(SP1)) > (await load(SP2)) ? SP2 : (await load(SP1)) < (await load(SP2)) ? SP1 : null;
    const h3 = await op('hook', { sourceId: srcId, token: tok, body: JSON.stringify({ name: 'Least Load', phone: '9811100004', product: 'Paint' }), contentType: 'application/json' });
    const ll = (await as(OWN, 'GET', `/leads?q=Least`)).json().data[0];
    if (next) assert.equal(ll.assigned_user_id, next, h3.body);

    // ---- the business's own fields + the public form: escaped page, honeypot, required, per-IP limit
    assert.equal((await as(OWN, 'POST', '/fields', { key: 'name', label: 'x', type: 'text' })).json().error.code, 'reserved_field');
    assert.equal((await as(OWN, 'POST', '/fields', { key: 'site_type', label: 'Site type', type: 'dropdown', options: ['Home', 'Office', 'Factory'], required: true })).statusCode, 200);
    const form = await as(OWN, 'POST', '/forms', { name: 'Website form', title: 'Get a quote <b>now</b>', fieldKeys: ['name', 'phone', 'site_type'] });
    assert.equal(form.statusCode, 201, form.body);
    const fid = form.json().id;
    const pg = (await op('form_page', { formId: fid, action: `https://one.example.com/api/public/leads/${T}/form/${fid}` })).json().html as string;
    assert.ok(pg.includes('Get a quote &lt;b&gt;now&lt;/b&gt;') && !pg.includes('<b>now</b>'));
    assert.ok(pg.includes('name="website"') && pg.includes('<option>Factory</option>'));
    const spam = await op('form_submit', { formId: fid, fields: { name: 'Bot', phone: '9811100009', site_type: 'Home', website: 'http://spam.example' }, ip: '1.2.3.4' });
    assert.equal(spam.json().spam, true);
    assert.equal((await as(OWN, 'GET', '/leads?q=Bot')).json().total, 0);
    assert.equal((await op('form_submit', { formId: fid, fields: { name: 'No Type', phone: '9811100010' }, ip: '1.2.3.4' })).json().error.code, 'field_required');
    assert.equal((await op('form_submit', { formId: fid, fields: { name: 'Bad Type', phone: '9811100010', site_type: 'Castle' }, ip: '1.2.3.4' })).json().error.code, 'bad_field');
    const ok = await op('form_submit', { formId: fid, fields: { name: 'Form Lead', phone: '9811100011', site_type: 'Office' }, ip: '5.6.7.8' });
    assert.ok(ok.json().html.includes('Thank you'));
    const fl = (await as(OWN, 'GET', '/leads?source=form')).json().data[0];
    assert.deepEqual([fl.name, fl.custom.site_type, fl.tags], ['Form Lead', 'Office', ['Website form']]);
    for (let i = 0; i < 6; i++) await op('form_submit', { formId: fid, fields: { name: `Flood ${i}`, phone: `98111002${10 + i}`, site_type: 'Home' }, ip: '9.9.9.9' });
    assert.equal((await op('form_submit', { formId: fid, fields: { name: 'Flood x', phone: '9811100299', site_type: 'Home' }, ip: '9.9.9.9' })).json().error.code, 'rate_limited');

    // ---- conditional fields + several forms: show / require only when the answer matches, chains, no loops
    assert.equal((await as(OWN, 'POST', '/fields', { key: 'office_size', label: 'Office size (sq ft)', type: 'number', required: true, showIf: { field: 'site_type', op: 'equals', value: 'Office' } })).statusCode, 200);
    assert.equal((await as(OWN, 'POST', '/fields', { key: 'floors', label: 'Floors', type: 'number', showIf: { field: 'office_size', op: 'gt', value: 1000 } })).statusCode, 200);
    assert.equal((await as(OWN, 'POST', '/fields', { key: 'site_type', label: 'Site type', type: 'dropdown', options: ['Home', 'Office', 'Factory'], required: true, showIf: { field: 'floors', op: 'not_empty' } })).json().error.code, 'condition_loop');
    assert.equal((await as(OWN, 'POST', '/fields', { key: 'xx', label: 'X', type: 'text', showIf: { field: 'nope', op: 'not_empty' } })).json().error.code, 'bad_condition');
    assert.equal((await as(OWN, 'POST', '/fields', { key: 'xy', label: 'X', type: 'text', showIf: { field: 'site_type', op: 'equals' } })).statusCode, 400);
    assert.equal((await as(OWN, 'DELETE', '/fields/site_type')).json().error.code, 'field_in_use');
    assert.equal((await as(OWN, 'POST', '/forms', { name: 'Bad', fieldKeys: ['name', 'phone', 'office_size'] })).json().error.code, 'condition_field_missing');
    const f2 = await as(OWN, 'POST', '/forms', { name: 'Office form', fieldKeys: ['name', 'phone', 'site_type', 'office_size', 'floors'], source: 'instagram', userId: SP2, stage: 'contacted', thankYou: 'Shukriya!' });
    assert.equal(f2.statusCode, 201, f2.body);
    assert.deepEqual([f2.json().source, f2.json().userId, f2.json().public], ['instagram', SP2, true]);
    assert.equal((await as(OWN, 'POST', '/forms', { name: 'Bad stage', stage: 'nope' })).json().error.code, 'bad_stage');
    const fid2 = f2.json().id;
    assert.equal((await as(OWN, 'GET', '/forms')).json().data.length, 2);
    const pg2 = (await op('form_page', { formId: fid2, action: 'https://one.example.com/x' })).json();
    assert.ok(pg2.html.includes('data-if="site_type"') && pg2.html.includes('(only if Site type is Office)') && pg2.html.includes('<script>'), pg2.html);
    assert.match(pg2.scriptHash, /^sha256-[A-Za-z0-9+/]{43}=$/);
    assert.ok(!/name="office_size"[^>]*required/.test(pg2.html));       // conditional: not required in the HTML (the script sets it when shown)
    assert.equal((await op('form_page', { formId: fid, action: 'https://one.example.com/x' })).json().scriptHash, undefined);   // no conditions, no script
    // Home: office size is hidden, so not required, and an answer sent anyway is dropped (the chain too)
    const home = await op('form_submit', { formId: fid2, fields: { name: 'Cond Home', phone: '9811100401', site_type: 'Home', office_size: '5000', floors: '3' }, ip: '7.7.7.1' });
    assert.ok(home.json().html.includes('Shukriya!'), home.body);
    const hl = (await as(OWN, 'GET', '/leads?q=Cond Home')).json().data[0];
    assert.deepEqual([hl.custom.site_type, hl.custom.office_size, hl.custom.floors, hl.source, hl.assigned_user_id, hl.stage], ['Home', undefined, undefined, 'instagram', SP2, 'contacted']);
    // Office: office size shown and required; floors shown only above 1000
    assert.equal((await op('form_submit', { formId: fid2, fields: { name: 'Cond Office', phone: '9811100402', site_type: 'Office' }, ip: '7.7.7.2' })).json().error.code, 'field_required');
    await op('form_submit', { formId: fid2, fields: { name: 'Cond Office', phone: '9811100402', site_type: 'Office', office_size: '800', floors: '2' }, ip: '7.7.7.2' });
    const ol = (await as(OWN, 'GET', '/leads?q=Cond Office')).json().data[0];
    assert.deepEqual([ol.custom.office_size, ol.custom.floors], [800, undefined]);
    // a form switched off stops taking entries
    await as(OWN, 'PUT', `/forms/${fid2}`, { name: 'Office form', fieldKeys: ['name', 'phone', 'site_type', 'office_size'], public: false });
    assert.equal((await op('form_page', { formId: fid2, action: 'x' })).statusCode, 404);
    // in the app: hidden answers dropped, required only while shown
    assert.equal((await as(OWN, 'POST', '/leads', { name: 'App Office', phone: '9811100403', custom: { site_type: 'Office' } })).json().error.code, 'field_required');
    const ao = await as(OWN, 'POST', '/leads', { name: 'App Home', phone: '9811100404', custom: { site_type: 'Home', office_size: 99 } });
    assert.equal(ao.statusCode, 201, ao.body);
    assert.equal(ao.json().lead.custom.office_size, undefined);
    const ed = await as(OWN, 'PATCH', `/leads/${ao.json().lead.id}`, { custom: { site_type: 'Office' } });
    assert.equal(ed.json().error.code, 'field_required');
    assert.equal((await as(OWN, 'PATCH', `/leads/${ao.json().lead.id}`, { custom: { site_type: 'Office', office_size: 1500, floors: 4 } })).json().custom.floors, 4);

    // ---- CSV: preview shows duplicates, import adds the rest
    const csv = 'Name,Mobile,City,Requirement\n"Joshi, Traders",9811100020,Pune,Primer\nSharma again,+919811122334,Delhi,\n,,,\nBansal,9811100021,Jaipur,"Line1\nLine2"\n';
    const pv = (await as(OWN, 'POST', '/csv/preview', { csv })).json();
    assert.deepEqual([pv.total, pv.duplicates, pv.preview[0].name, pv.preview[0].city], [3, 1, 'Joshi, Traders', 'Pune']);
    const im = (await as(OWN, 'POST', '/csv/import', { csv })).json();
    assert.deepEqual([im.added, im.again, im.skipped], [2, 1, 0]);
    assert.equal((await as(AG1, 'POST', '/csv/import', { csv })).statusCode, 403);

    // ---- WhatsApp: an unknown number becomes a lead only when this source is on
    const ev = (n: number) => app.inject({ method: 'POST', url: '/_events', payload: { eventId: randomUUID(), tenantId: T, type: 'whatsapp.unknown_contact', source: 'whatsapp', payload: { phone: `+9198111000${n}`, name: 'WA Person', conversationId: randomUUID() } },
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'leads', sub: 'core', tid: T, mode: 'full' }) } });
    await ev(31);
    assert.equal((await as(OWN, 'GET', '/leads?source=whatsapp')).json().total, 0);
    assert.equal((await as(OWN, 'POST', '/sources', { kind: 'whatsapp' })).statusCode, 201);
    assert.equal((await as(OWN, 'POST', '/sources', { kind: 'whatsapp' })).json().error.code, 'already_added');
    await ev(32);
    assert.equal((await as(OWN, 'GET', '/leads?source=whatsapp')).json().data[0].phone, '+919811100032');

    // ---- IndiaMART: key sealed; read on the tick (at most every ~6 minutes), dedupe by query id; a wrong key is shown
    const ims = await as(OWN, 'POST', '/sources', { kind: 'indiamart', config: { defaults: { userId: SP2 } } });
    await as(OWN, 'POST', `/sources/${ims.json().id}/key`, { key: 'IM-KEY-123456' });
    const tick = () => op('tick', {}, 'leads:tick');
    assert.equal((await tick()).json().indiamart, 2);
    const imLeads = (await as(OWN, 'GET', '/leads?source=indiamart')).json().data;
    const mehta = imLeads.find((l: { name: string }) => l.name === 'Mehta Builders');
    assert.deepEqual([mehta.phone, mehta.product_name, mehta.assigned_user_id, mehta.tags], ['+919811122233', 'Exterior Emulsion', SP2, ['Direct enquiry']]);
    const calls = imCalls;
    await tick();
    assert.equal(imCalls, calls);                                     // too soon: IndiaMART is not asked again
    clock = new Date(clock.getTime() + 7 * 60_000); imMode = 'bad_key';
    await tick();
    assert.match((await as(OWN, 'GET', '/sources')).json().sources.find((s: { kind: string }) => s.kind === 'indiamart').lastError, /key/);

    // ---- Facebook / Instagram lead ads (core read the lead with the Page's token): mapped, deduped by leadgen id
    const fb = { pageId: '123456789', pageName: 'Colloidal Paints', leadgenId: '9876543210', formId: '555', createdTime: '2026-12-16T09:30:00+0000',
      fieldData: [{ name: 'full_name', values: ['Neha Arora'] }, { name: 'phone_number', values: ['+919811100040'] }, { name: 'which_paint?', values: ['Exterior'] }] };
    assert.equal((await op('facebook_lead', fb)).json().status, 'created');
    assert.equal((await op('facebook_lead', fb)).json().status, 'duplicate');
    const neha = (await as(OWN, 'GET', '/leads?source=facebook')).json().data[0];
    assert.deepEqual([neha.name, neha.phone, neha.custom._extra.page, neha.custom._extra['which_paint?']], ['Neha Arora', '+919811100040', 'Colloidal Paints', 'Exterior']);

    // ---- Won → customer (once); the lead moves to the Won stage and stays linked
    const won = await as(AG1, 'POST', `/leads/${a1.json().lead.id}/won`, {});
    assert.equal(won.statusCode, 200, won.body);
    assert.deepEqual([won.json().lead.stage, made[0]!.businessName, made[0]!.whatsappNumber, made[0]!.assignedUserId, made[0]!.by], ['won', 'Sharma Hardware', '+919811122334', SP1, SP1]);
    assert.equal((await as(AG1, 'POST', `/leads/${a1.json().lead.id}/won`, {})).json().error.code, 'already_customer');
    assert.equal((await as(AG2, 'POST', `/leads/${t1.json().lead.id}/won`, {})).statusCode, 403);   // needs customer.write

    // ---- follow-ups: a reminder when due, escalation to the person above after N hours (2 here)
    const g = t1.json().lead.id;
    await as(TLT, 'PATCH', `/leads/${g}`, { nextFollowupAt: new Date(clock.getTime() + 60_000).toISOString() });
    notes.length = 0;
    clock = new Date(clock.getTime() + 2 * 60_000);
    await tick();
    assert.ok(notes.some((n) => n.kind === 'lead_followup' && n.userId === SP2));
    clock = new Date(clock.getTime() + 3 * 3600_000);
    await tick();
    assert.ok(notes.some((n) => n.kind === 'lead_escalation' && n.userId === TL));   // Sita reports to Tara
    const esc = notes.filter((n) => n.kind === 'lead_escalation').length;
    await tick();
    assert.equal(notes.filter((n) => n.kind === 'lead_escalation').length, esc);      // once

    // ---- AI: the person's own scope and key; the score is saved on the lead
    assert.equal((await as(AG2, 'POST', `/leads/${a1.json().lead.id}/ai`, { task: 'summary' })).statusCode, 404);   // not their lead
    assert.equal((await as(AG2, 'POST', `/leads/${g}/ai`, { task: 'summary' })).statusCode, 403);                  // no ai.use
    const sc = await as(TLT, 'POST', `/leads/${g}/ai`, { task: 'score' });
    assert.equal(sc.json().score, 'hot', sc.body);
    assert.equal(aiCalls.at(-1)!.userId, TL);
    assert.equal((aiCalls.at(-1)!.body.lead as { name: string }).name, 'Gupta Paints');
    assert.equal((await as(TLT, 'GET', `/leads/${g}`)).json().score, 'hot');

    // ---- export: leads.export + the "export" switch; formula-looking cells are made safe
    assert.equal((await as(AG1, 'GET', '/export.csv')).statusCode, 403);
    await as(OWN, 'POST', '/leads', { name: '=HYPERLINK("http://evil")', phone: '9811100050', custom: { site_type: 'Home' } });
    const csvOut = await as(OWN, 'GET', '/export.csv');
    assert.equal(csvOut.statusCode, 200);
    assert.ok(csvOut.body.includes(`"'=HYPERLINK(""http://evil"")"`));
    assert.equal((await as(token(TL, ['leads.read', 'leads.export'], '*'), 'GET', '/export.csv')).statusCode, 403);   // switch off for them
  });
}

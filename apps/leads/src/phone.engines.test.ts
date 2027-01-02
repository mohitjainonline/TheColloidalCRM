// N12 One Team app: core's phone_call op on every engine. Calls from a person's phone go on the newest lead with that
// number THEY see (another salesperson's lead stays untouched: no match), missed / declined = no answer, duration kept,
// last activity moves on; a given leadId (a lead just made from the number) is used when the person sees it; the
// recording's Drive link is added to that call only (someone else's lead / another lead's call = not found); only
// core's leads:calls scope may call it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { generateKeyPair, packVisible, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines } from '@crm/app-sdk/testing';
import { buildLeadsApp, buildStores } from './app.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);
const OWNER = randomUUID(), SP1 = randomUUID(), SP2 = randomUUID();

for (const eng of engines) {
  test(`phone calls on the lead timeline on ${eng.name}`, { skip: eng.skip }, async () => {
    const T = `T-phone-${eng.name}-${randomUUID().slice(0, 6)}`;
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const core = {
      team: { list: async () => ({ members: [
        { userId: OWNER, name: 'Owner', role: 'owner', reportsTo: null, teamIds: [], active: true },
        { userId: SP1, name: 'Ravi', role: 'salesperson', reportsTo: OWNER, teamIds: [], active: true },
        { userId: SP2, name: 'Sita', role: 'salesperson', reportsTo: OWNER, teamIds: [], active: true }], teams: [] }) },
      notifications: { notify: async () => ({ id: randomUUID() }) },
      workspace: { get: async () => ({ displayName: 'Colloidal Paints' }) },
      call: async () => { throw new Error('no app calls expected'); }
    } as unknown as CoreClient;
    const app = await buildLeadsApp({ corePublicKey: keys.publicKey, stores, core });
    cleanup.push(() => app.close());
    const person = (uid: string, perms: string[], vis?: string[]) => ({ uid, perms, ...(vis ? { vis: { leads: packVisible(vis) } } : {}) });
    const OWN = person(OWNER, ['*']), AG1 = person(SP1, ['leads.read', 'leads.write'], [SP1]), AG2 = person(SP2, ['leads.read', 'leads.write'], [SP2]);
    const as = (p: ReturnType<typeof person>, method: 'GET' | 'POST', url: string, payload?: object) =>
      app.inject({ method, url, payload, headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'leads', sub: `user:${p.uid}`, tid: T, ...p, mode: 'full' }) } });
    const op = (p: ReturnType<typeof person>, payload: object, scope = 'leads:calls') =>
      app.inject({ method: 'POST', url: '/_api/phone_call', payload, headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'leads', sub: 'core', tid: T, ...p, scopes: [scope], mode: 'full' }) } });

    const L1 = (await as(OWN, 'POST', '/leads', { name: 'Mehta Builders', phone: '9811100099', assignedUserId: SP1 })).json().lead.id as string;
    const L2 = (await as(OWN, 'POST', '/leads', { name: 'Gupta Traders', phone: '9811100077', assignedUserId: SP2 })).json().lead.id as string;
    const at = new Date(Date.now() - 600_000).toISOString();
    const calls = [
      { ref: 'c1', phone: '+919811100099', direction: 'out', at, durationSec: 125 },
      { ref: 'c2', phone: '+919811100099', direction: 'missed', at, durationSec: 0 },
      { ref: 'c3', phone: '+919811100077', direction: 'in', at, durationSec: 30 },      // Sita's lead: not Ravi's
      { ref: 'c4', phone: '+919999999999', direction: 'in', at, durationSec: 30 }];     // nobody's
    assert.equal((await op(AG1, { action: 'log', calls }, 'leads:marketing')).statusCode, 403);
    const r = await op(AG1, { action: 'log', calls });
    assert.equal(r.statusCode, 200, r.body);
    const res = r.json().results as { ref: string; leadId: string | null; activityId: string | null }[];
    assert.deepEqual(res.map((x) => x.leadId), [L1, L1, null, null]);
    const lead = (await as(AG1, 'GET', `/leads/${L1}`)).json();
    const acts = (lead.activities ?? lead.lead?.activities) as { id: string; kind: string; detail: Record<string, unknown>; byUser: string | null }[];
    const phoneCalls = acts.filter((a) => a.kind === 'call' && a.detail.source === 'phone');
    assert.equal(phoneCalls.length, 2);
    const out = phoneCalls.find((a) => a.detail.callRef === 'c1')!;
    assert.deepEqual([out.detail.direction, out.detail.outcome, out.detail.durationSec], ['out', 'connected', 125]);
    assert.equal(phoneCalls.find((a) => a.detail.callRef === 'c2')!.detail.outcome, 'no_answer');
    // Sita's lead got nothing from Ravi's phone
    const l2 = (await as(AG2, 'GET', `/leads/${L2}`)).json();
    assert.equal(((l2.activities ?? l2.lead?.activities) as { kind: string }[]).filter((a) => a.kind === 'call').length, 0);
    // a lead given by core (made from the number just now) is used when the person sees it, not otherwise
    const g = (await op(AG1, { action: 'log', calls: [{ ref: 'c5', phone: '+910000000001', direction: 'out', at, durationSec: 3, leadId: L1 }, { ref: 'c6', phone: '+910000000001', direction: 'out', at, durationSec: 3, leadId: L2 }] })).json();
    assert.deepEqual(g.results.map((x: { leadId: string | null }) => x.leadId), [L1, null]);

    // the recording's Drive link on that call
    const url = 'https://drive.google.com/file/d/file-1/view';
    assert.equal((await op(AG1, { action: 'recording', leadId: L1, activityId: res[0]!.activityId, url })).statusCode, 200);
    const after1 = (await as(AG1, 'GET', `/leads/${L1}`)).json();
    const withRec = ((after1.activities ?? after1.lead?.activities) as { id: string; detail: Record<string, unknown> }[]).find((a) => a.id === res[0]!.activityId)!;
    assert.deepEqual([withRec.detail.recordingUrl, withRec.detail.durationSec], [url, 125]);
    assert.equal((await op(AG2, { action: 'recording', leadId: L1, activityId: res[0]!.activityId, url })).statusCode, 404);   // not Sita's lead
    assert.equal((await op(AG1, { action: 'recording', leadId: L2, activityId: res[0]!.activityId, url })).statusCode, 404);   // another lead's call
    assert.equal((await op(AG1, { action: 'recording', leadId: L1, activityId: res[0]!.activityId, url: 'https://evil.example/x' })).statusCode, 400);
  });
}

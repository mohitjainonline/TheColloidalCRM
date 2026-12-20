// N20 Setup Assistant: presets are valid (apps exist, roles are ready-made), apply sets the business up through One's
// own APIs, a second run doubles nothing, apps not taken are skipped, only team.manage may run it, AI is optional.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, type Pool } from '@crm/db';
import { loadConfig, DEFAULT_ROLES } from '@crm/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { hashPassword } from '../identity/password.js';
import { appBySlug } from '../marketplace/registry.js';
import { PRESETS, BUSINESS_TYPES, appsFor, guessType } from './presets.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
let app: FastifyInstance; let admin: Pool;
before(async () => {
  if (!enabled) return;
  const config = { ...loadConfig(), DEFAULT_APPS: '', DEV_APPS: '' };
  admin = createPool(config.DATABASE_ADMIN_URL!, 4);
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 6), adminPool: admin, otpSender: { async send() {} } });
});
after(async () => { if (app) await app.close(); if (admin) await admin.end(); });
const call = (m: 'GET' | 'POST', url: string, tok: string, payload?: unknown) => app.inject({ method: m, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });

test('PRESETS: every business type has real apps, ready-made roles, valid stages and keys; no AI needed to guess', () => {
  for (const t of BUSINESS_TYPES) {
    const p = PRESETS[t];
    for (const s of p.apps) assert.ok(appBySlug(s), `${t}: unknown app ${s}`);
    for (const r of p.staff) assert.ok(DEFAULT_ROLES[r.role], `${t}: ${r.label} → unknown role ${r.role}`);
    assert.equal(p.leadStages.filter((s) => s.kind === 'won').length, 1, t); assert.equal(p.leadStages.filter((s) => s.kind === 'lost').length, 1, t);
    for (const k of [...p.leadStages.map((s) => s.key), ...p.leadFields.map((f) => f.key), ...p.helpdesk.map((h) => h.key)]) assert.match(k, /^[a-z][a-z0-9_]{1,39}$/, `${t}: ${k}`);
  }
  assert.equal(guessType('Asian Paints distributor, Delhi'), 'distributor');
  assert.equal(guessType('2 and 3 BHK flats in Noida'), 'real_estate');
  assert.equal(guessType('something else'), null);
  assert.ok(appsFor(PRESETS.other, ['indiamart']).includes('leads'));
});

test('APPLY: apps, roles, people (employee code), a team; again = nothing doubled; apps not taken are skipped; only team.manage; suggest works without AI', { skip }, async () => {
  const s = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `n20-${run}@t.example`, password: 'correct-horse-battery', fullName: 'Owner', businessName: `N20 ${run}` } });
  assert.equal(s.statusCode, 201, s.body);
  const t = s.json() as { accessToken: string; tenantId: string };
  const body = { type: 'other', employees: [{ name: 'Ravi Kumar', role: 'sales' }, { name: 'Meena', role: 'accounts' }], orderFrom: ['phone'], gst: true, dataWhere: 'one' };
  const r1 = await call('POST', '/v1/setup/apply', t.accessToken, body);
  assert.equal(r1.statusCode, 200, r1.body);
  const steps = (r1.json() as { steps: { step: string; status: string; detail: string }[] }).steps;
  const st = (k: string) => steps.find((x) => x.step === k)?.status;
  for (const a of PRESETS.other.apps) assert.ok(['ok', 'skipped'].includes(st(`app:${a}`)!), `${a}: ${JSON.stringify(steps)}`);
  assert.equal(st('person:Ravi Kumar'), 'ok'); assert.equal(st('person:Meena'), 'ok');
  assert.equal(st('team:Sales'), 'ok');
  assert.equal(st('role:Salesman'), 'ok');
  assert.equal(st('leads'), 'skipped'); assert.equal(st('helpdesk'), 'skipped'); assert.equal(st('email'), 'skipped');
  const subs = (await admin.query(`SELECT app_slug FROM app_subscriptions WHERE tenant_id=$1 AND status<>'cancelled'`, [t.tenantId])).rows.map((x) => x.app_slug);
  for (const a of PRESETS.other.apps) assert.ok(subs.includes(a), a);
  const people = (await admin.query(`SELECT u.full_name, u.employee_code FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=$1 AND u.full_name IN ('Ravi Kumar','Meena')`, [t.tenantId])).rows;
  assert.equal(people.length, 2); assert.ok(people.every((p) => /^[A-Z0-9]{2,6}-\d+$/.test(p.employee_code)));
  // again: nothing doubled
  const r2 = await call('POST', '/v1/setup/apply', t.accessToken, body);
  const steps2 = (r2.json() as { steps: { step: string; status: string }[] }).steps;
  assert.equal(steps2.find((x) => x.step === 'person:Ravi Kumar')?.status, 'skipped');
  assert.equal(steps2.find((x) => x.step === 'team:Sales')?.status, 'skipped');
  assert.equal((await admin.query(`SELECT count(*)::int n FROM roles WHERE tenant_id=$1 AND name='Salesman'`, [t.tenantId])).rows[0].n, 1);
  assert.equal((await admin.query(`SELECT count(*)::int n FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=$1 AND u.full_name='Ravi Kumar'`, [t.tenantId])).rows[0].n, 1);
  assert.equal((await admin.query(`SELECT settings->'setupAssistant'->>'type' AS t FROM tenants WHERE id=$1`, [t.tenantId])).rows[0].t, 'other');
  // suggest without the AI app: the keyword guess
  const sg = await call('POST', '/v1/setup/suggest', t.accessToken, { sells: 'paint distributor' });
  assert.deepEqual([sg.json().type, sg.json().source], ['distributor', 'preset']);
  // only team.manage
  const email = `n20sp-${run}@t.example`;
  const u = (await admin.query('INSERT INTO users (email, password_hash, full_name, account_type, subscriber_id) VALUES ($1,$2,$3,$4,(SELECT owner_user_id FROM tenants WHERE id=$5)) RETURNING id',
    [email, await hashPassword('correct-horse-battery'), 'sp', 'member', t.tenantId])).rows[0];
  await admin.query(`INSERT INTO memberships (tenant_id, user_id, role_id, status) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name='salesperson'),'active')`, [t.tenantId, u.id]);
  const l = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { identifier: email, password: 'correct-horse-battery' } });
  const sp = l.json().accessToken as string;
  assert.ok(sp, l.body);
  assert.equal((await call('POST', '/v1/setup/apply', sp, body)).statusCode, 403);
  assert.equal((await call('GET', '/v1/setup', sp)).statusCode, 403);
});

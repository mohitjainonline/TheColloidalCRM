// Integration tests: SaaS billing on the platform's Razorpay account (fake Razorpay client, real database).
// Trial -> checkout -> webhook-driven status, GST invoices, grace -> read-only -> cancelled, cancel at period end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { hashPassword } from '../identity/password.js';
import type { PlatformRazorpay } from './razorpay.js';
import type { BillingService } from './service.js';
import { financialYear, priceWithGstPaise, splitInclusive } from './tax.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const WH = 'platform-webhook-secret';

class FakeRazorpay implements PlatformRazorpay {
  plans: { id: string; amountPaise: number }[] = [];
  subs: { id: string; planId: string; startAt?: number; notes: Record<string, string> }[] = [];
  cancels: [string, boolean][] = [];
  async createPlan(i: { amountPaise: number }) { const p = { id: `plan_${randomUUID().slice(0, 8)}`, amountPaise: i.amountPaise }; this.plans.push(p); return { id: p.id }; }
  async createSubscription(i: { planId: string; startAt?: number; notes: Record<string, string> }) {
    const s = { id: `sub_${randomUUID().slice(0, 12)}`, ...i }; this.subs.push(s); return { id: s.id, status: 'created', shortUrl: `https://rzp.io/i/${s.id}` };
  }
  async cancelSubscription(id: string, atCycleEnd: boolean) { this.cancels.push([id, atCycleEnd]); }
}

const rzp = new FakeRazorpay();
let app: FastifyInstance; let off: FastifyInstance; let admin: Pool; let billing!: BillingService;
before(async () => {
  if (!enabled) return;
  const base = { ...loadConfig(), DEFAULT_APPS: '', DEV_APPS: '' };
  const config = { ...base, RAZORPAY_PLATFORM_KEY_ID: 'rzp_test_platform', RAZORPAY_PLATFORM_KEY_SECRET: 'platform-key-secret', RAZORPAY_PLATFORM_WEBHOOK_SECRET: WH,
    PLATFORM_LEGAL_NAME: 'The Colloidal', PLATFORM_GSTIN: '27AAACU1234F1Z5', BILLING_GRACE_DAYS: 7, BILLING_READ_ONLY_DAYS: 30 };
  admin = createPool(config.DATABASE_ADMIN_URL!, 4);
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 6), adminPool: admin, otpSender: { async send() {} }, platformRazorpay: rzp, exposeBilling: (b) => { billing = b; } });
  off = await buildApp({ config: base, pool: createPool(base.DATABASE_URL, 2), adminPool: createPool(base.DATABASE_ADMIN_URL!, 2), otpSender: { async send() {} } });
});
after(async () => { if (app) await app.close(); if (off) await off.close(); if (admin) await admin.end(); });

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, tok: string, payload?: unknown, a: FastifyInstance = app) =>
  a.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}`, 'idempotency-key': randomUUID() } });
async function newTenant(name: string, gstin?: string): Promise<Auth> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json();
  if (gstin) assert.equal((await call('PATCH', '/v1/business-profile', t.accessToken, { gstin })).statusCode, 200);
  return t;
}
const sub = (t: Auth, slug: string, withDependencies = false) => call('POST', `/v1/marketplace/apps/${slug}/subscribe`, t.accessToken, { withDependencies });
const row = async (t: Auth, slug: string) => (await admin.query('SELECT * FROM app_subscriptions WHERE tenant_id=$1 AND app_slug=$2', [t.tenantId, slug])).rows[0];
const unix = (d: Date) => Math.floor(d.getTime() / 1000);
async function hook(event: string, subId: string, extra: { payment?: { id: string; amount: number }; start?: Date; end?: Date; status?: string } = {}, eventId = `evt_${randomUUID()}`, secret = WH) {
  const raw = JSON.stringify({ event, payload: {
    subscription: { entity: { id: subId, status: extra.status ?? ({ charged: 'active', activated: 'active', resumed: 'active' } as Record<string, string>)[event.split('.')[1]!] ?? event.split('.')[1], current_start: extra.start ? unix(extra.start) : null, current_end: extra.end ? unix(extra.end) : null } },
    ...(extra.payment ? { payment: { entity: { id: extra.payment.id, amount: extra.payment.amount, currency: 'INR', status: 'captured' } } } : {}) } });
  return app.inject({ method: 'POST', url: '/webhooks/razorpay/platform', payload: raw, headers: {
    'content-type': 'application/json', 'x-razorpay-event-id': eventId, 'x-razorpay-signature': createHmac('sha256', secret).update(raw).digest('hex') } });
}
/** An app paid for: checkout + charged webhook for one month from now. */
async function paid(t: Auth, slug: string) {
  const co = (await call('POST', `/v1/billing/apps/${slug}/checkout`, t.accessToken)).json();
  const end = new Date(Date.now() + 30 * 86_400_000);
  assert.equal((await hook('subscription.charged', co.subscriptionId, { payment: { id: `pay_${randomUUID().slice(0, 10)}`, amount: co.amountPaise }, start: new Date(), end })).json().status, 'applied');
  return { subscriptionId: co.subscriptionId as string, end };
}

test('tax: GST-inclusive split adds up; financial year follows India (April-March, IST)', () => {
  assert.equal(priceWithGstPaise(199), 23482);
  assert.deepEqual(splitInclusive(23482, true), { taxable: 19900, cgst: 1791, sgst: 1791, igst: 0 });
  assert.deepEqual(splitInclusive(23482, false), { taxable: 19900, cgst: 0, sgst: 0, igst: 3582 });
  const odd = splitInclusive(35282, true);
  assert.equal(odd.taxable + odd.cgst + odd.sgst, 35282);
  assert.equal(financialYear(new Date('2026-11-28T10:00:00Z')), '2026-27');
  assert.equal(financialYear(new Date('2027-03-31T19:00:00Z')), '2027-28');   // already 1 April in India
  assert.equal(financialYear(new Date('2027-03-31T18:00:00Z')), '2026-27');
});

test('TRIAL -> CHECKOUT -> CHARGED: the first charge waits for trial end; only a verified webhook grants paid access; one GST invoice per payment', { skip }, async () => {
  const t = await newTenant('bl1', '27ABCDE1234F1Z5');   // same state as the platform: CGST + SGST
  assert.deepEqual((await sub(t, 'customers')).json().added, ['customers']);
  const s0 = (await call('GET', '/v1/billing', t.accessToken)).json();
  assert.deepEqual([s0.enabled, s0.keyId, s0.apps[0].slug, s0.apps[0].status, s0.apps[0].priceWithGstInr], [true, 'rzp_test_platform', 'customers', 'trial', '234.82']);

  const plansBefore = rzp.plans.length;
  const co = await call('POST', '/v1/billing/apps/customers/checkout', t.accessToken);
  assert.equal(co.statusCode, 200, co.body);
  const c = co.json();
  assert.equal(c.amountPaise, 23482);
  const created = rzp.subs.find((x) => x.id === c.subscriptionId)!;
  assert.deepEqual(created.notes, { tenant_id: t.tenantId, app_slug: 'customers' });
  assert.ok(Math.abs(created.startAt! - unix((await row(t, 'customers')).trial_ends_at)) <= 1);   // charged at trial end
  assert.ok(rzp.plans.length - plansBefore <= 1);
  assert.equal((await row(t, 'customers')).status, 'trial');   // nothing granted by checkout itself
  assert.equal((await call('POST', '/v1/billing/apps/customers/checkout', t.accessToken)).json().subscriptionId, c.subscriptionId);   // reopened, not duplicated

  assert.equal((await hook('subscription.charged', c.subscriptionId, {}, undefined, 'wrong-secret')).statusCode, 401);
  assert.equal((await hook('subscription.authenticated', c.subscriptionId)).json().status, 'applied');
  assert.equal((await row(t, 'customers')).provider_status, 'authenticated');

  const end = new Date(Date.now() + 30 * 86_400_000);
  const pay = { id: `pay_${randomUUID().slice(0, 10)}`, amount: 23482 };
  const evt = `evt_${randomUUID()}`;
  assert.equal((await hook('subscription.charged', c.subscriptionId, { payment: pay, start: new Date(), end }, evt)).json().status, 'applied');
  assert.equal((await hook('subscription.charged', c.subscriptionId, { payment: pay, start: new Date(), end }, evt)).json().status, 'duplicate');
  assert.equal((await hook('subscription.charged', c.subscriptionId, { payment: pay, start: new Date(), end })).json().status, 'applied');   // same payment, new event id
  const r = await row(t, 'customers');
  assert.deepEqual([r.status, r.source, Math.abs(r.current_period_end.getTime() - end.getTime()) < 1000], ['active', 'razorpay', true]);

  const invs = (await call('GET', '/v1/billing', t.accessToken)).json().invoices;
  assert.equal(invs.length, 1);
  assert.match(invs[0].number, /^SAAS\/20\d\d-\d\d\/\d{6}$/);
  assert.deepEqual([invs[0].amount, invs[0].taxable_amount, invs[0].cgst, invs[0].sgst, invs[0].igst, invs[0].app_slug], ['234.82', '199.00', '17.91', '17.91', '0.00', 'customers']);
  const pdf = await call('GET', `/v1/billing/invoices/${invs[0].id}/pdf`, t.accessToken);
  assert.deepEqual([pdf.statusCode, pdf.headers['content-type'], pdf.body.slice(0, 5)], [200, 'application/pdf', '%PDF-']);

  const other = await newTenant('bl1b');
  assert.equal((await call('GET', `/v1/billing/invoices/${invs[0].id}/pdf`, other.accessToken)).statusCode, 404);   // another workspace's invoice
  assert.equal((await hook('subscription.charged', 'sub_unknown', { payment: { id: 'pay_x', amount: 100 } })).json().status, 'ignored');
});

test('IGST for a buyer in another state; GST split always adds up to the amount paid', { skip }, async () => {
  const t = await newTenant('bl2', '29ABCDE1234F1Z5');   // Karnataka buyer, Maharashtra seller
  await sub(t, 'customers');
  await paid(t, 'customers');
  const inv = (await call('GET', '/v1/billing', t.accessToken)).json().invoices[0];
  assert.deepEqual([inv.cgst, inv.sgst, inv.igst, inv.taxable_amount], ['0.00', '0.00', '35.82', '199.00']);
});

test('FAILED RENEWAL: grace for 7 days (not extended by retries), then read-only (data visible), then cancelled after 30 days', { skip }, async () => {
  const t = await newTenant('bl3');
  await sub(t, 'customers');
  const { subscriptionId } = await paid(t, 'customers');
  await hook('subscription.pending', subscriptionId);
  const g = await row(t, 'customers');
  assert.equal(g.status, 'grace');
  const daysLeft = (g.grace_ends_at.getTime() - Date.now()) / 86_400_000;
  assert.ok(daysLeft > 6.9 && daysLeft <= 7);
  await hook('subscription.halted', subscriptionId);
  assert.equal((await row(t, 'customers')).grace_ends_at.getTime(), g.grace_ends_at.getTime());
  assert.equal((await call('POST', '/v1/customers', t.accessToken, { businessName: 'Still works in grace' })).statusCode, 201);

  await admin.query(`UPDATE app_subscriptions SET grace_ends_at = now() - interval '1 minute' WHERE tenant_id=$1 AND app_slug='customers'`, [t.tenantId]);
  await billing.runLifecycle();
  const ro = await row(t, 'customers');
  assert.deepEqual([ro.status, !!ro.read_only_since], ['read_only', true]);
  assert.equal((await call('GET', '/v1/customers', t.accessToken)).statusCode, 200);
  assert.equal((await call('POST', '/v1/customers', t.accessToken, { businessName: 'Nope' })).json().error.code, 'app_read_only');

  // paying again during read-only: the next charge turns it back on
  await hook('subscription.charged', subscriptionId, { payment: { id: `pay_${randomUUID().slice(0, 10)}`, amount: 23482 }, start: new Date(), end: new Date(Date.now() + 30 * 86_400_000) });
  assert.deepEqual([(await row(t, 'customers')).status, (await row(t, 'customers')).read_only_since], ['active', null]);

  await admin.query(`UPDATE app_subscriptions SET status='read_only', read_only_since = now() - interval '31 days' WHERE tenant_id=$1 AND app_slug='customers'`, [t.tenantId]);
  await billing.runLifecycle();
  assert.equal((await row(t, 'customers')).status, 'cancelled');
  assert.equal((await call('GET', '/v1/customers', t.accessToken)).json().error.code, 'app_not_subscribed');
  const again = await sub(t, 'customers');
  assert.deepEqual([again.statusCode, again.json().error.code], [402, 'payment_required']);   // no free reactivation with billing on
  assert.ok((await admin.query(`SELECT count(*)::int n FROM customers WHERE tenant_id=$1`, [t.tenantId])).rows[0].n >= 1);   // data kept
});

test('UNPAID TRIAL END: read-only at once (even before the job runs), and apps that depend on it turn read-only too', { skip }, async () => {
  const t = await newTenant('bl4');
  assert.deepEqual((await sub(t, 'inventory', true)).json().added, ['customers', 'products', 'inventory']);
  await admin.query(`UPDATE app_subscriptions SET trial_ends_at = now() - interval '1 minute' WHERE tenant_id=$1 AND app_slug='customers'`, [t.tenantId]);
  await new Promise((r) => setTimeout(r, 10));
  // the gate cache was emptied by the subscribe above; first request reads the expired trial
  assert.equal((await call('POST', '/v1/customers', t.accessToken, { businessName: 'X' })).json().error.code, 'app_read_only');
  assert.equal((await call('POST', '/v1/orders', t.accessToken, { customerId: randomUUID(), lines: [] })).json().error.code, 'app_read_only');   // Orders depends on Customers
  assert.equal((await call('GET', '/v1/orders', t.accessToken)).statusCode, 200);
  await billing.runLifecycle();
  assert.equal((await row(t, 'customers')).status, 'read_only');
  assert.equal((await row(t, 'inventory')).status, 'trial');   // its own subscription is untouched
});

test('CANCEL A PAID APP: Razorpay stops at cycle end; the app runs until the paid period ends, then it is off', { skip }, async () => {
  const t = await newTenant('bl5');
  await sub(t, 'customers');
  const { subscriptionId, end } = await paid(t, 'customers');
  const c = (await call('POST', '/v1/marketplace/apps/customers/cancel', t.accessToken)).json();
  assert.deepEqual([c.cancelled, Math.abs(Date.parse(c.endsAt) - end.getTime()) < 1000], [false, true]);
  assert.deepEqual(rzp.cancels.at(-1), [subscriptionId, true]);
  assert.equal((await call('POST', '/v1/customers', t.accessToken, { businessName: 'Still paid' })).statusCode, 201);
  assert.equal((await call('POST', '/v1/billing/apps/customers/checkout', t.accessToken)).json().error.code, 'ends_at_period_end');
  assert.equal((await hook('subscription.cancelled', subscriptionId, { end })).json().status, 'applied');   // Razorpay confirms: still runs to the end
  assert.equal((await row(t, 'customers')).status, 'active');

  await admin.query(`UPDATE app_subscriptions SET current_period_end = now() - interval '1 minute' WHERE tenant_id=$1 AND app_slug='customers'`, [t.tenantId]);
  await billing.runLifecycle();
  assert.equal((await row(t, 'customers')).status, 'cancelled');
  assert.equal((await call('GET', '/v1/customers', t.accessToken)).json().error.code, 'app_not_subscribed');
});

test('CHECKOUT RULES: dependencies first, owners only, billing off -> clear message', { skip }, async () => {
  const t = await newTenant('bl6');
  assert.equal((await call('POST', '/v1/billing/apps/inventory/checkout', t.accessToken)).json().error.code, 'app_dependency_missing');
  assert.equal((await call('POST', '/v1/billing/apps/hello/checkout', t.accessToken)).statusCode, 404);
  const email = `sp-bl6-${run}@t.example`;
  const uid = (await admin.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, await hashPassword(PW), 'sp'])).rows[0].id;
  await admin.query(`INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name='admin'))`, [t.tenantId, uid]);
  const adminUser = (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PW } })).json().accessToken as string;
  assert.equal((await call('GET', '/v1/billing', adminUser)).statusCode, 403);   // the default admin role has no billing.manage

  const u = (await off.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `off-${run}@t.example`, password: PW, fullName: 'off', businessName: `off ${run}` } })).json();
  assert.equal((await call('GET', '/v1/billing', u.accessToken, undefined, off)).json().enabled, false);
  assert.equal((await call('POST', '/v1/billing/apps/customers/checkout', u.accessToken, undefined, off)).json().error.code, 'billing_not_enabled');
  assert.equal((await off.inject({ method: 'POST', url: '/webhooks/razorpay/platform', payload: '{}', headers: { 'content-type': 'application/json' } })).statusCode, 401);
});

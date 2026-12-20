// Integration tests: coupons (owner 2026-12-20). Admin makes codes (service; the admin API is One Admin's 2-step gate,
// tested there); a subscriber applies one on Billing; 100 % = covered apps free (trial) until it ends, new apps too;
// partial % = a cheaper plan for that many charges; one "not valid" for any wrong code; reminders 7 days before.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { CouponService } from './coupons.js';
import { Marketplace } from '../marketplace/service.js';
import { EntitlementGate } from '../marketplace/entitlements.js';
import type { PlatformRazorpay } from './razorpay.js';
import { priceWithGstPaise } from './tax.js';
import { appBySlug } from '../marketplace/registry.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
class FakeRazorpay implements PlatformRazorpay {
  plans: { id: string; amountPaise: number }[] = []; subs: { planId: string; totalCount: number; notes: Record<string, string> }[] = [];
  async createPlan(i: { amountPaise: number }) { const p = { id: `plan_${randomUUID().slice(0, 8)}`, amountPaise: i.amountPaise }; this.plans.push(p); return { id: p.id }; }
  async createSubscription(i: { planId: string; totalCount: number; notes: Record<string, string> }) { this.subs.push(i); return { id: `sub_${randomUUID().slice(0, 10)}`, status: 'created', shortUrl: null }; }
  async cancelSubscription() {}
}
const rzp = new FakeRazorpay();
let app: FastifyInstance; let admin: Pool; let coupons: CouponService; let adminUser: string;
before(async () => {
  if (!enabled) return;
  const config = { ...loadConfig(), DEFAULT_APPS: '', DEV_APPS: '', RAZORPAY_PLATFORM_KEY_ID: 'rzp_test', RAZORPAY_PLATFORM_KEY_SECRET: 'k', RAZORPAY_PLATFORM_WEBHOOK_SECRET: 'w', BILLING_GRACE_DAYS: 7, BILLING_READ_ONLY_DAYS: 30 };
  admin = createPool(config.DATABASE_ADMIN_URL!, 4);
  const pool = createPool(config.DATABASE_URL, 6);
  app = await buildApp({ config, pool, adminPool: admin, otpSender: { async send() {} }, platformRazorpay: rzp });
  const gate = new EntitlementGate(admin);
  coupons = new CouponService({ adminPool: admin, marketplace: new Marketplace({ adminPool: admin, pool, vault: undefined as never, gate, billing: { on: true, cancelProvider: async () => {} } } as never) });
  adminUser = (await admin.query(`INSERT INTO users (email, full_name) VALUES ($1,'Admin') RETURNING id`, [`adm-${run}@t.example`])).rows[0].id;
});
after(async () => { if (app) await app.close(); if (admin) await admin.end(); });

const call = (m: 'GET' | 'POST', url: string, tok: string, payload?: unknown) => app.inject({ method: m, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
async function tenant(name: string) {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: 'correct-horse-battery', fullName: name, businessName: `${name} ${run}` } });
  assert.equal(r.statusCode, 201, r.body); return r.json() as { accessToken: string; tenantId: string };
}
const subRow = async (tid: string, slug: string) => (await admin.query('SELECT * FROM app_subscriptions WHERE tenant_id=$1 AND app_slug=$2', [tid, slug])).rows[0];

test('COUPONS: 100 % for 3 months makes the covered apps free (also apps added later), once per business; wrong codes all look the same', { skip }, async () => {
  const c = await coupons.create(adminUser, { code: `pilot${run}`, percent: 100, months: 3, maxUses: 5 });
  assert.equal(c.code, `PILOT${run}`.toUpperCase());
  await assert.rejects(coupons.create(adminUser, { code: `pilot${run}`, percent: 50 }), (e: { code?: string }) => e.code === 'coupon_exists');
  const t = await tenant('cp1');
  assert.equal((await call('POST', '/v1/marketplace/apps/customers/subscribe', t.accessToken, {})).statusCode, 200);
  const ok = await call('POST', '/v1/billing/coupon', t.accessToken, { code: `pilot${run}` });   // lower case works
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().percent, 100);
  const r1 = await subRow(t.tenantId, 'customers');
  assert.deepEqual([r1.status, r1.source], ['trial', 'coupon']);
  const months = (new Date(r1.trial_ends_at).getTime() - Date.now()) / 86_400_000;
  assert.ok(months > 85 && months < 95, String(months));
  // an app added while the coupon runs is covered too
  assert.equal((await call('POST', '/v1/marketplace/apps/products/subscribe', t.accessToken, {})).statusCode, 200);
  assert.equal((await subRow(t.tenantId, 'products')).source, 'coupon');
  // checkout says it is free (no Razorpay subscription)
  const co = await call('POST', '/v1/billing/apps/customers/checkout', t.accessToken, {});
  assert.deepEqual([co.statusCode, co.json().error.code], [409, 'free_with_coupon']);
  // billing page shows it
  assert.equal((await call('GET', '/v1/billing', t.accessToken)).json().coupon.code, `PILOT${run}`.toUpperCase());
  // once per business; unknown / switched off / used up all say the same
  assert.equal((await call('POST', '/v1/billing/coupon', t.accessToken, { code: `PILOT${run}` })).json().error.code, 'coupon_used');
  for (const code of ['NOPE-NOPE', `PILOT${run}X`]) assert.equal((await call('POST', '/v1/billing/coupon', t.accessToken, { code })).json().error.code, 'coupon_invalid');
  await coupons.setActive(c.id, false);
  const t2 = await tenant('cp2');
  assert.equal((await call('POST', '/v1/billing/coupon', t2.accessToken, { code: `PILOT${run}` })).json().error.code, 'coupon_invalid');
  // a salesperson-like role without billing.manage cannot apply coupons: covered by requirePerm (owner has it)
  // admin removes it: the trial ends now -> the normal rules
  await coupons.remove(t.tenantId, adminUser);
  assert.ok(new Date((await subRow(t.tenantId, 'customers')).trial_ends_at).getTime() <= Date.now() + 1000);
  assert.equal(await coupons.current(t.tenantId), null);
});

test('COUPONS: partial % for some apps = a cheaper Razorpay plan for that many charges; admin applies to a business; reminder 7 days before the end', { skip }, async () => {
  const c = await coupons.create(adminUser, { code: `half${run}`, percent: 50, months: 2, apps: ['customers'] });
  const t = await tenant('cp3');
  await call('POST', '/v1/marketplace/apps/customers/subscribe', t.accessToken, {});
  await call('POST', '/v1/marketplace/apps/products/subscribe', t.accessToken, {});
  const r = await coupons.apply(t.tenantId, c.code, { kind: 'admin', userId: adminUser });
  assert.equal(r.applied_by, 'admin');
  assert.equal((await subRow(t.tenantId, 'customers')).source, 'trial');   // partial: nothing free
  const co = await call('POST', '/v1/billing/apps/customers/checkout', t.accessToken, {});
  assert.equal(co.statusCode, 200, co.body);
  const full = priceWithGstPaise(appBySlug('customers')!.priceMonthlyInr!);
  assert.equal(co.json().amountPaise, Math.round(full / 2));
  assert.equal(rzp.subs.at(-1)!.totalCount, 2);
  assert.equal(rzp.subs.at(-1)!.notes.coupon, c.code);
  // products is not covered: full price, the normal count
  const co2 = await call('POST', '/v1/billing/apps/products/checkout', t.accessToken, {});
  assert.equal(co2.json().amountPaise, priceWithGstPaise(appBySlug('products')!.priceMonthlyInr!));
  assert.ok(rzp.subs.at(-1)!.totalCount > 2);
  // reminder: ends in 5 days -> one bell, once
  await admin.query(`UPDATE coupon_redemptions SET ends_at = now() + interval '5 days' WHERE tenant_id=$1`, [t.tenantId]);
  assert.equal(await coupons.remind(), 1);
  assert.equal(await coupons.remind(), 0);
  assert.equal((await admin.query(`SELECT count(*)::int AS n FROM notifications WHERE tenant_id=$1 AND kind='billing.coupon_ending'`, [t.tenantId])).rows[0].n, 1);
  // the list shows the use
  assert.equal((await coupons.redemptions(c.id)).length, 1);
});

// Test support: core (buildApp) together with the REAL Inventory and Online payments apps (apps/inventory/dist, apps/payments/dist), wired the way production is:
// core calls the app through the gateway / InventoryClient, the app calls core's internal API and keeps its data in a
// hosted database per workspace. Used by every core test whose feature now goes through the Inventory app (stage 13d).
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import { CoreClient, INTERNAL_HEADER, coreResolver, generateKeyPair } from '@crm/app-sdk';
import { userToken } from '@crm/app-sdk/testing';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp, type Deps } from '../app.js';

const INVENTORY_APP = fileURLToPath(new URL('../../../inventory/dist/app.js', import.meta.url));
const PAYMENTS_APP = fileURLToPath(new URL('../../../payments/dist/app.js', import.meta.url));
export const inventoryTestsEnabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL && !!process.env.DATABASE_OWNER_URL;

export interface CoreWithInventory {
  core: FastifyInstance; inv: FastifyInstance; pay: FastifyInstance; admin: Pool; config: Deps['config']; close(): Promise<void>;
  /** A person's request to the Inventory app as core's gateway forwards it (all permissions unless given). */
  invCall(method: 'GET' | 'POST' | 'PUT', url: string, tenantId: string, payload?: unknown, who?: { userId?: string; perms?: string[] }): Promise<LightMyRequestResponse>;
}

/** What the Online payments app may be given in tests: a fake Razorpay API and extra gateway adapters. */
export interface PaymentsTestOptions { razorpay?: unknown; adapters?: Record<string, unknown> }

/** Builds core with the given extra deps, starts the Inventory and Online payments apps next to it, and returns them plus a cleanup. */
export async function coreWithInventory(extra: Partial<Omit<Deps, 'config' | 'pool' | 'adminPool' | 'appFetch'>> & { config?: Partial<Deps['config']>; payments?: PaymentsTestOptions } = {}): Promise<CoreWithInventory> {
  const base = loadConfig();
  const started = new Date();
  const admin = createPool(base.DATABASE_ADMIN_URL!, 4);
  const coreKeys = generateKeyPair(), invKeys = generateKeyPair(), payKeys = generateKeyPair();
  const config = { ...base, CORE_SIGNING_KEY: coreKeys.privateKey, APP_PUBLIC_KEYS: `inventory=${Buffer.from(invKeys.publicKey).toString('base64')},payments=${Buffer.from(payKeys.publicKey).toString('base64')}`,
    HOSTED_DB_ENABLED: true, HOSTED_DB_HOST: '127.0.0.1', HOSTED_DB_PORT: Number(new URL(base.DATABASE_URL).port), ...extra.config };
  let invUrl = '', payUrl = '';
  const appFetch: typeof fetch = (input, init) => fetch(String(input).replace('http://app-inventory:8080', invUrl).replace('http://app-payments:8080', payUrl), init);
  const { config: _c, payments: payOpts, ...deps } = extra;
  const core = await buildApp({ otpSender: { async send() {} }, ...deps, config, pool: createPool(config.DATABASE_URL, 8), adminPool: admin, appFetch });
  await core.listen({ port: 0, host: '127.0.0.1' });
  const coreUrl = `http://127.0.0.1:${(core.server.address() as AddressInfo).port}`;

  const mod = await import(INVENTORY_APP) as { buildInventoryApp: (o: unknown) => Promise<FastifyInstance>; buildStores: (r: unknown) => { close(): Promise<void> } };
  const appCore = new CoreClient({ coreUrl, appSlug: 'inventory', privateKey: invKeys.privateKey });
  const stores = mod.buildStores(coreResolver(appCore, 0));
  const inv = await mod.buildInventoryApp({ corePublicKey: coreKeys.publicKey, stores, core: appCore });
  await inv.listen({ port: 0, host: '127.0.0.1' });
  invUrl = `http://127.0.0.1:${(inv.server.address() as AddressInfo).port}`;

  const pmod = await import(PAYMENTS_APP) as { buildPaymentsApp: (o: unknown) => Promise<FastifyInstance>; buildStores: (r: unknown) => { close(): Promise<void> } };
  const payCore = new CoreClient({ coreUrl, appSlug: 'payments', privateKey: payKeys.privateKey });
  const payStores = pmod.buildStores(coreResolver(payCore, 0));
  const pay = await pmod.buildPaymentsApp({ corePublicKey: coreKeys.publicKey, stores: payStores, core: payCore, ...payOpts });
  await pay.listen({ port: 0, host: '127.0.0.1' });
  payUrl = `http://127.0.0.1:${(pay.server.address() as AddressInfo).port}`;

  const invCall: CoreWithInventory['invCall'] = (method, url, tenantId, payload, who = {}) => inv.inject({ method, url, payload: payload as object,
    headers: { [INTERNAL_HEADER]: userToken(coreKeys.privateKey, { app: 'inventory', tenantId, userId: who.userId, perms: who.perms ?? ['*'] }), ...(method === 'POST' && url === '/orders' ? { 'idempotency-key': `t-${Math.random().toString(36).slice(2)}-${Date.now()}` } : {}) } });
  return { core, inv, pay, admin, config, invCall, async close() {
    await pay.close(); await payStores.close(); await inv.close(); await stores.close(); await core.close();
    // the hosted databases this run created
    const owner = createPool(config.DATABASE_OWNER_URL!, 1);
    const tenants = (await admin.query<{ tenant_id: string }>(`SELECT DISTINCT tenant_id FROM data_stores WHERE kind='hosted' AND created_at >= $1`, [started])).rows;
    for (const { tenant_id: t } of tenants) {
      const n = `ws_${t.replace(/-/g, '')}`;
      await owner.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`).catch(() => {});
      await owner.query(`DROP ROLE IF EXISTS ${n}`).catch(() => {});
    }
    await owner.end(); await admin.end();
  } };
}

// Test support: core (buildApp) together with the REAL Inventory, Online payments, WhatsApp, AI and Webhooks apps (apps/<app>/dist), wired the way production is:
// core calls the app through the gateway / InventoryClient, the app calls core's internal API and keeps its data in a
// hosted database per workspace. Used by every core test whose feature now goes through the Inventory app (stage 13d).
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import { CoreClient, INTERNAL_HEADER, OutboxPoller, coreResolver, generateKeyPair } from '@crm/app-sdk';
import { userToken } from '@crm/app-sdk/testing';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp, type Deps } from '../app.js';
import { EntitlementGate } from '../modules/marketplace/entitlements.js';
import { loadSigningKey } from '../modules/gateway/gateway.js';
import type { AppOpDeps } from '../modules/apps-clients/app-op.js';
import type { EventBus } from '../modules/bus/bus.js';

const INVENTORY_APP = fileURLToPath(new URL('../../../inventory/dist/app.js', import.meta.url));
const PAYMENTS_APP = fileURLToPath(new URL('../../../payments/dist/app.js', import.meta.url));
const WHATSAPP_APP = fileURLToPath(new URL('../../../whatsapp/dist/app.js', import.meta.url));
const AI_APP = fileURLToPath(new URL('../../../ai/dist/app.js', import.meta.url));
const WEBHOOKS_APP = fileURLToPath(new URL('../../../webhooks/dist/app.js', import.meta.url));
const PRODUCTS_APP = fileURLToPath(new URL('../../../products/dist/app.js', import.meta.url));
const CUSTOMERS_APP = fileURLToPath(new URL('../../../customers/dist/app.js', import.meta.url));
export const inventoryTestsEnabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL && !!process.env.DATABASE_OWNER_URL;

export interface CoreWithInventory {
  core: FastifyInstance; inv: FastifyInstance; pay: FastifyInstance; wa: FastifyInstance; ai: FastifyInstance; hooks: FastifyInstance; prd: FastifyInstance; cus: FastifyInstance; bus: EventBus; admin: Pool; config: Deps['config']; close(): Promise<void>;
  /** A person's request to the Inventory app as core's gateway forwards it (all permissions unless given). */
  invCall(method: 'GET' | 'POST' | 'PUT', url: string, tenantId: string, payload?: unknown, who?: { userId?: string; perms?: string[] }): Promise<LightMyRequestResponse>;
  /** A query in one workspace's hosted store database (where the apps keep their tables); [] when it does not exist yet. */
  storeQuery<T = Record<string, unknown>>(tenantId: string, sql: string, params?: unknown[]): Promise<T[]>;
  /** Make an app unreachable (for one workspace, or all) until `up` is called. */
  down(slug: string, tenantId?: string): void;
  up(slug: string): void;
  /** The Products app's outbox sent to core's bus once (what its poller does every few seconds in production). */
  drainProducts(): Promise<number>;
  /** The Customers app's outbox sent to core's bus once. */
  drainCustomers(): Promise<number>;
  /** An app's own client of core's internal API (signed with that app's key), e.g. to look a customer up as the WhatsApp app does. */
  appClient(slug: 'inventory' | 'payments' | 'whatsapp' | 'ai' | 'webhooks' | 'products' | 'customers'): CoreClient;
  /** What core's worker uses to call apps (e.g. pokeWhatsAppFlush). */
  opDeps: AppOpDeps & { adminPool: Pool };
  /** The WhatsApp connections exactly as core hands them to the WhatsApp app (its own signed call). */
  waConnections(tenantId: string): Promise<{ id: string; config: Record<string, unknown>; secrets: Record<string, string> }[]>;
}

/** What the Online payments app may be given in tests: a fake Razorpay API and extra gateway adapters. */
export interface PaymentsTestOptions { razorpay?: unknown; adapters?: Record<string, unknown> }
/** What the WhatsApp app may be given in tests: a fake sender instead of Meta's Graph API. */
export interface WhatsAppTestOptions { sender?: unknown; catalogApi?: unknown; templateApi?: unknown }
/** What the AI app may be given in tests: a fake HTTP client for the AI providers, and no real waiting. */
export interface AiTestOptions { aiFetch?: typeof fetch; aiSleep?: (ms: number) => Promise<void> }
/** What the Webhooks app may be given in tests: a fake HTTP sender and a fake DNS. */
export interface WebhooksTestOptions { send?: unknown; lookup?: (host: string) => Promise<string[]> }

/** Builds core with the given extra deps, starts the Inventory and Online payments apps next to it, and returns them plus a cleanup. */
export async function coreWithInventory(extra: Partial<Omit<Deps, 'config' | 'pool' | 'adminPool' | 'appFetch'>> & { config?: Partial<Deps['config']>; payments?: PaymentsTestOptions; whatsapp?: WhatsAppTestOptions; ai?: AiTestOptions; webhooks?: WebhooksTestOptions } = {}): Promise<CoreWithInventory> {
  const base = loadConfig();
  const started = new Date();
  const admin = createPool(base.DATABASE_ADMIN_URL!, 4);
  const coreKeys = generateKeyPair(), invKeys = generateKeyPair(), payKeys = generateKeyPair(), waKeys = generateKeyPair(), aiKeys = generateKeyPair(), whKeys = generateKeyPair(), prdKeys = generateKeyPair(), cusKeys = generateKeyPair();
  const config = { ...base, CORE_SIGNING_KEY: coreKeys.privateKey, APP_PUBLIC_KEYS: `inventory=${Buffer.from(invKeys.publicKey).toString('base64')},payments=${Buffer.from(payKeys.publicKey).toString('base64')},whatsapp=${Buffer.from(waKeys.publicKey).toString('base64')},ai=${Buffer.from(aiKeys.publicKey).toString('base64')},webhooks=${Buffer.from(whKeys.publicKey).toString('base64')},products=${Buffer.from(prdKeys.publicKey).toString('base64')},customers=${Buffer.from(cusKeys.publicKey).toString('base64')}`,
    HOSTED_DB_ENABLED: true, HOSTED_DB_HOST: '127.0.0.1', HOSTED_DB_PORT: Number(new URL(base.DATABASE_URL).port), ...extra.config };
  let invUrl = '', payUrl = '', waUrl = '', aiUrl = '', whUrl = '', prdUrl = '', cusUrl = '';
  // tests can make an app unreachable (as while its container restarts), for every workspace or one
  const faults: { slug: string; tenantId?: string }[] = [];
  const appFetch: typeof fetch = (input, init) => {
    const u = String(input);
    const tid = (() => { try { const t = (init?.headers as Record<string, string> | undefined)?.[INTERNAL_HEADER]; return t ? JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString()).tid as string : undefined; } catch { return undefined; } })();
    if (faults.some((f) => u.startsWith(`http://app-${f.slug}:8080`) && (!f.tenantId || f.tenantId === tid))) return Promise.reject(new TypeError('fetch failed'));
    return realAppFetch(input, init);
  };
  const realAppFetch: typeof fetch = (input, init) => fetch(String(input).replace('http://app-inventory:8080', invUrl).replace('http://app-payments:8080', payUrl).replace('http://app-whatsapp:8080', waUrl).replace('http://app-ai:8080', aiUrl).replace('http://app-webhooks:8080', whUrl).replace('http://app-products:8080', prdUrl).replace('http://app-customers:8080', cusUrl), init);
  const { config: _c, payments: payOpts, whatsapp: waOpts, ai: aiOpts, webhooks: whOpts, ...deps } = extra;
  let bus: EventBus | undefined;
  const core = await buildApp({ otpSender: { async send() {} }, ...deps, config, pool: createPool(config.DATABASE_URL, 8), adminPool: admin, appFetch,
    exposeBus: (b) => { bus = b; deps.exposeBus?.(b); } });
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

  const wmod = await import(WHATSAPP_APP) as { buildWhatsAppApp: (o: unknown) => Promise<FastifyInstance>; buildStores: (r: unknown) => { close(): Promise<void> } };
  const waCore = new CoreClient({ coreUrl, appSlug: 'whatsapp', privateKey: waKeys.privateKey });
  const waStores = wmod.buildStores(coreResolver(waCore, 0));
  const wa = await wmod.buildWhatsAppApp({ corePublicKey: coreKeys.publicKey, stores: waStores, core: waCore, ...waOpts });
  await wa.listen({ port: 0, host: '127.0.0.1' });
  waUrl = `http://127.0.0.1:${(wa.server.address() as AddressInfo).port}`;

  const amod = await import(AI_APP) as { buildAiApp: (o: unknown) => Promise<FastifyInstance>; buildStores: (r: unknown) => { close(): Promise<void> } };
  const aiCore = new CoreClient({ coreUrl, appSlug: 'ai', privateKey: aiKeys.privateKey });
  const aiStores = amod.buildStores(coreResolver(aiCore, 0));
  const ai = await amod.buildAiApp({ corePublicKey: coreKeys.publicKey, stores: aiStores, core: aiCore, ...aiOpts });
  await ai.listen({ port: 0, host: '127.0.0.1' });
  aiUrl = `http://127.0.0.1:${(ai.server.address() as AddressInfo).port}`;

  const hmod = await import(WEBHOOKS_APP) as { buildWebhooksApp: (o: unknown) => Promise<FastifyInstance>; buildStores: (r: unknown) => { close(): Promise<void> } };
  const whCore = new CoreClient({ coreUrl, appSlug: 'webhooks', privateKey: whKeys.privateKey });
  const whStores = hmod.buildStores(coreResolver(whCore, 0));
  const hooks = await hmod.buildWebhooksApp({ corePublicKey: coreKeys.publicKey, stores: whStores, core: whCore, ...whOpts });
  await hooks.listen({ port: 0, host: '127.0.0.1' });
  whUrl = `http://127.0.0.1:${(hooks.server.address() as AddressInfo).port}`;

  const prmod = await import(PRODUCTS_APP) as { buildProductsApp: (o: unknown) => Promise<FastifyInstance>; buildStores: (r: unknown) => { close(): Promise<void> } };
  const prdCore = new CoreClient({ coreUrl, appSlug: 'products', privateKey: prdKeys.privateKey });
  const prdStores = prmod.buildStores(coreResolver(prdCore, 0));
  const prd = await prmod.buildProductsApp({ corePublicKey: coreKeys.publicKey, stores: prdStores, core: prdCore });
  await prd.listen({ port: 0, host: '127.0.0.1' });
  prdUrl = `http://127.0.0.1:${(prd.server.address() as AddressInfo).port}`;
  const prdPoller = new OutboxPoller({ stores: prdStores as never, send: (ev) => prdCore.publishEvents(ev) });

  const cumod = await import(CUSTOMERS_APP) as { buildCustomersApp: (o: unknown) => Promise<FastifyInstance>; buildStores: (r: unknown) => { close(): Promise<void> } };
  const cusCore = new CoreClient({ coreUrl, appSlug: 'customers', privateKey: cusKeys.privateKey });
  const cusStores = cumod.buildStores(coreResolver(cusCore, 0));
  const cus = await cumod.buildCustomersApp({ corePublicKey: coreKeys.publicKey, stores: cusStores });
  await cus.listen({ port: 0, host: '127.0.0.1' });
  cusUrl = `http://127.0.0.1:${(cus.server.address() as AddressInfo).port}`;
  const cusPoller = new OutboxPoller({ stores: cusStores as never, send: (ev) => cusCore.publishEvents(ev) });

  const invCall: CoreWithInventory['invCall'] = (method, url, tenantId, payload, who = {}) => inv.inject({ method, url, payload: payload as object,
    headers: { [INTERNAL_HEADER]: userToken(coreKeys.privateKey, { app: 'inventory', tenantId, userId: who.userId, perms: who.perms ?? ['*'] }), ...(method === 'POST' && url === '/orders' ? { 'idempotency-key': `t-${Math.random().toString(36).slice(2)}-${Date.now()}` } : {}) } });
  const storePools = new Map<string, Pool>();
  const storeQuery: CoreWithInventory['storeQuery'] = async (tenantId, sql, params = []) => {
    const name = `ws_${tenantId.replace(/-/g, '')}`;
    const exists = (await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [name])).rowCount;
    if (!exists) return [];
    let p = storePools.get(name);
    if (!p) { const u = new URL(config.DATABASE_OWNER_URL!); u.pathname = `/${name}`; p = createPool(u.toString(), 1); storePools.set(name, p); }
    return (await p.query(sql, params)).rows;
  };
  const opDeps = { adminPool: admin, gate: new EntitlementGate(admin), signingKey: loadSigningKey(config.CORE_SIGNING_KEY), endpoints: new Map<string, string>(), timeoutMs: 15_000, fetch: appFetch };
  const waConnections: CoreWithInventory['waConnections'] = (tenantId) => waCore.connections.list(tenantId, 'whatsapp') as never;
  const down = (slug: string, tenantId?: string) => { faults.push({ slug, tenantId }); };
  const up = (slug: string) => { for (let i = faults.length - 1; i >= 0; i--) if (faults[i]!.slug === slug) faults.splice(i, 1); };
  return { core, inv, pay, wa, ai, hooks, prd, cus, drainProducts: () => prdPoller.runOnce(), drainCustomers: () => cusPoller.runOnce(),
    appClient: (slug) => ({ inventory: appCore, payments: payCore, whatsapp: waCore, ai: aiCore, webhooks: whCore, products: prdCore, customers: cusCore })[slug], bus: bus!, admin, config, invCall, storeQuery, opDeps, waConnections, down, up, async close() {
    for (const p of storePools.values()) await p.end().catch(() => {});
    await cus.close(); await cusStores.close(); await prd.close(); await prdStores.close(); await hooks.close(); await whStores.close(); await ai.close(); await aiStores.close(); await wa.close(); await waStores.close(); await pay.close(); await payStores.close(); await inv.close(); await stores.close(); await core.close();
    // the hosted databases this run created
    const owner = createPool(config.DATABASE_OWNER_URL!, 1);
    const tenants = (await admin.query<{ tenant_id: string }>(`SELECT DISTINCT tenant_id FROM data_stores WHERE kind='hosted' AND created_at >= $1`, [started])).rows;
    for (const { tenant_id: t } of tenants) {
      // ws_<id>, and fresh ones made by "Move back to One" (ws_<id>_<job>)
      const base = `ws_${t.replace(/-/g, '')}`;
      const names = (await owner.query<{ n: string }>(`SELECT datname AS n FROM pg_database WHERE datname = $1 OR datname LIKE $1 || '\\_%'`, [base])).rows.map((r) => r.n);
      for (const n of new Set([base, ...names])) {
        await owner.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`).catch(() => {});
        await owner.query(`DROP ROLE IF EXISTS ${n}_rt`).catch(() => {}); await owner.query(`DROP ROLE IF EXISTS ${n}`).catch(() => {});
      }
    }
    await owner.end(); await admin.end();
  } };
}

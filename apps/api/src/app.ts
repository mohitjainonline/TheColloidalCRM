import { randomUUID } from 'node:crypto';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import helmet from '@fastify/helmet';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import { z } from 'zod';
import { withTenant, type Pool } from '@crm/db';
import { AppError, SecretVault, type Config } from '@crm/shared';
import { IdentityService } from './modules/identity/service.js';
import { identityRoutes } from './modules/identity/routes.js';
import { FacebookLogin } from './modules/identity/facebook.js';
import { GoogleLogin } from './modules/identity/google-login.js';
import { crmRoutes } from './modules/crm/routes.js';
import { catalogRoutes } from './modules/catalog/routes.js';
import { pricingRoutes } from './modules/pricing/routes.js';
import { goneRoutes } from './modules/gone/routes.js';
import { connectionRoutes } from './modules/integrations/routes.js';
import { handleLeadgen, leadsInternalRoutes, leadsPublicRoutes, type FacebookLeadsConfig } from './modules/leads-public/routes.js';
import { helpdeskPublicRoutes } from './modules/helpdesk-public/routes.js';
import { marketingPublicRoutes } from './modules/marketing-public/routes.js';
import { whatsappRoutes } from './modules/whatsapp/routes.js';
import { aiConnectionRoutes } from './modules/ai/routes.js';
import { dataStoreRoutes } from './modules/datastore/routes.js';
import { GoogleSheets } from './modules/datastore/google.js';
import { MetaGraph } from './modules/whatsapp/embedded-signup.js';
import { DataRouter } from './modules/datastore/router.js';
import { EntitlementGate } from './modules/marketplace/entitlements.js';
import { parseDefaultApps, parseDevApps, syncAppCatalog } from './modules/marketplace/registry.js';
import { Marketplace } from './modules/marketplace/service.js';
import { marketplaceRoutes } from './modules/marketplace/routes.js';
import { workspaceRoutes } from './modules/workspace/routes.js';
import { onboardingRoutes } from './modules/onboarding/routes.js';
import { gatewayRoutes, loadSigningKey, parseEndpoints } from './modules/gateway/gateway.js';
import { ProductsPlace } from './modules/apps-clients/products.js';
import { CustomersPlace } from './modules/apps-clients/customers.js';
import { InventoryClient } from './modules/apps-clients/inventory.js';
import { BillingService, billingConfig } from './modules/saas-billing/service.js';
import { CouponService } from './modules/saas-billing/coupons.js';
import { RazorpayPlatformHttp, type PlatformRazorpay } from './modules/saas-billing/razorpay.js';
import { saasBillingRoutes } from './modules/saas-billing/routes.js';
import { internalRoutes } from './modules/internal/routes.js';
import { appCaller, parseAppKeys } from './modules/internal/auth.js';
import { isMasterDataWrite, masterDataPaused, movingError } from './modules/datastore/master-move.js';
import { EventBus } from './modules/bus/bus.js';
import { HostedStores } from './modules/datastore/hosted.js';
import type { TestHooks as DataStoreHooks } from './modules/datastore/postgres.js';
import { catalogRoutes as integrationCatalogRoutes } from './modules/integrations/catalog.js';
import { paymentWebhookRoutes } from './modules/integrations/gateway.js';
import { payLinkKey, payLinkPublicRoutes } from './modules/payments-public/pay-links.js';
import { mediaKey, productPhotoRoutes } from './modules/catalog/photos.js';
import { DrivePhotos } from './modules/catalog/drive.js';
import { ConsoleOtpSender, type OtpSender } from './modules/identity/otp.js';
import { SmtpMailer } from './modules/identity/mailer.js';
import { TeamService } from './modules/team/service.js';
import { teamRoutes } from './modules/team/routes.js';
import { AdminService, parseList } from './modules/admin/service.js';
import { AdminDriveBackups } from './modules/admin/drive-backups.js';
import { adminRoutes } from './modules/admin/routes.js';
import { setupRoutes } from './modules/setup/routes.js';
import { FeedbackService } from './modules/feedback/service.js';
import { feedbackRoutes } from './modules/feedback/routes.js';
import { publicApiRoutes, newInnerSecret } from './modules/public-api/routes.js';
import { operatorRoutes } from './modules/operator/routes.js';
import type { Planner } from './modules/operator/engine.js';
import { ApiKeys } from './modules/public-api/keys.js';
import { ExternalChannels } from './modules/public-api/external-channel.js';
import { listCustomers } from './modules/crm/service.js';
import type { Lookup, Send } from './modules/common/net-safety.js';
import { callAppOp } from './modules/apps-clients/app-op.js';
import { mobileRoutes, type LeadsCalls } from './modules/mobile/routes.js';
import { FcmPush, parseServiceAccount, pushToPeople } from './modules/mobile/push.js';
import { personSees, setPushHook } from './modules/notifications/routes.js';

/** Claims inside the access token. tenantId is the ONLY source of tenant context. */
export interface AuthClaims {
  sub: string;           // user id
  tid: string;           // tenant id
  perms: string[];       // permissions resolved at login from the role
  api?: string;          // N9: set only on core's own short tokens for a Public API call (the key id); perms are then the key's cap
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: AuthClaims;
    user: AuthClaims;
  }
}

export interface Deps {
  config: Config;
  pool: Pool;            // crm_app pool (RLS enforced) – all tenant data
  adminPool: Pool;       // crm_admin pool – ONLY for identity/platform operations (login, signup)
  otpSender?: OtpSender;
  dataStoreHooks?: DataStoreHooks; // tests only
  appFetch?: typeof fetch;      // HTTP client the apps gateway uses to reach app containers (tests only)
  openRouterFetch?: typeof fetch; // HTTP client for OpenRouter's key exchange (tests inject a fake)
  googleFetch?: typeof fetch;   // HTTP client for Google's OAuth and Sheets APIs (tests inject a fake Google)
  metaFetch?: typeof fetch;     // HTTP client for Meta's Graph API (Embedded Signup; tests inject a fake Meta)
  platformRazorpay?: PlatformRazorpay; // the platform's Razorpay client for SaaS billing (tests inject a fake)
  exposeBilling?: (b: BillingService) => void; // tests only: run the billing lifecycle on this app's own instance
  exposeBus?: (b: EventBus) => void;           // tests only: run event delivery on this app's own instance
  channelSend?: Send; channelLookup?: Lookup;   // N9b tests only: the External channel's webhook sender and DNS
  exposeChannels?: (c: ExternalChannels) => void; // tests only
  operatorPlanner?: Planner;                      // tests only: a fake model for the N8 AI operator
  fcmFetch?: typeof fetch;                        // N12 tests only: a fake Firebase (token + messages:send)
  mobileLeads?: LeadsCalls;                       // N12 tests only: the Leads app's phone_call / wf_lead ops as a stand-in
}

export async function buildApp({ config, pool, adminPool, otpSender, dataStoreHooks, appFetch, googleFetch, openRouterFetch, metaFetch, platformRazorpay, exposeBilling, exposeBus, channelSend, channelLookup, exposeChannels, operatorPlanner, fcmFetch, mobileLeads }: Deps): Promise<FastifyInstance> {
  // the platform's email (verification codes, team invites): SMTP when configured (Gmail), else the log (dev)
  const mailer: OtpSender = otpSender ?? (config.SMTP_HOST && config.SMTP_USER && config.SMTP_PASS
    ? new SmtpMailer({ host: config.SMTP_HOST, port: config.SMTP_PORT, user: config.SMTP_USER, pass: config.SMTP_PASS, from: config.MAIL_FROM })
    : new ConsoleOtpSender());
  const app = Fastify({
    logger: { level: 'info', redact: ['req.headers.authorization', 'req.headers.cookie'] },
    genReqId: (req) => (req.headers['x-correlation-id'] as string) ?? randomUUID(),
    bodyLimit: 1_048_576
  });

  await app.register(helmet);
  // per client IP. Not for core's internal API: every app container calls it from ONE address for all workspaces, it is
  // reachable only on the internal network (the public proxy refuses /internal/*), and every call is signed by the app's key
  // N9: the Public API has its own limits per key / business (and its calls into core's routes come from inside, marked
  // with a per-process secret), so the per-IP limit does not apply to them
  const innerSecret = newInnerSecret();
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute', allowList: (req) => req.url.startsWith('/internal/') || req.url.startsWith('/public/v1/') || req.headers['x-one-inner'] === innerSecret });
  await app.register(jwt, { secret: config.JWT_SECRET });

  // N2 step 4: while a workspace's customers and products move into their apps, changing them waits (503 `moving`; reading
  // goes on). Added after each such route's own checks (login, permission), so only real writes of that workspace wait.
  const pauseKeys = parseAppKeys(config.APP_PUBLIC_KEYS);
  app.addHook('onRoute', (r) => {
    const methods = Array.isArray(r.method) ? r.method : [r.method];
    if (!methods.some((m) => isMasterDataWrite(String(m), r.url))) return;
    const guard = async (req: import('fastify').FastifyRequest) => {
      let tid = (req.user as { tid?: string } | undefined)?.tid;
      if (!tid && req.url.startsWith('/internal/')) { try { tid = appCaller(pauseKeys, req).tenantId; } catch { /* the route refuses it */ } }
      if (tid && (await masterDataPaused(adminPool, tid))) throw movingError();
    };
    const own = r.preHandler ? (Array.isArray(r.preHandler) ? r.preHandler : [r.preHandler]) : [];
    r.preHandler = [...own, guard] as typeof r.preHandler;
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) return reply.status(err.status).send({ error: { code: err.code, message: err.message, correlationId: req.id } });
    if (err instanceof z.ZodError) return reply.status(400).send({ error: { code: 'validation_error', issues: err.issues, correlationId: req.id } });
    const pgCode = (err as { code?: string }).code;
    const pgStatus: Record<string, [number, string, string]> = {
      '23505': [409, 'conflict', 'A record with these values already exists'],
      '23503': [400, 'invalid_reference', 'Referenced record does not exist'],
      '23514': [400, 'constraint_violation', 'Value violates a rule'],
      '22P02': [400, 'invalid_input', 'Invalid input format'],
      '22003': [400, 'out_of_range', 'Value out of range']
    };
    // a customer database dropping the connection mid-request must read as "your database is unreachable", not as a platform bug
    if (pgCode && ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', '57P01', '57P03', '08006', '08001', '08003'].includes(pgCode) || /Connection terminated|timeout exceeded when trying to connect/i.test((err as Error).message ?? '')) {
      return reply.status(503).send({ error: { code: 'datastore_unavailable', message: 'Your database is not reachable right now. Check that it is running and that our server IP is allowed, then try again.', correlationId: req.id } });
    }
    if (pgCode && pgStatus[pgCode]) { const [st, code, message] = pgStatus[pgCode]!; return reply.status(st).send({ error: { code, message, correlationId: req.id } }); }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) req.log.error(err);
    // never leak internals / secrets in error responses
    return reply.status(status).send({ error: { code: status >= 500 ? 'internal_error' : 'error', message: status >= 500 ? 'Internal error' : (err as Error).message, correlationId: req.id } });
  });

  // ---- health (no auth, no tenant data)
  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/health/db', async () => {
    await pool.query('SELECT 1');
    return { status: 'ok' };
  });

  // ---- identity (signup / login / refresh / me)
  const identity = new IdentityService(
    adminPool,
    (claims) => app.jwt.sign(claims, { expiresIn: '15m' }),
    mailer,
    config.JWT_SECRET,
    parseDefaultApps(config.DEFAULT_APPS),
    config.MASTER_DATA_IN_NEW === 'app' ? { productsIn: 'app', customersIn: 'app' } : config.PRODUCTS_IN_NEW === 'app' ? { productsIn: 'app' } : {}
  );
  const googleLogin = new GoogleLogin({ clientId: config.GOOGLE_CLIENT_ID }, googleFetch);
  await identityRoutes(app, identity, config.AUTH_RATE_LIMIT_MAX,
    new FacebookLogin(config.META_LOGIN_APP_ID
      ? { appId: config.META_LOGIN_APP_ID, appSecret: config.META_LOGIN_APP_SECRET, graphVersion: config.META_GRAPH_VERSION, ownApp: true }   // a separate login app
      : { appId: config.META_APP_ID, appSecret: config.META_APP_SECRET, configId: config.META_LOGIN_CONFIG_ID, graphVersion: config.META_GRAPH_VERSION }, metaFetch),
    googleLogin);

  // ---- v1 API (tenant data: always via withTenant / RLS pool)
  const vault = new SecretVault(config.MASTER_KEY);
  // BYODB: business data goes to each tenant's own database (router), platform data (users, connections, billing) stays in `pool`.
  const router = new DataRouter({ controlPool: pool, adminPool, vault, hooks: dataStoreHooks });
  app.addHook('onClose', async () => { await router.close(); });
  // apps marketplace: routes of an app the workspace is not subscribed to answer 403 (read-only when lapsed); the gate must be registered before those routes
  await syncAppCatalog(adminPool);
  // SaaS billing: on only when the platform's Razorpay keys are configured; otherwise apps are free and nothing expires
  const bcfg = billingConfig(config);
  const rzp = platformRazorpay ?? (config.RAZORPAY_PLATFORM_KEY_ID && config.RAZORPAY_PLATFORM_KEY_SECRET ? new RazorpayPlatformHttp(config.RAZORPAY_PLATFORM_KEY_ID, config.RAZORPAY_PLATFORM_KEY_SECRET) : undefined);
  const billingOn = !!(rzp && bcfg.keyId && bcfg.webhookSecret);
  const gate = new EntitlementGate(adminPool, { billingOn });
  gate.register(app);
  // Team & roles (N1): core, optional; invite / PIN links point at the web app
  await teamRoutes(app, new TeamService({ admin: adminPool, identity, otp: mailer, publicUrl: config.PUBLIC_APP_URL, google: googleLogin,
    installed: async (tid) => [...(await gate.visible(tid))] }), config.AUTH_RATE_LIMIT_MAX);
  const devApps = parseDevApps(config.DEV_APPS);
  const marketplace = new Marketplace({ adminPool, pool, vault, gate, hooks: dataStoreHooks, devApps,
    billing: { on: billingOn, cancelProvider: (id, atCycleEnd) => rzp ? rzp.cancelSubscription(id, atCycleEnd) : Promise.resolve() } });
  const coupons = new CouponService({ adminPool, marketplace });
  const billing = new BillingService({ adminPool, marketplace, gate, razorpay: rzp, config: bcfg, coupons });
  exposeBilling?.(billing);
  // hosted (platform starter) stores for container apps of workspaces without a database of their own
  const hosted = new HostedStores({ adminPool, vault, config: { enabled: config.HOSTED_DB_ENABLED, ownerUrl: config.DATABASE_OWNER_URL, host: config.HOSTED_DB_HOST, port: config.HOSTED_DB_PORT, limitMb: config.HOSTED_DB_LIMIT_MB } });
  // Google Sheets as an app's store (P22): the person's own Google account, scope drive.file
  const google = new GoogleSheets({ adminPool, vault, fetch: googleFetch, config: { clientId: config.GOOGLE_CLIENT_ID, clientSecret: config.GOOGLE_CLIENT_SECRET, redirectUrl: config.GOOGLE_REDIRECT_URL } });
  // the Inventory app (orders, invoices, payments, stock): core's own modules call it through the gateway
  const signingKey = loadSigningKey(config.CORE_SIGNING_KEY);
  const appTarget = { endpoints: parseEndpoints(config.APP_ENDPOINTS), timeoutMs: config.GATEWAY_TIMEOUT_MS, fetch: appFetch };
  const inventory = new InventoryClient({ gate, signingKey, adminPool, ...appTarget });
  // N2 step 2: products, price lists and prices of a workspace with settings.productsIn = 'app' are in the Products app
  const products = new ProductsPlace({ gate, signingKey, adminPool, ...appTarget });
  // N2 step 3: customers and groups of a workspace with settings.customersIn = 'app' (and productsIn = 'app') are in the Customers app
  const customers = new CustomersPlace({ gate, signingKey, adminPool, ...appTarget });
  await crmRoutes(app, router, pool, products, customers, adminPool);
  const photos = { key: mediaKey(config.MASTER_KEY), publicUrl: config.PUBLIC_APP_URL };
  await catalogRoutes(app, router, photos, products);
  // product photos live in the workspace's own Google Drive (One keeps none); the same Google sign-in as Sheets
  const drive = new DrivePhotos({ adminPool, vault, google });
  await productPhotoRoutes(app, { pool: router, drive, googleStart: (tid, uid) => google.start(tid, uid, 'products', 'drive_photos'), place: products, ...photos });
  await pricingRoutes(app, router, products, customers, adminPool);
  await goneRoutes(app);   // old order / invoice / payment / stock routes: 410, they live in the Inventory app (13f)
  await connectionRoutes(app, pool, vault, gate, openRouterFetch);
  await workspaceRoutes(app, { pool, adminPool, data: router, vault, gate, hooks: dataStoreHooks, inventory, products, customers });
  // N15: the setup checklist (steps worked out from real data; only the person's own "closed" is stored)
  await onboardingRoutes(app, { adminPool, data: router, gate, inventory, products, customers, signingKey, ...appTarget });
  await saasBillingRoutes(app, { billing, sellerName: bcfg.legalName, coupons });
  // apps that run in their own container: /v1/apps/<slug>/* is forwarded there after auth + entitlement
  await gatewayRoutes(app, { gate, devApps, signingKey, adminPool, ...appTarget });
  await marketplaceRoutes(app, { pool, marketplace, gate, signingKey, ...appTarget, onAppsAdded: (t, s) => coupons.onAppsAdded(t, s) });
  const bus = new EventBus({ adminPool, gate, signingKey, devApps, ...appTarget });
  exposeBus?.(bus);
  const payKey = payLinkKey(config.MASTER_KEY);
  // N9b External channel: the business's own messaging tool, joined with a Public API key
  const channels = new ExternalChannels({ adminPool, vault, bus, send: channelSend, lookup: channelLookup,
    findCustomer: async (tid, phone) => {
      type C = { id: string; business_name: string | null; assigned_user_id: string | null };
      const rows = (await customers.inApp(tid))
        ? (await customers.op<{ data: C[] }>(tid, 'list', { whatsapp: phone, limit: 1 }, null)).data
        : await withTenant(router, tid, (c) => listCustomers(c, { whatsapp: phone, limit: 1, offset: 0 })) as C[];
      const r = rows[0];
      return r ? { id: r.id, name: r.business_name, assignedUserId: r.assigned_user_id } : null;
    } });
  exposeChannels?.(channels);
  await internalRoutes(app, { channels, keys: parseAppKeys(config.APP_PUBLIC_KEYS), adminPool, vault, gate, hooks: dataStoreHooks, hosted, google, bus, signingKey, devApps, data: router, control: pool, payLinks: { key: payKey, publicUrl: config.PUBLIC_APP_URL }, photos, products, customers, ...appTarget });
  await integrationCatalogRoutes(app, { pool, gate, signingKey, ...appTarget });
  // N13 One Admin (platform owner): 2-step admin sessions, businesses (metadata only), health, encrypted backups to the
  // owner's Google Drive, the weekly tester's suggestions. The host shares <platform dir> (health.json, encrypted sets).
  const platformDir = config.PLATFORM_DIR ?? path.join(config.STORAGE_LOCAL_PATH, '_platform');
  const opDeps = { gate, signingKey, adminPool, ...appTarget };
  const admin = new AdminService({ adminPool, vault, config: { emails: parseList(config.PLATFORM_ADMIN_EMAILS), ips: parseList(config.PLATFORM_ADMIN_IPS), platformDir },
    countsOf: async (tid) => {   // numbers only, each from where it lives
      const visible = await gate.visible(tid);
      const n = <T>(p: Promise<T>, f: (r: T) => number) => p.then(f, () => null);
      const [cust, prod, leads, sales] = await Promise.all([
        visible.has('customers') && (await customers.inApp(tid)) ? n(customers.op<{ customers: number }>(tid, 'count', {}), (r) => r.customers)
          : n(withTenant(router, tid, (c) => c.query<{ n: number }>('SELECT count(*)::int AS n FROM customers WHERE deleted_at IS NULL')), (r) => r.rows[0]!.n),
        visible.has('products') && (await products.inApp(tid)) ? n(products.op<{ products: number }>(tid, 'count', {}), (r) => r.products)
          : n(withTenant(router, tid, (c) => c.query<{ n: number }>('SELECT count(*)::int AS n FROM products WHERE deleted_at IS NULL')), (r) => r.rows[0]!.n),
        visible.has('leads') ? n(callAppOp<{ leads: number }>(opDeps, 'leads', 'count', tid, {}), (r) => r.leads) : Promise.resolve(null),
        visible.has('inventory') ? inventory.counts(tid).catch(() => null) : Promise.resolve(null)
      ]);
      return { customers: cust, products: prod, leads, orders: sales?.orders ?? null, invoices: sales?.invoices ?? null };
    } });
  const adminDrive = new AdminDriveBackups({ adminPool, vault, google, platformDir });
  await adminRoutes(app, { admin, drive: adminDrive, coupons });
  await setupRoutes(app, { gate, signingKey, adminPool, ...appTarget });   // N20 Setup Assistant
  // N11: feedback and suggestions from subscribers to the One team (tickets, board, votes; the team answers in One Admin)
  await publicApiRoutes(app, { adminPool, keys: new ApiKeys({ adminPool, vault }), channels, innerSecret });
  // N8: the AI operator (chat panel) and the One MCP server (OAuth 2.1), tools run as the person
  await operatorRoutes(app, { adminPool, innerSecret, publicUrl: config.PUBLIC_APP_URL, ops: opDeps, planner: operatorPlanner });
  // N12 One Team app: phones (push tokens, consent, device keys), call log sync, recordings into the business's Drive,
  // the APK update check; push for the bell's notifications when Firebase is configured (else the bell only)
  const sa = parseServiceAccount(config.FCM_SERVICE_ACCOUNT_JSON);
  if (config.FCM_SERVICE_ACCOUNT_JSON && !sa) app.log.warn('FCM_SERVICE_ACCOUNT_JSON is not a service account key: push is off');
  const fcm = sa ? new FcmPush(sa, fcmFetch) : null;
  setPushHook(fcm ? (tid, n) => pushToPeople(adminPool, fcm, tid, { title: n.title, body: n.body, link: n.link }, (uid) => personSees(adminPool, tid, uid, n)) : null);
  const leadsCalls: LeadsCalls = mobileLeads ?? {
    available: async (tid) => !!(await gate.access(tid, 'leads')),
    log: async (tid, uid, calls) => (await callAppOp<{ results: Awaited<ReturnType<LeadsCalls['log']>> }>(opDeps, 'leads', 'phone_call', tid, { action: 'log', calls }, uid)).results,
    recording: async (tid, uid, r) => { await callAppOp(opDeps, 'leads', 'phone_call', tid, { action: 'recording', ...r }, uid); },
    create: async (tid, uid, lead) => (await callAppOp<{ lead: { id: string; number?: string }; duplicate?: boolean }>(opDeps, 'leads', 'wf_lead', tid, { action: 'create', lead }, uid)).lead
  };
  await mobileRoutes(app, { adminPool, data: router, customers, drive, driveStart: (tid, uid) => google.start(tid, uid, 'products', 'drive_photos'), leads: leadsCalls, pushOn: !!fcm,
    apk: { version: config.MOBILE_APK_VERSION, versionCode: config.MOBILE_APK_VERSION_CODE, minVersionCode: config.MOBILE_APK_MIN_VERSION_CODE, url: config.MOBILE_APK_URL, sha256: config.MOBILE_APK_SHA256, notes: config.MOBILE_APK_NOTES, certSha256: config.MOBILE_ANDROID_CERT_SHA256 } });
  await feedbackRoutes(app, { svc: new FeedbackService({ adminPool, platformDir, mailer, publicUrl: config.PUBLIC_APP_URL }), admin, adminPool });
  await dataStoreRoutes(app, { pool, adminPool, vault, router, hooks: dataStoreHooks, devApps, hosted, google, drive, products, customers, apps: { gate, signingKey, ...appTarget },
    adminBackup: { connect: (state, code) => adminDrive.connect(state, code, async (uid) => !!(await admin.adminEmail(uid))) } });
  // AI: core keeps the connections; the assistant itself is the AI app's (P18)
  await aiConnectionRoutes(app, { pool });
  // WhatsApp: core keeps Meta's one webhook address and the number registry; the rest is the WhatsApp app's (P17)
  // Leads (N4): webhook links, public forms, Facebook / Instagram lead ads (Page tokens in the vault), the team list for apps
  const fbLeads: FacebookLeadsConfig = { appId: config.META_APP_ID, appSecret: config.META_APP_SECRET, configId: config.META_LEADS_CONFIG_ID, graphVersion: config.META_GRAPH_VERSION, publicUrl: config.PUBLIC_APP_URL, masterKey: config.MASTER_KEY };
  const leadsDeps = { gate, signingKey, adminPool, vault, facebook: fbLeads, metaFetch, ...appTarget };
  await leadsPublicRoutes(app, leadsDeps);
  await marketingPublicRoutes(app, { gate, signingKey, ...appTarget });
  // Helpdesk (N10): the business's public support form
  await helpdeskPublicRoutes(app, { gate, signingKey, ...appTarget, publicUrl: config.PUBLIC_APP_URL });
  const leadKeys = parseAppKeys(config.APP_PUBLIC_KEYS);
  await leadsInternalRoutes(app, { adminPool, vault, facebook: fbLeads, metaFetch, caller: async (req) => {
    const c = appCaller(leadKeys, req);
    if (!(await gate.access(c.tenantId, c.slug))) throw new AppError(403, 'app_not_subscribed', 'This workspace does not have the calling app');
    return c;
  } });
  await whatsappRoutes(app, { pool, adminPool, vault, gate, signingKey, ...appTarget, appSecret: config.META_APP_SECRET, verifyToken: config.META_WEBHOOK_VERIFY_TOKEN, leadgen: (body: unknown) => handleLeadgen(leadsDeps, body),
    meta: new MetaGraph({ appId: config.META_APP_ID, appSecret: config.META_APP_SECRET, configId: config.META_ES_CONFIG_ID, graphVersion: config.META_GRAPH_VERSION }, metaFetch) });
  // payment gateways' webhook: the public address stays here, the work is done by the Online payments app (P16)
  await paymentWebhookRoutes(app, { adminPool, vault, gate, signingKey, ...appTarget });
  await payLinkPublicRoutes(app, { gate, signingKey, key: payKey, ...appTarget });

  return app;
}

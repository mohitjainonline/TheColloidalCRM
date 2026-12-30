import type { KeyObject } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { INTERNAL_HEADER, signToken } from '@crm/app-sdk';
import type { DataPool, Pool } from '@crm/db';
import { AppError, SecretVault } from '@crm/shared';
import type { EventBus } from '../bus/bus.js';
import { resolveForApp, resolveMoveTarget } from '../datastore/app-stores.js';
import { payLinkInternalRoutes } from '../payments-public/pay-links.js';
import type { TestHooks } from '../datastore/postgres.js';
import type { HostedStores } from '../datastore/hosted.js';
import type { GoogleSheets } from '../datastore/google.js';
import { callApp, type AppTarget } from '../gateway/gateway.js';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import { appBySlug, isOffered } from '../marketplace/registry.js';
import { appCaller } from './auth.js';
import { coreCustomerRoutes } from './core-customers.js';
import { coreProductRoutes } from './core-products.js';
import { coreWorkspaceRoutes } from './core-workspace.js';
import { notificationRoutes } from '../notifications/routes.js';
import { coreConnectionRoutes } from './core-connections.js';
import { coreVaultRoutes } from './core-vault.js';
import { memberAccess } from '../identity/perms.js';
import type { ProductsPlace } from '../apps-clients/products.js';
import type { CustomersPlace } from '../apps-clients/customers.js';
import type { ExternalChannels } from '../public-api/external-channel.js';

export interface InternalDeps extends AppTarget {
  keys: Map<string, KeyObject>; adminPool: Pool; vault: SecretVault; gate: EntitlementGate; hooks?: TestHooks; hosted?: HostedStores; google?: GoogleSheets;
  bus: EventBus; signingKey?: KeyObject; devApps: readonly string[];
  /** N2: where each workspace's products are (core or the Products app) */
  products?: ProductsPlace;
  /** N2 step 3: customers of a workspace with settings.customersIn = 'app' are in the Customers app */
  customers?: CustomersPlace;
  /** public UPI payment pages: the key that signs their links, and the address they are served at */
  payLinks?: { key: Buffer; publicUrl: string };
  /** product photo addresses for apps (the WhatsApp catalog) */
  photos?: { key: Buffer; publicUrl: string };
  /** business data (customers): each workspace's own database or the platform database; users live in the control pool */
  data: DataPool; control: Pool;
  /** N9b: replies on the External channel (Workflow) */
  channels?: ExternalChannels;
}

const eventsBody = z.object({
  source: z.string(),
  events: z.array(z.object({ eventId: z.string().min(1).max(64), tenantId: z.string().uuid(), type: z.string().regex(/^[a-z][a-z_]*\.[a-z][a-z_]*$/), payload: z.unknown(), createdAt: z.string().optional() })).min(1).max(500)
});

/**
 * Core's internal API for app containers. Every call is signed by the calling app's own key (see auth.ts) and is for ONE
 * workspace (the token's tid). Apps never talk to each other directly: core checks who may do what, for whom.
 */
export async function internalRoutes(app: FastifyInstance, d: InternalDeps): Promise<void> {
  /** The calling app must be in use by the workspace (full or read-only) for anything it asks. */
  const callerFor = async (req: Parameters<typeof appCaller>[1]) => {
    const caller = appCaller(d.keys, req);
    if (!(await d.gate.access(caller.tenantId, caller.slug))) throw new AppError(403, 'app_not_subscribed', 'This workspace does not have the calling app');
    return caller;
  };

  // P11: customers (master data in core) for apps
  await coreCustomerRoutes(app, { data: d.data, control: d.control, admin: d.adminPool, gate: d.gate, caller: callerFor, place: d.customers, products: d.products });
  // P12: products and prices (master data in core) for apps
  await coreProductRoutes(app, { data: d.data, gate: d.gate, caller: callerFor, photos: d.photos, place: d.products });
  // P13a: business profile and order settings (for invoices and order rules in the Inventory app)
  await coreWorkspaceRoutes(app, { adminPool: d.adminPool, caller: callerFor });
  // P16: connected accounts (payment gateway keys) for the app allowed to use them
  await coreConnectionRoutes(app, { adminPool: d.adminPool, vault: d.vault, caller: callerFor });
  // P19: sealed secrets for apps (MASTER_KEY stays in core)
  await coreVaultRoutes(app, { vault: d.vault, caller: callerFor });
  // N9b: an app (Workflow) replies on an External channel thread (scope core:channel_send); sent to the business's tool
  app.post('/internal/core/channel/send', async (req, reply) => {
    const caller = await callerFor(req);
    if (!(appBySlug(caller.slug)?.permissions ?? []).includes('core:channel_send')) throw new AppError(403, 'forbidden_scope', `${caller.slug} may not do this (needs core:channel_send)`);
    if (!d.channels) throw new AppError(503, 'not_available', 'External channel is not available');
    const b = z.object({ threadId: z.string().uuid(), text: z.string().trim().min(1).max(4000) }).parse(req.body);
    return reply.code(201).send(await d.channels.reply(caller.tenantId, b.threadId, b.text, { userId: caller.userId ?? null, via: 'workflow' }));
  });
  // notification center: apps tell people (core:notify); people read them in the bell (/v1/notifications)
  await notificationRoutes(app, { pool: d.control, adminPool: d.adminPool, caller: callerFor });
  // UPI collection: signed links to the public payment page (core:pay_links)
  if (d.payLinks) await payLinkInternalRoutes(app, { ...d.payLinks, caller: callerFor });

  // P7: where THIS workspace keeps the calling app's data
  app.get('/internal/datastores/:app', async (req) => {
    const caller = await callerFor(req);
    const { app: slug } = z.object({ app: z.string() }).parse(req.params);
    if (slug !== caller.slug) throw new AppError(403, 'forbidden', 'An app can only read its own store');
    const { move } = z.object({ move: z.string().uuid().optional() }).parse(req.query);
    if (move) return resolveMoveTarget({ adminPool: d.adminPool, vault: d.vault, hooks: d.hooks }, caller.tenantId, slug, move);
    return resolveForApp({ adminPool: d.adminPool, vault: d.vault, hooks: d.hooks, hosted: d.hosted, google: d.google }, caller.tenantId, slug);
  });

  // P8: an app publishes events from its outbox; only its own, only types its manifest emits, only for the token's workspace
  app.post('/internal/events', async (req) => {
    const caller = await callerFor(req);
    const b = eventsBody.parse(req.body);
    if (b.source !== caller.slug) throw new AppError(403, 'forbidden', 'An app publishes only its own events');
    const emits = appBySlug(caller.slug)?.emits ?? [];
    for (const e of b.events) {
      if (e.tenantId !== caller.tenantId) throw new AppError(403, 'forbidden', 'Event belongs to another workspace');
      if (!emits.includes(e.type)) throw new AppError(422, 'event_not_declared', `${caller.slug} does not declare the event "${e.type}"`);
    }
    return d.bus.publish(caller.slug, b.events.map((e) => ({ eventId: e.eventId, tenantId: e.tenantId, type: e.type, payload: e.payload ?? null })));
  });

  // P8: app -> app call, e.g. demo-orders -> POST /internal/apps/demo-stock/reserve. Core checks the caller's scope and that
  // the workspace has the target, then forwards to the target's /_api/<operation> with a token naming the caller.
  app.post('/internal/apps/:target/:op', async (req, reply) => {
    const caller = await callerFor(req);
    const { target, op } = z.object({ target: z.string(), op: z.string().regex(/^[a-z][a-z0-9_-]{0,40}$/) }).parse(req.params);
    const t = appBySlug(target);
    if (!t || t.runtime !== 'container' || !isOffered(target, d.devApps)) throw new AppError(404, 'not_found', 'No such app');
    const provided = t.provides?.find((p) => p.name === op);
    if (!provided) throw new AppError(404, 'not_found', `${t.name} has no operation "${op}"`);
    if (!(appBySlug(caller.slug)?.permissions ?? []).includes(provided.scope)) throw new AppError(403, 'forbidden_scope', `${caller.slug} may not call ${target}/${op} (needs ${provided.scope})`);
    const access = await d.gate.access(caller.tenantId, target);
    if (!access) throw new AppError(403, 'app_not_subscribed', `This workspace does not have ${t.name}`);
    if (access === 'read_only' && provided.write) throw new AppError(403, 'app_read_only', `${t.name} is read-only until its subscription is renewed`);
    if (!d.signingKey) throw new AppError(503, 'gateway_not_configured', 'Apps are not available on this server yet.');
    // made for a person: core reads their permissions in this business (never the caller's word) and passes them on
    const who = caller.userId ? await memberAccess(d.adminPool, caller.tenantId, caller.userId) : null;
    if (caller.userId && !who) throw new AppError(403, 'user_inactive', 'This person is not active in this business.');

    const res = await callApp(d, target, `/_api/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': String(req.id),
        [INTERNAL_HEADER]: signToken(d.signingKey, { iss: 'core', aud: target, sub: `app:${caller.slug}`, tid: caller.tenantId, uid: caller.userId, ...(who ? { perms: who.perms, vis: who.vis, vsw: who.vsw } : {}), scopes: [provided.scope], mode: access }, 60) },
      body: new TextEncoder().encode(JSON.stringify(req.body ?? {}))
    });
    reply.code(res.status).header('content-type', res.headers.get('content-type') ?? 'application/json');
    return reply.send(Buffer.from(await res.arrayBuffer()));
  });
}

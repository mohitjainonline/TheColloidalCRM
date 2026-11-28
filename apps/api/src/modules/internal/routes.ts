import type { KeyObject } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Pool } from '@crm/db';
import { AppError, SecretVault } from '@crm/shared';
import { resolveForApp } from '../datastore/app-stores.js';
import type { TestHooks } from '../datastore/postgres.js';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import { appCaller } from './auth.js';

/** Core's internal API for app containers (P7: store resolution; P8 adds internal calls between apps and events). */
export async function internalRoutes(app: FastifyInstance, d: { keys: Map<string, KeyObject>; adminPool: Pool; vault: SecretVault; gate: EntitlementGate; hooks?: TestHooks }): Promise<void> {
  // the app asks where THIS workspace keeps ITS data; only for itself, and only while the workspace has the app
  app.get('/internal/datastores/:app', async (req) => {
    const caller = appCaller(d.keys, req);
    const { app: slug } = z.object({ app: z.string() }).parse(req.params);
    if (slug !== caller.slug) throw new AppError(403, 'forbidden', 'An app can only read its own store');
    if (!(await d.gate.access(caller.tenantId, slug))) throw new AppError(403, 'app_not_subscribed', 'This workspace does not have the app');
    return resolveForApp({ adminPool: d.adminPool, vault: d.vault, hooks: d.hooks }, caller.tenantId, slug);
  });
}

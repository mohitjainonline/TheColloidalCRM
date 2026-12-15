import type { KeyObject } from 'node:crypto';
import { INTERNAL_HEADER, signToken } from '@crm/app-sdk';
import { AppError } from '@crm/shared';
import { callApp, type AppTarget } from '../gateway/gateway.js';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import { appBySlug } from '../marketplace/registry.js';
import type { Pool } from '@crm/db';
import { memberAccess } from '../identity/perms.js';

export type AppOpDeps = AppTarget & { gate: EntitlementGate; signingKey?: KeyObject; adminPool?: Pool };

/**
 * Core calling one of an app's internal operations (POST /_api/<name>) for ONE workspace, signed as core with exactly that
 * operation's scope. Only for a workspace that has the app (read-only access is passed on; the app refuses writes then).
 * The app's error keeps its status and code.
 */
export async function callAppOp<T>(d: AppOpDeps, slug: string, name: string, tenantId: string, body: unknown, userId?: string): Promise<T> {
  if (!d.signingKey) throw new AppError(503, 'gateway_not_configured', 'Apps are not available on this server yet.');
  const app = appBySlug(slug);
  const scope = app?.provides?.find((p) => p.name === name)?.scope;
  if (!app || !scope) throw new AppError(500, 'unknown_operation', `${slug} has no operation ${name}`);
  const access = await d.gate.access(tenantId, slug);
  if (!access) throw new AppError(403, 'app_not_subscribed', `Add the "${app.name}" app first (App Store).`);
  // for a person: their permissions in this business go along, so the app applies their scope (N2 step 1)
  const who = userId && d.adminPool ? await memberAccess(d.adminPool, tenantId, userId) : null;
  if (userId && d.adminPool && !who) throw new AppError(403, 'user_inactive', 'This person is not active in this business.');
  const res = await callApp(d, slug, `/_api/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [INTERNAL_HEADER]: signToken(d.signingKey, { iss: 'core', aud: slug, sub: 'core', tid: tenantId, uid: userId, ...(who ? { perms: who.perms, vis: who.vis, vsw: who.vsw } : {}), scopes: [scope], mode: access }, 60) },
    body: new TextEncoder().encode(JSON.stringify(body ?? {}))
  });
  const data = await res.json().catch(() => ({})) as T & { error?: { code?: string; message?: string } };
  if (!res.ok) throw new AppError(res.status, data.error?.code ?? `${slug}_error`, data.error?.message ?? `${app.name} answered ${res.status}`);
  return data;
}

/** Core asking an app to move a workspace's data (R9): POST /_store/move, GET /_store/move/<id>, POST /_store/switched. */
export async function callAppStore<T>(d: AppOpDeps, slug: string, method: 'GET' | 'POST', path: string, tenantId: string, body?: unknown): Promise<T> {
  if (!d.signingKey) throw new AppError(503, 'gateway_not_configured', 'Apps are not available on this server yet.');
  const app = appBySlug(slug);
  const access = await d.gate.access(tenantId, slug);
  if (!app || !access) throw new AppError(403, 'app_not_subscribed', 'Add the app first (App Store).');
  const res = await callApp(d, slug, `/_store/${path}`, {
    method, headers: { ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), [INTERNAL_HEADER]: signToken(d.signingKey, { iss: 'core', aud: slug, sub: 'core', tid: tenantId, mode: access }, 60) },
    ...(method === 'POST' ? { body: new TextEncoder().encode(JSON.stringify(body ?? {})) } : {})
  });
  const data = await res.json().catch(() => ({})) as T & { error?: { code?: string; message?: string } };
  if (!res.ok) throw new AppError(res.status, data.error?.code ?? `${slug}_error`, data.error?.message ?? `${app.name} answered ${res.status}`);
  return data;
}

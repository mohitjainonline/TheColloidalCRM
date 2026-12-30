import { createPrivateKey, type KeyObject } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { INTERNAL_HEADER, signToken } from '@crm/app-sdk';
import { AppError } from '@crm/shared';
import { authenticate } from '../identity/guards.js';
import { memberAccess } from '../identity/perms.js';
import type { Pool } from '@crm/db';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import { appBySlug, isOffered } from '../marketplace/registry.js';

/**
 * Apps gateway: `/v1/apps/<slug>/*` -> the app's container. Core does auth (user JWT) and entitlement here, then forwards
 * with a fresh 60 s token signed by core (aud = slug, tid, uid, perms, mode). The user's own token, cookies and any
 * client-sent internal header are never forwarded. Apps are reachable only through this route (no public port).
 */

/** CORE_SIGNING_KEY: an Ed25519 private key as PEM (literal "\n" allowed, for env files) or base64 of the PEM. */
export function loadSigningKey(v: string | undefined): KeyObject | undefined {
  if (!v) return undefined;
  const pem = v.includes('BEGIN') ? v.replace(/\\n/g, '\n') : Buffer.from(v, 'base64').toString('utf8');
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('CORE_SIGNING_KEY must be an Ed25519 private key');
  return key;
}

/** APP_ENDPOINTS='slug=http://host:port,...' (overrides). Default for a container app: http://app-<slug>:8080 (compose service name). */
export function parseEndpoints(v: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const part of v.split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    const slug = part.slice(0, i), url = part.slice(i + 1);
    if (i < 1 || !/^https?:\/\/[^/?#]+\/?$/.test(url)) throw new Error(`APP_ENDPOINTS: bad entry "${part}" (expected slug=http://host:port)`);
    m.set(slug, url.replace(/\/$/, ''));
  }
  return m;
}
export const endpointFor = (slug: string, overrides: Map<string, string>) => overrides.get(slug) ?? `http://app-${slug}:8080`;

/** How core reaches app containers (gateway, internal API, event delivery). */
export interface AppTarget { endpoints: Map<string, string>; timeoutMs: number; fetch?: typeof fetch }

/** One HTTP call to an app container; unreachable -> 503 app_unavailable, too slow -> 504 app_timeout. */
export async function callApp(t: AppTarget, slug: string, path: string, init: { method: string; headers: Record<string, string>; body?: Uint8Array<ArrayBuffer>; timeoutMs?: number }): Promise<Response> {
  const name = appBySlug(slug)?.name ?? slug;
  try {
    return await (t.fetch ?? fetch)(`${endpointFor(slug, t.endpoints)}${path}`, {
      method: init.method, headers: init.headers, body: init.body?.length ? init.body : undefined, redirect: 'manual',
      signal: AbortSignal.timeout(init.timeoutMs ?? t.timeoutMs)
    });
  } catch (e) {
    const n = (e as Error).name;
    if (n === 'TimeoutError' || n === 'AbortError') throw new AppError(504, 'app_timeout', `${name} took too long to answer. Try again.`);
    throw new AppError(503, 'app_unavailable', `${name} is not available right now (it may be restarting). Try again in a minute.`);
  }
}

const READ = new Set(['GET', 'HEAD', 'OPTIONS']);
const REQ_HEADERS = ['accept', 'accept-language', 'content-type', 'idempotency-key', 'if-none-match', 'if-match', 'if-modified-since'];
const RES_HEADERS = ['content-type', 'idempotent-replay', 'content-disposition', 'content-language', 'cache-control', 'etag', 'last-modified', 'location', 'retry-after'];
const LONG = /\/(pdf|import|export)(\/|$)/;   // slow by nature: PDFs, imports, exports

export interface GatewayDeps extends AppTarget {
  gate: EntitlementGate;
  signingKey?: KeyObject;
  devApps: readonly string[];
  /** N1b: the person's fresh permissions and "who they see" in this business (memberAccess); without it, the login token's perms. */
  adminPool?: Pool;
}

export async function gatewayRoutes(app: FastifyInstance, d: GatewayDeps): Promise<void> {
  await app.register(async (scope) => {
    // bodies pass through untouched (JSON, uploads): no parsing in core
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 25 * 1024 * 1024 }, (_req, body, done) => done(null, body));

    const handler = async (req: FastifyRequest, reply: FastifyReply) => {
      const { slug } = req.params as { slug: string };
      const info = appBySlug(slug);
      if (!info || info.runtime !== 'container' || !isOffered(slug, d.devApps)) throw new AppError(404, 'not_found', 'Not found');

      // the path after /v1/apps/<slug>, as the client sent it (still encoded); no dot segments, no app-internal "_" routes
      const [rawPath = '', ...q] = req.url.split('?');
      const prefix = `/v1/apps/${slug}`;
      if (rawPath !== prefix && !rawPath.startsWith(`${prefix}/`)) throw new AppError(404, 'not_found', 'Not found');
      const rest = rawPath.slice(prefix.length) || '/';
      for (const seg of rest.split('/').filter(Boolean)) {
        let s: string;
        try { s = decodeURIComponent(seg); } catch { throw new AppError(400, 'bad_request', 'Bad path'); }
        if (s === '.' || s === '..' || s.startsWith('_') || /[\\/]/.test(s)) throw new AppError(404, 'not_found', 'Not found');
      }

      const access = await d.gate.access(req.user.tid, slug);
      if (!access) throw new AppError(403, 'app_not_subscribed', `Add the "${info.name}" app first (Apps page).`);
      if (access === 'read_only' && !READ.has(req.method)) throw new AppError(403, 'app_read_only', `"${info.name}" is read-only until the subscription is renewed. Your data is safe.`);
      if (!d.signingKey) throw new AppError(503, 'gateway_not_configured', 'Apps are not available on this server yet.');

      const headers: Record<string, string> = {};
      for (const h of REQ_HEADERS) { const v = req.headers[h]; if (typeof v === 'string') headers[h] = v; }
      // the person's permissions and whose records they see, as of now (a role or team change applies at once)
      const who = d.adminPool ? await memberAccess(d.adminPool, req.user.tid, req.user.sub) : null;
      if (d.adminPool && !who) throw new AppError(401, 'unauthenticated', 'Your access to this business has ended. Sign in again.');
      // N9: a Public API call (core's own short token with the key id): the key's capped permissions, never more than the person's
      const api = (req.user as { api?: string }).api;
      let perms = who?.perms ?? req.user.perms;
      if (api) { const cap = new Set(req.user.perms); perms = cap.has('*') ? perms : perms.includes('*') ? [...cap] : perms.filter((p) => cap.has(p)); }
      headers[INTERNAL_HEADER] = signToken(d.signingKey, {
        iss: 'core', aud: slug, sub: api ? `api:${api}` : `user:${req.user.sub}`, tid: req.user.tid, uid: req.user.sub,
        perms, ...(who ? { vis: who.vis, vsw: who.vsw } : {}), mode: access
      }, 60);
      headers['x-request-id'] = String(req.id);
      headers['x-forwarded-for'] = req.ip;

      const body = READ.has(req.method) ? undefined : (req.body as Buffer | undefined);
      let res: Response;
      try {
        res = await callApp(d, slug, `${rest}${q.length ? `?${q.join('?')}` : ''}`, {
          method: req.method, headers, body: body ? new Uint8Array(body) : undefined, timeoutMs: LONG.test(rest) ? Math.max(60_000, d.timeoutMs) : d.timeoutMs });
      } catch (e) {
        if ((e as AppError).code === 'app_unavailable') req.log.warn({ app: slug }, 'app unreachable');
        throw e;
      }

      reply.code(res.status);
      for (const h of RES_HEADERS) { const v = res.headers.get(h); if (v) reply.header(h, v); }
      if (!res.body || req.method === 'HEAD') return reply.send();
      return reply.send(Readable.fromWeb(res.body as unknown as WebReadableStream));
    };

    const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
    scope.route({ method: [...methods], url: '/v1/apps/:slug', preHandler: authenticate, handler });
    scope.route({ method: [...methods], url: '/v1/apps/:slug/*', preHandler: authenticate, handler });
  });
}

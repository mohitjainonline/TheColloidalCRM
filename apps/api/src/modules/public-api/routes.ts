import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Pool } from '@crm/db';
import { AppError, hasPermission } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { clientIp } from '../admin/routes.js';
import { notify } from '../notifications/routes.js';
import { ALL_SCOPES, ApiKeys, SIGNATURE_WINDOW_SEC, signature, type KeyRow } from './keys.js';
import { CHANNEL_KINDS, OUT_STATUSES, type ExternalChannels } from './external-channel.js';

/**
 * N9 One Public API: /public/v1/* on core (https://one.thecolloidal.com/api/public/v1/* through the web's /api proxy).
 * Every call: Bearer key → key checks (revoked, expiry, IP, signature, rate) → scope + permission for the endpoint →
 * the SAME core route or app route the screens use (app.inject, as the key's person with the key's capped permissions;
 * the gateway caps an app call to them too). Nothing is re-implemented here. One error shape: {error:{code,message}}.
 * Logged per call without body or query (7 days; per day and route 90 days).
 */
interface Endpoint {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;                                  // public, after /public/v1
  scope: string;                                 // module:read|write
  perm?: string;                                 // core permission the key's capped permissions must have
  target?: (p: Record<string, string>) => string; // core path (the same route the screens use)
  /** handled here (N9b External channel), as the key's business and person */
  handle?: (k: KeyRow, p: Record<string, string>, q: Record<string, string | undefined>, body: unknown) => Promise<{ status: number; body: unknown }>;
  query?: string[];                              // allowed filters passed on
  list?: boolean;                                // paged list (limit + cursor)
}
const E = (method: Endpoint['method'], path: string, scope: string, perm: string | undefined, target: Endpoint['target'], o: Partial<Endpoint> = {}): Endpoint =>
  ({ method, path, scope, perm, target, ...o });
/** N9b: the External channel endpoints (handled by the channel service, given when the routes are registered) */
const H = (method: Endpoint['method'], path: string, scope: string, perm: string | undefined, o: Partial<Endpoint> = {}): Endpoint => ({ method, path, scope, perm, ...o });
const enc = encodeURIComponent;
export const ENDPOINTS: Endpoint[] = [
  E('GET', '/customers', 'customers:read', 'customer.read', () => '/v1/customers', { list: true, query: ['q', 'groupId'] }),
  E('GET', '/customers/:id', 'customers:read', 'customer.read', (p) => `/v1/customers/${enc(p.id!)}`),
  E('POST', '/customers', 'customers:write', 'customer.write', () => '/v1/customers'),
  E('PATCH', '/customers/:id', 'customers:write', 'customer.write', (p) => `/v1/customers/${enc(p.id!)}`),
  E('GET', '/customers/:id/price', 'prices:read', 'pricing.read', (p) => `/v1/customers/${enc(p.id!)}/price`, { query: ['productId', 'qty'] }),
  E('GET', '/products', 'products:read', 'product.read', () => '/v1/products', { list: true, query: ['q', 'active'] }),
  E('GET', '/products/:id', 'products:read', 'product.read', (p) => `/v1/products/${enc(p.id!)}`),
  E('GET', '/stock/:productId', 'stock:read', 'inventory.read', (p) => `/v1/apps/inventory/stock/${enc(p.productId!)}`),
  E('GET', '/orders', 'orders:read', 'order.read', () => '/v1/apps/inventory/orders', { list: true, query: ['customerId', 'status', 'orderNo'] }),
  E('GET', '/orders/:id', 'orders:read', 'order.read', (p) => `/v1/apps/inventory/orders/${enc(p.id!)}`),
  E('POST', '/orders', 'orders:write', 'order.create', () => '/v1/apps/inventory/orders'),
  E('GET', '/invoices', 'invoices:read', 'invoice.read', () => '/v1/apps/inventory/invoices', { list: true, query: ['customerId', 'status'] }),
  E('GET', '/invoices/:id', 'invoices:read', 'invoice.read', (p) => `/v1/apps/inventory/invoices/${enc(p.id!)}`),
  E('GET', '/payments', 'payments:read', 'payment.read', () => '/v1/apps/inventory/payments', { list: true, query: ['customerId'] }),
  E('GET', '/leads', 'leads:read', undefined, () => '/v1/apps/leads/leads', { list: true, query: ['q', 'stage', 'source', 'assignedTo'] }),
  E('GET', '/leads/:id', 'leads:read', undefined, (p) => `/v1/apps/leads/leads/${enc(p.id!)}`),
  E('POST', '/leads', 'leads:write', undefined, () => '/v1/apps/leads/leads'),
  E('POST', '/tickets', 'helpdesk:write', undefined, () => '/v1/apps/helpdesk/tickets'),
  E('GET', '/tickets/:id', 'helpdesk:read', undefined, (p) => `/v1/apps/helpdesk/tickets/${enc(p.id!)}`),
  H('POST', '/channel/messages', 'channel:write', 'comms.read'),
  H('POST', '/channel/status', 'channel:write', 'comms.send'),
  H('GET', '/channel/threads', 'channel:read', 'comms.read', { list: true }),
  H('GET', '/channel/threads/:id/messages', 'channel:read', 'comms.read'),
  H('POST', '/channel/threads/:id/reply', 'channel:write', 'comms.send')
];

const channelIn = z.object({
  channelId: z.string().uuid().optional(),
  from: z.object({ id: z.string().trim().min(1).max(120), phone: z.string().trim().max(30).nullable().optional(), name: z.string().trim().max(120).nullable().optional() }),
  text: z.string().trim().min(1).max(4000),
  messageId: z.string().trim().min(1).max(200).nullable().optional()
});
const channelStatus = z.object({ messageId: z.string().uuid(), status: z.enum(OUT_STATUSES), externalId: z.string().max(200).nullable().optional(), error: z.string().max(300).nullable().optional() });
const replyIn = z.object({ text: z.string().trim().min(1).max(4000) });
type LeadMaker = (tid: string, lead: { name: string; phone: string | null; message: string }) => Promise<string | null>;
function channelHandlers(ch: ExternalChannels, leadAs: (k: KeyRow) => LeadMaker): Record<string, NonNullable<Endpoint['handle']>> {
  const json = (b: unknown) => { if (typeof b !== 'string' || !b) return {}; try { return JSON.parse(b) as unknown; } catch { throw new AppError(400, 'bad_json', 'The body must be JSON'); } };
  const isId = (v: string | undefined) => !!v && /^[0-9a-f-]{36}$/i.test(v);
  return {
    'POST /channel/messages': async (k, _p, _q, b) => ch.receive(k.tenant_id, channelIn.parse(json(b)), { createLead: leadAs(k) }),
    'POST /channel/status': async (k, _p, _q, b) => ({ status: 200, body: await ch.status(k.tenant_id, channelStatus.parse(json(b))) }),
    'GET /channel/threads': async (k, _p, q) => ({ status: 200, body: { data: await ch.threads(k.tenant_id, k.act_as_user_id, { channelId: isId(q.channelId) ? q.channelId : undefined, limit: Number(q.limit) || 50 }) } }),
    'GET /channel/threads/:id/messages': async (k, p, q) => ({ status: 200, body: { data: await ch.messages(k.tenant_id, k.act_as_user_id, p.id!, { limit: Number(q.limit) || 50,
      before: q.before && !Number.isNaN(Date.parse(q.before)) ? q.before : undefined }) } }),
    'POST /channel/threads/:id/reply': async (k, p, _q, b) => ({ status: 201, body: await ch.reply(k.tenant_id, p.id!, replyIn.parse(json(b)).text, { userId: k.act_as_user_id, via: 'api', checkUser: true }) })
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DEFAULT_TENANT_DAY_QUOTA = 20_000;

/** In-memory limits (one api process): per key per minute, per business per day, failed tries per IP per minute. */
class Limits {
  private m = new Map<string, { n: number; until: number }>();
  hit(k: string, max: number, windowMs: number): { ok: boolean; retry: number } {
    const now = Date.now(); let e = this.m.get(k);
    if (!e || e.until <= now) { e = { n: 0, until: now + windowMs }; this.m.set(k, e); }
    e.n++;
    if (this.m.size > 50_000) for (const [x, v] of this.m) if (v.until <= now) this.m.delete(x);
    return { ok: e.n <= max, retry: Math.ceil((e.until - now) / 1000) };
  }
}

/** Signatures seen in the last window: the same signed request cannot be sent twice. */
class Replay {
  private seen = new Map<string, number>();
  check(sig: string): boolean {
    const now = Date.now();
    if (this.seen.size > 20_000) for (const [s, t] of this.seen) if (t < now) this.seen.delete(s);
    if ((this.seen.get(sig) ?? 0) > now) return false;
    this.seen.set(sig, now + SIGNATURE_WINDOW_SEC * 1000 * 2);
    return true;
  }
}

interface Call { tenantId: string; keyId: string; ip: string; method: string; route: string; status: number; ms: number }
/** Calls are written in batches (never in the request's way). */
export class CallLog {
  private buf: Call[] = [];
  private timer: NodeJS.Timeout | undefined;
  constructor(private adminPool: Pool, private everyMs = 2000) {}
  push(c: Call) {
    this.buf.push(c);
    if (!this.timer) this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, this.everyMs);
  }
  async flush() {
    const rows = this.buf.splice(0);
    if (!rows.length) return;
    const vals: unknown[] = []; const ph: string[] = [];
    rows.forEach((r, i) => { const b = i * 7; ph.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7})`); vals.push(r.tenantId, r.keyId, r.ip.slice(0, 64), r.method, r.route, r.status, r.ms); });
    try {
      await this.adminPool.query(`INSERT INTO api_calls (tenant_id, key_id, ip, method, route, status, ms) VALUES ${ph.join(',')}`, vals);
      const agg = new Map<string, { t: string; k: string; r: string; calls: number; errors: number; ms: number }>();
      for (const r of rows) {
        const key = `${r.tenantId}|${r.keyId}|${r.route}`;
        const a = agg.get(key) ?? { t: r.tenantId, k: r.keyId, r: r.route, calls: 0, errors: 0, ms: 0 };
        a.calls++; if (r.status >= 400) a.errors++; a.ms += r.ms; agg.set(key, a);
      }
      for (const a of agg.values())
        await this.adminPool.query(
          `INSERT INTO api_calls_daily (tenant_id, key_id, day, route, calls, errors, ms_total) VALUES ($1,$2,current_date,$3,$4,$5,$6)
           ON CONFLICT (tenant_id, day, route, key_id) DO UPDATE SET calls=api_calls_daily.calls+$4, errors=api_calls_daily.errors+$5, ms_total=api_calls_daily.ms_total+$6`,
          [a.t, a.k, a.r, a.calls, a.errors, a.ms]);
      const per = new Map<string, { n: number; ip: string }>();
      for (const r of rows) { const e = per.get(r.keyId) ?? { n: 0, ip: r.ip }; e.n++; e.ip = r.ip; per.set(r.keyId, e); }
      for (const [k, e] of per) await this.adminPool.query(`UPDATE api_keys SET use_count=use_count+$2, last_used_at=now(), last_ip=$3 WHERE id=$1`, [k, e.n, e.ip.slice(0, 64)]);
      if (Math.random() < 0.02) await this.tidy();
    } catch { /* logging never breaks the API */ }
  }
  async tidy() {
    await this.adminPool.query(`DELETE FROM api_calls WHERE at < now() - interval '7 days'`);
    await this.adminPool.query(`DELETE FROM api_calls_daily WHERE day < current_date - 90`);
  }
}

export interface PublicApiDeps { adminPool: Pool; keys: ApiKeys; channels?: ExternalChannels; log?: CallLog; innerSecret: string; tenantDayQuota?: number }

const keyBody = z.object({
  name: z.string().trim().min(1).max(80),
  scopes: z.array(z.string()).min(1).max(ALL_SCOPES.length),
  roleId: z.string().uuid(),
  actAsUserId: z.string().uuid().optional(),
  expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
  ipAllow: z.array(z.string().trim().regex(/^[0-9a-fA-F:.]{3,45}$/, 'An IP address')).max(20).nullable().optional(),
  requireSignature: z.boolean().optional(),
  ratePerMin: z.number().int().min(1).max(6000).optional()
}).strict();

export async function publicApiRoutes(app: FastifyInstance, d: PublicApiDeps): Promise<void> {
  const log = d.log ?? new CallLog(d.adminPool);
  const limits = new Limits(); const replay = new Replay();
  const quota = d.tenantDayQuota ?? DEFAULT_TENANT_DAY_QUOTA;
  const strange = new Limits();   // many refusals for one business → tell its people once

  // ---------------------------------------------------------------- Settings → API (the business's own keys)
  const manage = { preHandler: requirePerm('integration.manage') };
  app.get('/v1/api-keys', manage, async (req) => ({ data: await d.keys.list(req.user.tid), scopes: ALL_SCOPES }));
  app.post('/v1/api-keys', manage, async (req, reply) => reply.code(201).send(await d.keys.create(req.user.tid, req.user.sub, keyBody.parse(req.body))));
  app.post('/v1/api-keys/:id/revoke', manage, async (req, reply) => { await d.keys.revoke(req.user.tid, req.user.sub, z.object({ id: z.string().uuid() }).parse(req.params).id); return reply.code(204).send(); });
  app.post('/v1/api-keys/:id/rotate', manage, async (req) => d.keys.rotate(req.user.tid, req.user.sub, z.object({ id: z.string().uuid() }).parse(req.params).id));
  app.get('/v1/api-keys/usage', manage, async (req) => d.keys.usage(req.user.tid));

  // ---------------------------------------------------------------- N9b External channel: set-up and the chats
  const ch = d.channels;
  if (ch) {
    const chBody = z.object({ name: z.string().trim().min(1).max(60), kind: z.enum(CHANNEL_KINDS).optional(), webhookUrl: z.string().trim().max(500).nullable().optional(),
      newContactLead: z.boolean().optional() }).strict();
    const idP = z.object({ id: z.string().uuid() });
    app.get('/v1/channels', manage, async (req) => ({ data: await ch.list(req.user.tid) }));
    app.post('/v1/channels', manage, async (req, reply) => reply.code(201).send(await ch.create(req.user.tid, req.user.sub, chBody.parse(req.body))));
    app.patch('/v1/channels/:id', manage, async (req) => ch.update(req.user.tid, req.user.sub, idP.parse(req.params).id,
      chBody.partial().extend({ enabled: z.boolean().optional(), newSecret: z.boolean().optional() }).strict().parse(req.body)));
    app.get('/v1/channel-threads', { preHandler: requirePerm('comms.read') }, async (req) => ({ data: await ch.threads(req.user.tid, req.user.sub) }));
    app.get('/v1/channel-threads/:id/messages', { preHandler: requirePerm('comms.read') }, async (req) => ({ data: await ch.messages(req.user.tid, req.user.sub, idP.parse(req.params).id) }));
    app.post('/v1/channel-threads/:id/reply', { preHandler: requirePerm('comms.send') }, async (req, reply) =>
      reply.code(201).send(await ch.reply(req.user.tid, idP.parse(req.params).id, replyIn.parse(req.body).text, { userId: req.user.sub, via: 'person', checkUser: true })));
  }
  // an unknown contact's first message as a lead (Leads app), made as the key's person, like a lead made by hand
  const leadAs = (k: KeyRow): LeadMaker => async (tid, lead) => {
    const perms = await d.keys.access(k);
    if (!perms) return null;
    const jwt = app.jwt.sign({ sub: k.act_as_user_id, tid, perms, api: k.id } as never, { expiresIn: 60 });
    const r = await app.inject({ method: 'POST', url: '/v1/apps/leads/leads', headers: { authorization: `Bearer ${jwt}`, 'x-one-inner': d.innerSecret, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: lead.name.slice(0, 160), phone: lead.phone, message: lead.message, tags: ['External channel'] }) });
    if (r.statusCode >= 300) return null;
    try { return (r.json() as { lead?: { id?: string } }).lead?.id ?? null; } catch { return null; }
  };
  const handlers = ch ? channelHandlers(ch, leadAs) : {};

  // ---------------------------------------------------------------- the public API
  const fail = (reply: FastifyReply, status: number, code: string, message: string, extra: Record<string, string> = {}) => {
    for (const [h, v] of Object.entries(extra)) reply.header(h, v);
    return reply.code(status).send({ error: { code, message } });
  };
  const flag = async (k: KeyRow, why: string) => {
    if (!strange.hit(`t:${k.tenant_id}`, 50, 10 * 60_000).ok && strange.hit(`n:${k.tenant_id}`, 1, 60 * 60_000).ok)
      await notify(d.adminPool, k.tenant_id, 'core', { kind: 'api.unusual', title: 'Unusual API activity', perm: 'integration.manage', groupKey: 'api-unusual',
        body: `Many API calls were refused in the last minutes (${why}). Check Settings → API.`, link: '/app/settings#api' }).catch(() => {});
  };

  await app.register(async (scope) => {
  // the body as the client sent it (the signature covers these exact bytes); passed on unchanged
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 1_048_576 }, (_req, body, done) => done(null, body));
  for (const ep of ENDPOINTS) {
    const handle = ep.handle ?? handlers[`${ep.method} ${ep.path}`];
    if (!ep.target && !handle) continue;
    const url = `/public/v1${ep.path}`;
    scope.route({
      method: ep.method, url,
      config: { rateLimit: false },
      handler: async (req: FastifyRequest, reply: FastifyReply) => {
        const started = Date.now();
        const ip = clientIp(req);
        reply.header('cache-control', 'no-store');
        const auth = String(req.headers.authorization ?? '');
        const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        const k = token ? await d.keys.find(token) : null;
        if (!k) {
          if (!limits.hit(`ip:${ip}`, 30, 60_000).ok) return fail(reply, 429, 'rate_limited', 'Too many failed tries. Wait a minute.', { 'retry-after': '60' });
          return fail(reply, 401, 'invalid_key', 'Send a valid API key: Authorization: Bearer one_live_…');
        }
        let status = 0;
        const done = (s: number) => { status = s; log.push({ tenantId: k.tenant_id, keyId: k.id, ip, method: ep.method, route: url, status, ms: Date.now() - started }); };
        const refuse = async (s: number, code: string, msg: string, extra: Record<string, string> = {}) => { done(s); if (s === 401 || s === 429) await flag(k, code); return fail(reply, s, code, msg, extra); };
        if (k.revoked_at) return refuse(401, 'key_revoked', 'This API key was revoked');
        if (k.expires_at && k.expires_at.getTime() <= Date.now()) return refuse(401, 'key_expired', 'This API key has expired');
        if (k.ip_allow?.length && !k.ip_allow.includes(ip)) return refuse(403, 'ip_not_allowed', 'This API key may not be used from this address');
        const rate = limits.hit(`k:${k.id}`, k.rate_per_min, 60_000);
        if (!rate.ok) return refuse(429, 'rate_limited', `Rate limit: ${k.rate_per_min} calls a minute`, { 'retry-after': String(rate.retry) });
        if (!limits.hit(`t:${k.tenant_id}`, quota, 24 * 3600_000).ok) return refuse(429, 'quota_exceeded', 'The business has used its API calls for today');
        // signature: required by the key's setting, checked whenever sent
        const ts = req.headers['x-one-timestamp'], sig = req.headers['x-one-signature'];
        const raw = typeof req.body === 'string' ? req.body : '';
        if (k.require_signature || ts || sig) {
          if (typeof ts !== 'string' || typeof sig !== 'string' || !/^\d{9,11}$/.test(ts)) return refuse(401, 'signature_required', 'Send X-One-Timestamp and X-One-Signature');
          if (Math.abs(Date.now() / 1000 - Number(ts)) > SIGNATURE_WINDOW_SEC) return refuse(401, 'signature_expired', 'X-One-Timestamp is too old or in the future (5 minutes)');
          const secret = d.keys.secretOf(k);
          const want = secret ? signature(secret, ts, req.method, req.url, raw) : '';
          if (!secret || want.length !== sig.length || !timingEqual(want, sig)) return refuse(401, 'bad_signature', 'The signature does not match');
          if (!replay.check(`${k.id}:${sig}`)) return refuse(401, 'replayed', 'This signed request was already used');
        }
        if (!k.scopes.includes(ep.scope)) return refuse(403, 'scope_missing', `This API key does not have the scope ${ep.scope}`);
        const perms = await d.keys.access(k);
        if (!perms) return refuse(401, 'key_person_inactive', 'The person this API key acts as is no longer active in the business');
        if (ep.perm && !hasPermission(perms, ep.perm)) return refuse(403, 'forbidden', `This API key's role cannot ${ep.perm}`);
        const params = req.params as Record<string, string>;
        for (const v of Object.values(params)) if (!UUID.test(v)) return refuse(404, 'not_found', 'Not found');

        // the query: only the endpoint's filters; lists page with limit + cursor (an opaque offset)
        const q = req.query as Record<string, string | undefined>;
        const out = new URLSearchParams();
        for (const f of ep.query ?? []) if (typeof q[f] === 'string' && q[f]!.length <= 200) out.set(f, q[f]!);
        let limit = 0, offset = 0;
        if (ep.list) {
          limit = Math.min(Math.max(Number(q.limit ?? 25) || 25, 1), 100);
          if (q.cursor) { offset = Number(Buffer.from(q.cursor, 'base64url').toString()); if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000) return refuse(400, 'bad_cursor', 'Bad cursor'); }
          out.set('limit', String(limit)); out.set('offset', String(offset));
        }

        // Idempotency-Key on any POST: the first answer (2xx) is kept a day and given again; another body = 422
        const idem = req.headers['idempotency-key'];
        let idemKey: string | null = null;
        if (ep.method === 'POST' && typeof idem === 'string') {
          if (!/^[\x21-\x7e]{8,200}$/.test(idem)) return refuse(400, 'bad_idempotency_key', 'Idempotency-Key: 8-200 visible characters');
          const bodyHash = createHash('sha256').update(raw).digest('hex');
          const got = await d.adminPool.query(`INSERT INTO api_idempotency (key_id, idem_key, route, body_hash) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [k.id, idem, url, bodyHash]);
          if (!got.rowCount) {
            const was = (await d.adminPool.query<{ route: string; body_hash: string; status: number; response: unknown }>(
              'SELECT route, body_hash, status, response FROM api_idempotency WHERE key_id=$1 AND idem_key=$2', [k.id, idem])).rows[0];
            if (was && (was.route !== url || was.body_hash !== bodyHash)) return refuse(422, 'idempotency_conflict', 'This Idempotency-Key was used with another request');
            if (was && was.status === 0) return refuse(409, 'idempotency_in_progress', 'The first request with this Idempotency-Key is still running');
            if (was) { done(200); reply.header('idempotent-replay', 'true'); return reply.code(200).send(was.response ?? {}); }
          }
          idemKey = idem;
        }
        const keep = async (status: number, body: unknown) => {
          if (!idemKey) return;
          if (status >= 200 && status < 300) await d.adminPool.query('UPDATE api_idempotency SET status=$3, response=$4 WHERE key_id=$1 AND idem_key=$2', [k.id, idemKey, status, JSON.stringify(body ?? {})]);
          else await d.adminPool.query('DELETE FROM api_idempotency WHERE key_id=$1 AND idem_key=$2', [k.id, idemKey]);
        };

        if (handle) {
          let out: { status: number; body: unknown };
          try { out = await handle(k, params, q, raw); }
          catch (e) {
            const zod = e instanceof z.ZodError;
            const err = e as { statusCode?: number; code?: string; message?: string };
            const code = e instanceof AppError ? e.status : err.statusCode;
            const st = zod ? 400 : code && code >= 400 && code < 600 ? code : 500;
            const msg = zod ? (e as z.ZodError).issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') : st === 500 ? 'Something went wrong' : err.message ?? 'Request failed';
            await keep(st, null); done(st);
            if (st === 500) req.log.error({ err: e }, 'public api handler failed');
            return fail(reply, st, zod ? 'validation_error' : st === 500 ? 'error' : err.code ?? 'error', msg);
          }
          await keep(out.status, out.body); done(out.status);
          if (ep.list) return reply.code(200).send({ data: (out.body as { data?: unknown[] }).data ?? [], next_cursor: null });
          return reply.code(out.status).send(out.body);
        }

        const jwt = app.jwt.sign({ sub: k.act_as_user_id, tid: k.tenant_id, perms, api: k.id } as never, { expiresIn: 60 });
        const headers: Record<string, string> = { authorization: `Bearer ${jwt}`, 'x-one-inner': d.innerSecret, 'x-forwarded-for': ip };
        if (typeof idem === 'string') headers['idempotency-key'] = `api:${k.id}:${idem}`.slice(0, 200);
        if (ep.method !== 'GET') headers['content-type'] = 'application/json';
        const qs = out.toString();
        const res = await app.inject({ method: ep.method, url: `${ep.target!(params)}${qs ? `?${qs}` : ''}`, headers, payload: ep.method === 'GET' ? undefined : raw || '{}' });
        done(res.statusCode);
        await keep(res.statusCode, (() => { try { return res.json() as unknown; } catch { return null; } })());
        const replayed = res.headers['idempotent-replay'];
        if (typeof replayed === 'string') reply.header('idempotent-replay', replayed);
        let body: unknown; try { body = res.json(); } catch { body = undefined; }
        if (res.statusCode >= 400) {
          const e = (body as { error?: { code?: string; message?: string } } | undefined)?.error;
          return reply.code(res.statusCode).send({ error: { code: e?.code ?? 'error', message: e?.message ?? `Request failed (${res.statusCode})` } });
        }
        if (ep.list) {
          const rows = Array.isArray(body) ? body : ((body as { data?: unknown[] } | undefined)?.data ?? []);
          return reply.code(200).send({ data: rows, next_cursor: rows.length === limit ? Buffer.from(String(offset + limit)).toString('base64url') : null });
        }
        return reply.code(res.statusCode).send(body ?? {});
      }
    });
  }
  // anything else under /public/v1: one error shape
  scope.route({ method: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'], url: '/public/v1/*', config: { rateLimit: false },
    handler: async (_req, reply) => fail(reply, 404, 'not_found', 'No such API endpoint (see the API guide)') });
  });
}

function timingEqual(a: string, b: string): boolean {
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
export const newInnerSecret = () => randomBytes(24).toString('base64url');

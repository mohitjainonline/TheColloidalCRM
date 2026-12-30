import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Pool } from '@crm/db';
import { AppError, type SecretVault } from '@crm/shared';
import { appBySlug } from '../marketplace/registry.js';
import { callAppOp, type AppOpDeps } from '../apps-clients/app-op.js';
import { deliver } from '../inbound/buffer.js';
import type { AppCaller } from '../internal/auth.js';

/**
 * The Leads app's doors to the outside (N4, 2026-12-16). The app keeps the leads; core keeps the public addresses,
 * the business's team list, and the Facebook Page tokens (in its vault):
 *  - POST /public/leads/<business>/hook/<source>?token=…   a webhook link (website, Pabbly, Zapier, Make, any CRM):
 *    the app checks the token (only its hash is kept) and the optional HMAC signature; per-IP and per-link limits.
 *  - GET / POST /public/leads/<business>/form/<form>        the business's public web forms (plain HTML; one fixed
 *    script for conditional fields, allowed by its hash only; works without it).
 *  - Facebook / Instagram lead ads: the business connects its Pages in Facebook's own window (Facebook Login for
 *    Business, config META_LEADS_CONFIG_ID); Meta's "leadgen" webhook comes to the same Meta webhook address as
 *    WhatsApp; core reads the lead with the Page's token and hands the answers to the app (buffered if it is down).
 *  - GET /internal/core/team (core:team_read): the business's active members, their reporting line and teams.
 */
export const TEAM_READ = 'core:team_read';
export const FACEBOOK_PAGES = 'core:facebook_pages';
const uuid = z.string().uuid();
const isUuid = (s: string) => uuid.safeParse(s).success;
const audit = (pool: Pool, tid: string, uid: string | null, action: string, entity: string, id: string, data?: unknown) =>
  pool.query(`INSERT INTO audit_log (tenant_id, actor_user_id, actor_type, action, entity_type, entity_id, after_data) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [tid, uid, uid ? 'user' : 'system', action, entity, id, data === undefined ? null : JSON.stringify(data)]).then(() => undefined);

export interface FacebookLeadsConfig { appId?: string; appSecret?: string; configId?: string; graphVersion: string; publicUrl: string; masterKey: string }
export type LeadsPublicDeps = AppOpDeps & { adminPool: Pool; vault: SecretVault; facebook: FacebookLeadsConfig; metaFetch?: typeof fetch };

// ------------------------------------------------------------------ the OAuth state: business + person + expiry, signed
const stateKey = (masterKey: string) => Buffer.from(hkdfSync('sha256', Buffer.from(masterKey, 'base64'), Buffer.alloc(0), 'one:fb-leads:v1', 32));
export function signState(masterKey: string, tid: string, uid: string, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ t: tid, u: uid, e: now + 15 * 60_000 })).toString('base64url');
  return `${body}.${createHmac('sha256', stateKey(masterKey)).update(body).digest('base64url')}`;
}
export function verifyState(masterKey: string, state: string, now = Date.now()): { tid: string; uid: string } | null {
  const [body, mac] = state.split('.');
  if (!body || !mac || state.length > 600) return null;
  const want = createHmac('sha256', stateKey(masterKey)).update(body).digest('base64url');
  if (want.length !== mac.length || !timingSafeEqual(Buffer.from(want), Buffer.from(mac))) return null;
  try { const j = JSON.parse(Buffer.from(body, 'base64url').toString()) as { t: string; u: string; e: number }; return j.e > now && isUuid(j.t) && isUuid(j.u) ? { tid: j.t, uid: j.u } : null; } catch { return null; }
}

const fbAvailable = (f: FacebookLeadsConfig) => !!(f.appId && f.appSecret && f.configId);
const graph = (f: FacebookLeadsConfig) => `https://graph.facebook.com/${f.graphVersion}`;
const redirectUri = (f: FacebookLeadsConfig) => `${f.publicUrl.replace(/\/$/, '')}/api/v1/leads/facebook/callback`;
export function connectUrl(f: FacebookLeadsConfig, state: string): string {
  const q = new URLSearchParams({ client_id: f.appId!, redirect_uri: redirectUri(f), state, config_id: f.configId!, response_type: 'code', override_default_response_type: 'true' });
  return `https://www.facebook.com/${f.graphVersion}/dialog/oauth?${q}`;
}

async function getJson<T>(fetchImpl: typeof fetch, url: string, init?: RequestInit): Promise<T> {
  const r = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(15_000), redirect: 'error' });
  const j = await r.json().catch(() => ({})) as T & { error?: { code?: number; message?: string } };
  if (!r.ok || (j as { error?: unknown }).error) throw new AppError(502, 'facebook_error', `Facebook said no (${(j as { error?: { code?: number } }).error?.code ?? r.status}).`);
  return j;
}

/** Page connections of one business (core's `connections`: kind other, provider facebook_page, the Page id as external id). */
async function pageRows(adminPool: Pool, tid: string) {
  return (await adminPool.query<{ id: string; external_account_id: string; label: string | null; status: string; created_at: Date }>(
    `SELECT id, external_account_id, label, status, created_at FROM connections WHERE tenant_id=$1 AND kind='other' AND provider='facebook_page' AND status <> 'disconnected' ORDER BY created_at`, [tid])).rows;
}

// ------------------------------------------------------------------ internal (apps)
export async function leadsInternalRoutes(app: FastifyInstance, d: { adminPool: Pool; vault: SecretVault; facebook: FacebookLeadsConfig; metaFetch?: typeof fetch; caller: (req: FastifyRequest) => Promise<AppCaller> }): Promise<void> {
  const need = async (req: FastifyRequest, scope: string) => {
    const c = await d.caller(req);
    if (!(appBySlug(c.slug)?.permissions ?? []).includes(scope)) throw new AppError(403, 'forbidden_scope', `${c.slug} may not do this (needs ${scope})`);
    return c;
  };

  // the business's team: active members (name, role, reporting line, teams) and the teams — never another business
  app.get('/internal/core/team', async (req) => {
    const c = await need(req, TEAM_READ);
    const members = (await d.adminPool.query<{ user_id: string; name: string | null; email: string | null; role: string; reports_to: string | null; status: string; ustatus: string; team_ids: string[] | null }>(
      `SELECT m.user_id, u.full_name AS name, u.email, r.name AS role, m.reports_to, m.status, u.status AS ustatus,
              (SELECT array_agg(tm.team_id::text) FROM team_members tm WHERE tm.tenant_id=m.tenant_id AND tm.user_id=m.user_id) AS team_ids
         FROM memberships m JOIN users u ON u.id=m.user_id JOIN roles r ON r.id=m.role_id WHERE m.tenant_id=$1`, [c.tenantId])).rows;
    const teams = (await d.adminPool.query<{ id: string; name: string; kind: string; lead_user_id: string | null }>('SELECT id, name, kind, lead_user_id FROM teams WHERE tenant_id=$1 ORDER BY lower(name)', [c.tenantId])).rows;
    return {
      members: members.map((m) => ({ userId: m.user_id, name: m.name ?? m.email ?? 'Member', role: m.role, reportsTo: m.reports_to, teamIds: m.team_ids ?? [], active: m.status === 'active' && m.ustatus === 'active' })),
      teams: teams.map((t) => ({ id: t.id, name: t.name, kind: t.kind, leadUserId: t.lead_user_id }))
    };
  });

  app.get('/internal/core/facebook-pages/connect-url', async (req) => {
    const c = await need(req, FACEBOOK_PAGES);
    if (!c.userId) throw new AppError(403, 'forbidden', 'A person must ask');
    if (!fbAvailable(d.facebook)) return { available: false, url: null };
    return { available: true, url: connectUrl(d.facebook, signState(d.facebook.masterKey, c.tenantId, c.userId)) };
  });
  app.get('/internal/core/facebook-pages', async (req) => {
    const c = await need(req, FACEBOOK_PAGES);
    return { data: (await pageRows(d.adminPool, c.tenantId)).map((p) => ({ pageId: p.external_account_id, name: p.label ?? p.external_account_id, status: p.status, connectedAt: p.created_at.toISOString() })) };
  });
  app.delete('/internal/core/facebook-pages/:pageId', async (req) => {
    const c = await need(req, FACEBOOK_PAGES);
    const { pageId } = z.object({ pageId: z.string().regex(/^\d{3,25}$/) }).parse(req.params);
    const row = (await d.adminPool.query<{ id: string; secret_enc: Buffer | null; key_version: number }>(
      `SELECT id, secret_enc, key_version FROM connections WHERE tenant_id=$1 AND kind='other' AND provider='facebook_page' AND external_account_id=$2 AND status <> 'disconnected'`, [c.tenantId, pageId])).rows[0];
    if (!row) throw new AppError(404, 'not_found', 'Page not connected');
    if (row.secret_enc && fbAvailable(d.facebook)) {   // best effort: stop Meta sending this Page's leads to us
      const token = d.vault.decrypt(row.secret_enc, row.key_version, `${c.tenantId}:${row.id}`);
      await (d.metaFetch ?? fetch)(`${graph(d.facebook)}/${pageId}/subscribed_apps?access_token=${encodeURIComponent(token)}`, { method: 'DELETE', signal: AbortSignal.timeout(10_000) }).catch(() => {});
    }
    await d.adminPool.query(`UPDATE connections SET status='disconnected', secret_enc=NULL, disconnected_at=now(), updated_at=now() WHERE id=$1`, [row.id]);
    await audit(d.adminPool, c.tenantId, c.userId ?? null, 'leads.facebook_page_disconnect', 'connection', row.id, { pageId });
    return { ok: true };
  });
}

// ------------------------------------------------------------------ public
export async function leadsPublicRoutes(app: FastifyInstance, d: LeadsPublicDeps): Promise<void> {
  const fetchImpl = d.metaFetch ?? fetch;
  const backTo = (q: string) => { const code = new URLSearchParams(q).get('fb') ?? 'error'; return `${d.facebook.publicUrl.replace(/\/$/, '')}/app/x/leads/sources/fb-${code}`; };

  await app.register(async (scope) => {
    // the webhook signature (if used) is over the RAW body, so every body arrives as text
    for (const ct of ['application/json', 'application/x-www-form-urlencoded', 'text/plain'] as const)
      scope.addContentTypeParser(ct, { parseAs: 'string', bodyLimit: 262_144 }, (_req, body, done) => done(null, body));
    scope.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 262_144 }, (_req, body, done) => done(null, body));

    // POST (webhook link, Google Ads, IndiaMART push, MyOperator, Typeform…) and GET (Exotel Passthru, JustDial call the
    // link with query parameters). The query (except the token) goes to the app as the request's fields.
    const hook = async (req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
      const p = z.object({ tid: uuid, sourceId: uuid }).safeParse(req.params);
      if (!p.success) throw new AppError(404, 'not_found', 'Unknown webhook link');
      if (!(await d.gate.has(p.data.tid, 'leads'))) throw new AppError(404, 'not_found', 'Unknown webhook link');
      const q = req.query as Record<string, string | string[] | undefined>;
      const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
      const query = Object.fromEntries(Object.entries(q).filter(([k]) => k !== 'token').slice(0, 60).map(([k, v]) => [k.slice(0, 60), String(one(v) ?? '').slice(0, 2000)]));
      const h = (k: string) => { const v = req.headers[k]; return typeof v === 'string' ? v : null; };
      const out = await callAppOp<{ code?: number }>(d, 'leads', 'hook', p.data.tid, { sourceId: p.data.sourceId, token: one(q.token) ?? h('x-one-token'), signature: h('x-one-signature'),
        contentType: h('content-type'), body: req.method === 'GET' ? '' : typeof req.body === 'string' ? req.body : '', query, ip: req.ip ?? null });
      const { code, ...rest } = out ?? {};
      return reply.code(code === 200 ? 200 : 201).send(rest);
    };
    // the call provider's status callback for a call started from a lead's page (Exotel StatusCallback): a secret per
    // call in the URL (`k`), checked by the Leads app; always answered 200 to the provider once it is ours
    scope.post('/public/leads/:tid/call/:sessionId', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
      const p = z.object({ tid: uuid, sessionId: uuid }).safeParse(req.params);
      if (!p.success || !(await d.gate.has(p.data.tid, 'leads'))) throw new AppError(404, 'not_found', 'Unknown call');
      const k = (req.query as Record<string, unknown>).k;
      const ct = req.headers['content-type'];
      const out = await callAppOp<{ ok: boolean; outcome?: string }>(d, 'leads', 'call_status', p.data.tid, { sessionId: p.data.sessionId, key: typeof k === 'string' ? k.slice(0, 200) : null,
        contentType: typeof ct === 'string' ? ct : null, body: typeof req.body === 'string' ? req.body : '' });
      return reply.code(200).send({ ok: !!out?.ok });
    });
    scope.post('/public/leads/:tid/hook/:sourceId', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, hook);
    scope.get('/public/leads/:tid/hook/:sourceId', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, hook);

    // no script runs, except (conditional fields) the one fixed script the app names by its sha256 hash
    const page = (reply: import('fastify').FastifyReply, html: string, code = 200, scriptHash?: unknown) => reply.code(code).header('content-type', 'text/html; charset=utf-8').header('cache-control', 'no-store')
      .header('content-security-policy', `default-src 'none'; style-src 'unsafe-inline'; ${typeof scriptHash === 'string' && /^sha256-[A-Za-z0-9+/]{43}=$/.test(scriptHash) ? `script-src '${scriptHash}'; ` : ''}form-action 'self'; frame-ancestors *; base-uri 'none'`).header('x-robots-tag', 'noindex').send(html);
    const formPath = (tid: string, formId: string) => `${d.facebook.publicUrl.replace(/\/$/, '')}/api/public/leads/${tid}/form/${formId}`;
    const errHtml = (m: string) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Please check</title><div style="font-family:system-ui;max-width:520px;margin:24px auto;padding:20px;border:1px solid #e5e7eb;border-radius:14px"><h1 style="font-size:1.3rem">Please check</h1><p>${m.replace(/[&<>"']/g, '')}</p><p style="color:#777">Go back and try again.</p></div>`;

    scope.get('/public/leads/:tid/form/:formId', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
      const p = z.object({ tid: uuid, formId: uuid }).safeParse(req.params);
      if (!p.success || !(await d.gate.has(p.data.tid, 'leads'))) return page(reply, errHtml('This form is not available.'), 404);
      try {
        const out = await callAppOp<{ html: string; scriptHash?: string }>(d, 'leads', 'form_page', p.data.tid, { formId: p.data.formId, action: formPath(p.data.tid, p.data.formId) });
        return page(reply, out.html, 200, out.scriptHash);
      } catch (e) { return page(reply, errHtml(e instanceof AppError && e.status < 500 ? e.message : 'This form is not available right now.'), e instanceof AppError && e.status < 500 ? e.status : 503); }
    });
    scope.post('/public/leads/:tid/form/:formId', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
      const p = z.object({ tid: uuid, formId: uuid }).safeParse(req.params);
      if (!p.success || !(await d.gate.has(p.data.tid, 'leads'))) return page(reply, errHtml('This form is not available.'), 404);
      const fields: Record<string, string | string[]> = {};
      for (const [k, v] of new URLSearchParams(typeof req.body === 'string' ? req.body : '')) {
        if (Object.keys(fields).length > 60) break;
        const val = v.slice(0, 4000);
        fields[k] = fields[k] === undefined ? val : [fields[k] as string | string[], val].flat().slice(0, 50);
      }
      try {
        const out = await callAppOp<{ html: string }>(d, 'leads', 'form_submit', p.data.tid, { formId: p.data.formId, fields, ip: req.ip ?? null });
        return page(reply, out.html);
      } catch (e) { return page(reply, errHtml(e instanceof AppError && e.status < 500 ? e.message : 'Your entry could not be sent right now. Please try again in a minute.'), e instanceof AppError && e.status < 500 ? e.status : 503); }
    });
  });

  // Facebook's window comes back here: exchange the code, keep each Page's token in the vault, subscribe it to lead forms
  app.get('/v1/leads/facebook/callback', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const st = q.state ? verifyState(d.facebook.masterKey, q.state) : null;
    if (!st) return reply.redirect(backTo('fb=expired'));
    if (q.error || !q.code) return reply.redirect(backTo('fb=cancelled'));
    if (!fbAvailable(d.facebook)) return reply.redirect(backTo('fb=unavailable'));
    if (!(await d.gate.has(st.tid, 'leads'))) return reply.redirect(backTo('fb=no_app'));
    const f = d.facebook;
    try {
      const short = await getJson<{ access_token: string }>(fetchImpl, `${graph(f)}/oauth/access_token?${new URLSearchParams({ client_id: f.appId!, client_secret: f.appSecret!, redirect_uri: redirectUri(f), code: q.code })}`);
      const long = await getJson<{ access_token: string }>(fetchImpl, `${graph(f)}/oauth/access_token?${new URLSearchParams({ grant_type: 'fb_exchange_token', client_id: f.appId!, client_secret: f.appSecret!, fb_exchange_token: short.access_token })}`)
        .catch(() => short);   // a token that already lasts long is fine as it is
      const pages = await getJson<{ data: { id: string; name: string; access_token?: string }[] }>(fetchImpl, `${graph(f)}/me/accounts?fields=id,name,access_token&limit=100&access_token=${encodeURIComponent(long.access_token)}`);
      let added = 0, taken = 0, failed = 0;
      for (const pg of (pages.data ?? []).slice(0, 50)) {
        if (!/^\d{3,25}$/.test(pg.id) || !pg.access_token) { failed++; continue; }
        const other = (await d.adminPool.query(`SELECT 1 FROM connections WHERE kind='other' AND provider='facebook_page' AND external_account_id=$1 AND status='connected' AND tenant_id <> $2`, [pg.id, st.tid])).rowCount;
        if (other) { taken++; continue; }   // a Page sends its leads to one business only
        const sub = await fetchImpl(`${graph(f)}/${pg.id}/subscribed_apps?subscribed_fields=leadgen&access_token=${encodeURIComponent(pg.access_token)}`, { method: 'POST', signal: AbortSignal.timeout(15_000) }).then((r) => r.ok, () => false);
        if (!sub) { failed++; continue; }
        const old = (await d.adminPool.query<{ id: string }>(`SELECT id FROM connections WHERE tenant_id=$1 AND kind='other' AND provider='facebook_page' AND external_account_id=$2 AND status <> 'disconnected'`, [st.tid, pg.id])).rows[0];
        const id = old?.id ?? randomUUID();
        const { data, keyVersion } = d.vault.encrypt(pg.access_token, `${st.tid}:${id}`);
        if (old) await d.adminPool.query(`UPDATE connections SET secret_enc=$2, key_version=$3, label=$4, status='connected', last_error=NULL, updated_at=now() WHERE id=$1`, [id, data, keyVersion, pg.name.slice(0, 120)]);
        else await d.adminPool.query(`INSERT INTO connections (id, tenant_id, kind, provider, label, status, secret_enc, key_version, config, external_account_id, created_by) VALUES ($1,$2,'other','facebook_page',$3,'connected',$4,$5,'{}',$6,$7)`,
          [id, st.tid, pg.name.slice(0, 120), data, keyVersion, pg.id, st.uid]);
        await audit(d.adminPool, st.tid, st.uid, 'leads.facebook_page_connect', 'connection', id, { pageId: pg.id });
        added++;
      }
      return reply.redirect(backTo(`fb=ok&pages=${added}&taken=${taken}&failed=${failed}`));
    } catch (e) {
      req.log.warn({ code: (e as AppError).code }, 'facebook pages connect failed');
      return reply.redirect(backTo('fb=error'));
    }
  });
}

/**
 * Meta's "leadgen" webhook (object "page"), already signature-checked by the Meta webhook route: for each lead, the
 * business that connected the Page, the lead's answers read with the Page's token, handed to the Leads app (buffered
 * by core when the app or its database is down, P28). A Page nobody connected (or whose business turned Leads off) is ignored.
 */
export async function handleLeadgen(d: LeadsPublicDeps, body: unknown): Promise<{ handled: number; ignored: number }> {
  const out = { handled: 0, ignored: 0 };
  const entries = (body as { entry?: { changes?: { field?: string; value?: Record<string, unknown> }[] }[] })?.entry ?? [];
  const fetchImpl = d.metaFetch ?? fetch;
  for (const e of entries.slice(0, 50)) for (const ch of (e.changes ?? []).slice(0, 50)) {
    if (ch.field !== 'leadgen' || !ch.value) continue;
    const v = ch.value;
    const pageId = String(v.page_id ?? ''), leadgenId = String(v.leadgen_id ?? '');
    if (!/^\d{3,25}$/.test(pageId) || !/^\d{3,30}$/.test(leadgenId)) { out.ignored++; continue; }
    const conn = (await d.adminPool.query<{ id: string; tenant_id: string; label: string | null; secret_enc: Buffer | null; key_version: number }>(
      `SELECT id, tenant_id, label, secret_enc, key_version FROM connections WHERE kind='other' AND provider='facebook_page' AND external_account_id=$1 AND status='connected' ORDER BY created_at LIMIT 1`, [pageId])).rows[0];
    if (!conn || !conn.secret_enc || !(await d.gate.has(conn.tenant_id, 'leads'))) { out.ignored++; continue; }
    let fieldData: { name: string; values?: unknown[] }[] | null = null, createdTime: string | null = null, error: string | null = null;
    try {
      const token = d.vault.decrypt(conn.secret_enc, conn.key_version, `${conn.tenant_id}:${conn.id}`);
      const lead = await getJson<{ field_data?: { name: string; values?: unknown[] }[]; created_time?: string }>(fetchImpl,
        `${graph(d.facebook)}/${leadgenId}?fields=created_time,field_data,form_id,ad_id&access_token=${encodeURIComponent(token)}`);
      fieldData = lead.field_data ?? []; createdTime = lead.created_time ?? null;
    } catch (x) {
      error = x instanceof AppError ? x.message : 'Facebook did not answer';
      await d.adminPool.query(`UPDATE connections SET last_error=$2, last_checked_at=now() WHERE id=$1`, [conn.id, error.slice(0, 200)]);
    }
    await deliver(d, conn.tenant_id, 'leads', 'facebook_lead', { pageId, pageName: conn.label, leadgenId, formId: v.form_id ? String(v.form_id) : null, createdTime, fieldData, error });
    out.handled++;
  }
  return out;
}

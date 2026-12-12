import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type Pool } from '@crm/db';
import { AppError, SecretVault, badRequest, notFound } from '@crm/shared';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import { requirePerm } from '../identity/guards.js';
import { audit } from '../common/helpers.js';

/** Azure OpenAI endpoints a connection may use (SSRF guard; the AI app checks the same before calling). */
const AZURE_HOST = /^[a-z0-9][a-z0-9-]{0,62}\.(openai\.azure\.com|cognitiveservices\.azure\.com)$/;
export function isAllowedAzureEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && AZURE_HOST.test(u.hostname) && (u.pathname === '/' || u.pathname === '');
  } catch { return false; }
}


const PROVIDERS = {
  payment: ['razorpay'],
  ai: ['openai', 'gemini', 'anthropic', 'azure_openai', 'openrouter'],
  whatsapp: ['meta_whatsapp'],
  sms: [], email: [], logistics: [], accounting: [], erp: [], other: []
} as const;

const body = z.object({
  kind: z.enum(['payment', 'ai', 'whatsapp']),
  provider: z.string().min(2).max(40),
  label: z.string().trim().max(100).optional(),
  secrets: z.record(z.string().min(1).max(64), z.string().min(1).max(4000)).refine((o) => Object.keys(o).length > 0 && Object.keys(o).length <= 10, 'Provide 1-10 secret values'),
  config: z.record(z.string(), z.union([z.string().max(500), z.number(), z.boolean()])).default({})
}).strict();

const PUBLIC = 'id, kind, provider, label, status, config, external_account_id, last_checked_at, last_error, created_at, disconnected_at';

/** Credential vault endpoints. Secrets go in (encrypted, bound to tenant+connection) and NEVER come back out. */
/** OpenRouter's "Connect" window (OAuth PKCE): the browser brings back a one-time code; core swaps it for the key. */
const OPENROUTER_KEYS = 'https://openrouter.ai/api/v1/auth/keys';
const openRouterBody = z.object({
  code: z.string().trim().min(8).max(500),
  codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  model: z.string().regex(/^[A-Za-z0-9._:\/-]{1,100}$/).default('openrouter/auto')
}).strict();

export async function connectionRoutes(app: FastifyInstance, pool: Pool, vault: SecretVault, gate: EntitlementGate, fetchImpl: typeof fetch = fetch): Promise<void> {
  async function create(tid: string, sub: string, b: z.infer<typeof body>) {
    if (!(PROVIDERS[b.kind] as readonly string[]).includes(b.provider)) throw badRequest(`Unsupported provider '${b.provider}' for ${b.kind}`);
    const app_ = ({ ai: 'ai', payment: 'payments', whatsapp: 'whatsapp' } as const)[b.kind];
    if (!(await gate.has(tid, app_))) throw new AppError(403, 'app_not_subscribed', 'Add this app first (Apps page).');
    const id = randomUUID();
    return withTenant(pool, tid, async (c) => {
      if (b.kind === 'ai') {
        // BYOAI: strict shape so a bad/odd connection can't reach the gateway; tenant-supplied endpoints are allow-listed (SSRF)
        const key = b.secrets.apiKey;
        if (Object.keys(b.secrets).length !== 1 || !key || key.length < 10) throw badRequest('AI connections need exactly one secret: apiKey');
        const model = b.config.model;
        if (typeof model !== 'string' || !/^[A-Za-z0-9._:\/-]{1,100}$/.test(model)) throw badRequest('config.model is required (the model name your provider gives you)');
        if (b.provider === 'azure_openai') {
          if (typeof b.config.endpoint !== 'string' || !isAllowedAzureEndpoint(b.config.endpoint)) throw badRequest('config.endpoint must be your https://<resource>.openai.azure.com address');
          if (typeof b.config.deployment !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(b.config.deployment)) throw badRequest('config.deployment is required for Azure OpenAI');
          if (typeof b.config.apiVersion !== 'string' || !/^\d{4}-\d{2}-\d{2}(-preview)?$/.test(b.config.apiVersion)) throw badRequest('config.apiVersion is required for Azure OpenAI (e.g. 2024-10-21)');
        } else if (b.config.endpoint !== undefined) throw badRequest('config.endpoint is only for Azure OpenAI');
        const hasPrimary = (await c.query(`SELECT 1 FROM connections WHERE kind='ai' AND status<>'disconnected' AND COALESCE(config->>'role','primary')='primary'`)).rowCount;
        const role = b.config.role ?? (hasPrimary ? 'standby' : 'primary'); // a 2nd provider is never used silently: the tenant must opt in
        if (!['primary', 'fallback', 'standby'].includes(String(role))) throw badRequest('config.role must be primary, fallback or standby');
        if (role === 'primary' && hasPrimary) await c.query(`UPDATE connections SET config = config || '{"role":"standby"}' WHERE kind='ai' AND status<>'disconnected' AND COALESCE(config->>'role','primary')='primary'`);
        b.config.role = role as string;
      }
      const { data, keyVersion } = vault.encrypt(JSON.stringify(b.secrets), `${tid}:${id}`); // AAD: ciphertext can't be moved to another tenant/row
      const r = (await c.query(
        `INSERT INTO connections (id, tenant_id, kind, provider, label, status, secret_enc, key_version, config, created_by)
         VALUES ($1,$2,$3,$4,$5,'connected',$6,$7,$8,$9) RETURNING ${PUBLIC}`,
        [id, tid, b.kind, b.provider, b.label ?? null, data, keyVersion, JSON.stringify(b.config), sub])).rows[0];
      await audit(c, tid, sub, 'connection.create', 'connection', id, { kind: b.kind, provider: b.provider }); // never log secrets
      return r;
    });
  }

  app.post('/v1/connections', { preHandler: requirePerm('integration.manage') }, async (req, reply) =>
    reply.status(201).send(await create(req.user.tid, req.user.sub, body.parse(req.body))));

  // "Connect with OpenRouter": the subscriber signs in at OpenRouter and presses Allow; nothing is typed in One.
  // The browser made the PKCE pair and brings back the one-time code (valid 10 minutes); the key itself never reaches the browser.
  app.post('/v1/connections/ai/openrouter', { preHandler: requirePerm('integration.manage') }, async (req, reply) => {
    const b = openRouterBody.parse(req.body);
    if (!(await gate.has(req.user.tid, 'ai'))) throw new AppError(403, 'app_not_subscribed', 'Add this app first (Apps page).');
    const res = await fetchImpl(OPENROUTER_KEYS, { method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
      body: JSON.stringify({ code: b.code, code_verifier: b.codeVerifier, code_challenge_method: 'S256' }), signal: AbortSignal.timeout(15_000) })
      .catch(() => { throw new AppError(502, 'openrouter_unavailable', 'OpenRouter did not answer. Try again in a minute.'); });
    const j = await res.json().catch(() => ({})) as { key?: unknown };
    if (res.status === 400 || res.status === 403) throw new AppError(400, 'openrouter_code_invalid', 'That OpenRouter sign-in expired or was already used. Press "Connect with OpenRouter" again.');
    if (!res.ok || typeof j.key !== 'string' || j.key.length < 10 || j.key.length > 4000) throw new AppError(502, 'openrouter_failed', 'OpenRouter did not give a key. Try again.');
    return reply.status(201).send(await create(req.user.tid, req.user.sub, { kind: 'ai', provider: 'openrouter', label: 'OpenRouter', secrets: { apiKey: j.key }, config: { model: b.model } }));
  });

  app.get('/v1/connections', { preHandler: requirePerm('integration.manage') }, async (req) => ({
    data: await withTenant(pool, req.user.tid, async (c) => (await c.query(`SELECT ${PUBLIC} FROM connections ORDER BY created_at DESC`)).rows)
  }));

  // Disconnect = revoke: the stored secret is destroyed and the webhook endpoint stops accepting calls.
  app.delete('/v1/connections/:id', { preHandler: requirePerm('integration.manage') }, async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    await withTenant(pool, req.user.tid, async (c) => {
      const r = await c.query(`UPDATE connections SET secret_enc=NULL, status='disconnected', disconnected_at=now() WHERE id=$1 AND status<>'disconnected' RETURNING id`, [id]);
      if (!r.rowCount) throw notFound('Connection not found');
      await audit(c, req.user.tid, req.user.sub, 'connection.disconnect', 'connection', id);
    });
    return reply.status(204).send();
  });
}

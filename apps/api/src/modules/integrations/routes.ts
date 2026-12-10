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
  payment: ['razorpay', 'cashfree', 'payu'],
  ai: ['openai', 'gemini', 'anthropic', 'azure_openai'],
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

/** What each payment gateway needs (Razorpay's keys stay optional for older connections made with only a webhook secret). */
const PAYMENT_SECRETS = {
  razorpay: { required: ['webhookSecret'], optional: ['keyId', 'keySecret'] },
  cashfree: { required: ['clientId', 'clientSecret'], optional: [] },             // Cashfree signs webhooks with the client secret
  payu: { required: ['clientId', 'clientSecret', 'merchantId', 'merchantKey'], optional: ['salt'] }
} as const satisfies Record<string, { required: readonly string[]; optional: readonly string[] }>;

const PUBLIC = 'id, kind, provider, label, status, config, external_account_id, last_checked_at, last_error, created_at, disconnected_at';

/** Credential vault endpoints. Secrets go in (encrypted, bound to tenant+connection) and NEVER come back out. */
export async function connectionRoutes(app: FastifyInstance, pool: Pool, vault: SecretVault, gate: EntitlementGate): Promise<void> {
  app.post('/v1/connections', { preHandler: requirePerm('integration.manage') }, async (req, reply) => {
    const b = body.parse(req.body);
    if (!(PROVIDERS[b.kind] as readonly string[]).includes(b.provider)) throw badRequest(`Unsupported provider '${b.provider}' for ${b.kind}`);
    const app_ = ({ ai: 'ai', payment: 'payments', whatsapp: 'whatsapp' } as const)[b.kind];
    if (!(await gate.has(req.user.tid, app_))) throw new AppError(403, 'app_not_subscribed', 'Add this app first (Apps page).');
    if (b.kind === 'payment') {
      // each gateway's keys, and nothing else (a typo in a key name would otherwise only show up when a link fails)
      const need: { required: readonly string[]; optional: readonly string[] } = PAYMENT_SECRETS[b.provider as keyof typeof PAYMENT_SECRETS];
      const extra = Object.keys(b.secrets).filter((k) => !need.required.includes(k) && !need.optional.includes(k));
      const missing = need.required.filter((k) => !b.secrets[k]);
      if (missing.length || extra.length) throw badRequest(`${b.provider} needs: ${need.required.join(', ')}${need.optional.length ? ` (optional: ${need.optional.join(', ')})` : ''}`);
      if (b.config.mode !== undefined && b.config.mode !== 'test' && b.config.mode !== 'live') throw badRequest('config.mode must be test or live');
    }
    const id = randomUUID();
    const row = await withTenant(pool, req.user.tid, async (c) => {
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
      const { data, keyVersion } = vault.encrypt(JSON.stringify(b.secrets), `${req.user.tid}:${id}`); // AAD: ciphertext can't be moved to another tenant/row
      const r = (await c.query(
        `INSERT INTO connections (id, tenant_id, kind, provider, label, status, secret_enc, key_version, config, created_by)
         VALUES ($1,$2,$3,$4,$5,'connected',$6,$7,$8,$9) RETURNING ${PUBLIC}`,
        [id, req.user.tid, b.kind, b.provider, b.label ?? null, data, keyVersion, JSON.stringify(b.config), req.user.sub])).rows[0];
      await audit(c, req.user.tid, req.user.sub, 'connection.create', 'connection', id, { kind: b.kind, provider: b.provider }); // never log secrets
      return r;
    });
    return reply.status(201).send(row);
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

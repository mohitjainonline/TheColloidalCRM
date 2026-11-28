import { withTenant, type Pool } from '@crm/db';
import type { SecretVault } from '@crm/shared';
import { PROVIDERS } from './providers.js';
import { AiError, type AiConnectionRef, type AiProviderId, type AiRequest, type AiResponse, type AiUsage, type FetchLike } from './types.js';

export interface AiCallContext { tenantId: string; userId: string | null; feature: string }
export interface AiResult extends AiResponse { provider: AiProviderId; connectionId: string; fallbackUsed: boolean }
export interface AiLimits { perMinute: number; dailyRequests: number; dailyTokens: number }

export const DEFAULT_LIMITS: AiLimits = { perMinute: 20, dailyRequests: 500, dailyTokens: 500_000 };
// Only these failures may move to the tenant's explicitly configured fallback. Bad requests, safety blocks and our own
// quota errors must NOT be retried elsewhere (that would just send the same content to a second provider).
const FALLBACK_ELIGIBLE = new Set(['auth', 'rate_limited', 'timeout', 'provider_error']);

export interface GatewayDeps {
  pool: Pool;
  vault: SecretVault;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Provider-neutral AI gateway (BYOAI). Per request it:
 *   1. resolves the TENANT's own connection(s)       (no connection => not_configured, nothing is called)
 *   2. enforces tenant rate / daily limits           (DB counted, so it holds across instances)
 *   3. decrypts the key server-side only             (AAD binds the ciphertext to tenant+connection)
 *   4. calls the provider with a timeout and one retry for transient failures
 *   5. falls back ONLY to a connection the tenant marked role=fallback, and only for eligible errors
 *   6. logs metadata (tokens, latency, status): never prompts, answers or keys
 * Callers pass only the data a feature needs; the gateway itself never stores content.
 */
export class AiGateway {
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly d: GatewayDeps) {
    this.fetchImpl = d.fetchImpl ?? fetch;
    this.timeoutMs = d.timeoutMs ?? 30_000;
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async complete(ctx: AiCallContext, req: AiRequest): Promise<AiResult> {
    const { candidates, limits } = await this.load(ctx.tenantId);
    if (!candidates.length) throw new AiError('not_configured', 'AI is not configured: connect your AI provider first');
    await this.enforceLimits(ctx.tenantId, limits);
    return this.run(ctx, candidates.map((c) => c.build()), req);
  }

  /** Test a specific connection (used by the "test connection" button). */
  async test(tenantId: string, userId: string | null, connectionId: string): Promise<{ ok: boolean; code?: string; message?: string; model?: string }> {
    const conn = await this.loadOne(tenantId, connectionId);
    if (!conn) throw new AiError('not_configured', 'Connection not found');
    try {
      const r = await this.run({ tenantId, userId, feature: 'connection_test' }, [conn.build()], { messages: [{ role: 'user', content: 'Reply with the single word OK.' }], maxOutputTokens: 16 }, true);
      return { ok: true, model: r.model };
    } catch (e) {
      if (e instanceof AiError) return { ok: false, code: e.code, message: e.message };
      throw e;
    }
  }

  // ------------------------------------------------------------------ internals
  private async run(ctx: AiCallContext, chain: AiConnectionRef[], req: AiRequest, isTest = false): Promise<AiResult> {
    let last: AiError | undefined;
    for (let i = 0; i < chain.length; i++) {
      const conn = chain[i]!;
      for (let attempt = 0; attempt < 2; attempt++) {
        const started = Date.now();
        try {
          const r = await PROVIDERS[conn.provider].call(conn, req, this.fetchImpl, this.timeoutMs);
          await this.record(ctx, conn, r.model, r.usage, 'ok', null, Date.now() - started);
          if (isTest) await this.health(ctx.tenantId, conn.id, 'connected', null);
          return { ...r, provider: conn.provider, connectionId: conn.id, fallbackUsed: i > 0 };
        } catch (e) {
          const err = e instanceof AiError ? e : new AiError('provider_error', 'Unexpected AI error');
          last = err;
          await this.record(ctx, conn, conn.config.model, { inputTokens: null, outputTokens: null }, 'error', err.code, Date.now() - started);
          if (err.code === 'auth') await this.health(ctx.tenantId, conn.id, 'error', 'The AI provider rejected the API key'); // stop hammering a bad key
          const transient = err.code === 'timeout' || err.code === 'provider_error';
          if (transient && attempt === 0 && !isTest) { await this.sleep(400); continue; } // one retry for transient failures
          break;
        }
      }
      if (!last || !FALLBACK_ELIGIBLE.has(last.code)) break;
    }
    throw last ?? new AiError('provider_error', 'AI request failed');
  }

  private async load(tenantId: string) {
    return withTenant(this.d.pool, tenantId, async (c) => {
      const rows = (await c.query<{ id: string; provider: AiProviderId; secret_enc: Buffer; key_version: number; config: AiConnectionRef['config'] }>(
        `SELECT id, provider, secret_enc, key_version, config FROM connections
          WHERE kind='ai' AND status='connected' AND secret_enc IS NOT NULL ORDER BY created_at, id`)).rows;
      const settings = (await c.query<{ settings: { aiLimits?: Partial<AiLimits> } }>('SELECT settings FROM tenants WHERE id=$1', [tenantId])).rows[0]?.settings ?? {};
      const mk = (r: (typeof rows)[number]) => ({ role: r.config?.role ?? 'primary', build: (): AiConnectionRef => this.toRef(tenantId, r) });
      const all = rows.map(mk);
      const primary = all.find((x) => x.role === 'primary');
      const fallbacks = all.filter((x) => x.role === 'fallback');
      // explicit policy: a fallback is used only if the tenant created one and a primary exists
      const candidates = primary ? [primary, ...fallbacks] : [];
      return { candidates, limits: { ...DEFAULT_LIMITS, ...(settings.aiLimits ?? {}) } };
    });
  }

  private async loadOne(tenantId: string, id: string) {
    return withTenant(this.d.pool, tenantId, async (c) => {
      const r = (await c.query<{ id: string; provider: AiProviderId; secret_enc: Buffer | null; key_version: number; config: AiConnectionRef['config'] }>(
        `SELECT id, provider, secret_enc, key_version, config FROM connections WHERE id=$1 AND kind='ai' AND secret_enc IS NOT NULL AND status<>'disconnected'`, [id])).rows[0];
      return r ? { build: () => this.toRef(tenantId, r as typeof r & { secret_enc: Buffer }) } : undefined;
    });
  }

  private toRef(tenantId: string, r: { id: string; provider: AiProviderId; secret_enc: Buffer | null; key_version: number; config: AiConnectionRef['config'] }): AiConnectionRef {
    try {
      const secrets = JSON.parse(this.d.vault.decrypt(r.secret_enc!, r.key_version, `${tenantId}:${r.id}`)) as { apiKey?: string };
      if (!secrets.apiKey) throw new Error('no key');
      return { id: r.id, provider: r.provider, secrets: { apiKey: secrets.apiKey }, config: r.config };
    } catch {
      throw new AiError('provider_error', 'The stored AI credentials could not be read; reconnect your AI provider'); // no detail on purpose
    }
  }

  private async enforceLimits(tenantId: string, lim: AiLimits): Promise<void> {
    const u = await withTenant(this.d.pool, tenantId, async (c) =>
      (await c.query<{ per_min: number; day_req: number; day_tokens: string }>(
        `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 minute')::int AS per_min,
                count(*)::int AS day_req,
                COALESCE(SUM(COALESCE(input_tokens,0) + COALESCE(output_tokens,0)),0)::text AS day_tokens
           FROM ai_usage_log WHERE created_at > now() - interval '24 hours' AND feature <> 'connection_test'`)).rows[0]!);
    if (u.per_min >= lim.perMinute) throw new AiError('quota_exceeded', 'AI request rate limit reached for your workspace; try again in a minute', true);
    if (u.day_req >= lim.dailyRequests) throw new AiError('quota_exceeded', 'Daily AI request limit reached for your workspace');
    if (Number(u.day_tokens) >= lim.dailyTokens) throw new AiError('quota_exceeded', 'Daily AI token limit reached for your workspace');
  }

  private async record(ctx: AiCallContext, conn: AiConnectionRef, model: string, usage: AiUsage, status: 'ok' | 'error', code: string | null, ms: number): Promise<void> {
    try { // metadata only. Logging problems must never fail the user's request
      await withTenant(this.d.pool, ctx.tenantId, (c) => c.query(
        `INSERT INTO ai_usage_log (tenant_id, connection_id, feature, model, input_tokens, output_tokens, latency_ms, status, error_code, user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [ctx.tenantId, conn.id, ctx.feature, model, usage.inputTokens, usage.outputTokens, ms, status, code, ctx.userId]));
    } catch { /* intentionally ignored */ }
  }

  private async health(tenantId: string, connectionId: string, status: 'connected' | 'error', error: string | null): Promise<void> {
    try {
      await withTenant(this.d.pool, tenantId, (c) => c.query(
        `UPDATE connections SET status=$2, last_error=$3, last_checked_at=now() WHERE id=$1 AND status<>'disconnected'`, [connectionId, status, error]));
    } catch { /* ignored */ }
  }
}

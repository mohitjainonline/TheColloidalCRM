import { uuidv7, type CoreClient, type Records, type StoreManager } from '@crm/app-sdk';
import { PROVIDERS } from './providers.js';
import { AiError, type AiConnectionRef, type AiProviderId, type AiRequest, type AiResponse, type AiUsage, type FetchLike } from './types.js';

export interface AiCallContext { tenantId: string; userId: string | null; feature: string }
export interface AiResult extends AiResponse { provider: AiProviderId; connectionId: string; fallbackUsed: boolean }
export interface AiLimits { perMinute: number; dailyRequests: number; dailyTokens: number }

export const DEFAULT_LIMITS: AiLimits = { perMinute: 20, dailyRequests: 500, dailyTokens: 500_000 };
// Only these failures may move to the workspace's explicitly configured fallback. Bad requests, safety blocks and our own
// quota errors must NOT be retried elsewhere (that would just send the same content to a second provider).
const FALLBACK_ELIGIBLE = new Set(['auth', 'rate_limited', 'timeout', 'provider_error']);

export interface GatewayDeps { core: CoreClient; stores: StoreManager; fetchImpl?: FetchLike; timeoutMs?: number; sleep?: (ms: number) => Promise<void> }

/**
 * Provider-neutral AI gateway (BYOAI). Per request it:
 *   1. gets the WORKSPACE's own connection(s) from core's vault   (none => not_configured, nothing is called)
 *   2. enforces the workspace's rate / daily limits                (counted in this app's store, so it holds across instances)
 *   3. calls the provider with a timeout and one retry for transient failures
 *   4. falls back ONLY to a connection the workspace marked role=fallback, and only for eligible errors
 *   5. logs metadata (tokens, latency, status): never prompts, answers or keys
 *   6. tells core when a provider rejects a key, so the key stops being used until it is fixed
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
    return this.run(ctx, candidates, req);
  }

  /** Test a specific connection (the "test connection" button); also a key marked as rejected before, once it is fixed. */
  async test(tenantId: string, userId: string | null, connectionId: string): Promise<{ ok: boolean; code?: string; message?: string; model?: string }> {
    const [c] = await this.d.core.connections.list(tenantId, 'ai', connectionId, { includeErrored: true });
    if (!c) throw new AiError('not_configured', 'Connection not found');
    try {
      const r = await this.run({ tenantId, userId, feature: 'connection_test' }, [this.toRef(c)], { messages: [{ role: 'user', content: 'Reply with the single word OK.' }], maxOutputTokens: 16 }, true);
      return { ok: true, model: r.model };
    } catch (e) {
      if (e instanceof AiError) return { ok: false, code: e.code, message: e.message };
      throw e;
    }
  }

  /** The workspace's limits (defaults, overridden per workspace in core) and its last 24 hours. */
  async status(tenantId: string) {
    const [conns, ws] = await Promise.all([this.d.core.connections.list(tenantId, 'ai'), this.d.core.workspace.get(tenantId)]);
    const primary = conns.find((x) => ((x.config.role as string | undefined) ?? 'primary') === 'primary');
    const usage = await (await this.d.stores.forTenant(tenantId)).records(({ rec }) => usageSince(rec, new Date(Date.now() - 86_400_000)));
    return {
      configured: !!primary,   // when false the UI must show AI features as "not configured" (no platform-owned AI is offered)
      provider: primary?.provider ?? null, model: (primary?.config.model as string | undefined) ?? null,
      fallbackConfigured: conns.some((x) => x.config.role === 'fallback'),
      limits: { ...DEFAULT_LIMITS, ...(ws.settings.aiLimits ?? {}) }, last24h: usage
    };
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
    const [rows, ws] = await Promise.all([this.d.core.connections.list(tenantId, 'ai'), this.d.core.workspace.get(tenantId)]);
    const all = rows.map((r) => ({ role: (r.config.role as string | undefined) ?? 'primary', r }));
    const primary = all.find((x) => x.role === 'primary');
    const fallbacks = all.filter((x) => x.role === 'fallback');
    // explicit policy: a fallback is used only if the workspace created one and a primary exists
    const candidates = primary ? [primary, ...fallbacks].map((x) => this.toRef(x.r)) : [];
    return { candidates, limits: { ...DEFAULT_LIMITS, ...(ws.settings.aiLimits ?? {}) } as AiLimits };
  }

  private toRef(r: { id: string; provider: string; secrets: Record<string, string>; config: Record<string, unknown> }): AiConnectionRef {
    if (!r.secrets.apiKey) throw new AiError('provider_error', 'The stored AI credentials could not be read; reconnect your AI provider'); // no detail on purpose
    return { id: r.id, provider: r.provider as AiProviderId, secrets: { apiKey: r.secrets.apiKey }, config: r.config as AiConnectionRef['config'] };
  }

  private async enforceLimits(tenantId: string, lim: AiLimits): Promise<void> {
    const now = Date.now();
    const u = await (await this.d.stores.forTenant(tenantId)).records(async ({ rec }) => ({
      per_min: await rec.count('usage', { created_at: { gt: new Date(now - 60_000) }, feature: { ne: 'connection_test' } }),
      ...(await usageSince(rec, new Date(now - 86_400_000)).then((x) => ({ day_req: x.requests, day_tokens: x.tokens })))
    }));
    if (u.per_min >= lim.perMinute) throw new AiError('quota_exceeded', 'AI request rate limit reached for your workspace; try again in a minute', true);
    if (u.day_req >= lim.dailyRequests) throw new AiError('quota_exceeded', 'Daily AI request limit reached for your workspace');
    if (Number(u.day_tokens) >= lim.dailyTokens) throw new AiError('quota_exceeded', 'Daily AI token limit reached for your workspace');
  }

  private async record(ctx: AiCallContext, conn: AiConnectionRef, model: string, usage: AiUsage, status: 'ok' | 'error', code: string | null, ms: number): Promise<void> {
    try { // metadata only. Logging problems must never fail the person's request
      await (await this.d.stores.forTenant(ctx.tenantId)).records(({ rec }) => rec.insert('usage', {
        id: uuidv7(), connection_id: conn.id, feature: ctx.feature, model, input_tokens: usage.inputTokens, output_tokens: usage.outputTokens,
        latency_ms: ms, status, error_code: code, user_id: ctx.userId ?? null, created_at: new Date() }));
    } catch { /* intentionally ignored */ }
  }

  private async health(tenantId: string, connectionId: string, status: 'connected' | 'error', error: string | null): Promise<void> {
    try { await this.d.core.connections.health(tenantId, connectionId, status, error); } catch { /* ignored */ }
  }
}

/** Requests, tokens (input + output) and errors since a time, connection tests left out. The same on every engine. */
export async function usageSince(rec: Records, since: Date): Promise<{ requests: number; tokens: number; errors: number }> {
  const w = { created_at: { gt: since }, feature: { ne: 'connection_test' } };
  const [requests, input, output, errors] = await Promise.all([rec.count('usage', w), rec.sum('usage', 'input_tokens', w), rec.sum('usage', 'output_tokens', w), rec.count('usage', { ...w, status: 'error' })]);
  return { requests, tokens: Number(input) + Number(output), errors };
}

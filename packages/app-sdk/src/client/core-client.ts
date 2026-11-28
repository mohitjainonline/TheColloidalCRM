import { HttpError } from '../errors.js';
import { signToken, type KeyInput } from '../auth/tokens.js';
import type { OutgoingEvent } from '../events/outbox.js';
import type { StoreConfig, StoreResolver } from '../store/types.js';

export interface CoreClientOptions {
  coreUrl: string;          // http://core:4000 on the internal network
  appSlug: string;
  privateKey: KeyInput;     // this app's service key; core holds the matching public key
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface CallOptions { tenantId: string; method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown; userId?: string }

/**
 * Everything an app asks of core: other apps' internal APIs (always routed through core, which checks permissions and
 * the tenant's entitlement), event publishing, and its store configuration.
 */
export class CoreClient {
  constructor(private readonly o: CoreClientOptions) {}

  /** Calls another app's internal API, e.g. call('inventory', '/reserve', { tenantId, method: 'POST', body }). */
  call<T = unknown>(targetApp: string, path: string, c: CallOptions): Promise<T> {
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(targetApp)) throw new Error(`bad app slug "${targetApp}"`);
    if (!path.startsWith('/')) throw new Error('path must start with "/"');
    return this.request<T>(`/internal/apps/${targetApp}${path}`, c.tenantId, c.method ?? 'GET', c.body, c.userId);
  }

  /** Hands a batch of one tenant's outbox events to core's event bus. */
  async publishEvents(events: OutgoingEvent[]): Promise<void> {
    const tenants = new Set(events.map((e) => e.tenantId));
    if (tenants.size !== 1) throw new Error('publishEvents takes events of exactly one tenant');
    await this.request('/internal/events', [...tenants][0]!, 'POST', { source: this.o.appSlug, events });
  }

  /** Where this tenant's data for this app lives (core decrypts the credentials from its vault). */
  storeConfig(tenantId: string): Promise<StoreConfig> {
    return this.request<StoreConfig>(`/internal/datastores/${this.o.appSlug}`, tenantId, 'GET');
  }

  private async request<T>(path: string, tenantId: string, method: string, body?: unknown, userId?: string): Promise<T> {
    const token = signToken(this.o.privateKey, { iss: `app:${this.o.appSlug}`, sub: `app:${this.o.appSlug}`, aud: 'core', tid: tenantId, uid: userId });
    let res: Response;
    try {
      res = await (this.o.fetch ?? fetch)(this.o.coreUrl.replace(/\/$/, '') + path, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000)
      });
    } catch {
      throw new HttpError(503, 'core_unavailable', 'The platform is not reachable right now. Try again in a moment.');
    }
    const text = await res.text();
    const json = text ? (() => { try { return JSON.parse(text) as unknown; } catch { return undefined; } })() : undefined;
    if (!res.ok) {
      const err = (json as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new HttpError(res.status, err?.code ?? 'upstream_error', err?.message ?? `Request to ${path} failed (${res.status})`);
    }
    return json as T;
  }
}

/** Store resolver backed by core, with a short cache so every request does not ask core again. */
export function coreResolver(client: CoreClient, ttlMs = 30_000): StoreResolver {
  const cache = new Map<string, { at: number; cfg: StoreConfig }>();
  return {
    async resolve(tenantId) {
      const hit = cache.get(tenantId);
      if (hit && Date.now() - hit.at < ttlMs) return hit.cfg;
      const cfg = await client.storeConfig(tenantId);
      cache.set(tenantId, { at: Date.now(), cfg });
      return cfg;
    }
  };
}

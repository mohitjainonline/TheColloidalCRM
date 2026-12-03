import { randomInt } from 'node:crypto';
import { AppError } from '@crm/shared';

/**
 * Meta's Graph API calls for WhatsApp Embedded Signup (P33): a business connects its own WhatsApp number from our
 * portal with Facebook's popup. Written from Meta's documented contract; re-check the CURRENT Meta docs (API version,
 * fields) before going live. Meta's error text is never passed on to people (it can carry ids and tokens).
 */
export interface MetaAppConfig { appId?: string; appSecret?: string; configId?: string; graphVersion: string }

export class MetaGraph {
  private readonly fetch: typeof fetch;
  constructor(private readonly c: MetaAppConfig, f?: typeof fetch) { this.fetch = f ?? fetch; }

  /** All three set = the "Connect with Facebook" button is offered. */
  get available(): boolean { return !!(this.c.appId && this.c.appSecret && this.c.configId); }
  publicConfig() { return { available: this.available, appId: this.available ? this.c.appId : undefined, configId: this.available ? this.c.configId : undefined, graphVersion: this.c.graphVersion }; }

  private async call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, o: { token?: string; query?: Record<string, string>; body?: unknown } = {}): Promise<T> {
    const u = new URL(`https://graph.facebook.com/${this.c.graphVersion}/${path}`);
    for (const [k, v] of Object.entries(o.query ?? {})) u.searchParams.set(k, v);
    let res: Response;
    try {
      res = await this.fetch(u, { method, headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.body ? { 'content-type': 'application/json' } : {}) },
        body: o.body ? JSON.stringify(o.body) : undefined, signal: AbortSignal.timeout(15_000) });
    } catch { throw new AppError(502, 'meta_unreachable', 'Could not reach Meta. Try again in a minute.'); }
    const data = await res.json().catch(() => ({})) as T & { error?: { code?: number; message?: string } };
    if (!res.ok || data.error) throw new MetaError(res.status, data.error?.code ?? 0);
    return data;
  }

  /** The popup's one-time code -> the business's own long-lived token for its WhatsApp account. */
  async exchangeCode(code: string): Promise<string> {
    try {
      const r = await this.call<{ access_token?: string }>('GET', 'oauth/access_token', { query: { client_id: this.c.appId!, client_secret: this.c.appSecret!, code } });
      if (!r.access_token) throw new MetaError(400, 0);
      return r.access_token;
    } catch (e) {
      if (e instanceof MetaError) throw new AppError(400, 'signup_code_invalid', 'Facebook did not confirm the connection (the code was used or expired). Please press "Connect with Facebook" again.');
      throw e;
    }
  }

  /** The numbers of a WhatsApp account, as THIS token sees them (proves the business gave us that account and number). */
  async phoneNumbers(token: string, wabaId: string): Promise<{ id: string; display_phone_number?: string; verified_name?: string }[]> {
    return (await this.call<{ data?: { id: string; display_phone_number?: string; verified_name?: string }[] }>('GET', `${wabaId}/phone_numbers`,
      { token, query: { fields: 'id,display_phone_number,verified_name' } })).data ?? [];
  }

  /** Our app receives this account's messages (Meta's "Subscribe webhooks"). */
  async subscribe(token: string, wabaId: string): Promise<void> { await this.call('POST', `${wabaId}/subscribed_apps`, { token }); }
  async unsubscribe(token: string, wabaId: string): Promise<void> { await this.call('DELETE', `${wabaId}/subscribed_apps`, { token }); }

  /** Turns the number on for the Cloud API, with a two-step verification PIN we keep (needed to register it again later). */
  async register(token: string, phoneNumberId: string, pin: string): Promise<void> {
    await this.call('POST', `${phoneNumberId}/register`, { token, body: { messaging_product: 'whatsapp', pin } });
  }
}

export class MetaError extends Error { constructor(readonly status: number, readonly code: number) { super(`meta error ${status}/${code}`); } }
export const newPin = () => String(randomInt(0, 1_000_000)).padStart(6, '0');

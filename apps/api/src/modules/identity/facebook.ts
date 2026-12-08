import { createHmac } from 'node:crypto';
import { AppError } from '@crm/shared';

/**
 * Sign in / sign up with Facebook. The browser gets a user access token from Facebook's login window (JS SDK, Facebook
 * Login for Business configuration META_LOGIN_CONFIG_ID); the server never trusts it as is: it asks Meta whether the
 * token is valid and was issued to OUR app (debug_token with the app token), then reads the person's id, name and
 * email with an appsecret_proof. Meta's error text is never passed on.
 */
export interface FacebookProfile { id: string; name: string | null; email: string | null }

export class FacebookLogin {
  private readonly fetch: typeof fetch;
  constructor(private readonly c: { appId?: string; appSecret?: string; configId?: string; graphVersion: string; ownApp?: boolean }, f?: typeof fetch) { this.fetch = f ?? fetch; }

  /** A separate login app needs its id and secret; the shared WhatsApp app also needs a Login for Business configuration. */
  get available(): boolean { return !!(this.c.appId && this.c.appSecret && (this.c.ownApp || this.c.configId)); }
  publicConfig() { return this.available ? { available: true, appId: this.c.appId, ...(this.c.configId ? { configId: this.c.configId } : { scope: 'public_profile,email' }), graphVersion: this.c.graphVersion } : { available: false }; }

  private async get<T>(path: string, query: Record<string, string>): Promise<T> {
    const u = new URL(`https://graph.facebook.com/${this.c.graphVersion}/${path}`);
    for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    let res: Response;
    try { res = await this.fetch(u, { signal: AbortSignal.timeout(10_000) }); }
    catch { throw new AppError(502, 'meta_unreachable', 'Could not reach Facebook. Try again in a minute.'); }
    const data = await res.json().catch(() => ({})) as T & { error?: unknown };
    if (!res.ok || data.error) throw new AppError(401, 'facebook_token_invalid', 'Facebook did not confirm your sign-in. Please try again.');
    return data;
  }

  /** The person behind a user access token, after checking with Meta that the token is valid and belongs to our app. */
  async profile(accessToken: string): Promise<FacebookProfile> {
    if (!this.available) throw new AppError(404, 'not_available', 'Signing in with Facebook is not available.');
    const d = (await this.get<{ data?: { app_id?: string; is_valid?: boolean; user_id?: string; type?: string } }>('debug_token',
      { input_token: accessToken, access_token: `${this.c.appId}|${this.c.appSecret}` })).data;
    if (!d?.is_valid || d.app_id !== this.c.appId || !d.user_id || (d.type && d.type !== 'USER'))
      throw new AppError(401, 'facebook_token_invalid', 'Facebook did not confirm your sign-in. Please try again.');
    const me = await this.get<{ id?: string; name?: string; email?: string }>('me', {
      fields: 'id,name,email', access_token: accessToken, appsecret_proof: createHmac('sha256', this.c.appSecret!).update(accessToken).digest('hex') });
    if (me.id !== d.user_id) throw new AppError(401, 'facebook_token_invalid', 'Facebook did not confirm your sign-in. Please try again.');
    return { id: me.id, name: me.name?.trim() || null, email: me.email?.trim().toLowerCase() || null };
  }
}

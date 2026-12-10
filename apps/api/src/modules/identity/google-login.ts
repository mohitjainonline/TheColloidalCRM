import { AppError } from '@crm/shared';

/**
 * Sign in / sign up with Google (Google Identity Services, "Sign in with Google" button). The browser gets an ID token
 * (a JWT signed by Google); the server never trusts it as is: Google's tokeninfo endpoint checks the signature and
 * expiry, and we require it to be issued by Google, FOR OUR CLIENT ID, with an email Google has verified. Only the
 * platform's OAuth client id is needed (the same client as Google Sheets; the ID token flow uses no client secret).
 */
/**
 * `emailOwned`: Google is the authority for this address, so it may be linked to an existing account with the same email
 * (a Gmail address, or a Google Workspace account whose hosted domain `hd` is the email's domain). Any other address can
 * be "verified" by Google once and later belong to someone else (e.g. an expired domain), so it is not linked.
 */
export interface GoogleProfile { id: string; name: string | null; email: string | null; emailOwned?: boolean }
const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

export class GoogleLogin {
  private readonly fetch: typeof fetch;
  constructor(private readonly c: { clientId?: string }, f?: typeof fetch) { this.fetch = f ?? fetch; }

  get available(): boolean { return !!this.c.clientId; }
  publicConfig() { return this.available ? { available: true, clientId: this.c.clientId } : { available: false }; }

  async profile(idToken: string): Promise<GoogleProfile> {
    if (!this.available) throw new AppError(404, 'not_available', 'Signing in with Google is not available.');
    const refused = () => new AppError(401, 'google_token_invalid', 'Google did not confirm your sign-in. Please try again.');
    let res: Response;
    try { res = await this.fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`, { signal: AbortSignal.timeout(10_000) }); }
    catch { throw new AppError(502, 'google_unreachable', 'Could not reach Google. Try again in a minute.'); }
    if (!res.ok) throw refused();
    const t = await res.json().catch(() => ({})) as { aud?: string; iss?: string; sub?: string; email?: string; email_verified?: string | boolean; exp?: string; name?: string; hd?: string };
    if (t.aud !== this.c.clientId || !ISSUERS.has(t.iss ?? '') || !t.sub || Number(t.exp ?? 0) * 1000 <= Date.now()) throw refused();
    const verified = t.email_verified === true || t.email_verified === 'true';
    const email = verified && t.email ? t.email.trim().toLowerCase() : null;
    const domain = email?.split('@')[1] ?? '';
    const emailOwned = !!email && (domain === 'gmail.com' || domain === 'googlemail.com' || (!!t.hd && t.hd.toLowerCase() === domain));
    return { id: t.sub, name: t.name?.trim() || null, email, emailOwned };
  }
}

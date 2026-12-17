import { randomUUID } from 'node:crypto';
import type { Pool } from '@crm/db';
import { AppError, SecretVault } from '@crm/shared';

/**
 * Google Sheets as an app's store (P22): connecting, and short-lived access for the app.
 *
 * - The person connects THEIR OWN Google account (Google's quota is per user, so one shared account would share one small
 *   limit across every workspace). Scope `drive.file` only: we can open only the spreadsheet we create, nothing else in
 *   their Drive.
 * - The refresh token stays in core's vault. An app never sees it; when it asks for its store it gets the spreadsheet id
 *   and an access token valid for up to an hour (refreshed by core, cached until 5 minutes before it ends).
 * - Disconnecting revokes the token at Google; the spreadsheet stays in the person's Drive, it is theirs.
 * Contract checked against Google's OAuth 2.0 for web server apps and the Sheets API v4 (re-check before launch).
 */
export const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const SHEETS_URL = 'https://sheets.googleapis.com/v4/spreadsheets';
const STATE_TTL_MS = 10 * 60_000;

/** What a Google sign-in is for: an app's spreadsheet, the product-photo folder, or the platform's backup folder (N13). */
export type OAuthPurpose = 'sheet' | 'drive_photos' | 'admin_backup';
export interface GoogleConfig { clientId?: string; clientSecret?: string; redirectUrl?: string }
interface SheetsSecret { refreshToken: string }
export interface SheetsAccess { spreadsheetId: string; accessToken: string; expiresAt: number }

export class GoogleSheets {
  private tokens = new Map<string, { accessToken: string; expiresAt: number }>();   // by data store id, in memory only
  private readonly fetch: typeof fetch;

  constructor(private d: { adminPool: Pool; vault: SecretVault; config: GoogleConfig; fetch?: typeof fetch; now?: () => number }) {
    this.fetch = d.fetch ?? fetch;
  }

  get enabled(): boolean { return !!(this.d.config.clientId && this.d.config.clientSecret && this.d.config.redirectUrl); }
  /** The public address the web app is served from (people are sent back there after Google). */
  get redirectOrigin(): string { return this.d.config.redirectUrl ?? ''; }

  /** Who started this connect and what for (to send the person back to the right page), without using the state up.
   *  Used or expired states too: finish*() refuses them; this only picks the page. */
  async peek(state: string): Promise<{ tenantId: string; appSlug: string; purpose: OAuthPurpose } | undefined> {
    const r = (await this.d.adminPool.query<{ tenant_id: string; app_slug: string; purpose: OAuthPurpose }>(`SELECT tenant_id, app_slug, purpose FROM oauth_states WHERE id=$1`, [state])).rows[0];
    return r && { tenantId: r.tenant_id, appSlug: r.app_slug, purpose: r.purpose };
  }
  private now() { return (this.d.now ?? Date.now)(); }
  private need() { if (!this.enabled) throw new AppError(503, 'google_not_configured', 'Google Sheets is not available on this server yet.'); }

  /** Step 1: where to send the person. `state` is single-use, tied to this workspace, person and app, valid 10 minutes. */
  async start(tenantId: string, userId: string, appSlug: string | null, purpose: OAuthPurpose = 'sheet'): Promise<{ url: string }> {
    this.need();
    const id = randomUUID();
    await this.d.adminPool.query(`INSERT INTO oauth_states (id, tenant_id, user_id, provider, app_slug, expires_at, purpose) VALUES ($1,$2,$3,'google',$4,$5,$6)`,
      [id, tenantId, userId, appSlug, new Date(this.now() + STATE_TTL_MS), purpose]);
    const q = new URLSearchParams({
      client_id: this.d.config.clientId!, redirect_uri: this.d.config.redirectUrl!, response_type: 'code', scope: GOOGLE_SCOPE,
      access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', state: id
    });
    return { url: `${AUTH_URL}?${q}` };
  }

  /** Step 2 (Google sends the browser back): check the state, exchange the code, make the spreadsheet, keep the token. */
  async finish(state: string, code: string, title: string): Promise<{ tenantId: string; userId: string; appSlug: string; spreadsheetId: string; spreadsheetUrl: string; refreshToken: string }> {
    this.need();
    const s = (await this.d.adminPool.query<{ tenant_id: string; user_id: string; app_slug: string }>(
      `UPDATE oauth_states SET used_at=now() WHERE id=$1 AND provider='google' AND used_at IS NULL AND expires_at > now() RETURNING tenant_id, user_id, app_slug`, [state])).rows[0];
    if (!s) throw new AppError(400, 'oauth_state_invalid', 'This link has expired or was already used. Start "Connect Google Sheet" again.');
    const tok = await this.token({ grant_type: 'authorization_code', code, redirect_uri: this.d.config.redirectUrl! });
    if (!tok.refresh_token) throw new AppError(400, 'google_no_refresh_token', 'Google did not give long-term access. Remove One from your Google account permissions and connect again.');
    if (!String(tok.scope ?? '').split(' ').includes(GOOGLE_SCOPE)) throw new AppError(400, 'google_scope_missing', 'Please allow One to create its spreadsheet in your Google Drive.');
    const sheet = await this.createSpreadsheet(tok.access_token, title);
    return { tenantId: s.tenant_id, userId: s.user_id, appSlug: s.app_slug, spreadsheetId: sheet.spreadsheetId, spreadsheetUrl: sheet.spreadsheetUrl, refreshToken: tok.refresh_token };
  }

  /** The new spreadsheet: one `_meta` tab (schema versions); each app adds its own tabs when it migrates (SDK). */
  private async createSpreadsheet(accessToken: string, title: string): Promise<{ spreadsheetId: string; spreadsheetUrl: string }> {
    const res = await this.fetch(SHEETS_URL, {
      method: 'POST', headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ properties: { title: title.slice(0, 100) }, sheets: [{
        properties: { sheetId: 1, title: '_meta', gridProperties: { rowCount: 100, columnCount: 4, frozenRowCount: 1 } },
        // schema versions of the apps using this spreadsheet (one row per applied migration; see the SDK's sheets-layout.ts)
        data: [{ startRow: 0, startColumn: 0, rowData: [{ values: ['app_prefix', 'version', 'name', 'applied_at'].map((v) => ({ userEnteredValue: { stringValue: v }, userEnteredFormat: { textFormat: { bold: true } } })) }] }]
      }] }),
      signal: AbortSignal.timeout(15_000)
    }).catch(() => { throw new AppError(502, 'google_unavailable', 'Google did not answer. Try again in a minute.'); });
    const j = await res.json().catch(() => ({})) as { spreadsheetId?: string; spreadsheetUrl?: string; error?: { errors?: { reason?: string }[]; status?: string; details?: { reason?: string }[] } };
    if (!res.ok || !j.spreadsheetId) {
      // Google's reason code only (never its text): tells us what to fix
      const reason = j.error?.details?.find((x) => x.reason)?.reason ?? j.error?.errors?.[0]?.reason ?? j.error?.status ?? String(res.status);
      if (reason === 'accessNotConfigured' || reason === 'SERVICE_DISABLED') throw new AppError(503, 'google_sheets_api_disabled', 'Google Sheets API is not enabled for this app in Google Cloud. Enable it, then connect again.');
      throw new AppError(502, 'google_sheet_failed', `Google did not create the spreadsheet (${reason}). Try again.`);
    }
    return { spreadsheetId: j.spreadsheetId, spreadsheetUrl: j.spreadsheetUrl ?? `https://docs.google.com/spreadsheets/d/${j.spreadsheetId}` };
  }

  private async token(form: Record<string, string>): Promise<{ access_token: string; expires_in: number; refresh_token?: string; scope?: string }> {
    const res = await this.fetch(TOKEN_URL, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.d.config.clientId!, client_secret: this.d.config.clientSecret!, ...form }).toString(),
      signal: AbortSignal.timeout(15_000)
    }).catch(() => { throw new AppError(502, 'google_unavailable', 'Google did not answer. Try again in a minute.'); });
    const j = await res.json().catch(() => ({})) as { access_token?: string; expires_in?: number; refresh_token?: string; scope?: string; error?: string };
    if (j.error === 'invalid_grant') throw new AppError(401, 'google_access_removed', 'Google access was removed or has expired. Connect the Google Sheet again.');
    if (!res.ok || !j.access_token) throw new AppError(502, 'google_token_failed', 'Google did not give access. Try again.');   // never echo Google's text
    return { access_token: j.access_token, expires_in: j.expires_in ?? 3600, refresh_token: j.refresh_token, scope: j.scope };
  }

  /**
   * The photo folder (product photos in the person's own Drive): check the state, exchange the code, create the folder
   * (drive.file: One can open only what it creates, nothing else in that Drive), keep the refresh token for the vault.
   */
  async finishDrive(state: string, code: string, folderName: string): Promise<{ tenantId: string; userId: string; folderId: string; folderUrl: string; refreshToken: string }> {
    this.need();
    const s = (await this.d.adminPool.query<{ tenant_id: string; user_id: string }>(
      `UPDATE oauth_states SET used_at=now() WHERE id=$1 AND provider='google' AND purpose='drive_photos' AND used_at IS NULL AND expires_at > now() RETURNING tenant_id, user_id`, [state])).rows[0];
    if (!s) throw new AppError(400, 'oauth_state_invalid', 'This link has expired or was already used. Start "Connect Google Drive" again.');
    const tok = await this.token({ grant_type: 'authorization_code', code, redirect_uri: this.d.config.redirectUrl! });
    if (!tok.refresh_token) throw new AppError(400, 'google_no_refresh_token', 'Google did not give lasting access. Please connect again and allow access.');
    if (!String(tok.scope ?? '').split(' ').includes(GOOGLE_SCOPE)) throw new AppError(400, 'google_scope_missing', 'Please allow One to create its photo folder in your Google Drive.');
    const res = await this.fetch('https://www.googleapis.com/drive/v3/files?fields=id,webViewLink', {
      method: 'POST', headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: folderName.slice(0, 200), mimeType: 'application/vnd.google-apps.folder' }), signal: AbortSignal.timeout(15_000)
    }).catch(() => { throw new AppError(502, 'google_unavailable', 'Google did not answer. Try again in a minute.'); });
    const j = await res.json().catch(() => ({})) as { id?: string; webViewLink?: string; error?: { errors?: { reason?: string }[]; status?: string } };
    if (!res.ok || !j.id) {
      // Google's reason code only (never its text): tells us what to fix
      const reason = j.error?.errors?.[0]?.reason ?? j.error?.status ?? String(res.status);
      if (reason === 'accessNotConfigured' || reason === 'SERVICE_DISABLED') throw new AppError(503, 'google_drive_api_disabled', 'Google Drive API is not enabled for this app in Google Cloud. Enable it, then connect again.');
      if (reason === 'storageQuotaExceeded') throw new AppError(507, 'drive_full', 'Your Google Drive is full. Free some space and connect again.');
      throw new AppError(502, 'google_folder_failed', `Google did not create the photo folder (${reason}). Try again.`);
    }
    return { tenantId: s.tenant_id, userId: s.user_id, folderId: j.id, folderUrl: j.webViewLink ?? `https://drive.google.com/drive/folders/${j.id}`, refreshToken: tok.refresh_token };
  }

  /**
   * N13: the platform owner's backup folder (One Admin → Backups). Same sign-in and callback; the state must be an
   * admin_backup one. Creates the folder "One Backups (encrypted)" (drive.file: One sees only what it creates).
   */
  async finishAdminDrive(state: string, code: string): Promise<{ userId: string; folderId: string; folderUrl: string; refreshToken: string }> {
    this.need();
    const s = (await this.d.adminPool.query<{ user_id: string }>(
      `UPDATE oauth_states SET used_at=now() WHERE id=$1 AND provider='google' AND purpose='admin_backup' AND used_at IS NULL AND expires_at > now() RETURNING user_id`, [state])).rows[0];
    if (!s) throw new AppError(400, 'oauth_state_invalid', 'This link has expired or was already used. Press "Connect Google Drive" again.');
    const tok = await this.token({ grant_type: 'authorization_code', code, redirect_uri: this.d.config.redirectUrl! });
    if (!tok.refresh_token) throw new AppError(400, 'google_no_refresh_token', 'Google did not give lasting access. Connect again and allow access.');
    if (!String(tok.scope ?? '').split(' ').includes(GOOGLE_SCOPE)) throw new AppError(400, 'google_scope_missing', 'Please allow One to create its backup folder in your Google Drive.');
    const res = await this.fetch('https://www.googleapis.com/drive/v3/files?fields=id,webViewLink', {
      method: 'POST', headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'One Backups (encrypted)', mimeType: 'application/vnd.google-apps.folder' }), signal: AbortSignal.timeout(15_000)
    }).catch(() => { throw new AppError(502, 'google_unavailable', 'Google did not answer. Try again in a minute.'); });
    const j = await res.json().catch(() => ({})) as { id?: string; webViewLink?: string; error?: { errors?: { reason?: string }[]; status?: string } };
    if (!res.ok || !j.id) {
      const reason = j.error?.errors?.[0]?.reason ?? j.error?.status ?? String(res.status);
      if (reason === 'accessNotConfigured' || reason === 'SERVICE_DISABLED') throw new AppError(503, 'google_drive_api_disabled', 'Google Drive API is not enabled for this app in Google Cloud.');
      throw new AppError(502, 'google_folder_failed', `Google did not create the backup folder (${reason}).`);
    }
    return { userId: s.user_id, folderId: j.id, folderUrl: j.webViewLink ?? `https://drive.google.com/drive/folders/${j.id}`, refreshToken: tok.refresh_token };
  }

  /** A fresh access token from a refresh token (Drive photos keep their own cache). */
  async refresh(refreshToken: string): Promise<{ accessToken: string; expiresAt: number }> {
    this.need();
    const t = await this.token({ grant_type: 'refresh_token', refresh_token: refreshToken });
    return { accessToken: t.access_token, expiresAt: this.now() + t.expires_in * 1000 };
  }
  /** Google forgets a refresh token (disconnect), best effort. */
  async revokeToken(refreshToken: string): Promise<void> {
    await this.fetch(`${REVOKE_URL}?${new URLSearchParams({ token: refreshToken })}`, { method: 'POST', signal: AbortSignal.timeout(10_000) }).catch(() => {});
  }
  get http(): typeof fetch { return this.fetch; }

  /** Sealed for the vault (bound to the workspace and the store row). */
  seal(tenantId: string, storeId: string, refreshToken: string) {
    return this.d.vault.encrypt(JSON.stringify({ refreshToken } satisfies SheetsSecret), `${tenantId}:${storeId}`);
  }

  /**
   * What an app gets for its Sheets store: the spreadsheet and an access token (never the refresh token). When Google says
   * access was removed, the store is marked "error" so people see it, and the app gets 503.
   */
  async access(tenantId: string, r: { id: string; database_name: string; secret_enc: Buffer; key_version: number }): Promise<SheetsAccess> {
    this.need();
    const hit = this.tokens.get(r.id);
    if (hit && hit.expiresAt - this.now() > 5 * 60_000) return { spreadsheetId: r.database_name, ...hit };
    const { refreshToken } = JSON.parse(this.d.vault.decrypt(r.secret_enc, r.key_version, `${tenantId}:${r.id}`)) as SheetsSecret;
    try {
      const t = await this.token({ grant_type: 'refresh_token', refresh_token: refreshToken });
      const fresh = { accessToken: t.access_token, expiresAt: this.now() + t.expires_in * 1000 };
      this.tokens.set(r.id, fresh);
      return { spreadsheetId: r.database_name, ...fresh };
    } catch (e) {
      if (e instanceof AppError && e.code === 'google_access_removed') {
        await this.d.adminPool.query(`UPDATE data_stores SET status='error', last_error=$2, last_checked_at=now() WHERE id=$1`, [r.id, 'Google access was removed. Connect the Google Sheet again.']);
        throw new AppError(503, 'datastore_unavailable', 'Google access to this app\'s spreadsheet was removed. Connect the Google Sheet again (Settings, Your database).');
      }
      throw e;
    }
  }

  /** Disconnect: Google forgets the grant; we forget the token. The spreadsheet stays in the person's Drive. */
  async revoke(tenantId: string, r: { id: string; secret_enc: Buffer | null; key_version: number | null }): Promise<void> {
    this.tokens.delete(r.id);
    if (!r.secret_enc || r.key_version === null) return;
    const { refreshToken } = JSON.parse(this.d.vault.decrypt(r.secret_enc, r.key_version, `${tenantId}:${r.id}`)) as SheetsSecret;
    await this.fetch(`${REVOKE_URL}?${new URLSearchParams({ token: refreshToken })}`, { method: 'POST', signal: AbortSignal.timeout(10_000) }).catch(() => {});   // best effort
  }
}

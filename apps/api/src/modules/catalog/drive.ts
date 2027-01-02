import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from '@crm/db';
import { AppError, type SecretVault } from '@crm/shared';
import type { GoogleSheets } from '../datastore/google.js';
import { audit } from '../common/helpers.js';

/**
 * Product photos live in the workspace's OWN Google Drive (owner's decision, 2026-12-11): One keeps no photo, only the
 * Drive file id. The workspace connects Google once (scope drive.file: One can open only the files it creates, nothing
 * else in that Drive); One creates the folder "One – Product photos – <business>" and uploads there. The refresh token is
 * in core's vault (a `connections` row: kind 'other', provider 'google_drive'); access tokens are kept in memory only.
 * A removed photo goes to the Drive trash (the owner can restore it there).
 */
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';

interface DriveConn { id: string; secret_enc: Buffer; key_version: number; config: { folderId?: string; folderUrl?: string; folderName?: string; folders?: Record<string, { id: string; name: string }> }; status: string; last_error: string | null }

export class DrivePhotos {
  private tokens = new Map<string, { accessToken: string; expiresAt: number }>();
  constructor(private d: { adminPool: Pool; vault: SecretVault; google: GoogleSheets }) {}

  get available(): boolean { return this.d.google.enabled; }

  private async conn(tenantId: string): Promise<DriveConn | undefined> {
    return (await this.d.adminPool.query<DriveConn>(
      `SELECT id, secret_enc, key_version, config, status, last_error FROM connections
        WHERE tenant_id=$1 AND kind='other' AND provider='google_drive' AND status <> 'disconnected' AND secret_enc IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`, [tenantId])).rows[0];
  }

  async status(tenantId: string): Promise<{ available: boolean; connected: boolean; folderUrl: string | null; folderName: string | null; error: string | null }> {
    const c = await this.conn(tenantId);
    return { available: this.available, connected: !!c && c.status === 'connected', folderUrl: c?.config.folderUrl ?? null, folderName: c?.config.folderName ?? null, error: c?.status === 'error' ? c.last_error : null };
  }

  /** Saves the connection made by Google's callback (replaces an earlier one; its photos stay in that Drive). */
  async save(tenantId: string, userId: string, r: { folderId: string; folderUrl: string; folderName: string; refreshToken: string }): Promise<void> {
    const old = await this.conn(tenantId);
    const id = randomUUID();
    const { data, keyVersion } = this.d.vault.encrypt(JSON.stringify({ refreshToken: r.refreshToken }), `${tenantId}:${id}`);
    const c = await this.d.adminPool.connect();
    try {
      await c.query('BEGIN');
      if (old) await c.query(`UPDATE connections SET status='disconnected', secret_enc=NULL, disconnected_at=now() WHERE id=$1`, [old.id]);
      await c.query(`INSERT INTO connections (id, tenant_id, kind, provider, label, status, secret_enc, key_version, config, created_by)
                     VALUES ($1,$2,'other','google_drive','Product photos','connected',$3,$4,$5,$6)`,
        [id, tenantId, data, keyVersion, JSON.stringify({ folderId: r.folderId, folderUrl: r.folderUrl, folderName: r.folderName }), userId]);
      await audit(c, tenantId, userId, 'photos.drive_connect', 'connection', id, { folderId: r.folderId });
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    finally { c.release(); }
    if (old) await this.revokeConn(tenantId, old);
  }

  async disconnect(tenantId: string, userId: string): Promise<boolean> {
    const c = await this.conn(tenantId);
    if (!c) return false;
    const db = await this.d.adminPool.connect();
    try {
      await db.query(`UPDATE connections SET status='disconnected', secret_enc=NULL, disconnected_at=now() WHERE id=$1`, [c.id]);
      await audit(db, tenantId, userId, 'photos.drive_disconnect', 'connection', c.id);
    } finally { db.release(); }
    await this.revokeConn(tenantId, c);
    return true;
  }
  private async revokeConn(tenantId: string, c: DriveConn) {
    this.tokens.delete(c.id);
    const { refreshToken } = JSON.parse(this.d.vault.decrypt(c.secret_enc, c.key_version, `${tenantId}:${c.id}`)) as { refreshToken: string };
    await this.d.google.revokeToken(refreshToken);
  }

  /** The connection and a working access token, or a plain refusal (not connected / access removed). */
  private async access(tenantId: string): Promise<{ c: DriveConn; token: string }> {
    const c = await this.conn(tenantId);
    if (!c) throw new AppError(422, 'drive_not_connected', 'Connect your Google Drive first (Products → open a product → Photos). Photos are kept in your own Drive.');
    const hit = this.tokens.get(c.id);
    if (hit && hit.expiresAt - Date.now() > 5 * 60_000) return { c, token: hit.accessToken };
    const { refreshToken } = JSON.parse(this.d.vault.decrypt(c.secret_enc, c.key_version, `${tenantId}:${c.id}`)) as { refreshToken: string };
    try {
      const t = await this.d.google.refresh(refreshToken);
      this.tokens.set(c.id, t);
      if (c.status !== 'connected') await this.d.adminPool.query(`UPDATE connections SET status='connected', last_error=NULL WHERE id=$1`, [c.id]);
      return { c, token: t.accessToken };
    } catch (e) {
      if (e instanceof AppError && e.code === 'google_access_removed') {
        await this.d.adminPool.query(`UPDATE connections SET status='error', last_error=$2, last_checked_at=now() WHERE id=$1`, [c.id, 'Google Drive access was removed. Connect Google Drive again.']);
        throw new AppError(409, 'drive_access_removed', 'Google Drive access was removed. Connect Google Drive again (Products → open a product → Photos).');
      }
      throw e;
    }
  }

  /**
   * N12: another folder of One's in the same Drive connection (e.g. "One – Call recordings – <business>"), made once and
   * remembered in the connection (drive.file: One sees only what it made). Returns the folder id.
   */
  async folder(tenantId: string, key: string, name: string): Promise<string> {
    const { c, token } = await this.access(tenantId);
    const known = c.config.folders?.[key];
    if (known) return known.id;
    const res = await this.d.google.http(`${DRIVE}?fields=id`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: name.slice(0, 200), mimeType: 'application/vnd.google-apps.folder' }), signal: AbortSignal.timeout(15_000) })
      .catch(() => { throw new AppError(502, 'google_unavailable', 'Google Drive did not answer. Try again in a minute.'); });
    const j = await res.json().catch(() => ({})) as { id?: string };
    if (!res.ok || !j.id) throw new AppError(502, 'google_folder_failed', 'Google Drive did not make the folder. Try again.');
    await this.d.adminPool.query(`UPDATE connections SET config = jsonb_set(config, '{folders}', coalesce(config->'folders', '{}'::jsonb) || jsonb_build_object($2::text, jsonb_build_object('id', $3::text, 'name', $4::text))) WHERE id=$1`,
      [c.id, key, j.id, name.slice(0, 200)]);
    return j.id;
  }

  /** Uploads a photo into the workspace's folder (or the given folder of One's); returns the Drive file id. */
  async upload(tenantId: string, body: Buffer, mime: string, name: string, parent?: string): Promise<string> {
    const { c, token } = await this.access(tenantId);
    const boundary = `one-${randomBytes(12).toString('hex')}`;
    const meta = JSON.stringify({ name: name.slice(0, 200), mimeType: mime, ...(parent ? { parents: [parent] } : c.config.folderId ? { parents: [c.config.folderId] } : {}) });
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`),
      body, Buffer.from(`\r\n--${boundary}--`)]);
    const res = await this.d.google.http(`${UPLOAD}?uploadType=multipart&fields=id`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/related; boundary=${boundary}` }, body: payload, signal: AbortSignal.timeout(60_000)
    }).catch(() => { throw new AppError(502, 'google_unavailable', 'Google Drive did not answer. Try again in a minute.'); });
    const j = await res.json().catch(() => ({})) as { id?: string };
    if (res.status === 404) throw new AppError(409, 'drive_folder_missing', 'The photo folder is gone from your Google Drive (deleted or moved to trash). Connect Google Drive again to make a new one.');
    if (res.status === 403 && /storage|quota/i.test(JSON.stringify(j))) throw new AppError(507, 'drive_full', 'Your Google Drive is full. Free some space in Google Drive and try again.');
    if (!res.ok || !j.id) throw new AppError(502, 'google_upload_failed', 'Google Drive did not take the photo. Try again.');
    return j.id;
  }

  /** The photo itself (served on to Meta and to people's screens; One keeps no copy). */
  async download(tenantId: string, fileId: string): Promise<Buffer | null> {
    const { token } = await this.access(tenantId);
    const res = await this.d.google.http(`${DRIVE}/${encodeURIComponent(fileId)}?alt=media`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) })
      .catch(() => { throw new AppError(502, 'google_unavailable', 'Google Drive did not answer.'); });
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) throw new AppError(502, 'google_unavailable', 'Google Drive did not answer.');
    return Buffer.from(await res.arrayBuffer());
  }

  /** A removed photo goes to the Drive trash (restorable there). Best effort: a photo already gone is fine. */
  async trash(tenantId: string, fileId: string): Promise<void> {
    const { token } = await this.access(tenantId).catch(() => ({ token: null as string | null }));
    if (!token) return;
    await this.d.google.http(`${DRIVE}/${encodeURIComponent(fileId)}`, { method: 'PATCH', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ trashed: true }), signal: AbortSignal.timeout(15_000) }).catch(() => {});
  }
}

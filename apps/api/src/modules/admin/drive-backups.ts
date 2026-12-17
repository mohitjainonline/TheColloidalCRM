import { randomUUID } from 'node:crypto';
import { readFile, readdir, stat, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from '@crm/db';
import { AppError, type SecretVault } from '@crm/shared';
import type { GoogleSheets } from '../datastore/google.js';

/**
 * N13: encrypted off-server backups in the platform owner's own Google Drive (owner 2026-12-17: "main usme tumhe Google
 * Drive ka access de dunga, tum wahan se meri Google Drive me data daal dena").
 *
 * Who does what (the backup passphrase never enters a container):
 *  - The HOST (root, systemd timer, deploy/admin-host.sh every 5 minutes) makes the encrypted set with GPG AES-256
 *    (deploy/offsite-prep.sh, passphrase /root/.crm-backup-passphrase): every Sunday after the nightly backup, and when
 *    "Send a backup now" asks (a request file). The set is two files in <platform dir>/offsite/:
 *    one-backup-<date>.tar.gpg (the database backup folder) and one-secrets-<date>.tar.gpg (already encrypted secrets).
 *  - CORE (worker, every 5 minutes; and the button) only reads those ciphertext files and uploads a set not sent yet to
 *    the folder "One Backups (encrypted)" (drive.file: One sees only what it created there), keeps the newest 8 of each
 *    kind and moves older ones to the Drive trash. The refresh token is in the vault (platform scope).
 */
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
export const KEEP = 8;
const SET = /^one-(backup|secrets)-(\d{8})\.tar\.gpg$/;

interface DriveRow { secret_enc: Buffer | null; key_version: number | null; folder_id: string | null; folder_url: string | null; status: string; last_error: string | null; connected_at: Date }

export class AdminDriveBackups {
  private token: { accessToken: string; expiresAt: number } | null = null;
  constructor(private d: { adminPool: Pool; vault: SecretVault; google: GoogleSheets; platformDir: string; now?: () => number }) {}
  private now() { return (this.d.now ?? Date.now)(); }
  private get dir() { return path.join(this.d.platformDir, 'offsite'); }

  /** Google's sign-in for the backup folder (the admin's own Google account). */
  start(tenantId: string, userId: string) { return this.d.google.start(tenantId, userId, null, 'admin_backup'); }

  /** Back from Google: make the folder, keep the token (replaces an earlier connection). `isAdmin` re-checks the person. */
  async connect(state: string, code: string, isAdmin: (userId: string) => Promise<boolean>) {
    const r = await this.d.google.finishAdminDrive(state, code);
    if (!(await isAdmin(r.userId))) { await this.d.google.revokeToken(r.refreshToken); throw new AppError(403, 'not_admin', 'Only the One team can connect the backup Drive.'); }
    const old = await this.row();
    const { data, keyVersion } = this.d.vault.encrypt(JSON.stringify({ refreshToken: r.refreshToken }), 'platform:drive:backups');
    await this.d.adminPool.query(`INSERT INTO platform_drive (id, secret_enc, key_version, folder_id, folder_url, status, last_error, connected_by, connected_at)
      VALUES ('backups',$1,$2,$3,$4,'connected',NULL,$5,now()) ON CONFLICT (id) DO UPDATE SET secret_enc=$1, key_version=$2, folder_id=$3, folder_url=$4, status='connected', last_error=NULL, connected_by=$5, connected_at=now()`,
      [data, keyVersion, r.folderId, r.folderUrl, r.userId]);
    this.token = null;
    await this.d.adminPool.query('INSERT INTO platform_audit (admin_user_id, action, target) VALUES ($1,$2,$3)', [r.userId, 'backup.drive_connected', r.folderId]);
    if (old?.secret_enc && old.key_version !== null) await this.d.google.revokeToken(this.refreshToken(old)).catch(() => {});
  }

  async disconnect(adminUserId: string) {
    const r = await this.row();
    if (!r) return;
    if (r.secret_enc && r.key_version !== null) await this.d.google.revokeToken(this.refreshToken(r)).catch(() => {});
    await this.d.adminPool.query(`UPDATE platform_drive SET secret_enc=NULL, key_version=NULL, status='disconnected' WHERE id='backups'`);
    this.token = null;
    await this.d.adminPool.query('INSERT INTO platform_audit (admin_user_id, action) VALUES ($1,$2)', [adminUserId, 'backup.drive_disconnected']);
  }

  private async row(): Promise<DriveRow | undefined> {
    return (await this.d.adminPool.query<DriveRow>(`SELECT secret_enc, key_version, folder_id, folder_url, status, last_error, connected_at FROM platform_drive WHERE id='backups'`)).rows[0];
  }
  private refreshToken(r: DriveRow): string {
    return (JSON.parse(this.d.vault.decrypt(r.secret_enc!, r.key_version!, 'platform:drive:backups')) as { refreshToken: string }).refreshToken;
  }
  private async fail(msg: string) {
    await this.d.adminPool.query(`UPDATE platform_drive SET status='error', last_error=$1 WHERE id='backups'`, [msg]);
  }
  private async access(r: DriveRow): Promise<string> {
    if (this.token && this.token.expiresAt - this.now() > 5 * 60_000) return this.token.accessToken;
    try { this.token = await this.d.google.refresh(this.refreshToken(r)); return this.token.accessToken; }
    catch (e) {
      if (e instanceof AppError && e.code === 'google_access_removed') { await this.fail('Google access was removed. Connect Google Drive again.'); throw new AppError(409, 'drive_access_removed', 'Google access was removed. Connect Google Drive again.'); }
      throw e;
    }
  }

  /** The newest prepared set on disk (both files of one date), or null. */
  async preparedSet(): Promise<{ date: string; files: { name: string; bytes: number }[] } | null> {
    const names = (await readdir(this.dir).catch(() => [] as string[])).filter((n) => SET.test(n));
    const dates = [...new Set(names.map((n) => SET.exec(n)![2]!))].sort().reverse();
    for (const date of dates) {
      const want = [`one-backup-${date}.tar.gpg`, `one-secrets-${date}.tar.gpg`];
      if (!want.every((w) => names.includes(w))) continue;
      const files = await Promise.all(want.map(async (name) => ({ name, bytes: (await stat(path.join(this.dir, name))).size })));
      return { date, files };
    }
    return null;
  }

  /** "Send a backup now": the host makes a fresh encrypted set within 5 minutes; the worker then uploads it. */
  async requestNow(adminUserId: string) {
    await mkdir(this.dir, { recursive: true }).catch(() => {});
    await writeFile(path.join(this.dir, 'request'), new Date(this.now()).toISOString());
    await this.d.adminPool.query('INSERT INTO platform_audit (admin_user_id, action) VALUES ($1,$2)', [adminUserId, 'backup.requested']);
    return { requested: true };
  }

  /**
   * Upload the newest prepared set if it is not on Drive yet (worker every 5 minutes). Records a run either way it tries.
   * Never throws for Google trouble: the run and the connection carry the error for the page.
   */
  async runPending(trigger: 'schedule' | 'button' = 'schedule'): Promise<{ uploaded: string | null; error?: string }> {
    const r = await this.row();
    if (!r || r.status === 'disconnected' || !r.secret_enc || !r.folder_id) return { uploaded: null };
    const set = await this.preparedSet();
    if (!set) return { uploaded: null };
    const done = (await this.d.adminPool.query('SELECT 1 FROM platform_backup_runs WHERE set_name=$1 AND ok', [set.date])).rowCount;
    if (done) return { uploaded: null };
    const runId = randomUUID();
    await this.d.adminPool.query('INSERT INTO platform_backup_runs (id, set_name, trigger) VALUES ($1,$2,$3)', [runId, set.date, trigger]);
    try {
      const token = await this.access(r);
      const sent: { name: string; bytes: number; driveId: string }[] = [];
      for (const f of set.files) sent.push({ ...f, driveId: await this.upload(token, r.folder_id, f.name, await readFile(path.join(this.dir, f.name))) });
      await this.keepNewest(token, r.folder_id);
      await this.d.adminPool.query('UPDATE platform_backup_runs SET finished_at=now(), ok=true, files=$2 WHERE id=$1', [runId, JSON.stringify(sent)]);
      await this.d.adminPool.query(`UPDATE platform_drive SET status='connected', last_error=NULL WHERE id='backups'`);
      return { uploaded: set.date };
    } catch (e) {
      const msg = e instanceof AppError ? e.message : 'Google Drive did not take the backup.';
      await this.d.adminPool.query('UPDATE platform_backup_runs SET finished_at=now(), ok=false, error=$2 WHERE id=$1', [runId, e instanceof AppError ? e.code : 'upload_failed']);
      if (!(e instanceof AppError && e.code === 'drive_access_removed')) await this.fail(msg);
      return { uploaded: null, error: e instanceof AppError ? e.code : 'upload_failed' };
    }
  }

  /** Resumable upload (works for any size, unlike the 5 MB multipart upload). */
  private async upload(token: string, folderId: string, name: string, body: Buffer): Promise<string> {
    const g = this.d.google.http;
    const init = await g(`${UPLOAD}?uploadType=resumable&fields=id`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': 'application/octet-stream', 'x-upload-content-length': String(body.length) },
      body: JSON.stringify({ name, parents: [folderId], mimeType: 'application/octet-stream' }), signal: AbortSignal.timeout(30_000)
    }).catch(() => { throw new AppError(502, 'google_unavailable', 'Google Drive did not answer.'); });
    if (init.status === 404) throw new AppError(409, 'drive_folder_missing', 'The backup folder is gone from Google Drive. Connect Google Drive again.');
    const loc = init.headers.get('location');
    if (!init.ok || !loc || !loc.startsWith('https://www.googleapis.com/')) {
      const j = await init.json().catch(() => ({})) as { error?: { errors?: { reason?: string }[] } };
      if (j.error?.errors?.some((x) => x.reason === 'storageQuotaExceeded')) throw new AppError(507, 'drive_full', 'Google Drive is full.');
      throw new AppError(502, 'google_upload_failed', 'Google Drive did not start the upload.');
    }
    const put = await g(loc, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'content-length': String(body.length) }, body: new Uint8Array(body), signal: AbortSignal.timeout(10 * 60_000) })
      .catch(() => { throw new AppError(502, 'google_unavailable', 'Google Drive did not answer.'); });
    const j = await put.json().catch(() => ({})) as { id?: string };
    if (!put.ok || !j.id) throw new AppError(502, 'google_upload_failed', 'Google Drive did not take the file.');
    return j.id;
  }

  /** The newest KEEP of each kind stay; older ones go to the Drive trash (restorable there for 30 days). */
  private async keepNewest(token: string, folderId: string) {
    const g = this.d.google.http;
    const q = new URLSearchParams({ q: `'${folderId}' in parents and trashed = false`, fields: 'files(id,name,createdTime)', orderBy: 'createdTime desc', pageSize: '200' });
    const res = await g(`${DRIVE}?${q}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return;   // best effort: the copies are sent, tidying waits for the next time
    const files = ((await res.json().catch(() => ({}))) as { files?: { id: string; name: string }[] }).files ?? [];
    for (const kind of ['backup', 'secrets']) {
      const mine = files.filter((f) => SET.exec(f.name)?.[1] === kind).sort((a, b) => b.name.localeCompare(a.name));
      for (const old of mine.slice(KEEP)) {
        await g(`${DRIVE}/${encodeURIComponent(old.id)}`, { method: 'PATCH', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ trashed: true }), signal: AbortSignal.timeout(15_000) }).catch(() => {});
      }
    }
  }

  async status() {
    const r = await this.row();
    const runs = (await this.d.adminPool.query(`SELECT set_name AS "set", started_at AS "startedAt", finished_at AS "finishedAt", ok, files, error, trigger FROM platform_backup_runs ORDER BY started_at DESC LIMIT 12`)).rows;
    const okRuns = runs.filter((x) => x.ok);
    const requested = await stat(path.join(this.dir, 'request')).then((s) => s.mtime, () => null);
    return {
      available: this.d.google.enabled,
      connection: r && r.status !== 'disconnected' ? { folderUrl: r.folder_url, status: r.status, error: r.last_error, connectedAt: r.connected_at } : null,
      prepared: await this.preparedSet(),
      lastUpload: okRuns[0] ?? null,
      copiesKept: Math.min(KEEP, new Set(okRuns.map((x) => x.set)).size),
      keep: KEEP, requestedAt: requested, runs
    };
  }
}

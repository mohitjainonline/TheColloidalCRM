import { randomUUID } from 'node:crypto';
import { open, readdir, stat, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from '@crm/db';
import { AppError, type SecretVault } from '@crm/shared';
import type { GoogleSheets } from '../datastore/google.js';

/**
 * N13: encrypted off-server backups and logs in the platform owner's own Google Drive (owner 2026-12-17: "main usme tumhe
 * Google Drive ka access de dunga, tum wahan se meri Google Drive me data daal dena").
 *
 * Who does what (the backup passphrase never enters a container):
 *  - The HOST (root, systemd timer, deploy/admin-host.sh every 5 minutes) makes the encrypted files with GPG AES-256
 *    (passphrase /root/.crm-backup-passphrase) in <platform dir>/offsite/:
 *      one-backup-<date>.tar.gpg + one-secrets-<date>.tar.gpg   EVERY DAY after the nightly backup (2026-12-18; was
 *                                                               weekly), and when "Send a backup now" asks (request file)
 *      one-backup-archive-<date>.tar.gpg                        all database backups on the server, once, when asked
 *                                                               ("archive-request" file)
 *      logs/one-logs-<date>.tar.gz.gpg                          one day's container logs, cleaned (redact-logs.py) first
 *  - CORE (worker every 5 minutes, and the buttons) only reads those ciphertext files and uploads what is not sent yet:
 *    backups and the archive to "One Backups (encrypted)", logs to "One Logs (encrypted)" (drive.file: One sees only what
 *    it created). Keeps the newest 14 daily sets and 90 days of logs; older ones go to the Drive trash. The archive is
 *    not counted. The refresh token is in the vault (platform scope).
 */
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
export const KEEP = 14;          // daily database sets on Drive (owner-decisions 2026-12-18)
export const LOGS_KEEP = 90;     // days of logs on Drive
const SET = /^one-(backup|secrets)-(\d{8})\.tar\.gpg$/;
const ARCHIVE = /^one-backup-archive-(\d{8})\.tar\.gpg$/;
const LOG = /^one-logs-(\d{8})\.tar\.gz\.gpg$/;
const FOLDER = 'application/vnd.google-apps.folder';
type Kind = 'backup' | 'archive' | 'logs';
type Sent = { name: string; bytes: number; driveId: string };

interface DriveRow { secret_enc: Buffer | null; key_version: number | null; folder_id: string | null; folder_url: string | null; logs_folder_id: string | null; logs_folder_url: string | null; status: string; last_error: string | null; connected_at: Date }

export class AdminDriveBackups {
  private token: { accessToken: string; expiresAt: number } | null = null;
  constructor(private d: { adminPool: Pool; vault: SecretVault; google: GoogleSheets; platformDir: string; now?: () => number }) {}
  private now() { return (this.d.now ?? Date.now)(); }
  private get dir() { return path.join(this.d.platformDir, 'offsite'); }
  private get logDir() { return path.join(this.dir, 'logs'); }

  /** Google's sign-in for the backup folder (the admin's own Google account). */
  start(tenantId: string, userId: string) { return this.d.google.start(tenantId, userId, null, 'admin_backup'); }

  /** Back from Google: make the folder, keep the token (replaces an earlier connection). `isAdmin` re-checks the person. */
  async connect(state: string, code: string, isAdmin: (userId: string) => Promise<boolean>) {
    const r = await this.d.google.finishAdminDrive(state, code);
    if (!(await isAdmin(r.userId))) { await this.d.google.revokeToken(r.refreshToken); throw new AppError(403, 'not_admin', 'Only the One team can connect the backup Drive.'); }
    const old = await this.row();
    const { data, keyVersion } = this.d.vault.encrypt(JSON.stringify({ refreshToken: r.refreshToken }), 'platform:drive:backups');
    await this.d.adminPool.query(`INSERT INTO platform_drive (id, secret_enc, key_version, folder_id, folder_url, status, last_error, connected_by, connected_at)
      VALUES ('backups',$1,$2,$3,$4,'connected',NULL,$5,now()) ON CONFLICT (id) DO UPDATE SET secret_enc=$1, key_version=$2, folder_id=$3, folder_url=$4,
        logs_folder_id=NULL, logs_folder_url=NULL, status='connected', last_error=NULL, connected_by=$5, connected_at=now()`,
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
    return (await this.d.adminPool.query<DriveRow>(`SELECT secret_enc, key_version, folder_id, folder_url, logs_folder_id, logs_folder_url, status, last_error, connected_at FROM platform_drive WHERE id='backups'`)).rows[0];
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

  /** The newest prepared daily set on disk (both files of one date), or null. */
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
  private async files(dir: string, rx: RegExp) {
    const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => rx.test(n)).sort();
    return Promise.all(names.map(async (name) => ({ name, bytes: (await stat(path.join(dir, name))).size })));
  }

  /** "Send a backup now": the host makes a fresh encrypted set within 5 minutes; the worker then uploads it. */
  async requestNow(adminUserId: string) {
    await mkdir(this.dir, { recursive: true }).catch(() => {});
    await writeFile(path.join(this.dir, 'request'), new Date(this.now()).toISOString());
    await this.d.adminPool.query('INSERT INTO platform_audit (admin_user_id, action) VALUES ($1,$2)', [adminUserId, 'backup.requested']);
    return { requested: true };
  }
  /** "Send the old backups": the host makes ONE encrypted archive of every database backup on the server; the worker sends it. */
  async requestArchive(adminUserId: string) {
    await mkdir(this.dir, { recursive: true }).catch(() => {});
    await writeFile(path.join(this.dir, 'archive-request'), new Date(this.now()).toISOString());
    await this.d.adminPool.query('INSERT INTO platform_audit (admin_user_id, action) VALUES ($1,$2)', [adminUserId, 'backup.archive_requested']);
    return { requested: true };
  }

  private async sent(kind: Kind, name: string) {
    return !!(await this.d.adminPool.query('SELECT 1 FROM platform_backup_runs WHERE kind=$1 AND set_name=$2 AND ok', [kind, name])).rowCount;
  }

  /** One upload run (any kind): recorded; Google trouble lands on the run and the connection, never thrown. */
  private async send(kind: Kind, setName: string, trigger: 'schedule' | 'button', work: () => Promise<Sent[]>): Promise<{ ok: true } | { ok: false; error: string }> {
    const runId = randomUUID();
    await this.d.adminPool.query('INSERT INTO platform_backup_runs (id, set_name, trigger, kind) VALUES ($1,$2,$3,$4)', [runId, setName, trigger, kind]);
    try {
      const sent = await work();
      await this.d.adminPool.query('UPDATE platform_backup_runs SET finished_at=now(), ok=true, files=$2 WHERE id=$1', [runId, JSON.stringify(sent)]);
      await this.d.adminPool.query(`UPDATE platform_drive SET status='connected', last_error=NULL WHERE id='backups'`);
      return { ok: true };
    } catch (e) {
      const code = e instanceof AppError ? e.code : 'upload_failed';
      await this.d.adminPool.query('UPDATE platform_backup_runs SET finished_at=now(), ok=false, error=$2 WHERE id=$1', [runId, code]);
      if (!(e instanceof AppError && e.code === 'drive_access_removed')) await this.fail(e instanceof AppError ? e.message : 'Google Drive did not take the upload.');
      return { ok: false, error: code };
    }
  }

  /** The logs folder ("One Logs (encrypted)"), made the first time logs go up after a connect. */
  private async logsFolder(token: string, r: DriveRow): Promise<string> {
    if (r.logs_folder_id) return r.logs_folder_id;
    const res = await this.d.google.http(`${DRIVE}?fields=id,webViewLink`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'One Logs (encrypted)', mimeType: FOLDER }), signal: AbortSignal.timeout(15_000)
    }).catch(() => { throw new AppError(502, 'google_unavailable', 'Google Drive did not answer.'); });
    const j = await res.json().catch(() => ({})) as { id?: string; webViewLink?: string };
    if (!res.ok || !j.id) throw new AppError(502, 'google_folder_failed', 'Google Drive did not create the logs folder.');
    const url = j.webViewLink ?? `https://drive.google.com/drive/folders/${j.id}`;
    await this.d.adminPool.query(`UPDATE platform_drive SET logs_folder_id=$1, logs_folder_url=$2 WHERE id='backups'`, [j.id, url]);
    r.logs_folder_id = j.id; r.logs_folder_url = url;
    return j.id;
  }

  /**
   * Upload what the host prepared and Drive does not have yet (worker every 5 minutes; the buttons): the newest daily set,
   * the archive (once), and daily logs (oldest first, up to 5 a run). Never throws for Google trouble.
   */
  async runPending(trigger: 'schedule' | 'button' = 'schedule'): Promise<{ uploaded: string | null; archive: string | null; logs: string[]; error?: string }> {
    const r = await this.row();
    if (!r || r.status === 'disconnected' || !r.secret_enc || !r.folder_id) return { uploaded: null, archive: null, logs: [] };
    const folder = r.folder_id;
    // 1. the newest daily database set
    let uploaded: string | null = null;
    const set = await this.preparedSet();
    if (set && !(await this.sent('backup', set.date))) {
      const res = await this.send('backup', set.date, trigger, async () => {
        const token = await this.access(r);
        const out: Sent[] = [];
        for (const f of set.files) out.push({ ...f, driveId: await this.upload(token, folder, f.name, path.join(this.dir, f.name)) });
        await this.keepNewest(token, folder, 'backup');
        return out;
      });
      if (!res.ok) return { uploaded: null, archive: null, logs: [], error: res.error };
      uploaded = set.date;
    }
    // 2. the one-time archive of all server backups (not counted in the 14)
    let archive: string | null = null;
    const a = (await this.files(this.dir, ARCHIVE)).at(-1);
    if (a && !(await this.sent('archive', a.name))) {
      const res = await this.send('archive', a.name, trigger, async () => {
        const token = await this.access(r);
        return [{ ...a, driveId: await this.upload(token, folder, a.name, path.join(this.dir, a.name)) }];
      });
      if (!res.ok) return { uploaded, archive: null, logs: [], error: res.error };
      archive = a.name;
    }
    // 3. daily logs not sent yet, to their own folder; 90 days kept
    const logs: string[] = [];
    for (const f of await this.files(this.logDir, LOG)) {
      if (logs.length >= 5) break;
      if (await this.sent('logs', f.name)) continue;
      const res = await this.send('logs', f.name, trigger, async () => {
        const token = await this.access(r);
        const lf = await this.logsFolder(token, r);
        const id = await this.upload(token, lf, f.name, path.join(this.logDir, f.name));
        await this.keepNewest(token, lf, 'logs');
        return [{ ...f, driveId: id }];
      });
      if (!res.ok) return { uploaded, archive, logs, error: res.error };
      logs.push(f.name);
    }
    return { uploaded, archive, logs };
  }

  /** Resumable upload (works for any size, unlike the 5 MB multipart upload). */
  /**
   * Resumable upload in 8 MB pieces read from the file (2026-12-24: reading a 134 MB backup whole into memory killed the
   * worker every 5 minutes). Google answers 308 for each piece and 200/201 with the file id after the last one.
   */
  private async upload(token: string, folderId: string, name: string, file: string): Promise<string> {
    const g = this.d.google.http;
    const size = (await stat(file)).size;
    const body = { length: size };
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
    const PIECE = 8 * 1024 * 1024;   // a multiple of 256 KB, as Google requires for all but the last piece
    const fh = await open(file, 'r');
    try {
      for (let start = 0; ; start += PIECE) {
        const len = Math.min(PIECE, size - start);
        const buf = Buffer.alloc(Math.max(len, 0));
        if (len > 0) await fh.read(buf, 0, len, start);
        const range = size === 0 ? 'bytes */0' : `bytes ${start}-${start + len - 1}/${size}`;
        const put = await g(loc, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'content-length': String(len), 'content-range': range }, body: new Uint8Array(buf), signal: AbortSignal.timeout(5 * 60_000) })
          .catch(() => { throw new AppError(502, 'google_unavailable', 'Google Drive did not answer.'); });
        if (put.status === 308 && start + len < size) continue;
        const j = await put.json().catch(() => ({})) as { id?: string };
        if (!put.ok || !j.id) throw new AppError(502, 'google_upload_failed', 'Google Drive did not take the file.');
        return j.id;
      }
    } finally { await fh.close(); }
  }

  /** In one folder the newest KEEP daily sets (per kind) / LOGS_KEEP log days stay; older go to the Drive trash (30 days there). */
  private async keepNewest(token: string, folderId: string, what: 'backup' | 'logs') {
    const g = this.d.google.http;
    const q = new URLSearchParams({ q: `'${folderId}' in parents and trashed = false`, fields: 'files(id,name,createdTime)', orderBy: 'createdTime desc', pageSize: '500' });
    const res = await g(`${DRIVE}?${q}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return;   // best effort: the copies are sent, tidying waits for the next time
    const files = ((await res.json().catch(() => ({}))) as { files?: { id: string; name: string }[] }).files ?? [];
    const groups: [(n: string) => boolean, number][] = what === 'backup'
      ? [[(n) => SET.exec(n)?.[1] === 'backup', KEEP], [(n) => SET.exec(n)?.[1] === 'secrets', KEEP]]
      : [[(n) => LOG.test(n), LOGS_KEEP]];
    for (const [mine, keep] of groups) {
      for (const old of files.filter((f) => mine(f.name)).sort((x, y) => y.name.localeCompare(x.name)).slice(keep)) {
        await g(`${DRIVE}/${encodeURIComponent(old.id)}`, { method: 'PATCH', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ trashed: true }), signal: AbortSignal.timeout(15_000) }).catch(() => {});
      }
    }
  }

  async status() {
    const r = await this.row();
    const q = this.d.adminPool;
    const runs = (await q.query(`SELECT kind, set_name AS "set", started_at AS "startedAt", finished_at AS "finishedAt", ok, files, error, trigger FROM platform_backup_runs ORDER BY started_at DESC LIMIT 20`)).rows;
    const lastOk = async (kind: Kind) => (await q.query(`SELECT set_name AS "set", finished_at AS "finishedAt", files FROM platform_backup_runs WHERE kind=$1 AND ok ORDER BY started_at DESC LIMIT 1`, [kind])).rows[0] ?? null;
    const lastFail = async (kind: Kind) => (await q.query(`SELECT error, finished_at AS "at" FROM platform_backup_runs WHERE kind=$1 AND ok = false ORDER BY started_at DESC LIMIT 1`, [kind])).rows[0] ?? null;
    const recent = async (kind: Kind, days: number) => Number((await q.query(`SELECT count(DISTINCT set_name) AS n FROM platform_backup_runs WHERE kind=$1 AND ok AND started_at > now() - make_interval(days => $2)`, [kind, days])).rows[0].n);
    const fileTime = (name: string) => stat(path.join(this.dir, name)).then((s) => s.mtime, () => null);
    return {
      available: this.d.google.enabled,
      connection: r && r.status !== 'disconnected' ? { folderUrl: r.folder_url, logsFolderUrl: r.logs_folder_url, status: r.status, error: r.last_error, connectedAt: r.connected_at } : null,
      schedule: 'daily' as const,
      prepared: await this.preparedSet(),
      lastUpload: await lastOk('backup'),
      copiesKept: Math.min(KEEP, await recent('backup', KEEP)),
      keep: KEEP,
      requestedAt: await fileTime('request'),
      archive: { prepared: (await this.files(this.dir, ARCHIVE)).at(-1) ?? null, lastUpload: await lastOk('archive'), requestedAt: await fileTime('archive-request') },
      logs: { prepared: (await this.files(this.logDir, LOG)).at(-1) ?? null, lastUpload: await lastOk('logs'), lastFailure: await lastFail('logs'),
        daysKept: Math.min(LOGS_KEEP, await recent('logs', LOGS_KEEP)), keep: LOGS_KEEP },
      runs
    };
  }
}

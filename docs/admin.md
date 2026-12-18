# One Admin — guide for the One team (not published on the website)

One Admin (`https://one.thecolloidal.com/admin`) is the platform owner's console: the businesses on One, server health,
encrypted off-server backups in the owner's Google Drive, and the weekly tester's suggestions. It shows platform details
and numbers only — never a business's own data (customers, orders, messages).

## Who can open it
1. The person's One account e-mail must be in `PLATFORM_ADMIN_EMAILS` (server env of `crm-api`, comma-separated). Only
   someone with the server can change this list. Optional: `PLATFORM_ADMIN_IPS` (exact addresses) limits where it opens.
2. Sign in to One as usual, then open `/admin`.
3. **First time: 2-step.** Press Start, scan the QR code with an authenticator app (Google Authenticator, Microsoft
   Authenticator, Authy), type the 6 digits. You get **10 backup codes** — save them (password manager / paper); each
   opens One Admin once if the phone is lost. They are shown only once.
4. Every time after: the 6-digit code (or one backup code). 5 wrong codes lock it for 15 minutes.
5. One Admin closes after **30 minutes without use**; the code is asked again. "Close" ends it at once.

Lost phone and no backup codes left: on the server, reset that admin's 2-step and set it up again:
`docker exec crm-postgres psql -U crm_owner -d crm -c "DELETE FROM platform_admins WHERE user_id=(SELECT id FROM users WHERE email='<email>')"`.

## Pages
- **Businesses:** every business (owner e-mail, apps and their status, people, where the data is, last activity). The
  detail page adds numbers (customers, products, leads, orders, invoices). Opening a business is written to the audit log.
- **Health:** containers, disk, last backups, scheduled jobs and today's error digest. Written by the host job
  `crm-admin-host` every 5 minutes (`deploy/admin-host.sh`); the page says when the report is old.
- **Backups:** see below.
- **Tester:** the weekly tester's suggestions (N14). Approve / Reject; approved ones are copied into `docs/tasks.md`
  and then marked "In the task list". A rejected suggestion is never added again. The tester hands in its report with
  `docker exec -i crm-api node dist/tester-report.js - < report.json` (screenshots go to `/data/files/_platform/tester/`).
- **Audit log:** every admin action (2-step, sessions, businesses opened, backups, tester decisions), with the address.

## Encrypted backups in Google Drive
- **Connect:** Backups → Connect Google Drive, with your own Google account. One asks only for `drive.file` and creates the
  folder **"One Backups (encrypted)"**; it cannot see anything else in your Drive.
- **What is sent:** every day (after the nightly backup, from 03:00 UTC; weekly until 2026-12-18) the host makes an encrypted set with
  `deploy/offsite-prep.sh`: `one-backup-<date>.tar.gpg` (the newest database backup folder: dump, roles, hosted
  databases, files) and `one-secrets-<date>.tar.gpg` (the secrets backup, already encrypted). GPG AES-256 with the
  backup passphrase `/root/.crm-backup-passphrase`.
- **The passphrase never leaves the server.** The host (root) encrypts; core only reads the ciphertext files from
  `/data/files/_platform/offsite/` and uploads them (worker, every 5 minutes). Without the passphrase the files cannot be
  read, not even by Google. **Keep your own copy of the passphrase** — without it the backups cannot be restored.
- **"Send a backup now":** sends a set made earlier and not sent yet, and asks the host for a fresh one (within ~5
  minutes, then uploaded within ~5 more).
- The newest 14 daily sets stay in Drive; older ones go to the Drive trash (restorable there for 30 days). The server
  itself keeps only the newest 3 prepared sets.
- **"Send the old backups (archive)":** once, the host packs every database backup still on the server (`/data/backups/db`,
  ~37 days) into `one-backup-archive-<date>.tar.gpg` (`deploy/offsite-archive.sh`, same passphrase); it goes to the same
  folder and is not counted in (or trashed by) the 14. Press it again for a newer archive.
- **Logs:** every day from 03:30 UTC (after the error digest) the host collects the last 24 hours of every crm-* container's
  log plus that day's error digest, cleans each line with `deploy/redact-logs.py` (query strings, Bearer / token / key
  values, cookies, JWTs, long opaque strings, e-mail addresses and phone numbers are cut; request / tenant ids stay), packs
  them (tar + gzip) and encrypts them (`deploy/logs-prep.sh` → `/data/files/_platform/offsite/logs/one-logs-<date>.tar.gz.gpg`).
  Core sends them to a second folder, **"One Logs (encrypted)"** (made the first time); 90 days stay there.
  Open: `gpg -d --batch --passphrase-file <passphrase file> one-logs-<date>.tar.gz.gpg | tar -xz` → one file per container.
- Restore on a new server: download the newest two files, then
  `gpg -d --batch --passphrase-file <passphrase file> one-backup-<date>.tar.gpg | tar -x`
  (same for the secrets file → `/data/crm.env`, `/data/owner-keys.env`), then `deploy/restore.sh <extracted folder>`.
- The git variant (`deploy/offsite-backup.sh` → a separate private repo) uses the same encrypted set and still works.

## Server set-up (once)
1. Migration 028 (`node dist/migrate.js`).
2. `PLATFORM_ADMIN_EMAILS=<owner e-mail>` (optional `PLATFORM_ADMIN_IPS`) in `/data/crm.env` and on `crm-api` /
   `crm-worker`; `deploy/backup-secrets.sh`.
3. `deploy/install-admin-host.sh` (systemd timer `crm-admin-host`, every 5 minutes; creates `/data/files/_platform`
   owned by uid 1000 so `crm-api` / `crm-worker` read it at `/files/_platform`).
4. Google Cloud: the OAuth redirect `…/api/v1/data-stores/google/callback` is already allowed (same as Sheets / photos).

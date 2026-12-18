#!/usr/bin/env bash
# One encrypted archive of ALL database backups still on the server (N13, once — when One Admin asks: "archive-request"),
# for the owner's Google Drive. Runs on the HOST as root (root-only passphrase).
#   one-backup-archive-<YYYYMMDD>.tar.gpg   every /data/backups/db/<ts> folder, GPG AES-256
# Only the newest archive stays in OUT_DIR. Not counted in the daily 14 on Drive (different name).
#   ./deploy/offsite-archive.sh <OUT_DIR>
# Env (tests): PASS, DB_ROOT, DATE, OWNER.
set -euo pipefail
OUT=${1:?usage: offsite-archive.sh <OUT_DIR>}
PASS=${PASS:-/root/.crm-backup-passphrase}
DB_ROOT=${DB_ROOT:-/data/backups/db}
TS=${DATE:-$(date -u +%Y%m%d)}
[ -s "$PASS" ] || { echo "no passphrase file $PASS" >&2; exit 1; }
ls -1d "$DB_ROOT"/*/ >/dev/null 2>&1 || { echo "no database backups in $DB_ROOT" >&2; exit 1; }
umask 077; mkdir -p "$OUT"
tmp="$OUT/.one-backup-archive-$TS.tmp"
tar -C "$(dirname "$DB_ROOT")" -cf - "$(basename "$DB_ROOT")" \
  | gpg --batch --yes --symmetric --cipher-algo AES256 --passphrase-file "$PASS" -o "$tmp"
mv -f "$tmp" "$OUT/one-backup-archive-$TS.tar.gpg"
ls -1 "$OUT"/one-backup-archive-*.tar.gpg | sort | head -n -1 | xargs -r rm -f
if [ -n "${OWNER:-}" ]; then chown "$OWNER" "$OUT" "$OUT"/one-backup-archive-*.tar.gpg; chmod 640 "$OUT"/one-backup-archive-*.tar.gpg; fi
echo "archive prepared $TS ($(ls -1d "$DB_ROOT"/*/ | wc -l) backups)"

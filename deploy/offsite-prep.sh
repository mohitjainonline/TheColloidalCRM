#!/usr/bin/env bash
# Makes ONE encrypted off-server set from the newest backups, in OUT_DIR (runs on the HOST as root: the passphrase file
# is root-only and never enters a container):
#   one-backup-<YYYYMMDD>.tar.gpg   the newest database backup folder (/data/backups/db/<ts>), GPG AES-256
#   one-secrets-<YYYYMMDD>.tar.gpg  the newest secrets backup (already GPG-encrypted by backup-secrets.sh)
# Keeps the newest $KEEP sets in OUT_DIR. Used by offsite-backup.sh (git) and admin-host.sh (Google Drive, N13).
#   ./deploy/offsite-prep.sh <OUT_DIR>
# Env (tests / other paths): PASS, DB_ROOT, SEC_ROOT, KEEP, OWNER (chown the files, e.g. 1000:1000), DATE.
# Restore: gpg -d --batch --passphrase-file /root/.crm-backup-passphrase one-backup-<date>.tar.gpg | tar -x
set -euo pipefail
OUT=${1:?usage: offsite-prep.sh <OUT_DIR>}
PASS=${PASS:-/root/.crm-backup-passphrase}
DB_ROOT=${DB_ROOT:-/data/backups/db}
SEC_ROOT=${SEC_ROOT:-/data/backups/secrets}
KEEP=${KEEP:-8}
TS=${DATE:-$(date -u +%Y%m%d)}
[ -s "$PASS" ] || { echo "no passphrase file $PASS" >&2; exit 1; }
DB=$(ls -1d "$DB_ROOT"/*/ 2>/dev/null | sort | tail -1); DB=${DB%/}
SEC=$(ls -1 "$SEC_ROOT"/secrets-*.tar.gpg 2>/dev/null | sort | tail -1)
[ -n "$DB" ] || { echo "no database backup in $DB_ROOT" >&2; exit 1; }
[ -n "$SEC" ] || { echo "no secrets backup in $SEC_ROOT" >&2; exit 1; }
umask 077; mkdir -p "$OUT"
tmp="$OUT/.one-backup-$TS.tmp"
tar -C "$(dirname "$DB")" -cf - "$(basename "$DB")" \
  | gpg --batch --yes --symmetric --cipher-algo AES256 --passphrase-file "$PASS" -o "$tmp"
mv -f "$tmp" "$OUT/one-backup-$TS.tar.gpg"
cp -p "$SEC" "$OUT/.one-secrets-$TS.tmp" && mv -f "$OUT/.one-secrets-$TS.tmp" "$OUT/one-secrets-$TS.tar.gpg"
for k in one-backup one-secrets; do ls -1 "$OUT/$k-"2*.tar.gpg 2>/dev/null | sort | head -n -"$KEEP" | xargs -r rm -f; done
if [ -n "${OWNER:-}" ]; then chown "$OWNER" "$OUT" "$OUT"/one-*.tar.gpg; chmod 750 "$OUT"; chmod 640 "$OUT"/one-*.tar.gpg; fi
echo "prepared $TS (database $(basename "$DB"))"

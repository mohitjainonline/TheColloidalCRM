#!/usr/bin/env bash
# Weekly off-server copy of the backups (owner 2026-12-17: "abhi ke liye theek hai, jab tak hum ye tool bana rahe hain").
# Takes the newest database backup (/data/backups/db/<ts>: dump, roles, hosted databases, files) and the newest secrets
# backup, ENCRYPTS them with GPG (AES-256, passphrase /root/.crm-backup-passphrase — the same as backup-secrets.sh) and
# pushes them to a SEPARATE PRIVATE git repo (never the code repo). Nothing readable leaves the server.
# Keeps the last $KEEP weekly copies; the repo has ONE commit (orphan, force-pushed), so old copies leave git history too.
#   OFFSITE_REMOTE=git@github.com:<owner>/<repo>.git ./deploy/offsite-backup.sh [--dry-run]
# Restore: gpg -d --batch --passphrase-file /root/.crm-backup-passphrase one-backup-<ts>.tar.gpg | tar -x
#          (then deploy/restore.sh on the extracted folder; secrets-*.tar.gpg as in backup-secrets.sh)
set -euo pipefail
REMOTE=${OFFSITE_REMOTE:-$(cat /root/.crm-offsite-remote 2>/dev/null || true)}
KEEP=${KEEP:-8}
PASS=/root/.crm-backup-passphrase
WORK=/data/offsite
DRY=${1:-}
[ -s "$PASS" ] || { echo "no passphrase file $PASS" >&2; exit 1; }
[ -n "$REMOTE" ] || [ "$DRY" = "--dry-run" ] || { echo "set OFFSITE_REMOTE or /root/.crm-offsite-remote" >&2; exit 1; }
case "$REMOTE" in *TheColloidalCRM*) echo "refusing: that is the code repo" >&2; exit 1;; esac

umask 077; mkdir -p "$WORK/files"; chmod 700 "$WORK"
DB=$(ls -1d /data/backups/db/*/ | sort | tail -1); DB=${DB%/}
TS=$(date -u +%Y%m%d)
# the encrypted set itself is made by offsite-prep.sh (shared with the Google Drive backups of One Admin, N13)
KEEP=$KEEP "$(dirname "$0")/offsite-prep.sh" "$WORK/files" >/dev/null
( cd "$WORK/files" && sha256sum *.tar.gpg > SHA256SUMS )
cat > "$WORK/files/README.md" <<EOF
# One — encrypted off-server backups
Every file is GPG (AES-256) encrypted. Without the passphrase they cannot be read.
Newest: one-backup-$TS.tar.gpg (database: $(basename "$DB")), one-secrets-$TS.tar.gpg.
Restore: gpg -d --batch --passphrase-file <passphrase file> one-backup-<date>.tar.gpg | tar -x
EOF
echo "prepared $(ls "$WORK/files" | wc -l) files, $(du -sh "$WORK/files" | cut -f1)"
[ "$DRY" = "--dry-run" ] && { echo "dry run: not pushed"; exit 0; }

rm -rf "$WORK/repo"; mkdir -p "$WORK/repo"; cd "$WORK/repo"
git init -q -b main
cp -p "$WORK/files/"* .
git add -A
git -c user.name="One backup" -c user.email="backup@localhost" commit -q -m "Encrypted backups, newest $TS"
git push -q --force "$REMOTE" main
echo "offsite backup ok: $TS -> pushed"

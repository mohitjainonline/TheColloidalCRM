#!/usr/bin/env bash
# Encrypted, versioned backup of the live secrets (MASTER_KEY, JWT_SECRET, DB passwords) and the owner's own keys
# (/data/owner-keys.env, e.g. the WhatsApp system user token).
# Losing MASTER_KEY = tenant credentials in the DB can never be decrypted again, so:
#   - a new version is written ONLY when the secrets changed (safe to run as often as you like)
#   - old versions are NEVER deleted (an old MASTER_KEY is needed to read data encrypted before a rotation)
#   - each version is GPG AES-256 encrypted with the passphrase in $PASSFILE (keep a copy of it OFF this server)
# Triggered automatically by systemd (crm-secrets-backup.path on file change + daily timer).
# Restore:  gpg -d --passphrase-file /root/.crm-backup-passphrase --batch <file>.tar.gpg | tar -xv
set -euo pipefail
SRC=${SECRETS_FILE:-/data/crm.env}
OUT=${SECRETS_BACKUP_DIR:-/data/backups/secrets}
PASSFILE=${BACKUP_PASSPHRASE_FILE:-/root/.crm-backup-passphrase}
umask 077

[ -f "$SRC" ] || { echo "secrets file not found: $SRC" >&2; exit 1; }
mkdir -p "$OUT"
if [ ! -s "$PASSFILE" ]; then
  openssl rand -base64 33 > "$PASSFILE"
  echo "generated new backup passphrase in $PASSFILE - copy it to your password manager!"
fi

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
cp "$SRC" "$TMP/crm.env"
# keys and tokens the owner keeps (not used by the containers): /data/owner-keys.env
[ -f "${OWNER_KEYS_FILE:-/data/owner-keys.env}" ] && cp "${OWNER_KEYS_FILE:-/data/owner-keys.env}" "$TMP/owner-keys.env"
# runtime env of the running containers (what is actually in use, incl. derived DB URLs)
for c in crm-api crm-worker; do
  docker inspect "$c" --format '{{range .Config.Env}}{{println .}}{{end}}' > "$TMP/$c.runtime.env" 2>/dev/null || rm -f "$TMP/$c.runtime.env"
done

HASH=$(cd "$TMP" && cat * | sha256sum | cut -d' ' -f1)
if [ -f "$OUT/.last.sha256" ] && [ "$(cat "$OUT/.last.sha256")" = "$HASH" ]; then
  echo "secrets unchanged, no new version"; exit 0
fi

TS=$(date +%Y%m%d-%H%M%S)
FILE="$OUT/secrets-$TS.tar.gpg"
tar -C "$TMP" -cf - . | gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-file "$PASSFILE" \
  --symmetric --cipher-algo AES256 -o "$FILE"
# verify the backup decrypts before trusting it
gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$PASSFILE" -d "$FILE" | tar -tf - >/dev/null
echo "$HASH" > "$OUT/.last.sha256"
# atomic: two runs at the same moment (the path unit + a manual run) must not race on the link
ln -sfn "$(basename "$FILE")" "$OUT/.latest.$$" && mv -Tf "$OUT/.latest.$$" "$OUT/latest.tar.gpg"

if [ -n "${BACKUP_REMOTE:-}" ] && command -v rclone >/dev/null; then
  rclone copy "$FILE" "$BACKUP_REMOTE/secrets/"
fi
echo "secrets backup ok: $FILE"

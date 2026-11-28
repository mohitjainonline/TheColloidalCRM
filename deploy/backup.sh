#!/usr/bin/env bash
# Nightly backup: pg_dump + files -> /data/backups, optionally pushed off-server with rclone.
# Cron:  15 2 * * *  cd /var/www/deploy && ./backup.sh >> /data/backups/backup.log 2>&1
set -euo pipefail
cd "$(dirname "$0")"
set -a; source .env; set +a
DATA_DIR="${DATA_DIR:-/data}"
TS=$(date +%Y%m%d-%H%M%S)
OUT="$DATA_DIR/backups/$TS"
mkdir -p "$OUT"

docker compose exec -T postgres pg_dump -U crm_owner -Fc "$DB_NAME" > "$OUT/db.dump"
tar -C "$DATA_DIR" -czf "$OUT/files.tar.gz" files 2>/dev/null || true
cp .env "$OUT/env.backup" && chmod 600 "$OUT/env.backup"   # contains MASTER_KEY: keep backups private!
(cd "$OUT" && sha256sum * > SHA256SUMS)

if [ -n "${BACKUP_REMOTE:-}" ]; then
  rclone copy "$OUT" "$BACKUP_REMOTE/$TS"
fi
find "$DATA_DIR/backups" -mindepth 1 -maxdepth 1 -type d -mtime +"${BACKUP_KEEP_DAYS:-14}" -exec rm -rf {} +
echo "backup ok: $OUT"

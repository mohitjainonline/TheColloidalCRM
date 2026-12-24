#!/usr/bin/env bash
# Nightly backup: Postgres dump + uploaded files (+ latest encrypted secrets) -> $DATA_DIR/backups/<timestamp>, optional rclone off-server.
# Works with the containers as they run today (plain `docker run`, names below), no docker compose needed.
# Scheduled by systemd: crm-backup.timer (installed by deploy/install-backup-timers.sh).
set -euo pipefail
ENV_FILE=${ENV_FILE:-/data/crm.env}
[ -f "$ENV_FILE" ] && { set -a; source "$ENV_FILE"; set +a; }
DATA_DIR=${DATA_DIR:-/data}
PG_CONTAINER=${PG_CONTAINER:-crm-postgres}
DB_NAME=${DB_NAME:-crm}
DB_USER=${DB_USER:-crm_owner}
KEEP_DAYS=${BACKUP_KEEP_DAYS:-14}
umask 077

TS=$(date +%Y%m%d-%H%M%S)
OUT="$DATA_DIR/backups/db/$TS"
mkdir -p "$OUT"
trap 'echo "backup FAILED: $OUT" >&2; rm -rf "$OUT"' ERR

# custom-format dump, written to a temp name first so a half-written file is never mistaken for a good one
docker exec "$PG_CONTAINER" pg_dump -U "$DB_USER" -Fc "$DB_NAME" > "$OUT/db.dump.part"
mv "$OUT/db.dump.part" "$OUT/db.dump"
# verify the dump is readable (lists its table of contents)
docker exec -i "$PG_CONTAINER" pg_restore --list < "$OUT/db.dump" > /dev/null

# hosted workspace databases (P31: one ws_<id> database per workspace on this server) and the login roles they use
docker exec "$PG_CONTAINER" pg_dumpall -U "$DB_USER" --roles-only > "$OUT/roles.sql"
HOSTED=$(docker exec "$PG_CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" -tAc "SELECT datname FROM pg_database WHERE datname ~ '^ws_[0-9a-f]{32}$' ORDER BY 1")
for db in $HOSTED; do
  mkdir -p "$OUT/hosted"
  docker exec "$PG_CONTAINER" pg_dump -U "$DB_USER" -Fc "$db" > "$OUT/hosted/$db.dump.part"
  mv "$OUT/hosted/$db.dump.part" "$OUT/hosted/$db.dump"
  docker exec -i "$PG_CONTAINER" pg_restore --list < "$OUT/hosted/$db.dump" > /dev/null
done

# _platform holds One Admin's own copies of these backups (encrypted, for Google Drive): leaving it in made every
# backup contain the previous ones and double in size each day (2026-12-24: 34 -> 67 -> 128 MB)
[ -d "$DATA_DIR/files" ] && tar -C "$DATA_DIR" --exclude='files/_platform' -czf "$OUT/files.tar.gz" files
# secrets go in ENCRYPTED (see backup-secrets.sh); a dump without its MASTER_KEY cannot decrypt tenant credentials
[ -e "$DATA_DIR/backups/secrets/latest.tar.gpg" ] && cp -L "$DATA_DIR/backups/secrets/latest.tar.gpg" "$OUT/secrets.tar.gpg"
(cd "$OUT" && find . -type f ! -name SHA256SUMS -printf '%P\n' | sort | xargs sha256sum > SHA256SUMS)
trap - ERR

if [ -n "${BACKUP_REMOTE:-}" ] && command -v rclone >/dev/null; then
  rclone copy "$OUT" "$BACKUP_REMOTE/db/$TS"
fi
find "$DATA_DIR/backups/db" -mindepth 1 -maxdepth 1 -type d -mtime +"$KEEP_DAYS" -exec rm -rf {} +
# disk guard (2026-12-07 the disk filled up with old images and Postgres stopped): remove untagged images, warn early
docker image prune -f >/dev/null 2>&1 || true
USED=$(df --output=pcent / | tail -1 | tr -dc 0-9)
if [ "${USED:-0}" -ge 80 ]; then echo "WARNING: disk ${USED}% used: remove old rollback images (docker image ls | grep before-)" >&2; fi
echo "backup ok: $OUT ($(du -sh "$OUT" | cut -f1), hosted databases: $(echo $HOSTED | wc -w))"

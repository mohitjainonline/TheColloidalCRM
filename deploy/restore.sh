#!/usr/bin/env bash
# Restore a backup made by backup.sh.
#   ./restore.sh /data/backups/db/<timestamp>                 # replaces the live database + files (asks for confirmation)
#   TARGET_DB=crm_restore_test ./restore.sh <folder>          # restore into a separate test database (live data untouched)
# New server: start the postgres container first (same /data/crm.env, so crm_app/crm_admin roles get created), then run this.
# MASTER_KEY must be the one from the same time as the dump: decrypt secrets.tar.gpg with the backup passphrase if needed:
#   gpg -d --batch --pinentry-mode loopback --passphrase-file /root/.crm-backup-passphrase secrets.tar.gpg | tar -x
set -euo pipefail
SRC="${1:?backup folder required}"
ENV_FILE=${ENV_FILE:-/data/crm.env}
[ -f "$ENV_FILE" ] && { set -a; source "$ENV_FILE"; set +a; }
DATA_DIR=${DATA_DIR:-/data}
PG_CONTAINER=${PG_CONTAINER:-crm-postgres}
DB_USER=${DB_USER:-crm_owner}
DB_NAME=${DB_NAME:-crm}
TARGET_DB=${TARGET_DB:-$DB_NAME}
APP_CONTAINERS=${APP_CONTAINERS:-crm-api crm-worker crm-web}
pg() { docker exec -i "$PG_CONTAINER" "$@"; }

(cd "$SRC" && sha256sum -c --quiet SHA256SUMS) && echo "checksums ok"
until pg pg_isready -U "$DB_USER" -d postgres >/dev/null 2>&1; do echo "waiting for $PG_CONTAINER..."; sleep 2; done

LIVE=0; [ "$TARGET_DB" = "$DB_NAME" ] && LIVE=1
if [ $LIVE = 1 ] && [ "${YES:-}" != 1 ]; then
  read -r -p "This REPLACES database '$TARGET_DB' and $DATA_DIR/files. Type 'restore' to continue: " a
  [ "$a" = restore ] || { echo "aborted"; exit 1; }
fi

stopped=()
if [ $LIVE = 1 ]; then
  for c in $APP_CONTAINERS; do docker ps -q -f "name=^${c}$" | grep -q . && { docker stop "$c" >/dev/null; stopped+=("$c"); }; done
fi
restart() { for c in "${stopped[@]}"; do docker start "$c" >/dev/null; done; }
trap restart EXIT

pg dropdb -U "$DB_USER" --if-exists "$TARGET_DB"
pg createdb -U "$DB_USER" "$TARGET_DB"
pg pg_restore -U "$DB_USER" -d "$TARGET_DB" --no-owner --role="$DB_USER" --exit-on-error < "$SRC/db.dump"
[ $LIVE = 1 ] || pg psql -U "$DB_USER" -d postgres -qc "GRANT CONNECT ON DATABASE \"$TARGET_DB\" TO crm_app, crm_admin" || true

if [ $LIVE = 1 ] && [ -f "$SRC/files.tar.gz" ]; then
  rm -rf "$DATA_DIR/files.restore-old"; [ -d "$DATA_DIR/files" ] && mv "$DATA_DIR/files" "$DATA_DIR/files.restore-old"
  tar -C "$DATA_DIR" -xzf "$SRC/files.tar.gz"
  echo "files restored (previous copy kept in $DATA_DIR/files.restore-old)"
fi
echo "restore complete into database '$TARGET_DB'"

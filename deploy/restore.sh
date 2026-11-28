#!/usr/bin/env bash
# Usage: ./restore.sh /data/backups/<timestamp>   (or a folder downloaded from the off-server remote)
# Run on the NEW server after: install docker, clone repo, copy .env (MASTER_KEY must match!).
set -euo pipefail
SRC="${1:?backup folder required}"
cd "$(dirname "$0")"
set -a; source .env; set +a
DATA_DIR="${DATA_DIR:-/data}"

(cd "$SRC" && sha256sum -c SHA256SUMS)
mkdir -p "$DATA_DIR"/{postgres,files,caddy,backups}

docker compose up -d postgres
until docker compose exec -T postgres pg_isready -U crm_owner -d "$DB_NAME" >/dev/null 2>&1; do sleep 2; done

docker compose exec -T postgres dropdb -U crm_owner --if-exists "$DB_NAME" || true
docker compose exec -T postgres createdb -U crm_owner "$DB_NAME"
docker compose exec -T postgres pg_restore -U crm_owner -d "$DB_NAME" --no-owner --role=crm_owner < "$SRC/db.dump"

[ -f "$SRC/files.tar.gz" ] && tar -C "$DATA_DIR" -xzf "$SRC/files.tar.gz"

docker compose up -d
echo "restore complete. Point DNS to this server."

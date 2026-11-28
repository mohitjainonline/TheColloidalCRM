#!/usr/bin/env bash
# Local try-out stack (throw-away Postgres + API :4000 + web :3000), no Docker needed.
#   ./scripts/dev-stack.sh start   |   ./scripts/dev-stack.sh stop
#   APPS="hello" ./scripts/dev-stack.sh start   # also run these container apps natively (127.0.0.1:8180, 8181, ...), only these
# Apps get their keys from deploy/gen-app-keys.mjs (in the throw-away folder) and one scratch database each.
# Listens on 127.0.0.1 only; HOST=0.0.0.0 to reach it from another machine.
# Needs: postgres server binaries, `npm install && npm run build` done. Run as root (uses the postgres user).
set -euo pipefail
cd "$(dirname "$0")/.."
PGBIN=$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)
D=/var/tmp/crm-live; PORT=55440; PG_PORT=$PORT
stop() {
  fuser -k 3000/tcp 4000/tcp >/dev/null 2>&1 || true
  for p in $(seq 8180 8199); do fuser -k $p/tcp >/dev/null 2>&1 || true; done
  su postgres -c "$PGBIN/pg_ctl -D $D/data stop -m fast" >/dev/null 2>&1 || true; rm -rf "$D"; echo stopped
}
[ "${1:-}" = stop ] && { stop; exit 0; }
stop >/dev/null 2>&1 || true
mkdir -p $D; chown postgres $D
su postgres -c "$PGBIN/initdb -D $D/data >/dev/null 2>&1 && $PGBIN/pg_ctl -D $D/data -o '-p $PORT -k /tmp -c listen_addresses=127.0.0.1' -l $D/log start -w >/dev/null"
su postgres -c "$PGBIN/psql -h /tmp -p $PORT -q -c \"CREATE ROLE crm_owner LOGIN SUPERUSER PASSWORD 'o'\" -c \"CREATE DATABASE crm OWNER crm_owner\""
su postgres -c "PGPASSWORD=o $PGBIN/psql -h 127.0.0.1 -p $PORT -U crm_owner -d crm -q" <<'SQL'
CREATE ROLE crm_app LOGIN PASSWORD 'a' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE crm_admin LOGIN PASSWORD 'm' NOSUPERUSER BYPASSRLS;
GRANT CONNECT ON DATABASE crm TO crm_app, crm_admin;
GRANT USAGE ON SCHEMA public TO crm_app, crm_admin;
ALTER DEFAULT PRIVILEGES FOR ROLE crm_owner IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO crm_app, crm_admin;
ALTER DEFAULT PRIVILEGES FOR ROLE crm_owner IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO crm_app, crm_admin;
SQL
export DATABASE_OWNER_URL=postgres://crm_owner:o@127.0.0.1:$PORT/crm DATABASE_URL=postgres://crm_app:a@127.0.0.1:$PORT/crm DATABASE_ADMIN_URL=postgres://crm_admin:m@127.0.0.1:$PORT/crm
export MASTER_KEY=$(openssl rand -base64 32) JWT_SECRET=$(openssl rand -base64 32) STORAGE_LOCAL_PATH=$D/files PORT=4000
node apps/api/dist/migrate.js
APP_PORTS=()
if [ -n "${APPS:-}" ]; then
  read -r -a SLUGS <<<"$APPS"
  ENV_FILE=$D/apps.env node deploy/gen-app-keys.mjs "${SLUGS[@]}" >/dev/null
  set -a; . $D/apps.env; set +a
  EP=(); i=0
  for s in "${SLUGS[@]}"; do EP+=("$s=http://127.0.0.1:$((8180+i))"); APP_PORTS+=($((8180+i))); i=$((i+1)); done
  export DEV_APPS="${APPS// /,}" APP_ENDPOINTS=$(IFS=,; echo "${EP[*]}")
fi
HOST=${HOST:-127.0.0.1} setsid nohup node apps/api/dist/server.js >$D/api.log 2>&1 </dev/null &
i=0
for s in ${APPS:-}; do
  key=APP_KEY_$(echo "$s" | tr a-z- A-Z_)
  su postgres -c "$PGBIN/psql -h /tmp -p $PG_PORT -q -c \"CREATE DATABASE app_${s//-/_} OWNER crm_owner\""
  ( APPDB=postgres://crm_owner:o@127.0.0.1:$PG_PORT/app_${s//-/_}
    HOST=127.0.0.1 PORT=${APP_PORTS[$i]} CORE_URL=http://127.0.0.1:4000 APP_PRIVATE_KEY="${!key}" DEV_DATABASE_URL=$APPDB \
      setsid nohup node apps/$s/dist/main.js >$D/app-$s.log 2>&1 </dev/null & )
  echo "app $s on 127.0.0.1:${APP_PORTS[$i]} (log $D/app-$s.log)"; i=$((i+1))
done
(cd apps/web && API_INTERNAL_URL=http://127.0.0.1:4000 setsid nohup npx next start -H ${HOST:-127.0.0.1} -p 3000 >$D/web.log 2>&1 </dev/null &)
sleep 6; echo "Open http://localhost:3000/login  (logs: $D/api.log, $D/web.log)"

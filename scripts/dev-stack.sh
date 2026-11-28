#!/usr/bin/env bash
# Local try-out stack (throw-away Postgres + API :4000 + web :3000), no Docker needed.
#   ./scripts/dev-stack.sh start   |   ./scripts/dev-stack.sh stop
# Needs: postgres server binaries, `npm install && npm run build` done. Run as root (uses the postgres user).
set -euo pipefail
cd "$(dirname "$0")/.."
PGBIN=$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)
D=/var/tmp/crm-live; PORT=55440
stop() {
  fuser -k 3000/tcp 4000/tcp >/dev/null 2>&1 || true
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
setsid nohup node apps/api/dist/server.js >$D/api.log 2>&1 </dev/null &
(cd apps/web && API_INTERNAL_URL=http://127.0.0.1:4000 setsid nohup npx next start -p 3000 >$D/web.log 2>&1 </dev/null &)
sleep 6; echo "Open http://localhost:3000/login  (logs: $D/api.log, $D/web.log)"

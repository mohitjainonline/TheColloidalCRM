#!/usr/bin/env bash
# One-box demo deployment WITHOUT Docker: Postgres (private cluster) + API + worker + web as systemd services, Caddy on :80.
# Idempotent; run as root:  ./scripts/deploy-demo.sh   (re-run after code changes to rebuild + restart)
# Data lives in /var/lib/crm-demo, secrets in /etc/crm-demo.env (generated once - back it up, losing MASTER_KEY loses stored provider keys).
set -euo pipefail
cd "$(dirname "$0")/.."; ROOT=$(pwd)
PGBIN=$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1); DATA=/var/lib/crm-demo; PORT=55440; ENVF=/etc/crm-demo.env

# stop the throw-away dev stack by port (pkill -f could match this very shell)
fuser -k 3000/tcp 4000/tcp >/dev/null 2>&1 || true
su postgres -c "$PGBIN/pg_ctl -D /var/tmp/crm-live/data stop -m fast" >/dev/null 2>&1 || true; rm -rf /var/tmp/crm-live
command -v caddy >/dev/null || { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq caddy >/dev/null; }

mkdir -p $DATA/files; chown postgres $DATA
if [ ! -d $DATA/pg ]; then
  su postgres -c "$PGBIN/initdb -D $DATA/pg >/dev/null"
  su postgres -c "$PGBIN/pg_ctl -D $DATA/pg -o '-p $PORT -k /tmp -c listen_addresses=127.0.0.1' -l $DATA/pg.log start -w >/dev/null"
  su postgres -c "$PGBIN/psql -h /tmp -p $PORT -q -c \"CREATE ROLE crm_owner LOGIN SUPERUSER PASSWORD '__OWNER__'\" -c \"CREATE DATABASE crm OWNER crm_owner\"" 
  su postgres -c "$PGBIN/pg_ctl -D $DATA/pg stop -m fast >/dev/null"
fi
if [ ! -f $ENVF ]; then
  gen() { openssl rand -hex 16; }
  OW=$(gen); AP=$(gen); AD=$(gen)
  cat > $ENVF <<EOF
NODE_ENV=production
HOST=127.0.0.1
PORT=4000
DATABASE_OWNER_URL=postgres://crm_owner:$OW@127.0.0.1:$PORT/crm
DATABASE_URL=postgres://crm_app:$AP@127.0.0.1:$PORT/crm
DATABASE_ADMIN_URL=postgres://crm_admin:$AD@127.0.0.1:$PORT/crm
MASTER_KEY=$(openssl rand -base64 32)
JWT_SECRET=$(openssl rand -base64 32)
STORAGE_LOCAL_PATH=$DATA/files
EOF
  chmod 600 $ENVF
  echo "ROLES_PENDING=$OW $AP $AD" > $DATA/roles.pending
fi

cat > /etc/systemd/system/crm-pg.service <<EOF
[Unit]
Description=CRM demo PostgreSQL
After=network.target
[Service]
User=postgres
ExecStart=$PGBIN/postgres -D $DATA/pg -p $PORT -k /tmp -c listen_addresses=127.0.0.1 -c shared_buffers=256MB -c max_connections=60
Restart=always
[Install]
WantedBy=multi-user.target
EOF
for s in api worker; do
cat > /etc/systemd/system/crm-$s.service <<EOF
[Unit]
Description=CRM demo $s
After=crm-pg.service
Requires=crm-pg.service
[Service]
WorkingDirectory=$ROOT
EnvironmentFile=$ENVF
$( [ $s = api ] && echo "ExecStartPre=/usr/bin/node apps/api/dist/migrate.js" )
ExecStart=/usr/bin/node apps/api/dist/$( [ $s = api ] && echo server || echo worker ).js
Restart=always
MemoryMax=700M
[Install]
WantedBy=multi-user.target
EOF
done
cat > /etc/systemd/system/crm-web.service <<EOF
[Unit]
Description=CRM demo web
After=crm-api.service
[Service]
WorkingDirectory=$ROOT/apps/web
Environment=NODE_ENV=production PORT=3000 HOSTNAME=127.0.0.1
ExecStart=/usr/bin/npx next start -p 3000 -H 127.0.0.1
Restart=always
MemoryMax=400M
[Install]
WantedBy=multi-user.target
EOF

# roles (first run only): start pg, create app roles with the generated passwords, grant defaults
systemctl daemon-reload; systemctl enable --now crm-pg >/dev/null 2>&1; sleep 3
if [ -f $DATA/roles.pending ]; then
  read -r OW AP AD < <(sed 's/ROLES_PENDING=//' $DATA/roles.pending)
  su postgres -c "$PGBIN/psql -h /tmp -p $PORT -q -c \"ALTER ROLE crm_owner PASSWORD '$OW'\""
  su postgres -c "PGPASSWORD=$OW $PGBIN/psql -h 127.0.0.1 -p $PORT -U crm_owner -d crm -q" <<SQL
CREATE ROLE crm_app LOGIN PASSWORD '$AP' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE crm_admin LOGIN PASSWORD '$AD' NOSUPERUSER BYPASSRLS;
GRANT CONNECT ON DATABASE crm TO crm_app, crm_admin;
GRANT USAGE ON SCHEMA public TO crm_app, crm_admin;
ALTER DEFAULT PRIVILEGES FOR ROLE crm_owner IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO crm_app, crm_admin;
ALTER DEFAULT PRIVILEGES FOR ROLE crm_owner IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO crm_app, crm_admin;
SQL
  rm $DATA/roles.pending
fi

npm install --silent >/dev/null 2>&1; npm run build:libs >/dev/null; npm run build -w @crm/api >/dev/null
API_INTERNAL_URL=http://127.0.0.1:4000 npm run build -w @crm/web >/dev/null

printf ':80 {\n\tencode zstd gzip\n\treverse_proxy 127.0.0.1:3000\n}\n' > /etc/caddy/Caddyfile
systemctl enable crm-api crm-worker crm-web caddy >/dev/null 2>&1
systemctl restart crm-api crm-worker crm-web caddy
sleep 6; systemctl is-active crm-pg crm-api crm-worker crm-web caddy
curl -s -o /dev/null -w "port 80 /login -> %{http_code}\n" localhost/login

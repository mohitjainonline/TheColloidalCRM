#!/usr/bin/env bash
# Engines: every app's engines.test runs on Postgres, MySQL, SQL Server, MongoDB and a Google Sheet; TEST_ENGINES=sheets (or postgres,mysql,mssql,mongodb) narrows it.
# Runs all tests against a throw-away local PostgreSQL (needs postgres binaries; run as root or as a user that can start postgres).
#   ./scripts/test-integration.sh
set -euo pipefail
cd "$(dirname "$0")/.."
PGBIN=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)
[ -x "$PGBIN/initdb" ] || { echo "PostgreSQL server binaries not found (apt install postgresql)"; exit 1; }
D=$(mktemp -d /var/tmp/crm-test-XXXX); PORT=${TEST_PG_PORT:-55433}
if [ "$(id -u)" = 0 ]; then RUN="su postgres -c"; chown postgres "$D"; else RUN="bash -c"; fi
cleanup() { $RUN "$PGBIN/pg_ctl -D $D/data stop -m fast" >/dev/null 2>&1 || true; rm -rf "$D"; }
trap cleanup EXIT

npm run build:libs >/dev/null && npx tsc -b apps/api packages/app-sdk apps/hello apps/inventory apps/payments apps/whatsapp apps/ai apps/webhooks apps/products apps/customers apps/email apps/leads apps/marketing apps/helpdesk apps/workflow apps/fieldsales apps/accounts
$RUN "$PGBIN/initdb -D $D/data --auth-host=scram-sha-256 --auth-local=trust >/dev/null 2>&1 && $PGBIN/pg_ctl -D $D/data -o '-p $PORT -k /tmp -c listen_addresses=127.0.0.1' -l $D/log start -w >/dev/null"
$RUN "$PGBIN/psql -h /tmp -p $PORT -q -c \"CREATE ROLE crm_owner LOGIN SUPERUSER PASSWORD 'o'\" -c \"CREATE DATABASE crm OWNER crm_owner\""
$RUN "PGPASSWORD=o $PGBIN/psql -h 127.0.0.1 -p $PORT -U crm_owner -d crm -q -v ON_ERROR_STOP=1" <<'SQL'
CREATE ROLE crm_app LOGIN PASSWORD 'a' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE crm_admin LOGIN PASSWORD 'm' NOSUPERUSER BYPASSRLS;
GRANT CONNECT ON DATABASE crm TO crm_app, crm_admin;
GRANT USAGE ON SCHEMA public TO crm_app, crm_admin;
ALTER DEFAULT PRIVILEGES FOR ROLE crm_owner IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO crm_app, crm_admin;
ALTER DEFAULT PRIVILEGES FOR ROLE crm_owner IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO crm_app, crm_admin;
SQL

export DATABASE_OWNER_URL=postgres://crm_owner:o@127.0.0.1:$PORT/crm
export DATABASE_URL=postgres://crm_app:a@127.0.0.1:$PORT/crm
export DATABASE_ADMIN_URL=postgres://crm_admin:m@127.0.0.1:$PORT/crm
export DEFAULT_APPS=all              # existing tests exercise every app; marketplace.integration.test.ts builds an app with the real default (none)
export AUTH_RATE_LIMIT_MAX=100000   # tests create many accounts from one IP
export META_APP_SECRET=test-meta-app-secret META_WEBHOOK_VERIFY_TOKEN=test-verify-token
export STORAGE_LOCAL_PATH="$D/files"
export MASTER_KEY=$(openssl rand -base64 32) JWT_SECRET=$(openssl rand -base64 32)
node apps/api/dist/migrate.js

# MySQL (R3): a small throw-away MySQL 8 in Docker for the records tests on MySQL (skipped without Docker, or with NO_MYSQL=1)
if [ -z "${MYSQL_TEST_URL:-}" ] && [ -z "${NO_MYSQL:-}" ] && command -v docker >/dev/null; then
  if ! docker ps --format '{{.Names}}' | grep -qx crm-test-mysql; then
    docker rm -f crm-test-mysql >/dev/null 2>&1 || true
    docker run -d --name crm-test-mysql -m 400m -p 127.0.0.1:33306:3306 --tmpfs /var/lib/mysql:rw,size=512m -e MYSQL_ROOT_PASSWORD=testroot \
      mysql:8.4 --innodb-buffer-pool-size=32M --performance-schema=OFF --skip-log-bin >/dev/null
  fi
  for _ in $(seq 1 60); do docker exec crm-test-mysql mysql -uroot -ptestroot -e 'SELECT 1' >/dev/null 2>&1 && break; sleep 2; done
  export MYSQL_TEST_URL=mysql://root:testroot@127.0.0.1:33306/mysql
fi

# SQL Server (D-Any phase 5): a throw-away SQL Server in Docker (skipped without Docker, or with NO_MSSQL=1). On ARM hosts
# Microsoft ships no SQL Server image; Azure SQL Edge (the same engine, 15.x) stands in.
if [ -z "${MSSQL_TEST_URL:-}" ] && [ -z "${NO_MSSQL:-}" ] && command -v docker >/dev/null; then
  if ! docker ps --format '{{.Names}}' | grep -qx crm-test-mssql; then
    docker rm -f crm-test-mssql >/dev/null 2>&1 || true
    IMG=mcr.microsoft.com/mssql/server:2022-latest; [ "$(uname -m)" = aarch64 ] && IMG=mcr.microsoft.com/azure-sql-edge:latest
    docker run -d --name crm-test-mssql -m 1200m -p 127.0.0.1:31433:1433 --tmpfs /var/opt/mssql/data:rw,size=1g \
      -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD='TestSa_12345!' -e MSSQL_MEMORY_LIMIT_MB=700 "$IMG" >/dev/null
  fi
  for _ in $(seq 1 60); do (exec 3<>/dev/tcp/127.0.0.1/31433) 2>/dev/null && docker logs crm-test-mssql 2>&1 | grep -q 'SQL Server is now ready\|Recovery is complete' && break; sleep 2; done
  export MSSQL_TEST_URL='mssql://sa:TestSa_12345!@127.0.0.1:31433/master?tls=require'
fi

# MongoDB (D-Any phase 5): a one-member replica set in Docker (transactions need one); skipped without Docker or with NO_MONGO=1
if [ -z "${MONGO_TEST_URL:-}" ] && [ -z "${NO_MONGO:-}" ] && command -v docker >/dev/null; then
  if ! docker ps --format '{{.Names}}' | grep -qx crm-test-mongo; then
    docker rm -f crm-test-mongo >/dev/null 2>&1 || true
    docker run -d --name crm-test-mongo -m 600m --ulimit nofile=64000:64000 -p 127.0.0.1:37017:37017 --tmpfs /data/db:rw,size=512m mongo:7 \
      --port 37017 --replSet rs0 --bind_ip_all --wiredTigerCacheSizeGB 0.25 >/dev/null
  fi
  for _ in $(seq 1 60); do docker exec crm-test-mongo mongosh --port 37017 --quiet --eval 'db.runCommand({ping:1}).ok' >/dev/null 2>&1 && break; sleep 2; done
  docker exec crm-test-mongo mongosh --port 37017 --quiet --eval 'try { rs.status().ok } catch (e) { rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:37017"}]}).ok }' >/dev/null
  for _ in $(seq 1 30); do [ "$(docker exec crm-test-mongo mongosh --port 37017 --quiet --eval 'db.hello().isWritablePrimary' 2>/dev/null)" = true ] && break; sleep 1; done
  export MONGO_TEST_URL='mongodb://127.0.0.1:37017/?replicaSet=rs0'
fi

FILES=${TEST_FILES:-$(find apps/api/dist packages/shared/dist packages/app-sdk/dist apps/hello/dist apps/inventory/dist apps/payments/dist apps/whatsapp/dist apps/ai/dist apps/webhooks/dist apps/products/dist apps/customers/dist apps/email/dist apps/leads/dist apps/marketing/dist apps/helpdesk/dist apps/workflow/dist apps/fieldsales/dist apps/accounts/dist -name "*.test.js" | sort)}
node --test $FILES

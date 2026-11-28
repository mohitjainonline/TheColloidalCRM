#!/bin/bash
# Runs once on first DB init. crm_owner (POSTGRES_USER) owns objects.
# crm_app   : tenant-facing, subject to RLS (NO bypass)
# crm_admin : platform jobs (signup, billing, webhooks routing), BYPASSRLS
set -euo pipefail
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<SQL
CREATE ROLE crm_app   LOGIN PASSWORD '${DB_APP_PASSWORD}'   NOSUPERUSER NOBYPASSRLS;
CREATE ROLE crm_admin LOGIN PASSWORD '${DB_ADMIN_PASSWORD}' NOSUPERUSER BYPASSRLS;
GRANT CONNECT ON DATABASE ${POSTGRES_DB} TO crm_app, crm_admin;
GRANT USAGE ON SCHEMA public TO crm_app, crm_admin;
ALTER DEFAULT PRIVILEGES FOR ROLE ${POSTGRES_USER} IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO crm_app, crm_admin;
ALTER DEFAULT PRIVILEGES FOR ROLE ${POSTGRES_USER} IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO crm_app, crm_admin;
SQL
# Schema is applied by the one-shot `migrate` service (db/migrations, owner role).

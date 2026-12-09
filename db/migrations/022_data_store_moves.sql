-- R9: moving an app's data for one workspace to another database (from a Google Sheet, the hosted database or another
-- database). The target's credentials wait here (encrypted) while the app copies and verifies; on success the target
-- becomes the app's store (a data_stores row) and the old store is left as it is (its data is not deleted).
CREATE TABLE data_store_moves (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  app_slug      text NOT NULL REFERENCES apps(slug),
  engine        text NOT NULL CHECK (engine IN ('postgres', 'mysql')),
  host          text NOT NULL,
  port          int NOT NULL,
  database_name text NOT NULL,
  tls_mode      text NOT NULL CHECK (tls_mode IN ('verify', 'require')),
  secret_enc    bytea,
  key_version   int,
  server_version text,
  from_store    text NOT NULL,                       -- what it moved from: sheets / hosted / postgres / mysql / workspace
  status        text NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  report        jsonb,                               -- rows and checksum per table (never values)
  error         text,
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);
CREATE UNIQUE INDEX data_store_moves_one_running ON data_store_moves (tenant_id, app_slug) WHERE status = 'running';
ALTER TABLE data_store_moves ENABLE ROW LEVEL SECURITY;
ALTER TABLE data_store_moves FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON data_store_moves USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

-- BYODB control plane: where each tenant's business data lives. Credentials are vault-encrypted (AAD tenant_id:id).
CREATE TABLE data_stores (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  engine        text NOT NULL CHECK (engine IN ('postgres','mysql','mssql','mongo','sheets')),
  host          text,
  port          int,
  database_name text,
  tls_mode      text NOT NULL DEFAULT 'verify' CHECK (tls_mode IN ('verify','require')),
  secret_enc    bytea,
  key_version   int,
  status        text NOT NULL DEFAULT 'connected' CHECK (status IN ('connected','error','disconnected')),
  schema_version int NOT NULL DEFAULT 0,               -- data-plane migrations applied in the tenant database
  server_version text,
  last_checked_at timestamptz,
  last_error    text,
  created_by    uuid REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  disconnected_at timestamptz
);
-- one live store per tenant
CREATE UNIQUE INDEX data_stores_one_live ON data_stores (tenant_id) WHERE status <> 'disconnected';

ALTER TABLE data_stores ENABLE ROW LEVEL SECURITY;
ALTER TABLE data_stores FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON data_stores USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

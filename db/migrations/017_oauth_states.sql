-- P22: Google OAuth for Google Sheets stores. One row per "Connect Google Sheet" click: the browser comes back with this id
-- as `state`; it is used once, within 10 minutes, by the same workspace that started it (protects against CSRF and replay).
CREATE TABLE oauth_states (
  id         uuid PRIMARY KEY,
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  user_id    uuid NOT NULL REFERENCES users(id),
  provider   text NOT NULL CHECK (provider IN ('google')),
  app_slug   text NOT NULL REFERENCES apps(slug),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);
CREATE INDEX oauth_states_expiry ON oauth_states (expires_at) WHERE used_at IS NULL;
-- control plane (core uses the admin pool for it); row-level security like every tenant table
ALTER TABLE oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_states FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON oauth_states USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

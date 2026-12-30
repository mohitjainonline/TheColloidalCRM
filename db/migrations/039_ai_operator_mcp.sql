-- N8 (2026-12-30): AI operator (chat panel) + One MCP server (remote MCP with OAuth 2.1).
-- Only core's admin login (crm_admin) touches these tables; every row carries tenant_id and core filters on it.

-- the business's AI operator settings: AI on/off, connected AI apps on/off, calls per day, "auto" per category
CREATE TABLE ai_operator_settings (
  tenant_id  uuid PRIMARY KEY REFERENCES tenants(id),
  settings   jsonb NOT NULL DEFAULT '{}',
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- AI calls per business per day (chat rounds + MCP tool calls), for the daily limit
CREATE TABLE ai_operator_usage (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  day       date NOT NULL,
  calls     int NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, day)
);

-- every write an AI did or proposed (pending = waiting for the person's confirm in One)
CREATE TABLE ai_actions (
  id         uuid PRIMARY KEY,
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  user_id    uuid NOT NULL REFERENCES users(id),
  source     text NOT NULL CHECK (source IN ('chat','mcp')),
  client_id  uuid,                                  -- oauth_clients.id for MCP
  tool       text NOT NULL,
  category   text NOT NULL,
  args       jsonb NOT NULL,
  summary    text NOT NULL,
  details    jsonb NOT NULL DEFAULT '[]',
  status     text NOT NULL CHECK (status IN ('pending','running','done','failed','rejected','refused','expired')),
  result     jsonb,
  error      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  expires_at timestamptz
);
CREATE INDEX ai_actions_tenant ON ai_actions (tenant_id, created_at DESC);
CREATE INDEX ai_actions_pending ON ai_actions (tenant_id, user_id) WHERE status = 'pending';

-- OAuth 2.1 for the MCP server: dynamically registered (public, PKCE) clients
CREATE TABLE oauth_clients (
  id            uuid PRIMARY KEY,
  client_id     text NOT NULL UNIQUE,
  client_name   text NOT NULL,
  client_uri    text,
  redirect_uris text[] NOT NULL,
  created_ip    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- one grant = one "Allow" by a person in a business for a client (revoked in Settings → Connected AI apps)
CREATE TABLE oauth_grants (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  user_id      uuid NOT NULL REFERENCES users(id),
  client_id    uuid NOT NULL REFERENCES oauth_clients(id),
  scopes       text[] NOT NULL,
  resource     text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX oauth_grants_tenant ON oauth_grants (tenant_id, created_at DESC);

-- authorization codes (10 minutes, once) and tokens (access 1 hour, refresh 30 days, rotated): only hashes are stored
CREATE TABLE oauth_codes (
  code_hash      text PRIMARY KEY,
  grant_id       uuid NOT NULL REFERENCES oauth_grants(id),
  redirect_uri   text NOT NULL,
  code_challenge text NOT NULL,
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz
);
CREATE TABLE oauth_tokens (
  token_hash text PRIMARY KEY,
  grant_id   uuid NOT NULL REFERENCES oauth_grants(id),
  kind       text NOT NULL CHECK (kind IN ('access','refresh')),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,                           -- refresh: used once (rotation); a reuse revokes the grant
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON ai_operator_settings, ai_operator_usage, ai_actions, oauth_clients, oauth_grants, oauth_codes, oauth_tokens FROM crm_app;
  END IF;
END $$;

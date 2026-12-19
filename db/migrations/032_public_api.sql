-- N9 (2026-12-19): One Public API. A business makes its own API keys (Settings → API); other systems call
-- /api/public/v1/... with them. Only core's admin login (crm_admin) touches these tables (the per-request login crm_app
-- has no rights): core checks the key, then acts for the business with the key's role and person.
CREATE TABLE api_keys (
  id                 uuid PRIMARY KEY,
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  name               text NOT NULL,
  prefix             text NOT NULL UNIQUE,              -- the first characters after one_live_ (shown, used to find the key)
  key_hash           text NOT NULL,                     -- sha256 of the whole key; the key itself is never stored
  scopes             text[] NOT NULL,                   -- e.g. {customers:read, orders:write}
  role_id            uuid NOT NULL REFERENCES roles(id),-- the most this key may do (the role's permissions)
  act_as_user_id     uuid NOT NULL REFERENCES users(id),-- whose records it sees (that person's "Kya dikhe", N1b)
  expires_at         timestamptz,
  ip_allow           text[],                            -- exact addresses; null = any
  require_signature  boolean NOT NULL DEFAULT false,
  secret_enc         bytea,                             -- HMAC signing secret, vault-encrypted (shown once)
  key_version        int,
  rate_per_min       int NOT NULL DEFAULT 60 CHECK (rate_per_min BETWEEN 1 AND 6000),
  created_by         uuid NOT NULL REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_used_at       timestamptz,
  last_ip            text,
  use_count          bigint NOT NULL DEFAULT 0,
  revoked_at         timestamptz,
  replaced_by        uuid REFERENCES api_keys(id)       -- rotate: the new key
);
CREATE INDEX api_keys_tenant ON api_keys (tenant_id, created_at DESC);

-- one row per call (no body, no query string): kept 7 days
CREATE TABLE api_calls (
  id        bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  key_id    uuid REFERENCES api_keys(id),
  at        timestamptz NOT NULL DEFAULT now(),
  ip        text,
  method    text NOT NULL,
  route     text NOT NULL,                              -- the route template, e.g. /public/v1/customers/:id
  status    int NOT NULL,
  ms        int NOT NULL
);
CREATE INDEX api_calls_tenant_at ON api_calls (tenant_id, at DESC);
CREATE INDEX api_calls_at ON api_calls (at);

-- per day, key and route: kept 90 days
CREATE TABLE api_calls_daily (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  key_id    uuid NOT NULL,
  day       date NOT NULL,
  route     text NOT NULL,
  calls     bigint NOT NULL DEFAULT 0,
  errors    bigint NOT NULL DEFAULT 0,
  ms_total  bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, day, route, key_id)
);
CREATE INDEX api_calls_daily_day ON api_calls_daily (day);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON api_keys, api_calls, api_calls_daily FROM crm_app;
  END IF;
END $$;

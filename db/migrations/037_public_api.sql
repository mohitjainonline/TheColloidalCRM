-- N9 (2026-12-19, renumbered 037 on 2026-12-30): One Public API + N9b External channel. A business makes its own API keys (Settings → API); other systems call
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

-- Idempotency-Key on every POST of the Public API: the first answer is kept 24 hours and given again
CREATE TABLE api_idempotency (
  key_id     uuid NOT NULL REFERENCES api_keys(id),
  idem_key   text NOT NULL,
  route      text NOT NULL,
  body_hash  text NOT NULL,
  status     int  NOT NULL DEFAULT 0,                     -- 0 = still running
  response   jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (key_id, idem_key)
);
CREATE INDEX api_idempotency_at ON api_idempotency (created_at);

-- N9b External channel: a messaging tool of the business (its own WhatsApp tool, SMS, Telegram…) joined with an API key.
-- Messages in come through the Public API; replies go out as signed webhooks to the tool's URL.
CREATE TABLE ext_channels (
  id               uuid PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  name             text NOT NULL,
  kind             text NOT NULL DEFAULT 'other' CHECK (kind IN ('whatsapp','sms','telegram','other')),
  webhook_url      text,                                  -- where One sends "send this message" (https, public)
  secret_enc       bytea,                                 -- webhook signing secret, vault-encrypted (shown once)
  key_version      int,
  new_contact_lead boolean NOT NULL DEFAULT false,         -- an unknown contact's first message makes a lead
  enabled          boolean NOT NULL DEFAULT true,
  created_by       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);
CREATE TABLE ext_threads (
  id               uuid PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  channel_id       uuid NOT NULL REFERENCES ext_channels(id),
  contact_ref      text NOT NULL,                         -- the tool's id for the contact (often the phone number)
  contact_name     text,
  phone            text,
  customer_id      uuid,
  assigned_user_id uuid,                                  -- the customer's owner (who sees the thread, N1b)
  lead_id          uuid,
  last_at          timestamptz NOT NULL DEFAULT now(),
  unread           int NOT NULL DEFAULT 0,
  UNIQUE (channel_id, contact_ref)
);
CREATE INDEX ext_threads_tenant ON ext_threads (tenant_id, last_at DESC);
CREATE TABLE ext_messages (
  id              uuid PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  thread_id       uuid NOT NULL REFERENCES ext_threads(id),
  direction       text NOT NULL CHECK (direction IN ('in','out')),
  body            text NOT NULL,
  external_id     text,                                   -- the tool's message id
  status          text NOT NULL CHECK (status IN ('received','queued','sent','delivered','read','failed')),
  error           text,
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  sent_by_user    uuid,
  sent_by         text,                                   -- 'person' | 'workflow' | 'api'
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ext_messages_thread ON ext_messages (thread_id, created_at DESC);
CREATE UNIQUE INDEX ext_messages_in_once ON ext_messages (thread_id, external_id) WHERE direction='in' AND external_id IS NOT NULL;
CREATE INDEX ext_messages_due ON ext_messages (next_attempt_at) WHERE status='queued';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON api_keys, api_calls, api_calls_daily, api_idempotency, ext_channels, ext_threads, ext_messages FROM crm_app;
  END IF;
END $$;

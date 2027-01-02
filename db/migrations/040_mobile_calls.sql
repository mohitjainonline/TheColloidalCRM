-- N12 (2027-01-02): the "One Team" Android app — devices (push tokens, consent, a device key for background sync),
-- the business's call-tracking setting, calls synced from the phone's call log and their recordings (the file itself is
-- in the business's own Google Drive; One keeps only the Drive file id). Core's admin login touches these tables; every
-- row carries tenant_id and core filters on it (RLS on as well, like the other tenant tables).

-- per business: call tracking on/off (off by default: an admin turns it on), recordings, unknown numbers
CREATE TABLE call_settings (
  tenant_id       uuid PRIMARY KEY REFERENCES tenants(id),
  enabled         boolean NOT NULL DEFAULT false,      -- the app may send the call log at all
  recordings      boolean NOT NULL DEFAULT false,      -- the app may upload the phone recorder's files (to the business's Drive)
  wifi_only       boolean NOT NULL DEFAULT true,       -- default for new phones (each person can change it on the phone)
  unknown_calls   boolean NOT NULL DEFAULT true,       -- keep calls with numbers that match nobody (the "Calls" list)
  updated_by      uuid REFERENCES users(id),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- one row per person per phone (a phone used by two people in one business = two rows)
CREATE TABLE mobile_devices (
  id             uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  user_id        uuid NOT NULL REFERENCES users(id),
  device_id      text NOT NULL,                        -- made by the app on first run (random), not a hardware id
  platform       text NOT NULL CHECK (platform IN ('android','ios')),
  flavor         text NOT NULL DEFAULT 'team' CHECK (flavor IN ('team','play')),
  app_version    text,
  model          text,
  key_hash       text NOT NULL,                        -- sha256 of the device key (background sync; shown once to the app)
  fcm_token      text,                                 -- Firebase Cloud Messaging token (null = no push)
  consent        jsonb NOT NULL DEFAULT '{}',          -- { callLog, recordings, push, lang, at }
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  last_sync_at   timestamptz,
  revoked_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id, device_id)
);
CREATE UNIQUE INDEX mobile_devices_key ON mobile_devices (key_hash);
CREATE INDEX mobile_devices_push ON mobile_devices (tenant_id, user_id) WHERE fcm_token IS NOT NULL AND revoked_at IS NULL;
CREATE UNIQUE INDEX mobile_devices_fcm ON mobile_devices (fcm_token) WHERE fcm_token IS NOT NULL AND revoked_at IS NULL;

-- a call from a phone's call log (idempotent per person + phone + the phone's own call id)
CREATE TABLE calls (
  id               uuid PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  user_id          uuid NOT NULL REFERENCES users(id),
  device_id        text NOT NULL,
  device_call_id   text NOT NULL,
  phone            text,                               -- E.164 when it could be read (+9198...), else null (private number)
  raw_number       text,
  direction        text NOT NULL CHECK (direction IN ('in','out','missed','rejected')),
  started_at       timestamptz NOT NULL,
  duration_sec     int NOT NULL DEFAULT 0 CHECK (duration_sec >= 0),
  match            text NOT NULL DEFAULT 'unknown' CHECK (match IN ('lead','customer','unknown','private')),
  lead_id          uuid,                               -- in the Leads app (its own store)
  lead_name        text,
  lead_activity_id uuid,
  customer_id      uuid,                               -- core's customers or the Customers app
  customer_name    text,
  customer_note_id uuid,
  recording_file_id text,                              -- Google Drive file id (the business's Drive)
  recording_name   text,
  recording_mime   text,
  recording_bytes  int,
  recording_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id, device_id, device_call_id)
);
CREATE INDEX calls_tenant_time ON calls (tenant_id, started_at DESC);
CREATE INDEX calls_tenant_user ON calls (tenant_id, user_id, started_at DESC);
CREATE INDEX calls_tenant_phone ON calls (tenant_id, phone);
CREATE INDEX calls_lead ON calls (tenant_id, lead_id) WHERE lead_id IS NOT NULL;
CREATE INDEX calls_customer ON calls (tenant_id, customer_id) WHERE customer_id IS NOT NULL;

ALTER TABLE call_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE call_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON call_settings USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
ALTER TABLE mobile_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE mobile_devices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mobile_devices USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
ALTER TABLE calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE calls FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON calls USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

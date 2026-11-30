-- Webhooks app ("Connect other tools"), postgres. Every object starts with "wh_". One store = one workspace.
CREATE TABLE wh_endpoints (
  id                   uuid PRIMARY KEY,
  url                  text NOT NULL,
  description          text,
  events               jsonb NOT NULL,           -- ["*"] = every event
  secret_sealed        text NOT NULL,            -- the signing secret, sealed by core's vault (opens only for this app and workspace)
  active               boolean NOT NULL DEFAULT true,
  consecutive_failures int NOT NULL DEFAULT 0,   -- switched off automatically after too many
  last_success_at      timestamptz,
  last_failure_at      timestamptz,
  created_by           text,
  created_at           timestamptz NOT NULL,
  updated_at           timestamptz NOT NULL
);

CREATE TABLE wh_deliveries (
  id              uuid PRIMARY KEY,
  endpoint_id     uuid NOT NULL REFERENCES wh_endpoints(id) ON DELETE CASCADE,
  event_id        text NOT NULL,                 -- the event's id: one delivery per endpoint per event
  event_type      text NOT NULL,
  payload         jsonb NOT NULL,                -- the exact envelope that is sent
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL,
  response_status int,                           -- HTTP status only; response bodies are never stored
  error           text,
  created_at      timestamptz NOT NULL,
  delivered_at    timestamptz,
  UNIQUE (endpoint_id, event_id)
);
CREATE INDEX wh_deliveries_due ON wh_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX wh_deliveries_endpoint ON wh_deliveries (endpoint_id, created_at DESC);

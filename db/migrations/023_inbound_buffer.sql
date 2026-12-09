-- P28: events from outside (Meta's WhatsApp webhook, a payment gateway's webhook) that could not be handed to the
-- workspace's app right away (the app restarting, the workspace's database down). Core keeps them here, encrypted,
-- answers the sender 200 (so it does not give up on our address), and the worker hands them over in order once the app
-- can take them. One workspace's trouble never holds up the others. Kept at most 72 hours; then the payload is
-- removed and the workspace is told.
CREATE TABLE inbound_buffer (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  app_slug      text NOT NULL,                      -- whose operation receives it
  op            text NOT NULL,                      -- e.g. whatsapp inbound, payments webhook
  payload_enc   bytea,                              -- the operation's body, encrypted (AAD tenant:id); NULL once finished
  key_version   int,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'dropped', 'expired')),
  attempts      int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error    text,                               -- our code only (e.g. app_unavailable), never the payload
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL DEFAULT now() + interval '72 hours',
  finished_at   timestamptz
);
CREATE INDEX inbound_buffer_pending ON inbound_buffer (tenant_id, app_slug, created_at) WHERE status = 'pending';
CREATE INDEX inbound_buffer_due ON inbound_buffer (next_attempt_at) WHERE status = 'pending';
ALTER TABLE inbound_buffer ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbound_buffer FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON inbound_buffer USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

-- App event bus (P8): events published by apps (from their own outbox) or by core's legacy modules, delivered to every
-- subscribed app that consumes them. At least once; consumers dedupe on event_id. Control plane only; payloads are kept
-- only until every delivery is final (then blanked), like webhook payloads. Design: docs/apps-architecture.md section 6.
CREATE TABLE app_events (
  event_id    text PRIMARY KEY,                 -- the publisher's outbox id (UUID v7): publishing again is a no-op
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  source      text NOT NULL,                    -- app slug, or 'core' for the modules still inside core
  event_type  text NOT NULL,
  payload     jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX app_events_tenant_idx ON app_events (tenant_id, created_at DESC);

CREATE TABLE app_event_deliveries (
  event_id     text NOT NULL REFERENCES app_events(event_id) ON DELETE CASCADE,
  target_app   text NOT NULL REFERENCES apps(slug),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','skipped','parked')),
  attempts     int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error   text,
  delivered_at timestamptz,
  PRIMARY KEY (event_id, target_app)
);
CREATE INDEX app_event_deliveries_due_idx ON app_event_deliveries (next_attempt_at) WHERE status = 'pending';

ALTER TABLE app_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app_events USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
ALTER TABLE app_event_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_event_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app_event_deliveries USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

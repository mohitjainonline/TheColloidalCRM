-- AI never acts on its own: every AI-suggested write is stored here as a proposal and runs only when a permitted human confirms it.
CREATE TABLE ai_proposals (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  kind         text NOT NULL CHECK (kind IN ('order_draft','cancel_order')),
  status       text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','confirmed','rejected')),
  customer_id  uuid REFERENCES customers(id),
  payload      jsonb NOT NULL,
  result       jsonb,
  source_text  text,                                   -- the user's own request text (not customer data); kept so the human can see what was asked
  created_by   uuid NOT NULL REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  decided_at   timestamptz
);
CREATE INDEX ai_proposals_user_idx ON ai_proposals (tenant_id, created_by, created_at DESC);

ALTER TABLE ai_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_proposals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_proposals USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

-- Payment links we create at a tenant's own gateway account (no money lives here; payments are recorded only by verified events).
CREATE TABLE payment_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  invoice_id       uuid NOT NULL REFERENCES invoices(id),
  customer_id      uuid NOT NULL REFERENCES customers(id),
  connection_id    uuid NOT NULL REFERENCES connections(id),
  provider_link_id text,
  short_url        text,
  amount           numeric(14,2) NOT NULL CHECK (amount > 0),
  currency         char(3) NOT NULL,
  status           text NOT NULL DEFAULT 'creating'
                   CHECK (status IN ('creating','created','partially_paid','paid','expired','cancelled','failed')),
  error            text,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX payment_requests_link_uq ON payment_requests (tenant_id, connection_id, provider_link_id) WHERE provider_link_id IS NOT NULL;
CREATE INDEX payment_requests_invoice_idx ON payment_requests (tenant_id, invoice_id);
CREATE TRIGGER trg_payment_requests_updated BEFORE UPDATE ON payment_requests FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- every tenant table needs RLS (001 only covered the tables that existed at that time)
ALTER TABLE payment_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payment_requests USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

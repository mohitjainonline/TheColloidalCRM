-- Online payments app, postgres. Every object starts with "pay_". One store = one workspace.
-- A payment request = one payment link created at the workspace's own Razorpay account for one invoice (Inventory app).
-- The invoice and the customer are referenced by id; the money itself is recorded by the Inventory app.
CREATE TABLE pay_requests (
  id               uuid PRIMARY KEY,
  invoice_id       uuid NOT NULL,
  invoice_no       text NOT NULL,
  customer_id      uuid NOT NULL,
  connection_id    uuid NOT NULL,
  amount           numeric(14,2) NOT NULL CHECK (amount > 0),
  currency         text NOT NULL,
  status           text NOT NULL DEFAULT 'creating' CHECK (status IN ('creating','created','partially_paid','paid','expired','cancelled','failed')),
  provider_link_id text,
  short_url        text,
  error            text,
  created_by       text,
  created_at       timestamptz NOT NULL,
  updated_at       timestamptz NOT NULL
);
CREATE INDEX pay_requests_invoice ON pay_requests (invoice_id, created_at);
CREATE UNIQUE INDEX pay_requests_link ON pay_requests (connection_id, provider_link_id) WHERE provider_link_id IS NOT NULL;

-- verified webhook events, one row per provider event (the second delivery of the same event changes nothing)
CREATE TABLE pay_gateway_events (
  connection_id uuid NOT NULL,
  event_id      text NOT NULL,
  event_type    text NOT NULL,
  result        text NOT NULL,
  received_at   timestamptz NOT NULL,
  PRIMARY KEY (connection_id, event_id)
);

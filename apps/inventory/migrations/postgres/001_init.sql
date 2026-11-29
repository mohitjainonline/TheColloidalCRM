-- Inventory app (stock + orders + invoices + payments + ledger), postgres. Every object starts with "inv_".
-- IDs come from the app (UUID v7); money is numeric(14,2), quantities numeric(14,3); one store = one workspace.
-- Customers and products live in core: they are referenced by id and snapshotted where a document needs them.

CREATE TABLE inv_settings (key text PRIMARY KEY, value text NOT NULL);
INSERT INTO inv_settings (key, value) VALUES ('stock_tracking', 'false');

CREATE TABLE inv_sequences (code text PRIMARY KEY, prefix text NOT NULL, next_value int NOT NULL, padding int NOT NULL);
INSERT INTO inv_sequences (code, prefix, next_value, padding) VALUES ('order', 'ORD-', 1, 5), ('invoice', 'INV-', 1, 5);

-- stock: levels are a projection, movements the audit trail
CREATE TABLE inv_stock_levels (
  product_id uuid PRIMARY KEY,
  on_hand    numeric(14,3) NOT NULL DEFAULT 0,
  reserved   numeric(14,3) NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL,
  CONSTRAINT inv_stock_levels_reserved CHECK (reserved >= 0)
);
CREATE TABLE inv_stock_movements (
  id            uuid PRIMARY KEY,
  product_id    uuid NOT NULL,
  movement_type text NOT NULL,             -- opening, adjustment, reserve, release, sale
  qty           numeric(14,3) NOT NULL,
  ref_type      text NOT NULL,             -- order, manual
  ref_id        uuid,
  reason        text,
  created_by    text,
  created_at    timestamptz NOT NULL
);
CREATE INDEX inv_stock_movements_product ON inv_stock_movements (product_id, created_at);
CREATE INDEX inv_stock_movements_ref ON inv_stock_movements (ref_type, ref_id);

-- orders
CREATE TABLE inv_orders (
  id                 uuid PRIMARY KEY,
  order_no           text NOT NULL,
  customer_id        uuid NOT NULL,
  customer_name      text NOT NULL,                 -- snapshot from core
  source             text NOT NULL,                 -- crm_sales, crm_admin, whatsapp, api
  external_ref       text,                          -- channel message id: dedupe per source
  created_by         text,
  salesperson_id     text,
  status             text NOT NULL,
  approval_status    text NOT NULL,
  payment_status     text NOT NULL DEFAULT 'unpaid',
  fulfilment_status  text NOT NULL DEFAULT 'none',
  subtotal           numeric(14,2) NOT NULL,
  discount_total     numeric(14,2) NOT NULL,
  tax_total          numeric(14,2) NOT NULL,
  shipping_charge    numeric(14,2) NOT NULL,
  total              numeric(14,2) NOT NULL,
  payment_terms_days int,
  credit_check       jsonb NOT NULL,
  notes              text,
  cancel_reason      text,
  created_at         timestamptz NOT NULL,
  updated_at         timestamptz NOT NULL
);
CREATE UNIQUE INDEX inv_orders_no ON inv_orders (order_no);
CREATE UNIQUE INDEX inv_orders_external ON inv_orders (source, external_ref);
CREATE INDEX inv_orders_customer ON inv_orders (customer_id, created_at);

CREATE TABLE inv_order_lines (
  id            uuid PRIMARY KEY,
  order_id      uuid NOT NULL REFERENCES inv_orders (id),
  line_no       int NOT NULL,
  product_id    uuid NOT NULL,
  sku_snapshot  text NOT NULL,
  name_snapshot text NOT NULL,
  hsn_sac       text,
  qty           numeric(14,3) NOT NULL,
  uom           text NOT NULL,
  list_price    numeric(14,2) NOT NULL,
  unit_price    numeric(14,2) NOT NULL,
  discount_amt  numeric(14,2) NOT NULL,
  tax_rate      numeric(6,3) NOT NULL,
  tax_amt       numeric(14,2) NOT NULL,
  line_total    numeric(14,2) NOT NULL,
  price_source  text NOT NULL,
  price_rule_id uuid,
  calc_details  jsonb,
  track_stock   boolean NOT NULL,
  shipped_qty   numeric(14,3) NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX inv_order_lines_no ON inv_order_lines (order_id, line_no);

CREATE TABLE inv_order_status_history (
  id          uuid PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES inv_orders (id),
  from_status text,
  to_status   text NOT NULL,
  changed_by  text,
  reason      text,
  created_at  timestamptz NOT NULL
);
CREATE INDEX inv_order_status_history_order ON inv_order_status_history (order_id, created_at);

-- invoices
CREATE TABLE inv_invoices (
  id              uuid PRIMARY KEY,
  invoice_no      text NOT NULL,
  order_id        uuid REFERENCES inv_orders (id),
  customer_id     uuid NOT NULL,
  type            text NOT NULL,                    -- invoice
  status          text NOT NULL,                    -- issued, partially_paid, paid, void
  issue_date      date NOT NULL,
  due_date        date,
  place_of_supply text NOT NULL,
  taxable_value   numeric(14,2) NOT NULL,
  cgst            numeric(14,2) NOT NULL,
  sgst            numeric(14,2) NOT NULL,
  igst            numeric(14,2) NOT NULL,
  shipping_charge numeric(14,2) NOT NULL,
  total           numeric(14,2) NOT NULL,
  amount_paid     numeric(14,2) NOT NULL DEFAULT 0,
  seller_snapshot jsonb NOT NULL,
  buyer_snapshot  jsonb NOT NULL,
  created_at      timestamptz NOT NULL,
  CONSTRAINT inv_invoices_paid_within_total CHECK (amount_paid >= 0 AND amount_paid <= total)
);
CREATE UNIQUE INDEX inv_invoices_no ON inv_invoices (invoice_no);
CREATE UNIQUE INDEX inv_invoices_one_live_per_order ON inv_invoices (order_id) WHERE type = 'invoice' AND status <> 'void' AND order_id IS NOT NULL;
CREATE INDEX inv_invoices_customer ON inv_invoices (customer_id, issue_date);

CREATE TABLE inv_invoice_lines (
  id            uuid PRIMARY KEY,
  invoice_id    uuid NOT NULL REFERENCES inv_invoices (id),
  line_no       int NOT NULL,
  order_line_id uuid REFERENCES inv_order_lines (id),
  description   text NOT NULL,
  hsn_sac       text,
  qty           numeric(14,3) NOT NULL,
  unit_price    numeric(14,2) NOT NULL,
  discount_amt  numeric(14,2) NOT NULL,
  taxable_value numeric(14,2) NOT NULL,
  tax_rate      numeric(6,3) NOT NULL,
  cgst          numeric(14,2) NOT NULL,
  sgst          numeric(14,2) NOT NULL,
  igst          numeric(14,2) NOT NULL,
  line_total    numeric(14,2) NOT NULL
);
CREATE UNIQUE INDEX inv_invoice_lines_no ON inv_invoice_lines (invoice_id, line_no);

-- payments and their allocation to invoices
CREATE TABLE inv_payments (
  id           uuid PRIMARY KEY,
  customer_id  uuid NOT NULL,
  invoice_id   uuid REFERENCES inv_invoices (id),
  method       text NOT NULL,                       -- gateway, manual, bank_transfer, cash, cheque
  amount       numeric(14,2) NOT NULL,
  currency     text NOT NULL,
  status       text NOT NULL,                       -- captured
  provider     text,                                -- e.g. razorpay connection id: with provider_ref, a payment is recorded once
  provider_ref text,
  recorded_by  text,
  paid_at      timestamptz NOT NULL,
  created_at   timestamptz NOT NULL,
  CONSTRAINT inv_payments_positive CHECK (amount > 0)
);
CREATE UNIQUE INDEX inv_payments_provider_ref ON inv_payments (provider, provider_ref);
CREATE INDEX inv_payments_customer ON inv_payments (customer_id, paid_at);

CREATE TABLE inv_payment_allocations (
  id         uuid PRIMARY KEY,
  payment_id uuid NOT NULL REFERENCES inv_payments (id),
  invoice_id uuid NOT NULL REFERENCES inv_invoices (id),
  amount     numeric(14,2) NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX inv_payment_allocations_once ON inv_payment_allocations (payment_id, invoice_id);
CREATE INDEX inv_payment_allocations_invoice ON inv_payment_allocations (invoice_id);

-- customer ledger (what each customer owes): invoices debit, payments credit
CREATE TABLE inv_ledger_entries (
  id          uuid PRIMARY KEY,
  customer_id uuid NOT NULL,
  entry_type  text NOT NULL,                        -- invoice, payment, adjustment
  debit       numeric(14,2) NOT NULL DEFAULT 0,
  credit      numeric(14,2) NOT NULL DEFAULT 0,
  ref_type    text NOT NULL,
  ref_id      uuid NOT NULL,
  entry_date  date NOT NULL,
  narration   text,
  created_at  timestamptz NOT NULL
);
CREATE UNIQUE INDEX inv_ledger_entries_once ON inv_ledger_entries (ref_type, ref_id, entry_type);
CREATE INDEX inv_ledger_entries_customer ON inv_ledger_entries (customer_id, entry_date);

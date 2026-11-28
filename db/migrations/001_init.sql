-- Unified Business CRM — PostgreSQL 16 schema (foundation → payments)
-- Multi-tenant: every tenant table has tenant_id + Row Level Security.
-- App connects as role `crm_app` (NOT superuser) and runs:  SET LOCAL app.tenant_id = '<uuid>';

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- helper: current tenant from session
CREATE OR REPLACE FUNCTION app_tenant_id() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;

-- =====================================================================
-- 1. PLATFORM (not tenant-scoped)
-- =====================================================================
CREATE TABLE plans (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code          text UNIQUE NOT NULL,                 -- basic / growth / business
  name          text NOT NULL,
  price_monthly numeric(12,2) NOT NULL,
  price_annual  numeric(12,2),
  currency      char(3) NOT NULL DEFAULT 'INR',
  limits        jsonb NOT NULL DEFAULT '{}',          -- users, customers, storage_mb, workflows...
  features      jsonb NOT NULL DEFAULT '{}',
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (                                  -- global identity
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email          citext UNIQUE,
  mobile         text UNIQUE,
  password_hash  text,                                -- null if OTP/social only
  full_name      text,
  email_verified_at  timestamptz,
  mobile_verified_at timestamptz,
  is_platform_admin  boolean NOT NULL DEFAULT false,
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (email IS NOT NULL OR mobile IS NOT NULL)
);

CREATE TABLE tenants (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug          citext UNIQUE NOT NULL,
  legal_name    text NOT NULL,
  display_name  text,
  business_type text,
  industry      text,
  country       char(2) NOT NULL DEFAULT 'IN',
  state         text,
  address       jsonb,
  timezone      text NOT NULL DEFAULT 'Asia/Kolkata',
  currency      char(3) NOT NULL DEFAULT 'INR',
  gstin         text,
  tax_details   jsonb NOT NULL DEFAULT '{}',
  logo_file_id  uuid,
  settings      jsonb NOT NULL DEFAULT '{}',          -- invoice defaults, approval & credit policy
  status        text NOT NULL DEFAULT 'active'
                CHECK (status IN ('pending','active','suspended','closed','deleted')),
  data_region   text NOT NULL DEFAULT 'default',      -- future: dedicated DB routing
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE subscriptions (                          -- CRM subscription (platform billing)
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  plan_id       uuid NOT NULL REFERENCES plans(id),
  status        text NOT NULL CHECK (status IN ('trialing','active','past_due','grace','suspended','cancelled')),
  billing_cycle text NOT NULL CHECK (billing_cycle IN ('monthly','annual')),
  current_period_start timestamptz,
  current_period_end   timestamptz,
  trial_ends_at timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  provider      text,                                  -- platform's own gateway
  provider_subscription_id text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON subscriptions (tenant_id, status);

CREATE TABLE saas_invoices (                          -- invoices WE issue for CRM fees
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  subscription_id uuid REFERENCES subscriptions(id),
  number      text UNIQUE NOT NULL,
  amount      numeric(12,2) NOT NULL,
  tax_amount  numeric(12,2) NOT NULL DEFAULT 0,
  currency    char(3) NOT NULL DEFAULT 'INR',
  status      text NOT NULL CHECK (status IN ('open','paid','failed','void')),
  pdf_file_id uuid,
  issued_at   timestamptz NOT NULL DEFAULT now(),
  paid_at     timestamptz
);

-- =====================================================================
-- 2. TENANT: ACCESS CONTROL
-- =====================================================================
CREATE TABLE roles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  name        text NOT NULL,
  is_system   boolean NOT NULL DEFAULT false,         -- owner/admin/sales... seeded per tenant
  permissions text[] NOT NULL DEFAULT '{}',           -- e.g. {'customer.read','order.create'}
  UNIQUE (tenant_id, name)
);

CREATE TABLE memberships (                            -- user ↔ tenant
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  user_id     uuid NOT NULL REFERENCES users(id),
  role_id     uuid NOT NULL REFERENCES roles(id),
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('invited','active','deactivated')),
  invited_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id)
);
CREATE INDEX ON memberships (user_id);

CREATE TABLE sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id),
  tenant_id   uuid REFERENCES tenants(id),
  refresh_token_hash text NOT NULL,
  user_agent  text, ip inet,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON sessions (user_id);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid,                                    -- null for platform actions
  actor_user_id uuid,
  actor_type  text NOT NULL DEFAULT 'user' CHECK (actor_type IN ('user','system','plugin','ai')),
  action      text NOT NULL,                           -- 'order.cancel', 'credit_limit.change'
  entity_type text,
  entity_id   uuid,
  before_data jsonb, after_data jsonb,
  ip inet, correlation_id uuid,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_log (tenant_id, created_at DESC);
CREATE INDEX ON audit_log (tenant_id, entity_type, entity_id);

-- =====================================================================
-- 3. FILES, SEQUENCES, IDEMPOTENCY, EVENTS
-- =====================================================================
CREATE TABLE files (                                   -- storage-agnostic (local / MinIO / S3)
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  storage_key text NOT NULL,                           -- relative key, never absolute path
  filename    text NOT NULL,
  mime_type   text, size_bytes bigint,
  sha256      text,
  purpose     text,                                    -- product_image, invoice_pdf, import_csv...
  scan_status text NOT NULL DEFAULT 'pending' CHECK (scan_status IN ('pending','clean','infected','skipped')),
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, storage_key)
);

CREATE TABLE number_sequences (                        -- order/invoice numbering per tenant
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  code        text NOT NULL,                           -- 'order','invoice','customer'
  prefix      text NOT NULL DEFAULT '',
  next_value  bigint NOT NULL DEFAULT 1,
  padding     int NOT NULL DEFAULT 5,
  fiscal_year text NOT NULL DEFAULT '',
  PRIMARY KEY (tenant_id, code, fiscal_year)
);

CREATE TABLE idempotency_keys (
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  key         text NOT NULL,
  scope       text NOT NULL,                           -- 'order.create', 'payment.create'
  request_hash text,
  response    jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, scope, key)
);

CREATE TABLE processed_events (                        -- webhook dedupe
  provider    text NOT NULL,
  external_event_id text NOT NULL,
  tenant_id   uuid,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, external_event_id)
);

CREATE TABLE outbox_events (                           -- transactional outbox
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  event_type  text NOT NULL,                           -- 'order.created'
  event_version int NOT NULL DEFAULT 1,
  entity_id   uuid,
  payload     jsonb NOT NULL DEFAULT '{}',
  correlation_id uuid, causation_id uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  attempts    int NOT NULL DEFAULT 0,
  last_error  text
);
CREATE INDEX ON outbox_events (processed_at) WHERE processed_at IS NULL;

-- =====================================================================
-- 4. CONNECTIONS (credential vault + integrations + BYOAI)
-- =====================================================================
CREATE TABLE connections (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  kind        text NOT NULL CHECK (kind IN ('ai','whatsapp','payment','sms','email','logistics','accounting','erp','other')),
  provider    text NOT NULL,                           -- openai, gemini, anthropic, azure_openai, meta_whatsapp, razorpay...
  label       text,
  status      text NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending','connected','error','expired','disconnected')),
  secret_enc  bytea,                                   -- AES-256-GCM envelope ciphertext; NEVER returned by API
  key_version int NOT NULL DEFAULT 1,
  config      jsonb NOT NULL DEFAULT '{}',             -- non-secret: model, fallback_priority, account ids
  external_account_id text,
  last_checked_at timestamptz, last_error text,
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  disconnected_at timestamptz
);
CREATE INDEX ON connections (tenant_id, kind, status);

CREATE TABLE ai_usage_log (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  connection_id uuid REFERENCES connections(id),
  feature     text,                                    -- 'sales_assistant','order_extract'
  model       text,
  input_tokens int, output_tokens int,
  latency_ms  int,
  status      text NOT NULL,                           -- ok / error / timeout
  error_code  text,
  user_id     uuid,
  created_at  timestamptz NOT NULL DEFAULT now()       -- no prompt text stored by default
);
CREATE INDEX ON ai_usage_log (tenant_id, created_at DESC);

CREATE TABLE wa_accounts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  connection_id uuid NOT NULL REFERENCES connections(id),
  waba_id     text NOT NULL,
  phone_number_id text NOT NULL,
  display_phone text,
  quality_rating text,
  catalog_id  text,
  webhook_subscribed boolean NOT NULL DEFAULT false,
  UNIQUE (phone_number_id)                              -- one number → one tenant (webhook routing)
);

CREATE TABLE wa_templates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  wa_account_id uuid NOT NULL REFERENCES wa_accounts(id),
  name        text NOT NULL, language text NOT NULL, category text,
  status      text,                                    -- approved/pending/rejected
  components  jsonb,
  UNIQUE (wa_account_id, name, language)
);

-- =====================================================================
-- 5. CRM MASTER DATA
-- =====================================================================
CREATE TABLE customer_groups (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  name        text NOT NULL,
  price_list_id uuid,                                  -- FK added after price_lists
  UNIQUE (tenant_id, name)
);

CREATE TABLE customers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  code        text NOT NULL,
  business_name text NOT NULL,
  group_id    uuid REFERENCES customer_groups(id),
  price_list_id uuid,                                  -- customer-specific list
  assigned_user_id uuid REFERENCES users(id),          -- salesperson / record-level access
  whatsapp_number text,                                -- E.164
  email       citext,
  gstin       text,
  tax_details jsonb NOT NULL DEFAULT '{}',
  credit_limit numeric(14,2),
  credit_policy text CHECK (credit_policy IN ('block','approval','flag')),   -- null = tenant default
  payment_terms_days int,
  opening_balance numeric(14,2) NOT NULL DEFAULT 0,
  is_sample   boolean NOT NULL DEFAULT false,          -- demo data kept separate
  status      text NOT NULL DEFAULT 'active',
  custom_fields jsonb NOT NULL DEFAULT '{}',
  deleted_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);
CREATE UNIQUE INDEX customers_wa_uq ON customers (tenant_id, whatsapp_number) WHERE whatsapp_number IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX customers_name_trgm ON customers USING gin (business_name gin_trgm_ops);
CREATE INDEX ON customers (tenant_id, assigned_user_id);

CREATE TABLE customer_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  name text NOT NULL, phone text, email citext, designation text,
  is_primary boolean NOT NULL DEFAULT false
);

CREATE TABLE customer_addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('billing','shipping')),
  line1 text, line2 text, city text, state text, state_code text, pincode text,
  country char(2) NOT NULL DEFAULT 'IN',
  is_default boolean NOT NULL DEFAULT false
);

CREATE TABLE consents (                                -- messaging opt-in/out
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  channel text NOT NULL,                               -- whatsapp/sms/email
  status text NOT NULL CHECK (status IN ('opted_in','opted_out')),
  source text, recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON consents (tenant_id, customer_id, channel, recorded_at DESC);

CREATE TABLE customer_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  type text NOT NULL DEFAULT 'note' CHECK (type IN ('note','task','call','collection')),
  body text, due_at timestamptz, done_at timestamptz,
  assigned_user_id uuid REFERENCES users(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vendors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL, name text NOT NULL,
  email citext, phone text, gstin text,
  address jsonb, payment_terms_days int, notes text,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);

-- =====================================================================
-- 6. CATALOGUE + INVENTORY
-- =====================================================================
CREATE TABLE products (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  sku         text NOT NULL,
  name        text NOT NULL,
  description text,
  category    text, brand text, barcode text,
  uom         text NOT NULL DEFAULT 'pcs',
  hsn_sac     text,
  tax_rate    numeric(6,3) NOT NULL DEFAULT 0,
  mrp         numeric(14,2),
  base_price  numeric(14,2) NOT NULL,
  price_includes_tax boolean NOT NULL DEFAULT false,
  min_order_qty numeric(14,3) NOT NULL DEFAULT 1,
  qty_multiple  numeric(14,3),
  track_stock boolean NOT NULL DEFAULT true,
  is_active   boolean NOT NULL DEFAULT true,
  is_sample   boolean NOT NULL DEFAULT false,
  vendor_id   uuid REFERENCES vendors(id),
  wa_catalog_status text,                              -- synced / pending / error
  wa_product_id text, wa_sync_error text,
  attributes  jsonb NOT NULL DEFAULT '{}',
  deleted_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, sku)
);
CREATE INDEX products_name_trgm ON products USING gin (name gin_trgm_ops);

CREATE TABLE product_files (
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  file_id    uuid NOT NULL REFERENCES files(id),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  sort_order int NOT NULL DEFAULT 0,
  PRIMARY KEY (product_id, file_id)
);

CREATE TABLE stock_levels (                            -- projection; truth = stock_movements
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  product_id  uuid NOT NULL REFERENCES products(id),
  on_hand     numeric(14,3) NOT NULL DEFAULT 0,
  reserved    numeric(14,3) NOT NULL DEFAULT 0,
  low_stock_threshold numeric(14,3),
  PRIMARY KEY (tenant_id, product_id),
  CHECK (reserved >= 0)
);

CREATE TABLE stock_movements (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  product_id  uuid NOT NULL REFERENCES products(id),
  movement_type text NOT NULL CHECK (movement_type IN ('opening','adjustment','sale','reserve','release','return','purchase')),
  qty         numeric(14,3) NOT NULL,                  -- signed
  ref_type    text, ref_id uuid, reason text,
  created_by  uuid, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON stock_movements (tenant_id, product_id, created_at DESC);

-- =====================================================================
-- 7. PRICING ENGINE
-- =====================================================================
CREATE TABLE price_lists (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  name        text NOT NULL,
  type        text NOT NULL CHECK (type IN ('default','group','customer','promotion')),
  currency    char(3) NOT NULL DEFAULT 'INR',
  valid_from  date, valid_to date,
  is_active   boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, name)
);
ALTER TABLE customer_groups ADD FOREIGN KEY (price_list_id) REFERENCES price_lists(id);
ALTER TABLE customers       ADD FOREIGN KEY (price_list_id) REFERENCES price_lists(id);

CREATE TABLE price_list_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  price_list_id uuid NOT NULL REFERENCES price_lists(id) ON DELETE CASCADE,
  product_id  uuid NOT NULL REFERENCES products(id),
  min_qty     numeric(14,3) NOT NULL DEFAULT 1,        -- quantity slab
  price       numeric(14,2),
  discount_pct numeric(6,3),
  discount_amt numeric(14,2),
  valid_from  date, valid_to date,
  CHECK (price IS NOT NULL OR discount_pct IS NOT NULL OR discount_amt IS NOT NULL),
  UNIQUE (price_list_id, product_id, min_qty, valid_from)
);
CREATE INDEX ON price_list_items (tenant_id, product_id);

CREATE TABLE customer_product_prices (                 -- negotiated/contract price (highest precedence)
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  product_id  uuid NOT NULL REFERENCES products(id),
  price       numeric(14,2) NOT NULL,
  min_qty     numeric(14,3) NOT NULL DEFAULT 1,
  valid_from  date, valid_to date,
  is_excluded boolean NOT NULL DEFAULT false,          -- customer must not buy this product
  created_by  uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, product_id, min_qty, valid_from)
);

-- =====================================================================
-- 8. ORDERS
-- =====================================================================
CREATE TABLE orders (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  order_no    text NOT NULL,
  customer_id uuid NOT NULL REFERENCES customers(id),
  source      text NOT NULL CHECK (source IN ('whatsapp','crm_sales','crm_admin','portal','api','ai')),
  created_by  uuid REFERENCES users(id),               -- null if customer-created
  salesperson_id uuid REFERENCES users(id),
  order_date  date NOT NULL DEFAULT current_date,
  status      text NOT NULL DEFAULT 'draft' CHECK (status IN
              ('draft','pending_validation','pending_approval','confirmed','processing',
               'dispatched','delivered','completed','cancelled','returned')),
  payment_status text NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid','pending','partial','paid','refunded')),
  fulfilment_status text NOT NULL DEFAULT 'none' CHECK (fulfilment_status IN ('none','partial','full')),
  approval_status text NOT NULL DEFAULT 'not_required' CHECK (approval_status IN ('not_required','pending','approved','rejected')),
  subtotal    numeric(14,2) NOT NULL DEFAULT 0,
  discount_total numeric(14,2) NOT NULL DEFAULT 0,
  tax_total   numeric(14,2) NOT NULL DEFAULT 0,
  shipping_charge numeric(14,2) NOT NULL DEFAULT 0,
  total       numeric(14,2) NOT NULL DEFAULT 0,
  currency    char(3) NOT NULL DEFAULT 'INR',
  payment_terms_days int,
  billing_address jsonb, shipping_address jsonb,        -- snapshot
  credit_check jsonb,                                   -- rule applied + result (recorded per order)
  notes       text,
  cancel_reason text,
  version     int NOT NULL DEFAULT 1,
  external_ref text,                                    -- e.g. WhatsApp message id → dedupe
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, order_no)
);
CREATE UNIQUE INDEX orders_external_ref_uq ON orders (tenant_id, source, external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX ON orders (tenant_id, customer_id, order_date DESC);
CREATE INDEX ON orders (tenant_id, status);

CREATE TABLE order_lines (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  line_no     int NOT NULL,
  product_id  uuid NOT NULL REFERENCES products(id),
  sku_snapshot text NOT NULL, name_snapshot text NOT NULL,
  hsn_sac     text,
  qty         numeric(14,3) NOT NULL CHECK (qty > 0),
  uom         text NOT NULL,
  -- immutable price/tax snapshot
  list_price  numeric(14,2) NOT NULL,
  unit_price  numeric(14,2) NOT NULL,
  discount_amt numeric(14,2) NOT NULL DEFAULT 0,
  tax_rate    numeric(6,3) NOT NULL,
  tax_amt     numeric(14,2) NOT NULL,
  line_total  numeric(14,2) NOT NULL,
  price_source text NOT NULL,                           -- customer_product|customer_list|group_list|slab|base
  price_rule_id uuid,
  calc_details jsonb NOT NULL DEFAULT '{}',
  shipped_qty numeric(14,3) NOT NULL DEFAULT 0,
  UNIQUE (order_id, line_no)
);

CREATE TABLE order_status_history (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status text, to_status text NOT NULL,
  changed_by uuid, reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- =====================================================================
-- 9. INVOICING, PAYMENTS, LEDGER
-- =====================================================================
CREATE TABLE invoices (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  invoice_no  text NOT NULL,
  order_id    uuid REFERENCES orders(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  type        text NOT NULL DEFAULT 'invoice' CHECK (type IN ('invoice','credit_note','debit_note')),
  status      text NOT NULL DEFAULT 'issued' CHECK (status IN ('draft','issued','partially_paid','paid','void')),
  issue_date  date NOT NULL DEFAULT current_date,
  due_date    date,
  place_of_supply text,
  taxable_value numeric(14,2) NOT NULL, cgst numeric(14,2) NOT NULL DEFAULT 0,
  sgst numeric(14,2) NOT NULL DEFAULT 0, igst numeric(14,2) NOT NULL DEFAULT 0,
  other_tax numeric(14,2) NOT NULL DEFAULT 0,
  shipping_charge numeric(14,2) NOT NULL DEFAULT 0,
  total       numeric(14,2) NOT NULL,
  amount_paid numeric(14,2) NOT NULL DEFAULT 0,
  seller_snapshot jsonb, buyer_snapshot jsonb,          -- GSTIN/address frozen at issue
  einvoice    jsonb,                                    -- IRN/ack, when applicable
  pdf_file_id uuid REFERENCES files(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, invoice_no)
);
CREATE INDEX ON invoices (tenant_id, customer_id, due_date);

CREATE TABLE invoice_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  invoice_id uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  line_no int NOT NULL, order_line_id uuid REFERENCES order_lines(id),
  description text NOT NULL, hsn_sac text,
  qty numeric(14,3) NOT NULL, unit_price numeric(14,2) NOT NULL,
  discount_amt numeric(14,2) NOT NULL DEFAULT 0,
  taxable_value numeric(14,2) NOT NULL, tax_rate numeric(6,3) NOT NULL,
  cgst numeric(14,2) NOT NULL DEFAULT 0, sgst numeric(14,2) NOT NULL DEFAULT 0, igst numeric(14,2) NOT NULL DEFAULT 0,
  line_total numeric(14,2) NOT NULL,
  UNIQUE (invoice_id, line_no)
);

CREATE TABLE payments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  order_id    uuid REFERENCES orders(id),
  invoice_id  uuid REFERENCES invoices(id),
  connection_id uuid REFERENCES connections(id),
  method      text NOT NULL CHECK (method IN ('gateway','manual','bank_transfer','cash','cheque')),
  amount      numeric(14,2) NOT NULL CHECK (amount > 0),
  currency    char(3) NOT NULL DEFAULT 'INR',
  status      text NOT NULL DEFAULT 'created' CHECK (status IN ('created','link_sent','authorized','captured','failed','refunded','partially_refunded')),
  provider_ref text,                                    -- gateway payment/link id
  link_url    text,
  verified_at timestamptz,                              -- set ONLY from verified webhook/reconciliation
  recorded_by uuid REFERENCES users(id),                -- for manual payments
  paid_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX payments_provider_uq ON payments (tenant_id, connection_id, provider_ref) WHERE provider_ref IS NOT NULL;

CREATE TABLE payment_allocations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  payment_id  uuid NOT NULL REFERENCES payments(id),
  invoice_id  uuid NOT NULL REFERENCES invoices(id),
  amount      numeric(14,2) NOT NULL CHECK (amount > 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (payment_id, invoice_id)                       -- same payment can't allocate twice to one invoice
);

CREATE TABLE ledger_entries (                           -- append-only customer ledger
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  entry_type  text NOT NULL CHECK (entry_type IN ('opening','invoice','payment','credit_note','debit_note','adjustment','refund')),
  debit       numeric(14,2) NOT NULL DEFAULT 0,
  credit      numeric(14,2) NOT NULL DEFAULT 0,
  ref_type    text, ref_id uuid,
  entry_date  date NOT NULL DEFAULT current_date,
  narration   text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, ref_type, ref_id, entry_type)      -- idempotent posting
);
CREATE INDEX ON ledger_entries (tenant_id, customer_id, entry_date);

-- =====================================================================
-- 10. COMMUNICATION HUB
-- =====================================================================
CREATE TABLE conversations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  customer_id uuid REFERENCES customers(id),
  channel     text NOT NULL,                              -- whatsapp/email/sms
  wa_account_id uuid REFERENCES wa_accounts(id),
  contact_address text NOT NULL,                          -- phone / email
  assigned_user_id uuid REFERENCES users(id),
  state       jsonb NOT NULL DEFAULT '{}',                -- order-bot state (cart etc.)
  window_expires_at timestamptz,                          -- WA 24h service window
  status      text NOT NULL DEFAULT 'open',
  last_message_at timestamptz,
  UNIQUE (tenant_id, channel, wa_account_id, contact_address)
);

CREATE TABLE messages (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  direction   text NOT NULL CHECK (direction IN ('in','out','internal')),
  type        text NOT NULL DEFAULT 'text',
  body        text,
  payload     jsonb,                                       -- provider-specific details retained
  provider_message_id text,
  status      text CHECK (status IN ('queued','sent','delivered','read','failed')),
  error       text,
  sent_by     uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX messages_provider_uq ON messages (tenant_id, provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX ON messages (tenant_id, conversation_id, created_at);

-- =====================================================================
-- 11. PLUGINS (registry now; runtime tables in Phase 6) + WORKFLOWS (Phase 5)
-- =====================================================================
CREATE TABLE plugins (                                    -- global registry
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL, version text NOT NULL,
  manifest jsonb NOT NULL,
  owner_type text NOT NULL CHECK (owner_type IN ('official','third_party','private')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','in_review','published','revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (slug, version)
);

CREATE TABLE plugin_installs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plugin_id uuid NOT NULL REFERENCES plugins(id),
  granted_permissions text[] NOT NULL DEFAULT '{}',
  config jsonb NOT NULL DEFAULT '{}',
  enabled boolean NOT NULL DEFAULT false,
  installed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, plugin_id)
);

CREATE TABLE workflows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL, trigger_event text NOT NULL,
  version int NOT NULL DEFAULT 1,
  definition jsonb NOT NULL,                              -- steps / conditions / branches
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','disabled')),
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name, version)
);

CREATE TABLE workflow_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  workflow_id uuid NOT NULL REFERENCES workflows(id),
  workflow_version int NOT NULL,
  trigger_ref uuid, status text NOT NULL, log jsonb NOT NULL DEFAULT '[]',
  started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
);

-- =====================================================================
-- 12. updated_at TRIGGERS + ROW LEVEL SECURITY (all tenant tables)
-- =====================================================================
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT c.table_name FROM information_schema.columns c
           WHERE c.table_schema='public' AND c.column_name='updated_at' LOOP
    EXECUTE format('CREATE TRIGGER trg_%I_updated BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()', t, t);
  END LOOP;

  FOR t IN SELECT c.table_name FROM information_schema.columns c
           JOIN information_schema.tables tb ON tb.table_name=c.table_name AND tb.table_schema=c.table_schema
           WHERE c.table_schema='public' AND c.column_name='tenant_id' AND tb.table_type='BASE TABLE'
             AND c.table_name NOT IN ('processed_events') LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
  END LOOP;
END $$;
-- Note: audit_log.tenant_id may be NULL (platform events) → hidden from tenants by RLS (NULL ≠ tenant); platform role bypasses.
-- Platform/admin jobs use a separate DB role with BYPASSRLS; the tenant-facing app role `crm_app` must NOT have it.

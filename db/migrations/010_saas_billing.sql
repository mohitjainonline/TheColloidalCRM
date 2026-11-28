-- SaaS billing (P6): each app subscription is paid monthly through the PLATFORM's Razorpay account (Razorpay Subscriptions).
-- Design: docs/apps-architecture.md section 7. Control plane only.

-- one Razorpay plan per app and price (a price change creates a new plan; running subscriptions keep theirs)
ALTER TABLE apps ADD COLUMN razorpay_plan_id text, ADD COLUMN razorpay_plan_amount_paise int;

ALTER TABLE app_subscriptions
  ADD COLUMN provider_status text,                 -- last Razorpay subscription status seen (created, authenticated, active, pending, halted, cancelled, completed)
  ADD COLUMN read_only_since timestamptz;          -- start of the read-only period; cancelled after BILLING_READ_ONLY_DAYS
CREATE UNIQUE INDEX app_subscriptions_provider_idx ON app_subscriptions (provider_subscription_id) WHERE provider_subscription_id IS NOT NULL;

-- every Razorpay webhook event is applied once (X-Razorpay-Event-Id)
CREATE TABLE saas_billing_events (
  event_id    text PRIMARY KEY,
  event_type  text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- tax invoices we issue for app fees: one per captured Razorpay payment
ALTER TABLE saas_invoices
  ADD COLUMN app_subscription_id uuid REFERENCES app_subscriptions(id),
  ADD COLUMN app_slug            text,
  ADD COLUMN provider_payment_id text,
  ADD COLUMN period_start        timestamptz,
  ADD COLUMN period_end          timestamptz,
  ADD COLUMN taxable_amount      numeric(12,2),
  ADD COLUMN cgst                numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN sgst                numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN igst                numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN seller_gstin        text,
  ADD COLUMN seller_state_code   text,
  ADD COLUMN buyer_name          text,
  ADD COLUMN buyer_gstin         text,
  ADD COLUMN buyer_state_code    text;
CREATE UNIQUE INDEX saas_invoices_payment_idx ON saas_invoices (provider_payment_id) WHERE provider_payment_id IS NOT NULL;
CREATE INDEX saas_invoices_tenant_idx ON saas_invoices (tenant_id, issued_at DESC);
ALTER TABLE saas_invoices ADD CONSTRAINT saas_invoices_tax_parts CHECK (taxable_amount IS NULL OR taxable_amount + cgst + sgst + igst = amount);

-- gap-free invoice numbers per Indian financial year (April-March): SAAS/2026-27/000001
CREATE TABLE saas_invoice_sequences (
  fy   text PRIMARY KEY,
  last int NOT NULL DEFAULT 0
);

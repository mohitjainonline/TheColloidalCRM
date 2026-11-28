-- Billing safety nets (enforced by the database even if application code has a bug).

-- one live (non-void) invoice per order; a voided invoice can be re-issued
CREATE UNIQUE INDEX invoices_one_live_per_order ON invoices (order_id)
  WHERE type = 'invoice' AND status <> 'void' AND order_id IS NOT NULL;

-- an invoice can never be over-paid, whatever the allocation code does
ALTER TABLE invoices ADD CONSTRAINT invoices_paid_within_total CHECK (amount_paid >= 0 AND amount_paid <= total);

CREATE INDEX payments_customer_idx ON payments (tenant_id, customer_id, created_at DESC);
CREATE INDEX payment_allocations_invoice_idx ON payment_allocations (invoice_id);

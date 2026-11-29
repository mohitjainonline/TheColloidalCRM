-- 13d: invoices live in the Inventory app (its own database). A payment link request keeps the invoice id as a plain
-- reference; the customer stays a real foreign key (customers are core's).
ALTER TABLE payment_requests DROP CONSTRAINT IF EXISTS payment_requests_invoice_id_fkey;

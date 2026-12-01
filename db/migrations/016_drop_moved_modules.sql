-- P20: the modules that moved into apps leave core. Their tables go from the platform database; the apps keep their own
-- data in their stores (Inventory: orders, invoices, payments, ledger, stock; Online payments: payment links; WhatsApp:
-- conversations, messages, consents; AI: proposals, usage; Connect other tools: endpoints, deliveries).
-- What was in these tables (demo data on the live server) is in the backups taken before this migration.
-- Customers' own databases (BYODB) are NOT touched: their old tables stay there, unused.
DROP TABLE IF EXISTS
  payment_allocations, payments, ledger_entries, invoice_lines, invoices,
  order_status_history, order_lines, orders, idempotency_keys,
  stock_movements, stock_levels,
  messages, conversations, consents, processed_events,
  payment_requests, ai_proposals, ai_usage_log,
  webhook_deliveries, webhook_endpoints
  CASCADE;
-- orders and invoices are numbered by the Inventory app now
DELETE FROM number_sequences WHERE code IN ('order', 'invoice');

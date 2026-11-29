-- 13e: Orders and Invoices & ledger are now part of the Inventory app (its own container). Workspaces keep what they had.
-- 1. A workspace with Orders or Invoices gets Inventory with the best status it had (never a worse one than it has now).
WITH best AS (
  SELECT DISTINCT ON (tenant_id) tenant_id, status, trial_ends_at, current_period_end, grace_ends_at, started_at
    FROM app_subscriptions
   WHERE app_slug IN ('orders', 'invoices', 'inventory') AND status <> 'cancelled'
   ORDER BY tenant_id, array_position(ARRAY['active', 'grace', 'trial', 'read_only'], status), current_period_end DESC NULLS LAST
)
INSERT INTO app_subscriptions (tenant_id, app_slug, status, source, trial_ends_at, current_period_end, grace_ends_at, started_at)
SELECT tenant_id, 'inventory', status, 'legacy', trial_ends_at, current_period_end, grace_ends_at, started_at FROM best
ON CONFLICT (tenant_id, app_slug) DO UPDATE
   SET status = EXCLUDED.status, trial_ends_at = EXCLUDED.trial_ends_at, current_period_end = EXCLUDED.current_period_end,
       grace_ends_at = EXCLUDED.grace_ends_at, cancelled_at = NULL, cancel_at_period_end = false
 WHERE app_subscriptions.status = 'cancelled'
    OR array_position(ARRAY['active', 'grace', 'trial', 'read_only'], EXCLUDED.status) < array_position(ARRAY['active', 'grace', 'trial', 'read_only'], app_subscriptions.status);

-- 2. The old apps end (no billing ran on them: platform billing was not switched on).
UPDATE app_subscriptions SET status = 'cancelled', cancelled_at = now() WHERE app_slug IN ('orders', 'invoices') AND status <> 'cancelled';
UPDATE apps SET is_active = false, updated_at = now() WHERE slug IN ('orders', 'invoices');

-- 3. The app list mirrored into the workspace settings.
UPDATE tenants t SET settings = jsonb_set(COALESCE(t.settings, '{}'::jsonb), '{plugins}',
  COALESCE((SELECT jsonb_agg(s.app_slug ORDER BY s.app_slug) FROM app_subscriptions s WHERE s.tenant_id = t.id AND s.status <> 'cancelled'), '[]'::jsonb));

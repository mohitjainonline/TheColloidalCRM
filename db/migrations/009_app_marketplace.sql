-- Apps marketplace (P4): the catalogue of paid apps and each workspace's subscription to them. Control plane only.
-- Design: docs/apps-architecture.md sections 2 and 7.

-- Catalogue. Rows come from the registry in code (apps/api/src/modules/marketplace/registry.ts), upserted at boot.
CREATE TABLE apps (
  slug              text PRIMARY KEY,
  name              text NOT NULL,
  depends_on        text[] NOT NULL DEFAULT '{}',
  price_monthly_inr numeric(12,2),                    -- NULL = price not decided yet
  trial_days        int NOT NULL DEFAULT 0,
  is_active         boolean NOT NULL DEFAULT true,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- One row per (workspace, app), ever. Cancelling keeps the row (and the data); subscribing again reuses it.
CREATE TABLE app_subscriptions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  app_slug           text NOT NULL REFERENCES apps(slug),
  status             text NOT NULL CHECK (status IN ('trial','active','grace','read_only','cancelled')),
  source             text NOT NULL CHECK (source IN ('legacy','default','trial','manual','razorpay')),
  trial_ends_at      timestamptz,
  current_period_end timestamptz,
  grace_ends_at      timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  provider_subscription_id text,                      -- Razorpay subscription id (P6)
  started_at         timestamptz NOT NULL DEFAULT now(),
  cancelled_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, app_slug)
);
CREATE INDEX app_subscriptions_live_idx ON app_subscriptions (tenant_id) WHERE status <> 'cancelled';
CREATE TRIGGER trg_app_subscriptions_updated BEFORE UPDATE ON app_subscriptions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE app_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app_subscriptions USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

INSERT INTO apps (slug, name, depends_on, trial_days) VALUES
  ('customers', 'Customers',           '{}',                     14),
  ('products',  'Products',            '{}',                     14),
  ('inventory', 'Inventory',           '{products}',             14),
  ('orders',    'Orders',              '{customers,products}',   14),
  ('invoices',  'Invoices & ledger',   '{orders}',               14),
  ('payments',  'Online payments',     '{invoices}',             14),
  ('whatsapp',  'WhatsApp Business',   '{orders}',               14),
  ('ai',        'AI assistant',        '{}',                     14),
  ('webhooks',  'Connect other tools', '{}',                     14);

-- Existing workspaces keep what they use today (strangler: the live site must not lose anything).
--  * the four former core modules were free for everyone -> active
--  * the five former plugins: the workspace's settings.plugins list; no list at all meant "everything on"
INSERT INTO app_subscriptions (tenant_id, app_slug, status, source)
SELECT t.id, a.slug, 'active', 'legacy'
  FROM tenants t CROSS JOIN apps a
 WHERE a.slug IN ('customers','products','orders','invoices')
    OR NOT (t.settings ? 'plugins')
    OR jsonb_typeof(t.settings->'plugins') <> 'array'
    OR (t.settings->'plugins') ? a.slug;

-- settings.plugins becomes a mirror of the entitled apps (business rules in the customer's database read it there)
UPDATE tenants t SET settings = jsonb_set(COALESCE(t.settings, '{}'::jsonb), '{plugins}',
  COALESCE((SELECT jsonb_agg(s.app_slug ORDER BY s.app_slug) FROM app_subscriptions s WHERE s.tenant_id = t.id AND s.status <> 'cancelled'), '[]'::jsonb));

-- Coupons (owner 2026-12-20): the platform admin makes discount codes (1–100 %, for N months or for good, all apps or some).
-- A subscriber enters a code on Billing, or the admin applies one to a business. 100 % = free for that time: the covered
-- apps run as a trial until the coupon ends (then the normal rules: pay, or read-only). Partial % = a cheaper Razorpay plan
-- for that many monthly charges. Control plane only (crm_admin); people's logins never read these tables directly.
CREATE TABLE coupons (
  id          uuid PRIMARY KEY,
  code        text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{2,31}$'),
  percent     integer NOT NULL CHECK (percent BETWEEN 1 AND 100),
  months      integer CHECK (months IS NULL OR months BETWEEN 1 AND 60),   -- NULL = for good
  apps        text[],                                                      -- NULL = every app
  max_uses    integer CHECK (max_uses IS NULL OR max_uses > 0),
  uses        integer NOT NULL DEFAULT 0,
  valid_until timestamptz,
  note        text,
  active      boolean NOT NULL DEFAULT true,
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE coupon_redemptions (
  id          uuid PRIMARY KEY,
  coupon_id   uuid NOT NULL REFERENCES coupons(id),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  percent     integer NOT NULL,
  apps        text[],
  starts_at   timestamptz NOT NULL DEFAULT now(),
  ends_at     timestamptz,                                                 -- NULL = for good
  applied_by  text NOT NULL CHECK (applied_by IN ('subscriber', 'admin')),
  actor_id    uuid REFERENCES users(id),
  reminded_at timestamptz,
  removed_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (coupon_id, tenant_id)
);
CREATE INDEX coupon_redemptions_tenant ON coupon_redemptions (tenant_id) WHERE removed_at IS NULL;
ALTER TABLE app_subscriptions DROP CONSTRAINT IF EXISTS app_subscriptions_source_check;
ALTER TABLE app_subscriptions ADD CONSTRAINT app_subscriptions_source_check CHECK (source IN ('legacy','default','trial','manual','razorpay','coupon'));
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON coupons, coupon_redemptions FROM crm_app;
  END IF;
END $$;

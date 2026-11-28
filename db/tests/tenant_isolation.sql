-- Tenant isolation test. Run AFTER schema.sql, as a superuser/owner:
--   psql -v ON_ERROR_STOP=1 -d crm -f db/tests/tenant_isolation.sql
-- Fails (raises exception) if any cross-tenant access is possible.

BEGIN;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='crm_test_app') THEN
    CREATE ROLE crm_test_app NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO crm_test_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO crm_test_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO crm_test_app;

-- seed two tenants + data (as owner; owner bypasses RLS only if superuser, so use FORCE: set tenant per insert)
INSERT INTO tenants (id, slug, legal_name) VALUES
  ('00000000-0000-0000-0000-00000000000a','ta','Tenant A'),
  ('00000000-0000-0000-0000-00000000000b','tb','Tenant B');

SET LOCAL ROLE crm_test_app;

SELECT set_config('app.tenant_id','00000000-0000-0000-0000-00000000000a', true);
INSERT INTO customers (tenant_id, code, business_name) VALUES ('00000000-0000-0000-0000-00000000000a','C1','A Traders');
INSERT INTO products  (tenant_id, sku, name, base_price) VALUES ('00000000-0000-0000-0000-00000000000a','P1','Prod A',100);

SELECT set_config('app.tenant_id','00000000-0000-0000-0000-00000000000b', true);
INSERT INTO customers (tenant_id, code, business_name) VALUES ('00000000-0000-0000-0000-00000000000b','C1','B Traders');  -- same code allowed per tenant

DO $$
DECLARE n int;
BEGIN
  -- 1. B sees only its own customers
  SELECT count(*) INTO n FROM customers;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: tenant B sees % customers (expected 1)', n; END IF;
  -- 2. B cannot see A's products
  SELECT count(*) INTO n FROM products;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: tenant B sees % products of A', n; END IF;
  -- 3. B cannot update A's rows
  UPDATE customers SET business_name='hacked' WHERE business_name='A Traders';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: tenant B updated A rows'; END IF;
END $$;

-- 4. B cannot insert a row for tenant A
DO $$
BEGIN
  BEGIN
    INSERT INTO customers (tenant_id, code, business_name) VALUES ('00000000-0000-0000-0000-00000000000a','C9','Evil');
    RAISE EXCEPTION 'FAIL: cross-tenant insert allowed';
  EXCEPTION WHEN insufficient_privilege OR check_violation THEN
    NULL;  -- expected: RLS WITH CHECK rejected it
  END;
END $$;

-- 5. No tenant context => no rows at all
SELECT set_config('app.tenant_id','', true);
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM customers;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: rows visible without tenant context (%)', n; END IF;
END $$;

RESET ROLE;
ROLLBACK;   -- leaves DB clean
\echo 'tenant isolation: ALL PASSED'

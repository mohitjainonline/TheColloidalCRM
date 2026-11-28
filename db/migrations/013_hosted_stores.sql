-- Hosted (platform starter) stores (P31): a database of its own per workspace on the platform's Postgres, for apps in
-- their own containers when the workspace has no database of its own. Design: docs/apps-architecture.md section 5.
-- kind: 'byodb' = the customer's database; 'hosted' = ours. The modules still inside core use only 'byodb' rows.
ALTER TABLE data_stores ADD COLUMN kind text NOT NULL DEFAULT 'byodb' CHECK (kind IN ('byodb','hosted'));
DROP INDEX data_stores_one_live;
CREATE UNIQUE INDEX data_stores_one_live ON data_stores (tenant_id, COALESCE(app_slug, ''), kind) WHERE status <> 'disconnected';

-- Hosted tenants get a login role on this server. They must not be able to connect to the platform database (or to the
-- maintenance database): connecting is only for roles granted explicitly (crm_app, crm_admin; the owner is superuser).
DO $$ BEGIN
  EXECUTE format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
  IF EXISTS (SELECT 1 FROM pg_database WHERE datname = 'postgres') AND current_database() <> 'postgres' THEN
    REVOKE CONNECT, TEMPORARY ON DATABASE postgres FROM PUBLIC;
  END IF;
END $$;

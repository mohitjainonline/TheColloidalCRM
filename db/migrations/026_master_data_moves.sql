-- N2 step 4 (2026-12-15): moving a workspace's customers and products from core into the Customers and Products apps.
-- One row per run (and per rollback): what was compared (rows + checksum per table, both sides), when, and until when
-- core keeps its own copy of the rows (they are never changed by the move; removing them is a later, separate step).
-- Control plane: written by core with the admin pool; row-level security like every tenant table.
CREATE TABLE master_data_moves (
  id                   uuid PRIMARY KEY,
  tenant_id            uuid NOT NULL REFERENCES tenants(id),
  kind                 text NOT NULL CHECK (kind IN ('move', 'rollback')),
  status               text NOT NULL CHECK (status IN ('running', 'done', 'failed', 'dry_run')),
  report               jsonb NOT NULL DEFAULT '{}'::jsonb,
  error                text,
  started_at           timestamptz NOT NULL DEFAULT now(),
  finished_at          timestamptz,
  core_rows_kept_until timestamptz
);
CREATE INDEX master_data_moves_tenant ON master_data_moves (tenant_id, started_at DESC);
ALTER TABLE master_data_moves ENABLE ROW LEVEL SECURITY;
ALTER TABLE master_data_moves FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON master_data_moves USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

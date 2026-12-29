-- D-Any phases 2 + 3 (2026-12-29).
-- 1. The workspace's one place may also be a Google Sheet (the subscriber's own, drive.file): every app that runs on
--    Sheets keeps its tabs there; apps that cannot fall back to the hosted store (as for MySQL in phase 1).
-- 2. "Move everything": one job per workspace moves every app's data into the newly chosen database (each app copies
--    and verifies its tables through the existing per-app move, R9), then the workspace row is switched in ONE
--    transaction. On any failure nothing switches; the old copy is never deleted. Design: docs/d-any-design.md.
ALTER TABLE data_stores DROP CONSTRAINT data_stores_workspace_engine;
ALTER TABLE data_stores ADD CONSTRAINT data_stores_workspace_engine
  CHECK (app_slug IS NOT NULL OR kind = 'hosted' OR engine IN ('postgres', 'mysql', 'sheets'));

CREATE TABLE workspace_moves (
  id            uuid PRIMARY KEY,                    -- becomes the workspace data_stores row id (credentials are sealed for it)
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  engine        text NOT NULL CHECK (engine IN ('postgres', 'mysql')),
  host          text NOT NULL,
  port          int NOT NULL,
  database_name text NOT NULL,
  tls_mode      text NOT NULL CHECK (tls_mode IN ('verify', 'require')),
  secret_enc    bytea,
  key_version   int,
  server_version text,
  from_store    text NOT NULL,                       -- hosted / mysql / sheets (the workspace's place before)
  status        text NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  apps          jsonb NOT NULL DEFAULT '[]',         -- per app: status, rows and checksum per table (never values), error
  error         text,
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);
CREATE UNIQUE INDEX workspace_moves_one_running ON workspace_moves (tenant_id) WHERE status = 'running';
ALTER TABLE workspace_moves ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_moves FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON workspace_moves USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

-- each app's part of a workspace move is an ordinary per-app move row, tied to the job (it does not switch on its own)
ALTER TABLE data_store_moves ADD COLUMN workspace_move_id uuid REFERENCES workspace_moves(id);

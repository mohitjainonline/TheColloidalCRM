-- D-Any phase 1 (2026-12-29): the workspace chooses ONE place for all its business data. The workspace-level row of
-- data_stores (app_slug IS NULL, kind 'byodb') may now be PostgreSQL (as before: core's own tables are provisioned there)
-- or MySQL 8 (every app keeps its data there unless it has its own store; core's customers/products are then in the
-- Customers/Products apps, which run on the same records layer). No row = hosted by One (the default, unchanged).
-- Google Sheet, MSSQL and MongoDB at workspace level follow in later phases. Design: docs/d-any-design.md.
ALTER TABLE data_stores ADD CONSTRAINT data_stores_workspace_engine
  CHECK (app_slug IS NOT NULL OR kind = 'hosted' OR engine IN ('postgres', 'mysql'));

-- Per-app database choice (P7): a workspace may keep one app's data in a database of its own.
-- app_slug NULL = the workspace default store (what every app uses unless it has its own). Design: docs/apps-architecture.md section 5.
ALTER TABLE data_stores ADD COLUMN app_slug text REFERENCES apps(slug);
DROP INDEX data_stores_one_live;
-- one live store per (workspace, app) and one live default per workspace
CREATE UNIQUE INDEX data_stores_one_live ON data_stores (tenant_id, COALESCE(app_slug, '')) WHERE status <> 'disconnected';

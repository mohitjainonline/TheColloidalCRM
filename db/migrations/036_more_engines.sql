-- D-Any phase 5 (2026-12-29): SQL Server (2019+, Azure SQL) and MongoDB (replica set / Atlas) as places for apps' data.
-- 1. The workspace's one place (data_stores row with app_slug NULL, kind 'byodb') may now also be 'mssql' or 'mongodb'
--    (apps' data only, as MySQL: core's own SQL stays on PostgreSQL; apps without these engines fall back to hosted).
-- 2. An app's own store and a move (per app, or "Move everything") may target them too.
-- 3. The engine name for MongoDB is 'mongodb' (008 listed 'mongo', never used: no row can hold it).
-- Design: docs/d-any-design.md.
ALTER TABLE data_stores DROP CONSTRAINT data_stores_workspace_engine;
ALTER TABLE data_stores ADD CONSTRAINT data_stores_workspace_engine
  CHECK (app_slug IS NOT NULL OR kind = 'hosted' OR engine IN ('postgres', 'mysql', 'sheets', 'mssql', 'mongodb'));

ALTER TABLE data_stores DROP CONSTRAINT data_stores_engine_check;
ALTER TABLE data_stores ADD CONSTRAINT data_stores_engine_check CHECK (engine IN ('postgres', 'mysql', 'mssql', 'mongodb', 'sheets'));

ALTER TABLE data_store_moves DROP CONSTRAINT data_store_moves_engine_check;
ALTER TABLE data_store_moves ADD CONSTRAINT data_store_moves_engine_check CHECK (engine IN ('postgres', 'mysql', 'mssql', 'mongodb'));

ALTER TABLE workspace_moves DROP CONSTRAINT workspace_moves_engine_check;
ALTER TABLE workspace_moves ADD CONSTRAINT workspace_moves_engine_check CHECK (engine IN ('postgres', 'mysql', 'mssql', 'mongodb'));

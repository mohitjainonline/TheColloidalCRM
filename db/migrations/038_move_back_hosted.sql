-- D-Any follow-up (2026-12-30), design: docs/d-any-design.md §8 "Follow-up".
-- 1. "Move everything" may go back INTO One's hosted database: the job creates a fresh hosted database for the
--    workspace (ws_<id>_<job>), every app copies and verifies into it, then ONE transaction makes it the workspace's
--    hosted store (the old hosted store and the subscriber's database are kept as they were, never deleted).
--    `to_hosted` marks such a job and its per-app parts: their target is on our internal network (no public-address
--    rule, no TLS), resolved by core only for the running move.
-- 2. Old workspaces whose customers / products are still in core: the job first runs the N2 step-4 move (core -> the
--    Customers and Products apps, verified) and rolls it back if anything later fails. `master` keeps that step's
--    status: { status, moveId, error }.
ALTER TABLE workspace_moves ADD COLUMN to_hosted boolean NOT NULL DEFAULT false;
ALTER TABLE workspace_moves ADD COLUMN master jsonb;
ALTER TABLE data_store_moves ADD COLUMN to_hosted boolean NOT NULL DEFAULT false;

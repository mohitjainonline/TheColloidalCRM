-- N1b (owner 2026-12-14 / 15): the team's hierarchy and "who sees what", in the subscriber's hands.
--   * reporting line: each member of a business may report to another active member of the SAME business
--     (Agent → TL → AM → Manager; the subscriber names the roles); no cycles (checked by core); the owner reports to nobody;
--   * teams per business (product-wise, area-wise or other), with members and an optional team lead;
--   * visibility per role and module ("own" / "team" / "chain" / "all") plus switches, and a per-person override.
-- Only additions: nothing existing changes, every current role keeps its behaviour (no setting = the old rule:
-- customer.all or '*' sees everyone, otherwise their own). Safe to run on live data.

ALTER TABLE memberships ADD COLUMN reports_to uuid REFERENCES users(id);
ALTER TABLE memberships ADD CONSTRAINT memberships_not_own_manager CHECK (reports_to IS NULL OR reports_to <> user_id);
CREATE INDEX memberships_reports_to ON memberships (tenant_id, reports_to) WHERE reports_to IS NOT NULL;
-- the person's own override: {"scopes": {"customers": "team"}, "switches": {"export": true}, "teams": ["<team id>", ...]}
ALTER TABLE memberships ADD COLUMN visibility jsonb;

-- the role's choice: {"scopes": {"customers": "chain", "leads": "team"}, "switches": {"export": false}}; {} = defaults
ALTER TABLE roles ADD COLUMN visibility jsonb NOT NULL DEFAULT '{}';

CREATE TABLE teams (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  kind          text NOT NULL DEFAULT 'other' CHECK (kind IN ('product', 'area', 'other')),
  lead_user_id  uuid REFERENCES users(id),            -- the team lead (TL): sees the team like a member
  created_by    uuid REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX teams_name ON teams (tenant_id, lower(name));
ALTER TABLE teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE teams FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON teams USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

CREATE TABLE team_members (
  team_id    uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  user_id    uuid NOT NULL REFERENCES users(id),
  added_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, user_id)
);
CREATE INDEX team_members_user ON team_members (tenant_id, user_id);
ALTER TABLE team_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_members FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON team_members USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

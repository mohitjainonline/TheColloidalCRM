-- N15 (owner 2026-12-18: "One app me tour aur guidelines ki need lagti hai"): the setup checklist / welcome card state,
-- per person per business. Only steps the person closed or saw, never business data. The steps' "done" is worked out
-- from real data each time (counts, connections, apps), so nothing here can go stale.
-- Only an addition: nothing existing changes. Safe to run on live data.
ALTER TABLE memberships ADD COLUMN onboarding jsonb NOT NULL DEFAULT '{}';

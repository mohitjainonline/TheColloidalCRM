-- N1 (2026-12-12): Team & roles in core. Owner's rules: one email (or one employee code) = one user = ONE business, for good;
-- removing someone = inactive (membership 'deactivated'), never deleted; login method per user: 'email' (password / Google /
-- Facebook) or 'ecode' (employee code like SHT-07 + a 4-6 digit PIN).

-- 1. One business per person. Stop (do not change data) if someone already belongs to two businesses.
DO $$
DECLARE n int; sample text;
BEGIN
  SELECT count(*), string_agg(user_id::text, ', ') INTO n, sample
    FROM (SELECT user_id FROM memberships GROUP BY user_id HAVING count(*) > 1 LIMIT 20) d;
  IF n > 0 THEN
    RAISE EXCEPTION 'N1 migration stopped: % user(s) belong to more than one business (user ids: %). One email = one business now. Decide per user which business keeps them (the other membership must be removed by hand), then run the migration again.', n, sample;
  END IF;
END $$;
-- every membership a user ever had (inactive too): the email / code stays tied to that business
CREATE UNIQUE INDEX memberships_one_business ON memberships (user_id);

-- 2. How each person signs in
ALTER TABLE users ADD COLUMN login_method text NOT NULL DEFAULT 'email' CHECK (login_method IN ('email', 'ecode'));
ALTER TABLE users ADD COLUMN employee_code citext UNIQUE;                -- e.g. SHT-07; unique across One
ALTER TABLE users ADD COLUMN pin_hash text;                              -- scrypt, like passwords
ALTER TABLE users ADD COLUMN pin_failed int NOT NULL DEFAULT 0;          -- wrong PINs in a row
ALTER TABLE users ADD COLUMN pin_locked_until timestamptz;               -- 5 wrong PINs = 15 minutes
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_check;                 -- was: email or mobile
ALTER TABLE users ADD CONSTRAINT users_identity_check CHECK (email IS NOT NULL OR mobile IS NOT NULL OR employee_code IS NOT NULL);
ALTER TABLE users ADD CONSTRAINT users_ecode_has_code CHECK (login_method <> 'ecode' OR employee_code IS NOT NULL);

-- 3. The business's short code (prefix of its employee codes): 3 letters from the name, a digit added when taken
ALTER TABLE tenants ADD COLUMN short_code citext UNIQUE;
DO $$
DECLARE t record; base text; code text; i int;
BEGIN
  FOR t IN SELECT id, COALESCE(display_name, legal_name) AS name FROM tenants WHERE short_code IS NULL ORDER BY created_at LOOP
    base := upper(left(regexp_replace(COALESCE(t.name, ''), '[^A-Za-z]', '', 'g') || 'XXX', 3));
    code := base; i := 1;
    WHILE EXISTS (SELECT 1 FROM tenants WHERE short_code = code) LOOP
      i := i + 1; code := base || i::text;
    END LOOP;
    UPDATE tenants SET short_code = code WHERE id = t.id;
  END LOOP;
END $$;

-- 4. Invite links (email members: set a password or use Google) and PIN set-up links (code members). Single use, expire.
CREATE TABLE team_invites (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  user_id     uuid NOT NULL REFERENCES users(id),
  purpose     text NOT NULL CHECK (purpose IN ('accept', 'set_pin')),
  token_hash  text NOT NULL UNIQUE,                                      -- sha256 of the link's token
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX team_invites_user ON team_invites (user_id) WHERE used_at IS NULL;
ALTER TABLE team_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_invites FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON team_invites USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

-- 5. The new permission: managing the team and roles (owner has '*'; the admin system role gets it)
UPDATE roles SET permissions = array_append(permissions, 'team.manage')
 WHERE is_system AND name = 'admin' AND NOT ('team.manage' = ANY (permissions));

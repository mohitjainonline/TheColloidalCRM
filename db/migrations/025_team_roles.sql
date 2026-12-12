-- N1 (2026-12-12): Team & roles in core. One email = one One account of ONE type, fixed at registration (owner's rules):
--   'subscriber' (signed up): owns one or more businesses, never a team member anywhere;
--   'member' (joined by an invite, or an employee code): works in one or more businesses OF ONE SUBSCRIBER (the one who
--   first added them), never owns one, never works for another subscriber.
-- Removing someone = inactive in THAT business (membership 'deactivated'), never deleted; login method per account:
-- 'email' (password / Google / Facebook) or 'ecode' (an employee code like SHA-07 + a 4-6 digit PIN).

-- 1. Stop (change nothing) when today's data breaks the rules; the owner decides per person first:
--    a business without exactly one owner; an account that owns a business AND is a team member somewhere;
--    a team member who works for two different subscribers.
DO $$
DECLARE n int; sample text;
BEGIN
  SELECT count(*), string_agg(id::text, ', ') INTO n, sample FROM (
    SELECT t.id FROM tenants t LEFT JOIN memberships m ON m.tenant_id = t.id
      LEFT JOIN roles r ON r.id = m.role_id AND r.is_system AND r.name = 'owner'
     GROUP BY t.id HAVING count(r.id) <> 1 LIMIT 20) d;
  IF n > 0 THEN
    RAISE EXCEPTION 'N1 migration stopped: % business(es) do not have exactly one owner (tenant ids: %). Fix them, then run the migration again.', n, sample;
  END IF;
  SELECT count(*), string_agg(user_id::text, ', ') INTO n, sample FROM (
    SELECT m.user_id FROM memberships m JOIN roles r ON r.id = m.role_id
     GROUP BY m.user_id
    HAVING bool_or(r.is_system AND r.name = 'owner') AND bool_or(NOT (r.is_system AND r.name = 'owner')) LIMIT 20) d;
  IF n > 0 THEN
    RAISE EXCEPTION 'N1 migration stopped: % account(s) own a business and are also a team member elsewhere (user ids: %). An account is now either a subscriber (owner) or a team member. Decide per person (e.g. a new email for one role), then run the migration again.', n, sample;
  END IF;
  SELECT count(*), string_agg(user_id::text, ', ') INTO n, sample FROM (
    SELECT m.user_id FROM memberships m JOIN roles r ON r.id = m.role_id
      JOIN memberships om ON om.tenant_id = m.tenant_id JOIN roles orr ON orr.id = om.role_id AND orr.is_system AND orr.name = 'owner'
     WHERE NOT (r.is_system AND r.name = 'owner')
     GROUP BY m.user_id HAVING count(DISTINCT om.user_id) > 1 LIMIT 20) d;
  IF n > 0 THEN
    RAISE EXCEPTION 'N1 migration stopped: % team member(s) work for more than one subscriber (user ids: %). A team member now works for one subscriber only. Decide per person (e.g. a new email for one of them), then run the migration again.', n, sample;
  END IF;
END $$;

ALTER TABLE users ADD COLUMN account_type text NOT NULL DEFAULT 'member' CHECK (account_type IN ('subscriber', 'member'));
UPDATE users SET account_type = 'subscriber'
 WHERE id IN (SELECT m.user_id FROM memberships m JOIN roles r ON r.id = m.role_id WHERE r.is_system AND r.name = 'owner');
-- each business's owner (a subscriber) and each member's subscriber
ALTER TABLE tenants ADD COLUMN owner_user_id uuid REFERENCES users(id);
UPDATE tenants t SET owner_user_id = m.user_id FROM memberships m JOIN roles r ON r.id = m.role_id AND r.is_system AND r.name = 'owner' WHERE m.tenant_id = t.id;
CREATE INDEX tenants_owner ON tenants (owner_user_id);
ALTER TABLE users ADD COLUMN subscriber_id uuid REFERENCES users(id);
UPDATE users u SET subscriber_id = d.owner FROM (
  SELECT DISTINCT m.user_id, t.owner_user_id AS owner FROM memberships m JOIN tenants t ON t.id = m.tenant_id WHERE t.owner_user_id <> m.user_id) d
 WHERE d.user_id = u.id AND u.account_type = 'member';
ALTER TABLE users ADD CONSTRAINT users_subscriber_only_for_members CHECK (account_type = 'member' OR subscriber_id IS NULL);

-- The rules, kept by the database for every membership written from now on:
--   a subscriber is only in businesses it owns (a new business without an owner yet gets this subscriber);
--   a member is only in businesses of its subscriber (its first membership binds it to that business's owner).
CREATE FUNCTION memberships_subscriber_rule() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE acct text; sub uuid; own uuid;
BEGIN
  SELECT account_type, subscriber_id INTO acct, sub FROM users WHERE id = NEW.user_id;
  SELECT owner_user_id INTO own FROM tenants WHERE id = NEW.tenant_id;
  IF acct = 'subscriber' THEN
    IF own IS NULL THEN UPDATE tenants SET owner_user_id = NEW.user_id WHERE id = NEW.tenant_id;
    ELSIF own <> NEW.user_id THEN RAISE EXCEPTION 'a subscriber account cannot be a team member of another business' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF own IS NULL THEN RAISE EXCEPTION 'this business has no owner yet' USING ERRCODE = '23514'; END IF;
    IF sub IS NULL THEN UPDATE users SET subscriber_id = own WHERE id = NEW.user_id;
    ELSIF sub <> own THEN RAISE EXCEPTION 'a team member works for one subscriber only' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER memberships_subscriber_rule BEFORE INSERT OR UPDATE OF tenant_id, user_id ON memberships
  FOR EACH ROW EXECUTE FUNCTION memberships_subscriber_rule();

-- Several businesses per account (subscriber: owns them; member: works in them). One membership per business
-- (UNIQUE (tenant_id, user_id), as before).
-- Whether the member has joined (accepted the invite / set up): an inactive member made active again goes back to that state.
ALTER TABLE memberships ADD COLUMN joined_at timestamptz;
UPDATE memberships SET joined_at = created_at WHERE status = 'active';
-- the business the person chose last (offered first after sign-in)
ALTER TABLE users ADD COLUMN last_tenant_id uuid REFERENCES tenants(id);
-- sessions are per business: making someone inactive in one business ends only that business's sessions
CREATE INDEX IF NOT EXISTS sessions_user_tenant_live ON sessions (user_id, tenant_id) WHERE revoked_at IS NULL;
-- why a session ended when the team changed it ('team'): such a token coming back is not a stolen-token reuse
ALTER TABLE sessions ADD COLUMN revoked_reason text;

-- 2. How each person signs in
ALTER TABLE users ADD COLUMN login_method text NOT NULL DEFAULT 'email' CHECK (login_method IN ('email', 'ecode'));
ALTER TABLE users ADD COLUMN employee_code citext UNIQUE;                -- e.g. SHA-07: the short code of the business that made it + a number; unique across One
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

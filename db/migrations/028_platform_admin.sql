-- N13 (owner 2026-12-17): the One Admin console for the platform owner. Platform data only: who may enter (the list of
-- admin e-mails is in the environment, PLATFORM_ADMIN_EMAILS; this table keeps their 2-step secret), their short admin
-- sessions, what they did (platform audit), the encrypted off-server backups in the owner's Google Drive, and the weekly
-- tester's suggestions waiting for the owner's yes / no. No subscriber business data is kept here.
CREATE TABLE platform_admins (
  user_id          uuid PRIMARY KEY REFERENCES users(id),
  totp_enc         bytea,                     -- the authenticator secret, vault-encrypted (AAD platform:admin:<user>)
  totp_key_version int,
  totp_enabled_at  timestamptz,               -- NULL = set-up started, not confirmed yet
  backup_codes     text[] NOT NULL DEFAULT '{}',   -- sha256 of the one-time backup codes still unused
  failed_attempts  int NOT NULL DEFAULT 0,
  locked_until     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE platform_admin_sessions (
  id            uuid PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES users(id),
  token_hash    text NOT NULL UNIQUE,          -- sha256 of the session token; the token itself is never stored
  ip            text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at    timestamptz
);
CREATE INDEX platform_admin_sessions_user ON platform_admin_sessions (user_id) WHERE revoked_at IS NULL;

CREATE TABLE platform_audit (
  id            bigserial PRIMARY KEY,
  at            timestamptz NOT NULL DEFAULT now(),
  admin_user_id uuid REFERENCES users(id),
  action        text NOT NULL,                 -- e.g. admin.2fa_enabled, admin.session, backup.drive_connected
  target        text,
  detail        jsonb,                         -- never secrets, never business data
  ip            text
);
CREATE INDEX platform_audit_at ON platform_audit (at DESC);

-- the owner's Google Drive for encrypted backups (one row: the platform's, not a business's)
CREATE TABLE platform_drive (
  id            text PRIMARY KEY DEFAULT 'backups' CHECK (id = 'backups'),
  secret_enc    bytea,                         -- refresh token, vault-encrypted (AAD platform:drive:backups)
  key_version   int,
  folder_id     text,
  folder_url    text,
  status        text NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'error', 'disconnected')),
  last_error    text,
  connected_by  uuid REFERENCES users(id),
  connected_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE platform_backup_runs (
  id            uuid PRIMARY KEY,
  set_name      text NOT NULL,                 -- the prepared set's date (one-backup-<date>, one-secrets-<date>)
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  ok            boolean,
  files         jsonb,                         -- [{name, bytes, driveId}]
  error         text,                          -- our code / Google's reason code, never a secret
  trigger       text NOT NULL DEFAULT 'schedule' CHECK (trigger IN ('schedule', 'button'))
);
CREATE INDEX platform_backup_runs_at ON platform_backup_runs (started_at DESC);

-- N14: the weekly tester's reports and each suggestion; the owner approves or rejects; a rejected one never comes back
CREATE TABLE tester_reports (
  id            uuid PRIMARY KEY,
  run_at        timestamptz NOT NULL DEFAULT now(),
  summary       text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE tester_suggestions (
  id            uuid PRIMARY KEY,
  report_id     uuid REFERENCES tester_reports(id),
  key_hash      text NOT NULL UNIQUE,          -- the same suggestion (app + kind + title) never twice
  kind          text NOT NULL CHECK (kind IN ('bug', 'ui', 'idea')),
  app           text,
  title         text NOT NULL,
  detail        text,
  screenshot    text,                          -- file name under the platform folder's tester/ directory
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'added')),
  decided_by    uuid REFERENCES users(id),
  decided_at    timestamptz,
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tester_suggestions_status ON tester_suggestions (status, created_at DESC);

-- connecting the backup Drive uses the same Google sign-in (and callback) as Sheets and product photos; it is for no app
ALTER TABLE oauth_states ALTER COLUMN app_slug DROP NOT NULL;
ALTER TABLE oauth_states DROP CONSTRAINT IF EXISTS oauth_states_purpose_check;
ALTER TABLE oauth_states ADD CONSTRAINT oauth_states_purpose_check CHECK (purpose IN ('sheet', 'drive_photos', 'admin_backup'));

-- platform tables: only core's admin login (crm_admin) uses them, never the per-request login (crm_app)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON platform_admins, platform_admin_sessions, platform_audit, platform_drive, platform_backup_runs, tester_reports, tester_suggestions FROM crm_app;
    REVOKE ALL ON SEQUENCE platform_audit_id_seq FROM crm_app;
  END IF;
END $$;

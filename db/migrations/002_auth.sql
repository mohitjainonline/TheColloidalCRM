-- Auth: OTP challenges + session lookup. Run by crm_owner (default privileges grant crm_app/crm_admin access).

CREATE TABLE otp_challenges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose     text NOT NULL CHECK (purpose IN ('verify_email','verify_mobile','login')),
  code_hash   text NOT NULL,                       -- HMAC of the code, never the code itself
  expires_at  timestamptz NOT NULL,
  attempts    int NOT NULL DEFAULT 0,
  consumed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON otp_challenges (user_id, purpose, created_at DESC);

CREATE INDEX ON sessions (user_id) WHERE revoked_at IS NULL;

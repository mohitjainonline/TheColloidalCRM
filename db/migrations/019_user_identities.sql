-- Sign in / sign up with Facebook: a person's Facebook identity (the app-scoped user id) linked to a One user.
-- Platform level, like users (sign-in happens before any workspace context).
CREATE TABLE user_identities (
  provider   text NOT NULL CHECK (provider IN ('facebook')),
  subject    text NOT NULL,                       -- Facebook's app-scoped user id
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email      citext,                              -- the email Facebook gave when linked (for support only)
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  PRIMARY KEY (provider, subject),
  UNIQUE (user_id, provider)                      -- one Facebook account per user
);

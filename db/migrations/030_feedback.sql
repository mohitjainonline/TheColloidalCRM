-- N11 (2026-12-18): feedback and suggestions from subscribers to the One team (platform owner).
-- Platform data (not a business's data): only core's admin login (crm_admin) touches these tables; the per-request login
-- (crm_app) has no rights on them. Subscribers reach their own tickets through core, which checks business + person.
CREATE TABLE feedback_tickets (
  id             uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  user_id        uuid NOT NULL REFERENCES users(id),
  type           text NOT NULL CHECK (type IN ('bug', 'idea', 'question')),
  title          text NOT NULL,
  detail         text,
  status         text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'seen', 'planned', 'in_progress', 'done', 'wont_do')),
  priority       text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  page           text,                       -- route only (no query string)
  app            text,                       -- app slug when sent from an app's screen
  browser        text,                       -- user agent, cut short
  screenshot     text,                       -- file name under <platform dir>/feedback/
  merged_into    uuid REFERENCES feedback_tickets(id),   -- a duplicate points at the ticket it joined
  on_board       boolean NOT NULL DEFAULT false,         -- ideas reach the feature board only when the team puts them there
  board_title    text,                                   -- the title the board shows (the team may reword it)
  task_status    text NOT NULL DEFAULT 'none' CHECK (task_status IN ('none', 'approved', 'added')),   -- "put it on the task list"
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  last_reply_at  timestamptz,
  done_at        timestamptz
);
CREATE INDEX feedback_tickets_tenant ON feedback_tickets (tenant_id, created_at DESC);
CREATE INDEX feedback_tickets_status ON feedback_tickets (status, updated_at DESC);
CREATE INDEX feedback_tickets_merged ON feedback_tickets (merged_into) WHERE merged_into IS NOT NULL;

CREATE TABLE feedback_messages (
  id          uuid PRIMARY KEY,
  ticket_id   uuid NOT NULL REFERENCES feedback_tickets(id),
  author      text NOT NULL CHECK (author IN ('user', 'team')),
  user_id     uuid REFERENCES users(id),
  body        text NOT NULL,
  internal    boolean NOT NULL DEFAULT false,      -- a team note the subscriber never sees
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX feedback_messages_ticket ON feedback_messages (ticket_id, created_at);

-- "+1": one vote per person per ticket (votes of a merged duplicate move to the ticket it joined)
CREATE TABLE feedback_votes (
  ticket_id   uuid NOT NULL REFERENCES feedback_tickets(id),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  user_id     uuid NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ticket_id, user_id)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON feedback_tickets, feedback_messages, feedback_votes FROM crm_app;
  END IF;
END $$;

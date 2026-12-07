-- Notification center (core): any app (or core) tells the people of a workspace about something new; the bell in the
-- shell shows them. Who sees one: people with `perm`, and among them, when `all_perm` is set, only those who have
-- `all_perm` or are `user_id` (e.g. a salesperson sees chats of THEIR customers; customer.all sees every chat).
-- Notifications with the same group_key collapse while unread ("3 new messages from Sharma Stores").
CREATE TABLE notifications (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  source      text NOT NULL,                     -- app slug or 'core'
  kind        text NOT NULL,                     -- e.g. whatsapp.message
  group_key   text,                              -- same key + still unread = one notification, counted
  title       text NOT NULL,
  body        text,
  link        text,                              -- where it opens in the shell, e.g. /app/x/whatsapp/c/<id>
  perm        text NOT NULL,                     -- needed to see it
  all_perm    text,                              -- when set: only people with it, or user_id
  user_id     uuid,
  count       int NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_recent ON notifications (tenant_id, updated_at DESC);
CREATE INDEX notifications_group ON notifications (tenant_id, group_key) WHERE group_key IS NOT NULL;

-- who has read what (per person; a new message in the same group makes it unread again)
CREATE TABLE notification_reads (
  notification_id uuid NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  user_id         uuid NOT NULL,
  read_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (notification_id, user_id)
);

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON notifications USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
ALTER TABLE notification_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_reads FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON notification_reads USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

-- WhatsApp app, postgres. Every object starts with "wa_". One store = one workspace.
-- Customers and products are core's (referenced by id, the name snapshotted for the inbox); orders are the Inventory app's.
CREATE TABLE wa_conversations (
  id                uuid PRIMARY KEY,
  wa_account_id     uuid NOT NULL,              -- the business number (core's registry of numbers)
  contact_address   text NOT NULL,              -- the customer's number, +E.164
  customer_id       uuid,                       -- null: not a known customer
  customer_name     text,
  state             jsonb NOT NULL DEFAULT '{}',   -- the bot's cart
  window_expires_at timestamptz,                -- Meta's 24-hour service window
  last_message_at   timestamptz,
  created_at        timestamptz NOT NULL,
  UNIQUE (wa_account_id, contact_address)
);
CREATE INDEX wa_conversations_recent ON wa_conversations (last_message_at DESC);

CREATE TABLE wa_messages (
  id                  uuid PRIMARY KEY,
  conversation_id     uuid NOT NULL REFERENCES wa_conversations(id) ON DELETE CASCADE,
  direction           text NOT NULL CHECK (direction IN ('in','out')),
  type                text NOT NULL,
  body                text,
  status              text NOT NULL CHECK (status IN ('queued','sent','delivered','read','failed')),
  provider_message_id text,
  error               text,
  attempts            int NOT NULL DEFAULT 0,
  force_send          boolean NOT NULL DEFAULT false,   -- policy replies (STOP confirmation, unknown number) go even to opted-out numbers
  sent_by             text,
  created_at          timestamptz NOT NULL
);
CREATE INDEX wa_messages_conversation ON wa_messages (conversation_id, created_at);
CREATE INDEX wa_messages_queued ON wa_messages (created_at) WHERE status = 'queued';
CREATE UNIQUE INDEX wa_messages_provider ON wa_messages (direction, provider_message_id) WHERE provider_message_id IS NOT NULL;

-- each inbound WhatsApp message id is processed once (Meta re-delivers)
CREATE TABLE wa_processed (message_id text PRIMARY KEY, received_at timestamptz NOT NULL);

-- opt-in / opt-out per customer (append-only; the latest row counts)
CREATE TABLE wa_consents (
  id          uuid PRIMARY KEY,
  customer_id uuid NOT NULL,
  status      text NOT NULL CHECK (status IN ('opted_in','opted_out')),
  source      text NOT NULL,
  recorded_at timestamptz NOT NULL
);
CREATE INDEX wa_consents_customer ON wa_consents (customer_id, recorded_at DESC);

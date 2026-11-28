-- Hello app, postgres. Every object starts with the app prefix "hel_"; IDs come from the app (UUID v7).
CREATE TABLE hel_greetings (
  id         uuid PRIMARY KEY,
  name       text NOT NULL,
  message    text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX hel_greetings_created ON hel_greetings (created_at DESC);

-- filled by the app's own event consumer (greeting.created), to show the event round trip
CREATE TABLE hel_greeting_stats (
  name  text PRIMARY KEY,
  count int NOT NULL
);

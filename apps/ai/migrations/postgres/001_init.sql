-- AI assistant app, postgres. Every object starts with "ai_". One store = one workspace.
-- Usage is METADATA only (tokens, latency, status): never prompts, answers or keys.
CREATE TABLE ai_usage (
  id            uuid PRIMARY KEY,
  connection_id uuid NOT NULL,              -- the workspace's AI connection (core's vault)
  feature       text NOT NULL,
  model         text NOT NULL,
  input_tokens  int,
  output_tokens int,
  latency_ms    int NOT NULL,
  status        text NOT NULL CHECK (status IN ('ok','error')),
  error_code    text,
  user_id       text,
  created_at    timestamptz NOT NULL
);
CREATE INDEX ai_usage_recent ON ai_usage (created_at);

-- what the AI proposed; nothing happens until the person who asked confirms (and still has the right to)
CREATE TABLE ai_proposals (
  id          uuid PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('order_draft','cancel_order')),
  customer_id uuid,
  payload     jsonb NOT NULL,
  source_text text,
  status      text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','confirmed','rejected')),
  result      jsonb,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL,
  expires_at  timestamptz NOT NULL,
  decided_at  timestamptz
);
CREATE INDEX ai_proposals_mine ON ai_proposals (created_by, created_at DESC);

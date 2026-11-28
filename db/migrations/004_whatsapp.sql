-- WhatsApp outbound queue support
ALTER TABLE messages ADD COLUMN attempts int NOT NULL DEFAULT 0;
CREATE INDEX messages_queued_idx ON messages (created_at) WHERE status = 'queued' AND direction = 'out';

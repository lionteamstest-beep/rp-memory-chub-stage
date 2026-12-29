-- Additive branch-aware transcript links. Existing records remain readable and unchanged.
ALTER TABLE messages ADD COLUMN parent_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN speaker_id TEXT;
ALTER TABLE chub_sessions ADD COLUMN last_message_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_message_id);
CREATE INDEX IF NOT EXISTS idx_messages_session_parent ON messages(session_id,parent_message_id,id);

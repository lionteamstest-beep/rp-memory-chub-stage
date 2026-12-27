-- RP Memory Chub bridge: automatic extraction queue and bounded Workers AI usage.
CREATE TABLE IF NOT EXISTS memory_extraction_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  story_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  source_message_id INTEGER NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  extracted_count INTEGER NOT NULL DEFAULT 0,
  accepted_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  processed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_extraction_jobs_pending
  ON memory_extraction_jobs(status, id);

CREATE TABLE IF NOT EXISTS ai_usage_daily (
  day TEXT PRIMARY KEY,
  requests INTEGER NOT NULL DEFAULT 0,
  reserved_neurons REAL NOT NULL DEFAULT 0,
  actual_neurons REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

DROP TRIGGER IF EXISTS auto_accept_memory_candidate;
CREATE TRIGGER auto_accept_memory_candidate
AFTER INSERT ON memory_candidates
WHEN NEW.confidence >= 0.80
 AND NEW.importance >= 2
 AND length(trim(NEW.content)) >= 15
BEGIN
  INSERT OR IGNORE INTO memories
    (story_id, character_id, layer, content, importance, confidence, witness_ids_json, source_candidate_id)
  VALUES
    (NEW.story_id, NEW.character_id, NEW.layer, NEW.content, NEW.importance, NEW.confidence, NEW.witness_ids_json, NEW.id);
  UPDATE memory_candidates
  SET status='accepted',
      reviewed_at=CURRENT_TIMESTAMP,
      accepted_memory_id=(
        SELECT id FROM memories
        WHERE story_id=NEW.story_id
          AND character_id=NEW.character_id
          AND layer=NEW.layer
          AND lower(trim(content))=lower(trim(NEW.content))
        LIMIT 1
      )
  WHERE id=NEW.id;
END;

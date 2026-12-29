-- Additive evidence provenance and extraction performance telemetry.
-- Existing memories, candidates, transcripts and graph rows are preserved.
CREATE TABLE IF NOT EXISTS memory_candidate_evidence (
  candidate_id INTEGER NOT NULL REFERENCES memory_candidates(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  quote TEXT NOT NULL,
  evidence_role TEXT NOT NULL DEFAULT 'supports',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(candidate_id, message_id, quote)
);
CREATE INDEX IF NOT EXISTS idx_memory_candidate_evidence_message
  ON memory_candidate_evidence(message_id);

CREATE TABLE IF NOT EXISTS memory_evidence (
  memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  quote TEXT NOT NULL,
  evidence_role TEXT NOT NULL DEFAULT 'supports',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(memory_id, message_id, quote)
);
CREATE INDEX IF NOT EXISTS idx_memory_evidence_message
  ON memory_evidence(message_id);

CREATE TABLE IF NOT EXISTS memory_extraction_metrics (
  job_id INTEGER PRIMARY KEY REFERENCES memory_extraction_jobs(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  source_message_id INTEGER NOT NULL,
  queued_at TEXT,
  started_at TEXT,
  finished_at TEXT NOT NULL,
  queue_wait_ms INTEGER NOT NULL DEFAULT 0,
  total_ms INTEGER NOT NULL DEFAULT 0,
  transcript_ms INTEGER NOT NULL DEFAULT 0,
  extractor_ms INTEGER NOT NULL DEFAULT 0,
  checker_ms INTEGER NOT NULL DEFAULT 0,
  embedding_ms INTEGER NOT NULL DEFAULT 0,
  persistence_ms INTEGER NOT NULL DEFAULT 0,
  transcript_messages INTEGER NOT NULL DEFAULT 0,
  extractor_calls INTEGER NOT NULL DEFAULT 0,
  extracted_count INTEGER NOT NULL DEFAULT 0,
  accepted_count INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_extraction_metrics_conversation
  ON memory_extraction_metrics(conversation_id, finished_at DESC);


-- Explicit aliases allow pronoun/name variants to resolve to the same scoped entity
-- without merging two distinct characters merely because their display names match.
CREATE TABLE IF NOT EXISTS memory_entity_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  story_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  entity_id INTEGER NOT NULL REFERENCES memory_entities(id) ON DELETE CASCADE,
  canonical_alias TEXT NOT NULL,
  display_alias TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.8,
  source_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(story_id, character_id, canonical_alias)
);
CREATE INDEX IF NOT EXISTS idx_memory_entity_aliases_entity
  ON memory_entity_aliases(entity_id);
CREATE INDEX IF NOT EXISTS idx_memory_entity_aliases_scope
  ON memory_entity_aliases(story_id, character_id, canonical_alias);

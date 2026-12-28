-- Semantic, temporal and graph memory foundations.
-- Existing transcript and memory rows remain intact; all new fields are nullable/backward-compatible.
ALTER TABLE memories ADD COLUMN embedding_json TEXT;
ALTER TABLE memories ADD COLUMN embedding_model TEXT;
ALTER TABLE memories ADD COLUMN embedded_at TEXT;
ALTER TABLE ai_usage_daily ADD COLUMN embedding_reserved_neurons REAL NOT NULL DEFAULT 0;
ALTER TABLE ai_usage_daily ADD COLUMN embedding_requests INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS memory_entities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  story_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  canonical_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  entity_type TEXT NOT NULL DEFAULT 'unknown',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(story_id, character_id, canonical_name)
);
CREATE INDEX IF NOT EXISTS idx_memory_entities_scope ON memory_entities(story_id, character_id);

CREATE TABLE IF NOT EXISTS memory_concepts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  story_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  canonical_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(story_id, character_id, canonical_name)
);
CREATE INDEX IF NOT EXISTS idx_memory_concepts_scope ON memory_concepts(story_id, character_id);

CREATE TABLE IF NOT EXISTS memory_entity_links (
  memory_id INTEGER NOT NULL,
  entity_id INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT 'mentioned',
  confidence REAL NOT NULL DEFAULT 0.8,
  source_message_id INTEGER,
  witness_ids_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY(memory_id, entity_id, role)
);
CREATE INDEX IF NOT EXISTS idx_memory_entity_links_entity ON memory_entity_links(entity_id);

CREATE TABLE IF NOT EXISTS memory_concept_links (
  memory_id INTEGER NOT NULL,
  concept_id INTEGER NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.8,
  PRIMARY KEY(memory_id, concept_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_concept_links_concept ON memory_concept_links(concept_id);

CREATE TABLE IF NOT EXISTS memory_relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  story_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  subject_entity_id INTEGER NOT NULL,
  predicate TEXT NOT NULL,
  object_entity_id INTEGER,
  object_value TEXT NOT NULL,
  valid_from TEXT,
  valid_to TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  confidence REAL NOT NULL DEFAULT 0.8,
  source_memory_id INTEGER NOT NULL,
  source_message_id INTEGER,
  witness_ids_json TEXT NOT NULL DEFAULT '[]',
  supersedes_relation_id INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_memory_relations_scope ON memory_relations(story_id, character_id, status);
CREATE INDEX IF NOT EXISTS idx_memory_relations_subject ON memory_relations(subject_entity_id, predicate, status);

CREATE TABLE IF NOT EXISTS memory_summaries (
  story_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  source_memory_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(story_id, character_id)
);

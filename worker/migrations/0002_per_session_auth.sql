-- Per-session credentials replace the shared bridge bearer token for Chub Stage clients.
-- Existing sessions remain migratable with the legacy server token once.
ALTER TABLE chub_sessions ADD COLUMN access_token_hash TEXT;
ALTER TABLE chub_sessions ADD COLUMN request_window TEXT;
ALTER TABLE chub_sessions ADD COLUMN request_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS chub_bootstrap_limits (
  ip_hash TEXT PRIMARY KEY,
  window_start TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0
);

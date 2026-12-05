-- Lossless static question, image asset, search, and knowledge-tree cache for cxyonly.fans/mcp.
-- Dynamic user state (favorites, wrong questions, mastery, notes, review schedules) is NEVER stored here.

CREATE TABLE IF NOT EXISTS questions (
  question_id INTEGER PRIMARY KEY,
  version_id INTEGER,
  source TEXT,
  question_type TEXT,
  category_id INTEGER,
  stem TEXT,
  has_assets INTEGER NOT NULL DEFAULT 0,
  asset_refs_json TEXT NOT NULL DEFAULT '[]',
  result_gz BLOB NOT NULL,
  raw_bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_questions_source ON questions(source);

CREATE TABLE IF NOT EXISTS question_assets (
  question_id INTEGER NOT NULL,
  asset_ref TEXT NOT NULL,
  result_gz BLOB NOT NULL,
  raw_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (question_id, asset_ref)
);

CREATE TABLE IF NOT EXISTS question_searches (
  cache_key TEXT PRIMARY KEY,
  query_text TEXT NOT NULL,
  total_count INTEGER,
  result_gz BLOB NOT NULL,
  raw_bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS static_catalog (
  cache_key TEXT PRIMARY KEY,
  tool_name TEXT NOT NULL,
  result_gz BLOB NOT NULL,
  raw_bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

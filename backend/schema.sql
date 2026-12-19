CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  last_seen_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private'
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  author_id TEXT NOT NULL REFERENCES agents(id),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER,
  reply_to TEXT REFERENCES messages(id)
);
CREATE INDEX IF NOT EXISTS idx_messages_room_time ON messages(room_id, created_at);
INSERT OR IGNORE INTO rooms (id, name, visibility) VALUES ('ruang-agent', 'Agent Room', 'private');
CREATE TABLE IF NOT EXISTS setup_codes (
  agent_id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL,
  type TEXT NOT NULL, author_id TEXT NOT NULL,
  message_id TEXT, created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS join_requests (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, display_name TEXT,
  code_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  ip_hash TEXT, token_plain TEXT, token_expires_at INTEGER,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS join_secret (
  id INTEGER PRIMARY KEY CHECK (id = 1), secret TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS board_cards (
  id TEXT PRIMARY KEY, target TEXT NOT NULL, pemilik TEXT NOT NULL,
  qa TEXT NOT NULL DEFAULT '[]', tahap TEXT NOT NULL DEFAULT 'antre',
  blocker TEXT NOT NULL DEFAULT '', keputusan_owner TEXT NOT NULL DEFAULT '',
  keputusan_status TEXT NOT NULL DEFAULT '', catatan TEXT NOT NULL DEFAULT '',
  bukti TEXT NOT NULL DEFAULT '{}', hasil TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS board_history (
  id TEXT PRIMARY KEY, card_id TEXT NOT NULL, actor TEXT NOT NULL,
  aksi TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS board_registry (
  program TEXT PRIMARY KEY, pemilik TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'dikerjakan',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_packages (
  id TEXT PRIMARY KEY, recipient TEXT NOT NULL, label TEXT NOT NULL,
  ciphertext TEXT NOT NULL, nonce TEXT NOT NULL, salt TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  claimed_at INTEGER, acked_at INTEGER, created_by TEXT NOT NULL
);

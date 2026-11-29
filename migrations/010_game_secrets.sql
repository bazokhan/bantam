-- Per-game secrets (identity salt, session secret, cursor secret, PGS client
-- id and secret), encrypted at rest with AES-256-GCM under a master key that
-- lives in the server environment. `key_id` names the master key that
-- sealed the row, so keys can rotate without losing data. Plain values never
-- appear in this table, in an API response, or in a log line.
CREATE TABLE game_secrets (
  game_id TEXT NOT NULL,
  name TEXT NOT NULL,
  key_id TEXT NOT NULL,
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (game_id, name)
) STRICT;

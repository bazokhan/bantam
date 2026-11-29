-- Scoped, non-human credentials for the admin API (game registration and
-- game settings). Only the SHA-256 of a token is stored; the token itself is
-- shown once, when it is created. A token is never an operator session: it is
-- accepted on /admin/api/service/* only and carries explicit scopes.
CREATE TABLE service_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
) STRICT;

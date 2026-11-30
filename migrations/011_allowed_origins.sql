-- SORT-366: allowed origins become operator data instead of an env-only value,
-- so a game's origin can be added without restarting the container.
CREATE TABLE IF NOT EXISTS allowed_origins (
  origin TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

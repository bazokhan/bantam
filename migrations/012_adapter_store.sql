-- SORT-366 follow-up: an operator can upload an adapter through the service API
-- instead of dropping a file into the mounted directory. The source is kept in
-- the database, so it survives a restart and needs no volume or mount change.
CREATE TABLE IF NOT EXISTS adapter_files (
  file TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  updated_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

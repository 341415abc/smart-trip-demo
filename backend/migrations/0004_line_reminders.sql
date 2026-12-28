CREATE TABLE IF NOT EXISTS line_reminders (
  id TEXT PRIMARY KEY,
  manage_hash TEXT NOT NULL,
  bind_hash TEXT UNIQUE,
  bind_until INTEGER NOT NULL,
  owner_hash TEXT,
  open_hash TEXT UNIQUE,
  payload TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  departure_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL,
  next_ms INTEGER NOT NULL,
  lease_until INTEGER NOT NULL DEFAULT 0,
  lease_id TEXT
);
CREATE INDEX IF NOT EXISTS line_by_owner ON line_reminders(owner_hash);
CREATE INDEX IF NOT EXISTS line_by_due ON line_reminders(next_ms) WHERE owner_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS line_by_expiry ON line_reminders(expires_ms);
CREATE INDEX IF NOT EXISTS line_by_bind_until ON line_reminders(bind_until) WHERE owner_hash IS NULL;

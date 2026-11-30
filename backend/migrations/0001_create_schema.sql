CREATE TABLE IF NOT EXISTS plan_summaries (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  data_mode TEXT NOT NULL CHECK (data_mode IN ('live', 'simulation')),
  departure_offset_minutes INTEGER NOT NULL,
  route_summary TEXT NOT NULL,
  source_status TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS plan_summaries_by_created ON plan_summaries (created_at);

CREATE TABLE IF NOT EXISTS upstream_locks (
  service TEXT PRIMARY KEY,
  last_started_ms INTEGER NOT NULL
);

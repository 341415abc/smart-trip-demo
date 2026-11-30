CREATE TABLE IF NOT EXISTS tdx_feed_cache (
  service TEXT PRIMARY KEY,
  snapshot TEXT NOT NULL,
  refresh_after_ms INTEGER NOT NULL
);

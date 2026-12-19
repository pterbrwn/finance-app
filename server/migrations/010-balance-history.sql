CREATE TABLE IF NOT EXISTS balance_history (
  id TEXT PRIMARY KEY NOT NULL,
  snapshot_date TEXT NOT NULL,
  view_profile TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  source TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  UNIQUE(snapshot_date, view_profile)
);
CREATE INDEX IF NOT EXISTS balance_history_profile_date_idx ON balance_history(view_profile, snapshot_date);

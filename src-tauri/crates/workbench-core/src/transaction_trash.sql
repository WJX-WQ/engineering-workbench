-- Additive schema v4. Archive references deliberately have no foreign keys to
-- live business objects: their deletion must not rewrite or erase history.
CREATE TABLE IF NOT EXISTS transaction_trash (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id INTEGER NOT NULL CHECK(transaction_id > 0 AND transaction_id <= 9007199254740991),
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)),
  references_json TEXT NOT NULL CHECK(json_valid(references_json)),
  deleted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  restored_at TEXT,
  restored_transaction_id INTEGER,
  CHECK((restored_at IS NULL AND restored_transaction_id IS NULL) OR
        (restored_at IS NOT NULL AND restored_transaction_id = transaction_id))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_transaction_trash_pending_transaction
  ON transaction_trash(transaction_id) WHERE restored_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_transaction_trash_pending_deleted
  ON transaction_trash(deleted_at DESC,id DESC) WHERE restored_at IS NULL;

CREATE TABLE IF NOT EXISTS transaction_trash_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trash_id INTEGER NOT NULL REFERENCES transaction_trash(id) ON DELETE RESTRICT,
  transaction_id INTEGER NOT NULL,
  event TEXT NOT NULL CHECK(event IN ('deleted','restored')),
  occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_transaction_trash_event_once
  ON transaction_trash_events(trash_id,event);

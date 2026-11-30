import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

// Each entry is applied once, in order; PRAGMA user_version tracks progress.
const MIGRATIONS = [
  `
  -- Global monotonically increasing change counter (the sync cursor) + purge watermark.
  CREATE TABLE counters (
    name  TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  );
  INSERT INTO counters(name, value) VALUES ('seq', 0), ('purged_through_seq', 0);

  -- Paired devices. Only the SHA-256 of the bearer token is stored.
  CREATE TABLE devices (
    id           TEXT PRIMARY KEY,          -- also the HLC node id for that device
    name         TEXT NOT NULL,
    platform     TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER,
    revoked_at   INTEGER
  );

  -- One-time pairing codes (hashed), short-lived.
  CREATE TABLE pair_codes (
    code_hash  TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at    INTEGER,
    created_by TEXT
  );

  -- Materialised current state of every synced entity (playlists, tracks, items, ...).
  --   data    : JSON of field values
  --   clocks  : JSON of field -> HLC of the write that set it (per-field LWW)
  --   deleted_hlc : non-NULL == tombstone. A tombstoned id is never revived.
  --   merged_into : for duplicate tracks folded into a canonical track
  --   seq     : sync cursor position of the last change to this row
  CREATE TABLE entities (
    type        TEXT NOT NULL,
    id          TEXT NOT NULL,
    data        TEXT NOT NULL,
    clocks      TEXT NOT NULL,
    created_hlc TEXT NOT NULL,
    deleted_hlc TEXT,
    merged_into TEXT,
    seq         INTEGER NOT NULL,
    source_id    TEXT GENERATED ALWAYS AS (json_extract(data, '$.sourceId'))    VIRTUAL,
    content_hash TEXT GENERATED ALWAYS AS (json_extract(data, '$.contentHash')) VIRTUAL,
    cover_hash   TEXT GENERATED ALWAYS AS (json_extract(data, '$.coverHash'))   VIRTUAL,
    parent_id    TEXT GENERATED ALWAYS AS (json_extract(data, '$.playlistId'))  VIRTUAL,
    track_ref    TEXT GENERATED ALWAYS AS (json_extract(data, '$.trackId'))     VIRTUAL,
    PRIMARY KEY (type, id)
  );
  CREATE INDEX idx_entities_seq     ON entities(seq);
  CREATE INDEX idx_entities_source  ON entities(source_id)    WHERE source_id IS NOT NULL;
  CREATE INDEX idx_entities_hash    ON entities(content_hash) WHERE content_hash IS NOT NULL;
  CREATE INDEX idx_entities_cover   ON entities(cover_hash)   WHERE cover_hash IS NOT NULL;
  CREATE INDEX idx_entities_parent  ON entities(type, parent_id) WHERE parent_id IS NOT NULL;
  CREATE INDEX idx_entities_trackref ON entities(type, track_ref) WHERE track_ref IS NOT NULL;
  CREATE INDEX idx_entities_deleted ON entities(deleted_hlc)  WHERE deleted_hlc IS NOT NULL;

  -- Server-side operation log: idempotency + audit trail (trimmed after 90 days).
  CREATE TABLE op_log (
    op_id       TEXT PRIMARY KEY,
    device_id   TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id   TEXT NOT NULL,
    action      TEXT NOT NULL,
    hlc         TEXT NOT NULL,
    status      TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    seq         INTEGER NOT NULL
  );
  CREATE INDEX idx_op_log_time ON op_log(received_at);

  -- Content-addressed files (audio + cover art). File bytes live on disk under DATA_DIR/blobs.
  CREATE TABLE blobs (
    hash        TEXT PRIMARY KEY,           -- sha256 hex of the file bytes
    size        INTEGER NOT NULL,
    mime        TEXT NOT NULL,
    kind        TEXT NOT NULL,              -- audio | cover | other
    created_at  INTEGER NOT NULL,
    uploaded_by TEXT
  );
  `,
];

export function migrate(db) {
  const current = db.pragma('user_version', { simple: true });
  for (let i = current; i < MIGRATIONS.length; i++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[i]);
      db.pragma(`user_version = ${i + 1}`);
    })();
  }
}

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'music.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

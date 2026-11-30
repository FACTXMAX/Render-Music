import pg from 'pg';

// BIGINT (int8) and NUMERIC (SUM/AVG) come back as strings by default; all our values fit in a JS number.
pg.types.setTypeParser(20, Number);
pg.types.setTypeParser(1700, Number);

// Every write transaction takes this lock first. Writers are therefore serialised, which guarantees
// that sync cursors (seq) become visible in order and no client can miss a change.
const WRITE_LOCK = 727001;

export class Db {
  constructor(connectionString, log) {
    this.pool = new pg.Pool({
      connectionString,
      max: 5,
      idleTimeoutMillis: 30_000, // let Neon scale to zero when nobody is syncing
      connectionTimeoutMillis: 20_000, // first query after idle may wake the database (~1s)
      keepAlive: true,
    });
    this.pool.on('error', (err) => log?.error({ err }, 'postgres pool error (idle client)'));
  }

  query(sql, params) {
    return params ? this.pool.query(sql, params) : this.pool.query(sql);
  }

  // Run fn(c) in one transaction. c.query(sql, params) and c.savepoint(fn) are available inside.
  async tx(fn, { lock = true } = {}) {
    const client = await this.pool.connect();
    let n = 0;
    const c = {
      query: (sql, params) => (params ? client.query(sql, params) : client.query(sql)),
      savepoint: async (f) => {
        const name = `sp${n++}`;
        await client.query(`SAVEPOINT ${name}`);
        try {
          const r = await f();
          await client.query(`RELEASE SAVEPOINT ${name}`);
          return r;
        } catch (err) {
          await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
          throw err;
        }
      },
    };
    try {
      await client.query('BEGIN');
      if (lock) await client.query('SELECT pg_advisory_xact_lock($1)', [WRITE_LOCK]);
      const result = await fn(c);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* connection already broken */
      }
      throw err;
    } finally {
      client.release();
    }
  }

  close() {
    return this.pool.end();
  }
}

const MIGRATIONS = [
  `
  CREATE TABLE counters (
    name  TEXT PRIMARY KEY,
    value BIGINT NOT NULL
  );
  INSERT INTO counters(name, value) VALUES ('seq', 0), ('purged_through_seq', 0);

  -- Paired devices. Only the SHA-256 of the bearer token is stored.
  CREATE TABLE devices (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    platform     TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    created_at   BIGINT NOT NULL,
    last_seen_at BIGINT,
    revoked_at   BIGINT
  );

  CREATE TABLE pair_codes (
    code_hash  TEXT PRIMARY KEY,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    used_at    BIGINT,
    created_by TEXT
  );

  -- Current state of every synced entity. HLC columns use COLLATE "C" so string comparison is
  -- byte-wise (chronological) regardless of the database's locale.
  CREATE TABLE entities (
    type        TEXT NOT NULL,
    id          TEXT NOT NULL,
    data        JSONB NOT NULL,
    clocks      JSONB NOT NULL,
    created_hlc TEXT COLLATE "C" NOT NULL,
    deleted_hlc TEXT COLLATE "C",
    merged_into TEXT,
    seq         BIGINT NOT NULL,
    source_id    TEXT GENERATED ALWAYS AS (data->>'sourceId')    STORED,
    content_hash TEXT GENERATED ALWAYS AS (data->>'contentHash') STORED,
    cover_hash   TEXT GENERATED ALWAYS AS (data->>'coverHash')   STORED,
    parent_id    TEXT GENERATED ALWAYS AS (data->>'playlistId')  STORED,
    track_ref    TEXT GENERATED ALWAYS AS (data->>'trackId')     STORED,
    started_at   BIGINT GENERATED ALWAYS AS ((data->>'startedAt')::bigint) STORED,
    PRIMARY KEY (type, id)
  );
  CREATE INDEX idx_entities_seq      ON entities(seq);
  CREATE INDEX idx_entities_source   ON entities(source_id)    WHERE source_id IS NOT NULL;
  CREATE INDEX idx_entities_hash     ON entities(content_hash) WHERE content_hash IS NOT NULL;
  CREATE INDEX idx_entities_cover    ON entities(cover_hash)   WHERE cover_hash IS NOT NULL;
  CREATE INDEX idx_entities_parent   ON entities(type, parent_id) WHERE parent_id IS NOT NULL;
  CREATE INDEX idx_entities_trackref ON entities(type, track_ref) WHERE track_ref IS NOT NULL;
  CREATE INDEX idx_entities_deleted  ON entities(deleted_hlc)  WHERE deleted_hlc IS NOT NULL;
  CREATE INDEX idx_entities_plays    ON entities(started_at)   WHERE type = 'play';

  -- Idempotency + audit trail (trimmed after 90 days).
  CREATE TABLE op_log (
    op_id       TEXT PRIMARY KEY,
    device_id   TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id   TEXT NOT NULL,
    action      TEXT NOT NULL,
    hlc         TEXT NOT NULL,
    status      TEXT NOT NULL,
    received_at BIGINT NOT NULL,
    seq         BIGINT NOT NULL
  );
  CREATE INDEX idx_op_log_time ON op_log(received_at);

  -- Small cover-art images only. Audio is NEVER stored on the server: each device downloads it
  -- itself with yt-dlp from the track's sourceId.
  CREATE TABLE covers (
    hash       TEXT PRIMARY KEY,
    mime       TEXT NOT NULL,
    size       INTEGER NOT NULL,
    data       BYTEA NOT NULL,
    created_at BIGINT NOT NULL
  );
  `,
];

export async function migrate(db) {
  await db.tx(async (c) => {
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)');
    const { rows } = await c.query('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations');
    for (let i = rows[0].v; i < MIGRATIONS.length; i++) {
      await c.query(MIGRATIONS[i]);
      await c.query('INSERT INTO schema_migrations(version) VALUES ($1)', [i + 1]);
    }
  });
}

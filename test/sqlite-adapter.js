// Test-only stand-in for src/db.js: same interface (query / tx / savepoint), backed by Node's built-in
// SQLite, so the sync engine's logic can be unit-tested without a Postgres server.
// The SQLite schema mirrors the entities/counters/op_log tables of the Postgres migration.
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
INSERT INTO counters VALUES ('seq',0),('purged_through_seq',0);
CREATE TABLE entities (
  type TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, clocks TEXT NOT NULL,
  created_hlc TEXT NOT NULL, deleted_hlc TEXT, merged_into TEXT, seq INTEGER NOT NULL,
  source_id    TEXT GENERATED ALWAYS AS (json_extract(data,'$.sourceId')) VIRTUAL,
  content_hash TEXT GENERATED ALWAYS AS (json_extract(data,'$.contentHash')) VIRTUAL,
  cover_hash   TEXT GENERATED ALWAYS AS (json_extract(data,'$.coverHash')) VIRTUAL,
  parent_id    TEXT GENERATED ALWAYS AS (json_extract(data,'$.playlistId')) VIRTUAL,
  track_ref    TEXT GENERATED ALWAYS AS (json_extract(data,'$.trackId')) VIRTUAL,
  PRIMARY KEY (type,id));
CREATE TABLE op_log (op_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL, action TEXT NOT NULL, hlc TEXT NOT NULL, status TEXT NOT NULL,
  received_at INTEGER NOT NULL, seq INTEGER NOT NULL);
`;

export class SqliteDb {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.db.exec(SCHEMA);
    this.n = 0;
  }
  _run(sql, params = []) {
    const args = [];
    const q = sql.replace(/\$(\d+)/g, (_m, i) => {
      const v = params[Number(i) - 1];
      args.push(v === undefined ? null : v);
      return '?';
    });
    const stmt = this.db.prepare(q);
    if (/^\s*(SELECT|WITH)/i.test(q) || /\bRETURNING\b/i.test(q)) {
      const rows = stmt.all(...args);
      return { rows, rowCount: rows.length };
    }
    const info = stmt.run(...args);
    return { rows: [], rowCount: Number(info.changes) };
  }
  async query(sql, params) {
    return this._run(sql, params);
  }
  async tx(fn) {
    this.db.exec('BEGIN');
    const c = {
      query: async (sql, params) => this._run(sql, params),
      savepoint: async (f) => {
        const name = `sp${this.n++}`;
        this.db.exec(`SAVEPOINT ${name}`);
        try {
          const r = await f();
          this.db.exec(`RELEASE ${name}`);
          return r;
        } catch (e) {
          this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
          throw e;
        }
      },
    };
    try {
      const r = await fn(c);
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}

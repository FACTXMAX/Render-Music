import { ENTITIES, ID_RE, SETTING_ID_RE } from './schema.js';
import { parseHlc, HlcClock } from './hlc.js';
import { config } from './config.js';

const rej = (reason) => ({ status: 'rejected', reason });
// pg returns JSONB already parsed; the SQLite test adapter returns text.
const J = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

/**
 * Sync rules (the contract both clients rely on):
 *  1. Every client change is an op {opId, type, id, action, fields, hlc}. Ops are idempotent by opId.
 *  2. Fields merge individually, last-writer-wins by HLC. Equal/older clocks are ignored ("stale").
 *  3. A delete creates a tombstone. A tombstoned id is NEVER revived: later upserts to it are
 *     rejected ("tombstoned"), whatever their clock. Re-adding something = new id.
 *  4. Deleting a playlist tombstones its items; deleting a track tombstones its items + download rows.
 *  5. Duplicate tracks (same sourceId or contentHash) are folded into the oldest one. The loser
 *     becomes a tombstone with mergedInto=<canonical>; references are rewritten server-side.
 *  6. A create whose clock is older than a tombstone for the same sourceId/contentHash is rejected
 *     ("deleted_before") so stale offline copies cannot resurrect a song deleted elsewhere.
 * All SQL is written to run on Postgres (production) and SQLite (unit tests).
 */
const SQL = {
  get: 'SELECT type,id,data,clocks,created_hlc,deleted_hlc,merged_into,seq FROM entities WHERE type=$1 AND id=$2',
  insert:
    'INSERT INTO entities(type,id,data,clocks,created_hlc,deleted_hlc,merged_into,seq) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
  update: 'UPDATE entities SET data=$1,clocks=$2,deleted_hlc=$3,merged_into=$4,seq=$5 WHERE type=$6 AND id=$7',
  head: "SELECT value FROM counters WHERE name='seq'",
  setSeq: "UPDATE counters SET value=$1 WHERE name='seq'",
  purged: "SELECT value FROM counters WHERE name='purged_through_seq'",
  opGet: 'SELECT status FROM op_log WHERE op_id=$1',
  opPut:
    'INSERT INTO op_log(op_id,device_id,entity_type,entity_id,action,hlc,status,received_at,seq) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (op_id) DO NOTHING',
  findLive:
    "SELECT id FROM entities WHERE type='track' AND deleted_hlc IS NULL AND id<>$1 AND " +
    '((source_id IS NOT NULL AND source_id=$2) OR (content_hash IS NOT NULL AND content_hash=$3)) ' +
    'ORDER BY created_hlc ASC, id ASC LIMIT 1',
  findAllLive:
    "SELECT id FROM entities WHERE type='track' AND deleted_hlc IS NULL AND id<>$1 AND " +
    '((source_id IS NOT NULL AND source_id=$2) OR (content_hash IS NOT NULL AND content_hash=$3))',
  findDead:
    "SELECT 1 AS x FROM entities WHERE type='track' AND deleted_hlc IS NOT NULL AND merged_into IS NULL AND " +
    '((source_id IS NOT NULL AND source_id=$1) OR (content_hash IS NOT NULL AND content_hash=$2)) AND deleted_hlc > $3 LIMIT 1',
  liveByParent: 'SELECT id FROM entities WHERE type=$1 AND parent_id=$2 AND deleted_hlc IS NULL',
  liveByTrack: 'SELECT id FROM entities WHERE type=$1 AND track_ref=$2 AND deleted_hlc IS NULL',
  allByTrack: 'SELECT id FROM entities WHERE type=$1 AND track_ref=$2',
  itemInPlaylist:
    "SELECT id FROM entities WHERE type='playlist_item' AND parent_id=$1 AND track_ref=$2 AND deleted_hlc IS NULL LIMIT 1",
  pull: 'SELECT type,id,data,clocks,created_hlc,deleted_hlc,merged_into,seq FROM entities WHERE seq > $1 ORDER BY seq LIMIT $2',
  purgeScan: 'SELECT MAX(seq) AS m, COUNT(*) AS c FROM entities WHERE deleted_hlc IS NOT NULL AND deleted_hlc < $1',
  purgeMark: "UPDATE counters SET value=$1 WHERE name='purged_through_seq' AND value < $1",
  purgeDelete: 'DELETE FROM entities WHERE deleted_hlc IS NOT NULL AND deleted_hlc < $1',
};

export class SyncEngine {
  constructor(db, opts = {}) {
    this.db = db;
    this.skewMs = opts.clockSkewMs ?? config.clockSkewMs;
    this.nowFn = opts.now ?? (() => Date.now());
    this.onError = opts.onError ?? (() => {});
    this.clock = new HlcClock('srv', this.nowFn);
  }

  async head() {
    const r = await this.db.query(SQL.head);
    return Number(r.rows[0].value);
  }

  // Apply ops in one transaction (writers are serialised). Returns {results, head, changed}.
  applyBatch(device, ops) {
    return this.db.tx(async (c) => {
      const s = new Session(this, c);
      await s.begin();
      const results = [];
      for (const op of ops) results.push(await s.applyOne(device, op));
      await s.end();
      return { results, head: s.seq, changed: s.seq !== s.startSeq };
    });
  }

  async pull(since, limit) {
    const head = await this.head();
    const purged = Number((await this.db.query(SQL.purged)).rows[0].value);
    // Cursor older than purged tombstones, or newer than the server (restored/reset): full resync.
    if ((since > 0 && since < purged) || since > head) {
      return { resyncRequired: true, cursor: 0, hasMore: false, changes: [] };
    }
    const rows = (await this.db.query(SQL.pull, [since, limit + 1])).rows;
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const changes = page.map((r) => {
      const deleted = r.deleted_hlc !== null;
      return {
        type: r.type,
        id: r.id,
        seq: Number(r.seq),
        createdHlc: r.created_hlc,
        deleted,
        deletedHlc: r.deleted_hlc,
        mergedInto: r.merged_into,
        data: deleted ? undefined : J(r.data),
        clocks: deleted ? undefined : J(r.clocks),
      };
    });
    const cursor = page.length ? page[page.length - 1].seq : since;
    return { resyncRequired: false, cursor: Number(cursor), hasMore, changes };
  }

  // Remove old tombstones. Clients whose cursor predates them get resyncRequired on next pull.
  purgeTombstones(days = config.tombstoneRetentionDays) {
    const cutoff = `${String(this.nowFn() - days * 86_400_000).padStart(15, '0')}-`;
    return this.db.tx(async (c) => {
      const r = (await c.query(SQL.purgeScan, [cutoff])).rows[0];
      if (!Number(r.c)) return 0;
      await c.query(SQL.purgeMark, [Number(r.m)]);
      await c.query(SQL.purgeDelete, [cutoff]);
      return Number(r.c);
    });
  }
}

// One Session == one database transaction. Sequence numbers are allocated in memory and written
// back once at the end, which saves a round trip per change (matters with a remote database).
class Session {
  constructor(engine, c) {
    this.e = engine;
    this.c = c;
    this.seq = 0;
    this.startSeq = 0;
  }

  async begin() {
    this.seq = this.startSeq = Number((await this.c.query(SQL.head)).rows[0].value);
  }

  async end() {
    if (this.seq !== this.startSeq) await this.c.query(SQL.setSeq, [this.seq]);
  }

  q(sql, params) {
    return this.c.query(sql, params);
  }

  // ------------------------------------------------------------------ row helpers

  async load(type, id) {
    const r = (await this.q(SQL.get, [type, id])).rows[0];
    if (!r) return null;
    return {
      type: r.type,
      id: r.id,
      data: J(r.data),
      clocks: J(r.clocks),
      createdHlc: r.created_hlc,
      deletedHlc: r.deleted_hlc,
      mergedInto: r.merged_into,
      seq: Number(r.seq),
      isNew: false,
    };
  }

  _newRow(type, id, hlc) {
    return { type, id, data: {}, clocks: {}, createdHlc: hlc, deletedHlc: null, mergedInto: null, seq: 0, isNew: true };
  }

  async save(row) {
    row.seq = ++this.seq;
    const data = JSON.stringify(row.data);
    const clocks = JSON.stringify(row.clocks);
    if (row.isNew) {
      await this.q(SQL.insert, [row.type, row.id, data, clocks, row.createdHlc, row.deletedHlc, row.mergedInto, row.seq]);
      row.isNew = false;
    } else {
      await this.q(SQL.update, [data, clocks, row.deletedHlc, row.mergedInto, row.seq, row.type, row.id]);
    }
  }

  // Follow merged_into chains (tracks only) to the canonical row.
  async _resolve(type, id) {
    let row = await this.load(type, id);
    let hops = 0;
    while (row && row.mergedInto && hops++ < 8) row = await this.load(type, row.mergedInto);
    return row;
  }

  // ------------------------------------------------------------------ op processing

  async applyOne(device, op) {
    const bad = this._validateEnvelope(device, op);
    if (bad) return { opId: typeof op?.opId === 'string' ? op.opId : null, ...bad };

    const prev = (await this.q(SQL.opGet, [op.opId])).rows[0];
    if (prev) return { opId: op.opId, status: 'duplicate', original: prev.status };

    let res;
    try {
      res = await this.c.savepoint(() => this._apply(device, op)); // a failing op rolls back alone
    } catch (err) {
      this.e.onError(err, op);
      return { opId: op.opId, ...rej('internal_error') };
    }
    // Rejected ops are not logged so a client may resend the same opId once the cause is fixed.
    if (res.status !== 'rejected') {
      await this.q(SQL.opPut, [op.opId, device.id, op.type, op.id, op.action, op.hlc, res.status, this.e.nowFn(), this.seq]);
    }
    return { opId: op.opId, ...res };
  }

  _validateEnvelope(device, op) {
    if (!op || typeof op !== 'object') return rej('bad_op');
    if (typeof op.opId !== 'string' || op.opId.length < 1 || op.opId.length > 64) return rej('bad_op_id');
    if (typeof op.type !== 'string' || !Object.hasOwn(ENTITIES, op.type)) return rej('unknown_type');
    if (typeof op.id !== 'string' || !ID_RE.test(op.id)) return rej('bad_id');
    if (op.action !== 'upsert' && op.action !== 'delete') return rej('bad_action');
    const h = parseHlc(op.hlc);
    if (!h) return rej('bad_hlc');
    if (h.node !== device.id) return rej('hlc_node_mismatch');
    if (h.wall > this.e.nowFn() + this.e.skewMs) return rej('clock_ahead');
    if (op.action === 'upsert' && (!op.fields || typeof op.fields !== 'object' || Array.isArray(op.fields))) {
      return rej('bad_fields');
    }
    return null;
  }

  async _apply(device, op) {
    this.e.clock.recv(op.hlc);
    const def = ENTITIES[op.type];
    if (op.action === 'delete') return this._delete(op, def);

    const err = this._checkFields(def, op.fields);
    if (err) return rej(err);

    switch (op.type) {
      case 'play':
        return this._play(device, op, def);
      case 'download':
        return this._download(device, op, def);
      case 'setting':
        if (!SETTING_ID_RE.test(op.id)) return rej('bad_id');
        return this._upsertCore(op.type, def, op.id, { ...op.fields }, op.hlc);
      default:
        return this._upsertCore(op.type, def, op.id, { ...op.fields }, op.hlc);
    }
  }

  _checkFields(def, fields) {
    const keys = Object.keys(fields);
    if (keys.length === 0) return 'empty_fields';
    if (keys.length > 40) return 'too_many_fields';
    for (const k of keys) {
      if (!Object.hasOwn(def.fields, k)) return `unknown_field:${k}`;
      if (!def.fields[k](fields[k])) return `invalid_field:${k}`;
    }
    return null;
  }

  _mergeFields(def, row, fields, hlc, { existing, fillOnly = false }) {
    let changed = false;
    for (const [k, v] of Object.entries(fields)) {
      if (existing && def.immutable.includes(k)) continue;
      const cur = row.clocks[k];
      const take = fillOnly ? cur === undefined : cur === undefined || hlc > cur;
      if (take) {
        row.data[k] = v;
        row.clocks[k] = hlc;
        changed = true;
      }
    }
    return changed;
  }

  async _upsertCore(type, def, id, fields, hlc) {
    const raw = await this.load(type, id);
    const row = raw && raw.mergedInto ? await this._resolve(type, id) : raw;
    if (raw && !row) return rej('tombstoned');
    if (row && row.deletedHlc) return rej('tombstoned');
    const canonicalOf = (r) => (r.id !== id ? { canonicalId: r.id } : {});

    if (!row) {
      for (const k of def.required) {
        if (fields[k] === undefined || fields[k] === null) return rej(`missing_required:${k}`);
      }
      if (type === 'playlist_item') {
        const refs = await this._checkItemRefs(fields);
        if (refs.reason) return rej(refs.reason);
        fields = refs.fields;
      }
      if (type === 'track') {
        const early = await this._trackCreateChecks(id, fields, hlc, def);
        if (early) return early;
      }
      const created = this._newRow(type, id, hlc);
      this._mergeFields(def, created, fields, hlc, { existing: false });
      await this.save(created);
      if (type === 'track') {
        const canon = await this._dedupeTrack(id);
        if (canon !== id) return { status: 'merged', canonicalId: canon };
      }
      return { status: 'applied' };
    }

    const changed = this._mergeFields(def, row, fields, hlc, { existing: true });
    if (!changed) return { status: 'stale', ...canonicalOf(row) };
    await this.save(row);
    if (type === 'track' && ('sourceId' in fields || 'contentHash' in fields)) {
      const canon = await this._dedupeTrack(row.id);
      if (canon !== row.id) return { status: 'merged', canonicalId: canon };
    }
    return { status: 'applied', ...canonicalOf(row) };
  }

  async _checkItemRefs(fields) {
    const pl = await this.load('playlist', fields.playlistId);
    if (!pl) return { reason: 'unknown_playlist' };
    if (pl.deletedHlc) return { reason: 'playlist_deleted' };
    const tr = await this._resolve('track', fields.trackId);
    if (!tr) return { reason: 'unknown_track' };
    if (tr.deletedHlc) return { reason: 'track_deleted' };
    return { fields: { ...fields, trackId: tr.id } };
  }

  // Create-time dedupe for tracks. Returns a result to short-circuit, or null to continue creating.
  async _trackCreateChecks(id, fields, hlc, def) {
    const sid = fields.sourceId ?? null;
    const ch = fields.contentHash ?? null;
    if (!sid && !ch) return null;

    if ((await this.q(SQL.findDead, [sid, ch, hlc])).rows[0]) return rej('deleted_before');

    const dup = (await this.q(SQL.findLive, [id, sid, ch])).rows[0];
    if (!dup) return null;

    const canon = await this.load('track', dup.id);
    const alias = this._newRow('track', id, hlc);
    alias.deletedHlc = hlc;
    alias.mergedInto = canon.id;
    await this.save(alias);
    // A duplicate create only supplies defaults: it must not overwrite the user's edits on the original.
    if (this._mergeFields(def, canon, fields, hlc, { existing: true, fillOnly: true })) await this.save(canon);
    return { status: 'merged', canonicalId: canon.id };
  }

  // After a track gains a sourceId/contentHash, fold any live duplicates into the oldest track.
  async _dedupeTrack(id) {
    const me = await this.load('track', id);
    if (!me || me.deletedHlc) return id;
    const sid = me.data.sourceId ?? null;
    const ch = me.data.contentHash ?? null;
    if (!sid && !ch) return id;
    const others = [];
    for (const r of (await this.q(SQL.findAllLive, [id, sid, ch])).rows) others.push(await this.load('track', r.id));
    if (!others.length) return id;
    const all = [me, ...others].sort((a, b) =>
      a.createdHlc < b.createdHlc ? -1 : a.createdHlc > b.createdHlc ? 1 : a.id < b.id ? -1 : 1
    );
    const canon = all[0];
    for (const dup of all.slice(1)) await this._mergeTracks(canon.id, dup.id);
    return canon.id;
  }

  async _mergeTracks(canonId, dupId) {
    const canon = await this.load('track', canonId);
    const dup = await this.load('track', dupId);
    const now = this.e.clock.now();

    let changed = false;
    for (const [k, v] of Object.entries(dup.data)) {
      const c = dup.clocks[k];
      if (c !== undefined && (canon.clocks[k] === undefined || c > canon.clocks[k])) {
        canon.data[k] = v;
        canon.clocks[k] = c;
        changed = true;
      }
    }
    if (changed) await this.save(canon);

    dup.deletedHlc = now;
    dup.mergedInto = canonId;
    await this.save(dup);

    // Playlist items -> canonical track (drop one if the playlist already contains the canonical track).
    for (const { id } of (await this.q(SQL.liveByTrack, ['playlist_item', dupId])).rows) {
      const item = await this.load('playlist_item', id);
      if ((await this.q(SQL.itemInPlaylist, [item.data.playlistId, canonId])).rows[0]) {
        item.deletedHlc = now;
      } else {
        item.data.trackId = canonId;
        item.clocks.trackId = now;
      }
      await this.save(item);
    }
    // Listening history follows the canonical track.
    for (const { id } of (await this.q(SQL.allByTrack, ['play', dupId])).rows) {
      const play = await this.load('play', id);
      play.data.trackId = canonId;
      await this.save(play);
    }
    // Per-device download rows move to the canonical track.
    for (const { id } of (await this.q(SQL.liveByTrack, ['download', dupId])).rows) {
      const dl = await this.load('download', id);
      const newId = `${canonId}:${dl.data.deviceId}`;
      dl.deletedHlc = now;
      await this.save(dl);
      if (!(await this.load('download', newId))) {
        const moved = this._newRow('download', newId, dl.createdHlc);
        moved.data = { ...dl.data, trackId: canonId };
        moved.clocks = { ...dl.clocks };
        await this.save(moved);
      }
    }
  }

  async _delete(op, def) {
    if (!def.deletable) return rej('not_deletable');
    const raw = await this.load(op.type, op.id);
    const row = raw && raw.mergedInto ? await this._resolve(op.type, op.id) : raw;

    if (!row) {
      if (raw) return { status: 'stale' };
      // Unknown id: store a tombstone anyway so a late, older create cannot bring it back.
      const t = this._newRow(op.type, op.id, op.hlc);
      t.deletedHlc = op.hlc;
      await this.save(t);
      return { status: 'applied' };
    }
    if (row.deletedHlc) return { status: 'stale' };

    row.deletedHlc = op.hlc;
    await this.save(row);

    if (op.type === 'playlist') {
      for (const { id } of (await this.q(SQL.liveByParent, ['playlist_item', row.id])).rows) {
        await this._tombstone('playlist_item', id, op.hlc);
      }
    } else if (op.type === 'track') {
      for (const { id } of (await this.q(SQL.liveByTrack, ['playlist_item', row.id])).rows) {
        await this._tombstone('playlist_item', id, op.hlc);
      }
      for (const { id } of (await this.q(SQL.liveByTrack, ['download', row.id])).rows) {
        await this._tombstone('download', id, op.hlc);
      }
    }
    return { status: 'applied', ...(row.id !== op.id ? { canonicalId: row.id } : {}) };
  }

  async _tombstone(type, id, hlc) {
    const r = await this.load(type, id);
    if (!r || r.deletedHlc) return;
    r.deletedHlc = hlc;
    await this.save(r);
  }

  async _play(device, op, def) {
    if (await this.load('play', op.id)) return { status: 'stale' }; // append-only: first write wins
    for (const k of def.required) {
      if (op.fields[k] === undefined || op.fields[k] === null) return rej(`missing_required:${k}`);
    }
    const track = await this._resolve('track', op.fields.trackId);
    if (!track) return rej('unknown_track');
    if (track.deletedHlc) return rej('track_deleted');
    const row = this._newRow('play', op.id, op.hlc);
    row.data = { completed: false, skipped: false, context: null, ...op.fields, trackId: track.id, deviceId: device.id };
    for (const k of Object.keys(row.data)) row.clocks[k] = op.hlc;
    await this.save(row);
    return { status: 'applied' };
  }

  async _download(device, op, def) {
    const idx = op.id.lastIndexOf(':');
    if (idx < 1) return rej('bad_download_id');
    const trackId = op.id.slice(0, idx);
    const dev = op.id.slice(idx + 1);
    if (dev !== device.id) return rej('foreign_device');

    const fields = { ...op.fields, trackId: op.fields.trackId ?? trackId };
    const track = await this._resolve('track', fields.trackId);
    if (!track) return rej('unknown_track');
    if (track.deletedHlc) return rej('track_deleted');

    fields.trackId = track.id;
    fields.deviceId = device.id;
    return this._upsertCore('download', def, `${track.id}:${dev}`, fields, op.hlc);
  }
}

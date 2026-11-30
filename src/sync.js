import { ENTITIES, ID_RE, SETTING_ID_RE } from './schema.js';
import { parseHlc, HlcClock } from './hlc.js';
import { config } from './config.js';

const rej = (reason) => ({ status: 'rejected', reason });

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
 */
export class SyncEngine {
  constructor(db, opts = {}) {
    this.db = db;
    this.skewMs = opts.clockSkewMs ?? config.clockSkewMs;
    this.nowFn = opts.now ?? (() => Date.now());
    this.onError = opts.onError ?? (() => {});
    this.clock = new HlcClock('srv', this.nowFn);

    const p = (sql) => db.prepare(sql);
    this.q = {
      get: p('SELECT type,id,data,clocks,created_hlc,deleted_hlc,merged_into,seq FROM entities WHERE type=? AND id=?'),
      insert: p('INSERT INTO entities(type,id,data,clocks,created_hlc,deleted_hlc,merged_into,seq) VALUES (?,?,?,?,?,?,?,?)'),
      update: p('UPDATE entities SET data=?,clocks=?,deleted_hlc=?,merged_into=?,seq=? WHERE type=? AND id=?'),
      bump: p("UPDATE counters SET value = value + 1 WHERE name='seq'"),
      head: p("SELECT value FROM counters WHERE name='seq'"),
      purged: p("SELECT value FROM counters WHERE name='purged_through_seq'"),
      opGet: p('SELECT status FROM op_log WHERE op_id=?'),
      opPut: p('INSERT INTO op_log(op_id,device_id,entity_type,entity_id,action,hlc,status,received_at,seq) VALUES (?,?,?,?,?,?,?,?,?)'),
      findLive: p(
        "SELECT id FROM entities WHERE type='track' AND deleted_hlc IS NULL AND id<>? AND " +
          '((source_id IS NOT NULL AND source_id=?) OR (content_hash IS NOT NULL AND content_hash=?)) ' +
          'ORDER BY created_hlc ASC, id ASC LIMIT 1'
      ),
      findAllLive: p(
        "SELECT id FROM entities WHERE type='track' AND deleted_hlc IS NULL AND id<>? AND " +
          '((source_id IS NOT NULL AND source_id=?) OR (content_hash IS NOT NULL AND content_hash=?))'
      ),
      findDead: p(
        "SELECT 1 AS x FROM entities WHERE type='track' AND deleted_hlc IS NOT NULL AND merged_into IS NULL AND " +
          '((source_id IS NOT NULL AND source_id=?) OR (content_hash IS NOT NULL AND content_hash=?)) AND deleted_hlc > ? LIMIT 1'
      ),
      liveByParent: p('SELECT id FROM entities WHERE type=? AND parent_id=? AND deleted_hlc IS NULL'),
      liveByTrack: p('SELECT id FROM entities WHERE type=? AND track_ref=? AND deleted_hlc IS NULL'),
      itemInPlaylist: p(
        "SELECT id FROM entities WHERE type='playlist_item' AND parent_id=? AND track_ref=? AND deleted_hlc IS NULL LIMIT 1"
      ),
      allByTrack: p('SELECT id FROM entities WHERE type=? AND track_ref=?'),
      pull: p(
        'SELECT type,id,data,clocks,created_hlc,deleted_hlc,merged_into,seq FROM entities WHERE seq > ? ORDER BY seq LIMIT ?'
      ),
    };

    this._applyTx = db.transaction((device, op) => this._apply(device, op));
    this._batchTx = db.transaction((device, ops) => ops.map((op) => this._applyOne(device, op)));
  }

  // ------------------------------------------------------------------ public API

  head() {
    return this.q.head.get().value;
  }

  applyBatch(device, ops) {
    return this._batchTx(device, ops);
  }

  pull(since, limit) {
    const head = this.head();
    const purged = this.q.purged.get().value;
    // Cursor older than purged tombstones, or newer than the server (restored from backup): full resync.
    if ((since > 0 && since < purged) || since > head) {
      return { resyncRequired: true, cursor: 0, hasMore: false, changes: [] };
    }
    const rows = this.q.pull.all(since, limit + 1);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const changes = page.map((r) => {
      const deleted = r.deleted_hlc !== null;
      return {
        type: r.type,
        id: r.id,
        seq: r.seq,
        createdHlc: r.created_hlc,
        deleted,
        deletedHlc: r.deleted_hlc,
        mergedInto: r.merged_into,
        data: deleted ? undefined : JSON.parse(r.data),
        clocks: deleted ? undefined : JSON.parse(r.clocks),
      };
    });
    const cursor = page.length ? page[page.length - 1].seq : since;
    return { resyncRequired: false, cursor, hasMore, changes };
  }

  // Remove old tombstones. Clients whose cursor predates them get resyncRequired on next pull.
  purgeTombstones(days = config.tombstoneRetentionDays) {
    const cutoff = `${String(this.nowFn() - days * 86_400_000).padStart(15, '0')}-`;
    const tx = this.db.transaction(() => {
      const r = this.db
        .prepare('SELECT MAX(seq) AS m, COUNT(*) AS c FROM entities WHERE deleted_hlc IS NOT NULL AND deleted_hlc < ?')
        .get(cutoff);
      if (!r.c) return 0;
      this.db.prepare("UPDATE counters SET value = MAX(value, ?) WHERE name='purged_through_seq'").run(r.m);
      this.db.prepare('DELETE FROM entities WHERE deleted_hlc IS NOT NULL AND deleted_hlc < ?').run(cutoff);
      return r.c;
    });
    return tx();
  }

  // ------------------------------------------------------------------ row helpers

  load(type, id) {
    const r = this.q.get.get(type, id);
    if (!r) return null;
    return {
      type: r.type,
      id: r.id,
      data: JSON.parse(r.data),
      clocks: JSON.parse(r.clocks),
      createdHlc: r.created_hlc,
      deletedHlc: r.deleted_hlc,
      mergedInto: r.merged_into,
      seq: r.seq,
      isNew: false,
    };
  }

  _newRow(type, id, hlc) {
    return { type, id, data: {}, clocks: {}, createdHlc: hlc, deletedHlc: null, mergedInto: null, seq: 0, isNew: true };
  }

  _nextSeq() {
    this.q.bump.run();
    return this.q.head.get().value;
  }

  save(row) {
    row.seq = this._nextSeq();
    const data = JSON.stringify(row.data);
    const clocks = JSON.stringify(row.clocks);
    if (row.isNew) {
      this.q.insert.run(row.type, row.id, data, clocks, row.createdHlc, row.deletedHlc, row.mergedInto, row.seq);
      row.isNew = false;
    } else {
      this.q.update.run(data, clocks, row.deletedHlc, row.mergedInto, row.seq, row.type, row.id);
    }
  }

  // Follow merged_into chains (tracks only) to the canonical row.
  _resolve(type, id) {
    let row = this.load(type, id);
    let hops = 0;
    while (row && row.mergedInto && hops++ < 8) row = this.load(type, row.mergedInto);
    return row;
  }

  // ------------------------------------------------------------------ op processing

  _applyOne(device, op) {
    const bad = this._validateEnvelope(device, op);
    if (bad) return { opId: typeof op?.opId === 'string' ? op.opId : null, ...bad };

    const prev = this.q.opGet.get(op.opId);
    if (prev) return { opId: op.opId, status: 'duplicate', original: prev.status };

    let res;
    try {
      res = this._applyTx(device, op); // nested => SAVEPOINT; a crash rolls back only this op
    } catch (err) {
      this.onError(err, op);
      return { opId: op.opId, ...rej('internal_error') };
    }
    // Rejected ops are not logged so a client may resend the same opId once the cause is fixed.
    if (res.status !== 'rejected') {
      this.q.opPut.run(op.opId, device.id, op.type, op.id, op.action, op.hlc, res.status, this.nowFn(), this.head());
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
    if (h.wall > this.nowFn() + this.skewMs) return rej('clock_ahead');
    if (op.action === 'upsert' && (!op.fields || typeof op.fields !== 'object' || Array.isArray(op.fields))) {
      return rej('bad_fields');
    }
    return null;
  }

  _apply(device, op) {
    this.clock.recv(op.hlc);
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

  _upsertCore(type, def, id, fields, hlc) {
    const raw = this.load(type, id);
    const row = raw && raw.mergedInto ? this._resolve(type, id) : raw;
    if (raw && !row) return rej('tombstoned');
    if (row && row.deletedHlc) return rej('tombstoned');
    const canonicalOf = (r) => (r.id !== id ? { canonicalId: r.id } : {});

    if (!row) {
      for (const k of def.required) {
        if (fields[k] === undefined || fields[k] === null) return rej(`missing_required:${k}`);
      }
      if (type === 'playlist_item') {
        const refs = this._checkItemRefs(fields);
        if (refs.reason) return rej(refs.reason);
        fields = refs.fields;
      }
      if (type === 'track') {
        const early = this._trackCreateChecks(id, fields, hlc, def);
        if (early) return early;
      }
      const created = this._newRow(type, id, hlc);
      this._mergeFields(def, created, fields, hlc, { existing: false });
      this.save(created);
      if (type === 'track') {
        const canon = this._dedupeTrack(id);
        if (canon !== id) return { status: 'merged', canonicalId: canon };
      }
      return { status: 'applied' };
    }

    const changed = this._mergeFields(def, row, fields, hlc, { existing: true });
    if (!changed) return { status: 'stale', ...canonicalOf(row) };
    this.save(row);
    if (type === 'track' && ('sourceId' in fields || 'contentHash' in fields)) {
      const canon = this._dedupeTrack(row.id);
      if (canon !== row.id) return { status: 'merged', canonicalId: canon };
    }
    return { status: 'applied', ...canonicalOf(row) };
  }

  _checkItemRefs(fields) {
    const pl = this.load('playlist', fields.playlistId);
    if (!pl) return { reason: 'unknown_playlist' };
    if (pl.deletedHlc) return { reason: 'playlist_deleted' };
    const tr = this._resolve('track', fields.trackId);
    if (!tr) return { reason: 'unknown_track' };
    if (tr.deletedHlc) return { reason: 'track_deleted' };
    return { fields: { ...fields, trackId: tr.id } };
  }

  // Create-time dedupe for tracks. Returns a result to short-circuit, or null to continue creating.
  _trackCreateChecks(id, fields, hlc, def) {
    const sid = fields.sourceId ?? null;
    const ch = fields.contentHash ?? null;
    if (!sid && !ch) return null;

    if (this.q.findDead.get(sid, ch, hlc)) return rej('deleted_before');

    const dup = this.q.findLive.get(id, sid, ch);
    if (!dup) return null;

    const canon = this.load('track', dup.id);
    const alias = this._newRow('track', id, hlc);
    alias.deletedHlc = hlc;
    alias.mergedInto = canon.id;
    this.save(alias);
    // A duplicate create only supplies defaults: it must not overwrite the user's edits on the original.
    if (this._mergeFields(def, canon, fields, hlc, { existing: true, fillOnly: true })) this.save(canon);
    return { status: 'merged', canonicalId: canon.id };
  }

  // After a track gains a sourceId/contentHash, fold any live duplicates into the oldest track.
  _dedupeTrack(id) {
    const me = this.load('track', id);
    if (!me || me.deletedHlc) return id;
    const sid = me.data.sourceId ?? null;
    const ch = me.data.contentHash ?? null;
    if (!sid && !ch) return id;
    const others = this.q.findAllLive.all(id, sid, ch).map((r) => this.load('track', r.id));
    if (!others.length) return id;
    const all = [me, ...others].sort((a, b) =>
      a.createdHlc < b.createdHlc ? -1 : a.createdHlc > b.createdHlc ? 1 : a.id < b.id ? -1 : 1
    );
    const canon = all[0];
    for (const dup of all.slice(1)) this._mergeTracks(canon.id, dup.id);
    return canon.id;
  }

  _mergeTracks(canonId, dupId) {
    const canon = this.load('track', canonId);
    const dup = this.load('track', dupId);
    const now = this.clock.now();

    let changed = false;
    for (const [k, v] of Object.entries(dup.data)) {
      const c = dup.clocks[k];
      if (c !== undefined && (canon.clocks[k] === undefined || c > canon.clocks[k])) {
        canon.data[k] = v;
        canon.clocks[k] = c;
        changed = true;
      }
    }
    if (changed) this.save(canon);

    dup.deletedHlc = now;
    dup.mergedInto = canonId;
    this.save(dup);

    // Playlist items -> canonical track (drop one if the playlist already contains the canonical track).
    for (const { id } of this.q.liveByTrack.all('playlist_item', dupId)) {
      const item = this.load('playlist_item', id);
      if (this.q.itemInPlaylist.get(item.data.playlistId, canonId)) {
        item.deletedHlc = now;
      } else {
        item.data.trackId = canonId;
        item.clocks.trackId = now;
      }
      this.save(item);
    }
    // Listening history follows the canonical track.
    for (const { id } of this.q.allByTrack.all('play', dupId)) {
      const play = this.load('play', id);
      play.data.trackId = canonId;
      this.save(play);
    }
    // Per-device download rows move to the canonical track.
    for (const { id } of this.q.liveByTrack.all('download', dupId)) {
      const dl = this.load('download', id);
      const newId = `${canonId}:${dl.data.deviceId}`;
      dl.deletedHlc = now;
      this.save(dl);
      if (!this.load('download', newId)) {
        const moved = this._newRow('download', newId, dl.createdHlc);
        moved.data = { ...dl.data, trackId: canonId };
        moved.clocks = { ...dl.clocks };
        this.save(moved);
      }
    }
  }

  _delete(op, def) {
    if (!def.deletable) return rej('not_deletable');
    const raw = this.load(op.type, op.id);
    const row = raw && raw.mergedInto ? this._resolve(op.type, op.id) : raw;

    if (!row) {
      if (raw) return { status: 'stale' };
      // Unknown id: store a tombstone anyway so a late, older create cannot bring it back.
      const t = this._newRow(op.type, op.id, op.hlc);
      t.deletedHlc = op.hlc;
      this.save(t);
      return { status: 'applied' };
    }
    if (row.deletedHlc) return { status: 'stale' };

    row.deletedHlc = op.hlc;
    this.save(row);

    if (op.type === 'playlist') {
      for (const { id } of this.q.liveByParent.all('playlist_item', row.id)) this._tombstone('playlist_item', id, op.hlc);
    } else if (op.type === 'track') {
      for (const { id } of this.q.liveByTrack.all('playlist_item', row.id)) this._tombstone('playlist_item', id, op.hlc);
      for (const { id } of this.q.liveByTrack.all('download', row.id)) this._tombstone('download', id, op.hlc);
    }
    return { status: 'applied', ...(row.id !== op.id ? { canonicalId: row.id } : {}) };
  }

  _tombstone(type, id, hlc) {
    const r = this.load(type, id);
    if (!r || r.deletedHlc) return;
    r.deletedHlc = hlc;
    this.save(r);
  }

  _play(device, op, def) {
    if (this.load('play', op.id)) return { status: 'stale' }; // append-only: first write wins
    for (const k of def.required) {
      if (op.fields[k] === undefined || op.fields[k] === null) return rej(`missing_required:${k}`);
    }
    const track = this._resolve('track', op.fields.trackId);
    if (!track) return rej('unknown_track');
    if (track.deletedHlc) return rej('track_deleted');
    const row = this._newRow('play', op.id, op.hlc);
    row.data = { completed: false, skipped: false, context: null, ...op.fields, trackId: track.id, deviceId: device.id };
    for (const k of Object.keys(row.data)) row.clocks[k] = op.hlc;
    this.save(row);
    return { status: 'applied' };
  }

  _download(device, op, def) {
    const idx = op.id.lastIndexOf(':');
    if (idx < 1) return rej('bad_download_id');
    const trackId = op.id.slice(0, idx);
    const dev = op.id.slice(idx + 1);
    if (dev !== device.id) return rej('foreign_device');

    const fields = { ...op.fields, trackId: op.fields.trackId ?? trackId };
    const track = this._resolve('track', fields.trackId);
    if (!track) return rej('unknown_track');
    if (track.deletedHlc) return rej('track_deleted');

    fields.trackId = track.id;
    fields.deviceId = device.id;
    return this._upsertCore('download', def, `${track.id}:${dev}`, fields, op.hlc);
  }
}

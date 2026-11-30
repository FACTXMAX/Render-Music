import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteDb } from './sqlite-adapter.js';
import { SyncEngine } from '../src/sync.js';
import { formatHlc } from '../src/hlc.js';

const T0 = Date.now() - 10 * 86_400_000; // all test clocks are safely in the past
const A = { id: 'd_aaaaaaaaaa' };
const B = { id: 'd_bbbbbbbbbb' };
const H1 = 'a'.repeat(64);

let n = 0;
function client(dev) {
  let c = 0;
  return {
    op(type, id, action, fields, tOffset) {
      return { opId: `op${++n}`, type, id, action, fields, hlc: formatHlc(T0 + tOffset, c++, dev.id) };
    },
  };
}
function setup() {
  const errors = [];
  const engine = new SyncEngine(new SqliteDb(), { onError: (e) => errors.push(e) });
  return { engine, errors, a: client(A), b: client(B) };
}
const apply = async (engine, dev, ops) => (await engine.applyBatch(dev, ops)).results;
const status = async (engine, dev, ops) =>
  (await apply(engine, dev, ops)).map((r) => r.status + (r.reason ? `:${r.reason}` : ''));
const get = async (engine, type, id) => (await engine.pull(0, 10_000)).changes.find((c) => c.type === type && c.id === id);

test('per-field LWW: later clock wins regardless of arrival order', async () => {
  const { engine, a, b } = setup();
  await apply(engine, A, [a.op('playlist', 'p1', 'upsert', { name: 'Old' }, 1)]);
  const opB = b.op('playlist', 'p1', 'upsert', { name: 'From B' }, 10);
  const opA = a.op('playlist', 'p1', 'upsert', { name: 'From A', description: 'desc' }, 5);
  await apply(engine, B, [opB]);
  const res = await apply(engine, A, [opA]);
  assert.equal(res[0].status, 'applied'); // description is new even though name is stale
  const p = await get(engine, 'playlist', 'p1');
  assert.equal(p.data.name, 'From B');
  assert.equal(p.data.description, 'desc');
});

test('idempotent: replaying the same opId is a no-op', async () => {
  const { engine, a, errors } = setup();
  const op = a.op('playlist', 'p1', 'upsert', { name: 'X' }, 1);
  assert.deepEqual(await status(engine, A, [op]), ['applied']);
  const head = await engine.head();
  assert.deepEqual(await status(engine, A, [op]), ['duplicate']);
  assert.equal(await engine.head(), head);
  assert.equal(errors.length, 0);
});

test('delete wins, cascades, and offline edits cannot resurrect', async () => {
  const { engine, a, b, errors } = setup();
  await apply(engine, A, [
    a.op('track', 't1', 'upsert', { title: 'Song' }, 1),
    a.op('playlist', 'p1', 'upsert', { name: 'Mix' }, 2),
    a.op('playlist_item', 'i1', 'upsert', { playlistId: 'p1', trackId: 't1', position: 'a0' }, 3),
  ]);
  assert.deepEqual(await status(engine, A, [a.op('playlist', 'p1', 'delete', undefined, 10)]), ['applied']);
  assert.equal((await get(engine, 'playlist_item', 'i1')).deleted, true);
  const res = await status(engine, B, [
    b.op('playlist', 'p1', 'upsert', { name: 'Renamed' }, 20),
    b.op('playlist_item', 'i2', 'upsert', { playlistId: 'p1', trackId: 't1', position: 'a1' }, 21),
    b.op('playlist_item', 'i1', 'upsert', { position: 'a5' }, 22),
  ]);
  assert.deepEqual(res, ['rejected:tombstoned', 'rejected:playlist_deleted', 'rejected:tombstoned']);
  assert.equal((await get(engine, 'playlist', 'p1')).deleted, true);
  assert.equal(errors.length, 0);
});

test('unknown-id delete leaves a tombstone so a late older create is rejected', async () => {
  const { engine, a, b } = setup();
  await apply(engine, A, [a.op('playlist', 'px', 'delete', undefined, 10)]);
  assert.deepEqual(await status(engine, B, [b.op('playlist', 'px', 'upsert', { name: 'Late' }, 5)]), ['rejected:tombstoned']);
});

test('track delete cascades to items and downloads; bulk delete in one batch', async () => {
  const { engine, a } = setup();
  await apply(engine, A, [
    a.op('track', 't1', 'upsert', { title: 'One' }, 1),
    a.op('track', 't2', 'upsert', { title: 'Two' }, 1),
    a.op('playlist', 'p1', 'upsert', { name: 'Mix' }, 2),
    a.op('playlist_item', 'i1', 'upsert', { playlistId: 'p1', trackId: 't1', position: 'a0' }, 3),
    a.op('download', `t1:${A.id}`, 'upsert', { trackId: 't1', downloaded: true }, 4),
  ]);
  const res = await status(engine, A, [a.op('track', 't1', 'delete', undefined, 10), a.op('track', 't2', 'delete', undefined, 10)]);
  assert.deepEqual(res, ['applied', 'applied']);
  assert.equal((await get(engine, 'playlist_item', 'i1')).deleted, true);
  assert.equal((await get(engine, 'download', `t1:${A.id}`)).deleted, true);
});

test('duplicate sourceId on create is folded into the original and references are remapped', async () => {
  const { engine, a, b } = setup();
  await apply(engine, A, [
    a.op('track', 't1', 'upsert', { title: 'Edited Title', sourceId: 'yt:abc' }, 1),
    a.op('playlist', 'p1', 'upsert', { name: 'Mix' }, 2),
  ]);
  const [r] = await apply(engine, B, [b.op('track', 't2', 'upsert', { title: 'Default YT Title', sourceId: 'yt:abc', durationMs: 1000 }, 5)]);
  assert.equal(r.status, 'merged');
  assert.equal(r.canonicalId, 't1');
  const t1 = await get(engine, 'track', 't1');
  assert.equal(t1.data.title, 'Edited Title'); // user edit not overwritten
  assert.equal(t1.data.durationMs, 1000); // missing field filled
  const t2 = await get(engine, 'track', 't2');
  assert.equal(t2.deleted, true);
  assert.equal(t2.mergedInto, 't1');
  const [ri] = await apply(engine, B, [b.op('playlist_item', 'i1', 'upsert', { playlistId: 'p1', trackId: 't2', position: 'a0' }, 6)]);
  assert.equal(ri.status, 'applied');
  assert.equal((await get(engine, 'playlist_item', 'i1')).data.trackId, 't1');
  const [re] = await apply(engine, B, [b.op('track', 't2', 'upsert', { favorite: true }, 7)]);
  assert.equal(re.status, 'applied');
  assert.equal(re.canonicalId, 't1');
  assert.equal((await get(engine, 'track', 't1')).data.favorite, true);
});

test('contentHash set later merges two existing tracks and repoints items/plays', async () => {
  const { engine, a, b } = setup();
  await apply(engine, A, [a.op('track', 't1', 'upsert', { title: 'S' }, 1), a.op('playlist', 'p1', 'upsert', { name: 'Mix' }, 2)]);
  await apply(engine, B, [
    b.op('track', 't2', 'upsert', { title: 'S (copy)' }, 3),
    b.op('playlist_item', 'i2', 'upsert', { playlistId: 'p1', trackId: 't2', position: 'a0' }, 4),
    b.op('play', 'play1', 'upsert', { trackId: 't2', startedAt: T0, listenedMs: 1000, completed: true }, 5),
  ]);
  await apply(engine, A, [a.op('track', 't1', 'upsert', { contentHash: H1 }, 6)]);
  const [r] = await apply(engine, B, [b.op('track', 't2', 'upsert', { contentHash: H1 }, 7)]);
  assert.equal(r.status, 'merged');
  assert.equal(r.canonicalId, 't1');
  assert.equal((await get(engine, 'playlist_item', 'i2')).data.trackId, 't1');
  assert.equal((await get(engine, 'play', 'play1')).data.trackId, 't1');
});

test('stale create older than a tombstone for the same source is rejected; later re-add is allowed', async () => {
  const { engine, a, b } = setup();
  await apply(engine, A, [a.op('track', 't1', 'upsert', { title: 'S', sourceId: 'yt:zzz' }, 1)]);
  await apply(engine, A, [a.op('track', 't1', 'delete', undefined, 10)]);
  assert.deepEqual(await status(engine, B, [b.op('track', 't9', 'upsert', { title: 'S', sourceId: 'yt:zzz' }, 5)]), ['rejected:deleted_before']);
  assert.deepEqual(await status(engine, B, [b.op('track', 't10', 'upsert', { title: 'S', sourceId: 'yt:zzz' }, 20)]), ['applied']);
});

test('downloads are per-device; foreign device rows are rejected', async () => {
  const { engine, a, b } = setup();
  await apply(engine, A, [a.op('track', 't1', 'upsert', { title: 'S' }, 1)]);
  assert.deepEqual(await status(engine, A, [a.op('download', `t1:${A.id}`, 'upsert', { trackId: 't1', downloaded: true }, 2)]), ['applied']);
  assert.deepEqual(await status(engine, B, [b.op('download', `t1:${A.id}`, 'upsert', { trackId: 't1', downloaded: false }, 3)]), ['rejected:foreign_device']);
  assert.equal((await get(engine, 'download', `t1:${A.id}`)).data.downloaded, true);
});

test('validation: unknown fields, bad hlc node, clock too far ahead, missing required, NUL chars', async () => {
  const { engine, a, b } = setup();
  const bad = a.op('playlist', 'p1', 'upsert', { name: 'X', evil: 1 }, 1);
  const wrongNode = b.op('playlist', 'p2', 'upsert', { name: 'X' }, 1);
  const future = a.op('playlist', 'p3', 'upsert', { name: 'X' }, 0);
  future.hlc = formatHlc(Date.now() + 3_600_000, 0, A.id);
  const noName = a.op('playlist', 'p4', 'upsert', { description: 'only' }, 1);
  const nul = a.op('playlist', 'p5', 'upsert', { name: 'a\u0000b' }, 1);
  assert.deepEqual(await status(engine, A, [bad, wrongNode, future, noName, nul]), [
    'rejected:unknown_field:evil',
    'rejected:hlc_node_mismatch',
    'rejected:clock_ahead',
    'rejected:missing_required:name',
    'rejected:invalid_field:name',
  ]);
});

test('pull pages by cursor and requests resync for impossible cursors', async () => {
  const { engine, a } = setup();
  const ops = [];
  for (let i = 0; i < 5; i++) ops.push(a.op('playlist', `p${i}`, 'upsert', { name: `P${i}` }, i + 1));
  const { head, changed } = await engine.applyBatch(A, ops);
  assert.equal(changed, true);
  assert.equal(head, 5);
  const p1 = await engine.pull(0, 2);
  assert.equal(p1.changes.length, 2);
  assert.equal(p1.hasMore, true);
  const p2 = await engine.pull(p1.cursor, 10);
  assert.equal(p2.changes.length, 3);
  assert.equal(p2.hasMore, false);
  assert.equal((await engine.pull(p2.cursor, 10)).changes.length, 0);
  assert.equal((await engine.pull((await engine.head()) + 50, 10)).resyncRequired, true);
});

test('a crashing op rolls back alone and does not poison the batch', async () => {
  const { engine, a, errors } = setup();
  const db = engine.db;
  const realQuery = db._run.bind(db);
  // Make the insert of playlist "boom" throw, simulating a database error mid-op.
  db._run = (sql, params = []) => {
    if (/^\s*INSERT INTO entities/i.test(sql) && params[1] === 'boom') throw new Error('simulated db failure');
    return realQuery(sql, params);
  };
  const res = await apply(engine, A, [
    a.op('playlist', 'p1', 'upsert', { name: 'One' }, 1),
    a.op('playlist', 'boom', 'upsert', { name: 'Explodes' }, 2),
    a.op('playlist', 'p2', 'upsert', { name: 'Two' }, 3),
  ]);
  assert.deepEqual(res.map((r) => r.status + (r.reason ? ':' + r.reason : '')), ['applied', 'rejected:internal_error', 'applied']);
  assert.equal(errors.length, 1);
  assert.ok(await get(engine, 'playlist', 'p1'));
  assert.ok(await get(engine, 'playlist', 'p2'));
  assert.equal(await get(engine, 'playlist', 'boom'), undefined);
});

test('tombstone purge forces stale cursors to resync', async () => {
  let now = Date.now();
  const engine = new SyncEngine(new SqliteDb(), { now: () => now });
  const a = client(A);
  await apply(engine, A, [a.op('playlist', 'p1', 'upsert', { name: 'X' }, 1), a.op('playlist', 'p1', 'delete', undefined, 2)]);
  now += 500 * 86_400_000;
  assert.equal(await engine.purgeTombstones(400), 1);
  assert.equal((await engine.pull(0, 10)).resyncRequired, false); // cursor 0 == full sync, fine
  assert.equal((await engine.pull(1, 10)).resyncRequired, true); // below the purge watermark
});

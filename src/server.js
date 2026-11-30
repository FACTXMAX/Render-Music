import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { config, validateConfig } from './config.js';
import { openDb } from './db.js';
import { SyncEngine } from './sync.js';
import { EventHub } from './events.js';
import { createAuth } from './auth.js';
import { registerBlobRoutes } from './blobs.js';
import { registerStatsRoutes } from './stats.js';
import { startMaintenance } from './maintenance.js';

validateConfig();

// ---- Persistent storage preparation (Render's normal filesystem is wiped on every deploy/restart;
// everything we care about lives under DATA_DIR, which must be the mounted persistent disk).
for (const sub of ['', 'blobs', 'tmp', 'backups']) fs.mkdirSync(path.join(config.dataDir, sub), { recursive: true });
for (const f of fs.readdirSync(path.join(config.dataDir, 'tmp'))) fs.rmSync(path.join(config.dataDir, 'tmp', f), { force: true });
const marker = path.join(config.dataDir, '.persistence-marker');
const firstBoot = !fs.existsSync(marker);
if (firstBoot) fs.writeFileSync(marker, String(Date.now()));
const dataDirCreatedAt = Number(fs.readFileSync(marker, 'utf8')) || Date.now();

const app = Fastify({
  logger: { level: config.logLevel },
  trustProxy: true, // Render terminates TLS and forwards the real client IP
  bodyLimit: 8 * 1024 * 1024, // JSON bodies (sync batches); uploads have their own per-route limit
  exposeHeadRoutes: false,
});

if (firstBoot) app.log.warn('New data directory created. If this is NOT your first deploy, the disk is not attached!');
app.log.info({ dataDir: config.dataDir, dataDirAgeDays: Math.floor((Date.now() - dataDirCreatedAt) / 86_400_000) }, 'storage ready');

const db = openDb(config.dataDir);
const hub = new EventHub();
const engine = new SyncEngine(db, { onError: (err, op) => app.log.error({ err, op: op?.opId }, 'op failed') });
const auth = createAuth({ db, config, hub });

app.decorateRequest('device', null);
app.decorateRequest('isAdmin', false);

// Anything that is not JSON is handed to the route as a raw stream (used for blob uploads).
app.addContentTypeParser('*', (_req, payload, done) => done(null, payload));

await app.register(rateLimit, { global: true, max: 600, timeWindow: '1 minute' });

app.get('/healthz', { config: { rateLimit: false } }, async (_req, reply) => {
  try {
    db.prepare('SELECT 1').get();
    return { ok: true };
  } catch {
    return reply.code(503).send({ ok: false });
  }
});

auth.register(app);
registerBlobRoutes(app, { db, auth, config });
registerStatsRoutes(app, { db, auth });

// ---- Sync: push local ops, receive remote changes, in one round trip.
// Request : { cursor: <int>, ops: [...], limit?: <int> }
// Response: { results: [...per-op], changes: [...], cursor, hasMore, head, resyncRequired, serverTime }
app.post('/v1/sync', { preHandler: auth.requireDevice }, async (req, reply) => {
  const body = req.body ?? {};
  const ops = Array.isArray(body.ops) ? body.ops : [];
  if (ops.length > config.maxOpsPerSync) return reply.code(413).send({ error: 'too_many_ops', max: config.maxOpsPerSync });
  const cursor = Number.isInteger(body.cursor) && body.cursor >= 0 ? body.cursor : 0;
  const limit = Math.min(2000, Math.max(1, Number.isInteger(body.limit) ? body.limit : config.pullPageSize));

  const before = engine.head();
  const results = ops.length ? engine.applyBatch(req.device, ops) : [];
  const head = engine.head();
  if (head > before) hub.broadcast(head, req.device.id); // wake the other devices

  return { results, ...engine.pull(cursor, limit), head, serverTime: Date.now() };
});

// ---- Realtime nudges (Server-Sent Events). Authorization: Bearer <token>, same as everything else.
app.get('/v1/events', { preHandler: auth.requireDevice }, (req, reply) => {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`retry: 5000\nevent: hello\ndata: ${JSON.stringify({ seq: engine.head() })}\n\n`);
  hub.add(req.device.id, res);
});

// ---- Admin: consistent database snapshot download (audio lives on devices too; see README).
app.get('/v1/admin/backup', { preHandler: auth.requireAdmin }, async (_req, reply) => {
  const tmp = path.join(config.dataDir, 'tmp', `export-${crypto.randomUUID()}.db`);
  await db.backup(tmp);
  const stream = fs.createReadStream(tmp);
  stream.on('close', () => fs.rm(tmp, { force: true }, () => {}));
  return reply
    .header('Content-Type', 'application/octet-stream')
    .header('Content-Disposition', 'attachment; filename="music-backup.db"')
    .send(stream);
});

const stopMaintenance = startMaintenance({ db, engine, config, log: app.log });

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  stopMaintenance();
  hub.closeAll();
  try {
    await app.close();
    db.close();
  } finally {
    process.exit(0);
  }
}
process.on('SIGTERM', () => shutdown('SIGTERM')); // Render sends SIGTERM on deploy/restart
process.on('SIGINT', () => shutdown('SIGINT'));

await app.listen({ port: config.port, host: config.host });

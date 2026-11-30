import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { config, validateConfig } from './config.js';
import { Db, migrate } from './db.js';
import { SyncEngine } from './sync.js';
import { EventHub } from './events.js';
import { createAuth } from './auth.js';
import { registerCoverRoutes } from './covers.js';
import { registerStatsRoutes } from './stats.js';
import { startMaintenance } from './maintenance.js';

validateConfig();

const app = Fastify({
  logger: { level: config.logLevel },
  trustProxy: true, // Render terminates TLS and forwards the real client IP
  bodyLimit: 8 * 1024 * 1024, // JSON sync batches; cover uploads set their own per-route limit
  exposeHeadRoutes: false,
});

// Nothing durable is stored on Render: all state is in Postgres (Neon).
const db = new Db(config.databaseUrl, app.log);
await migrate(db);
app.log.info('database ready');

const hub = new EventHub();
const engine = new SyncEngine(db, { onError: (err, op) => app.log.error({ err, op: op?.opId }, 'op failed') });
const auth = createAuth({ db, config, hub });

app.decorateRequest('device', null);
app.decorateRequest('isAdmin', false);

// Non-JSON bodies (cover images) arrive as a Buffer.
app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

await app.register(rateLimit, { global: true, max: 600, timeWindow: '1 minute' });

// /healthz does NOT touch the database, so uptime pings never keep Neon's compute awake.
// Use /healthz?deep=1 to also check the database connection.
app.get('/healthz', { config: { rateLimit: false } }, async (req, reply) => {
  if (req.query.deep !== '1') return { ok: true };
  try {
    await db.query('SELECT 1');
    return { ok: true, db: true };
  } catch {
    return reply.code(503).send({ ok: false, db: false });
  }
});

auth.register(app);
registerCoverRoutes(app, { db, auth, config });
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

  let results = [];
  let head;
  if (ops.length) {
    const applied = await engine.applyBatch(req.device, ops);
    results = applied.results;
    head = applied.head;
    if (applied.changed) hub.broadcast(head, req.device.id); // wake the other devices
  } else {
    head = await engine.head();
  }
  return { results, ...(await engine.pull(cursor, limit)), head, serverTime: Date.now() };
});

// ---- Realtime nudges (Server-Sent Events). Authorization: Bearer <token>, same as everything else.
app.get('/v1/events', { preHandler: auth.requireDevice }, async (req, reply) => {
  const head = await engine.head();
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`retry: 5000\nevent: hello\ndata: ${JSON.stringify({ seq: head })}\n\n`);
  hub.add(req.device.id, res);
});

// ---- Admin: full metadata export (JSON). Keep an off-site copy now and then.
app.get('/v1/admin/export', { preHandler: auth.requireAdmin }, async (_req, reply) => {
  const entities = (
    await db.query('SELECT type,id,data,clocks,created_hlc,deleted_hlc,merged_into,seq FROM entities ORDER BY seq')
  ).rows;
  const devices = (await db.query('SELECT id,name,platform,created_at,last_seen_at,revoked_at FROM devices')).rows;
  return reply
    .header('Content-Disposition', 'attachment; filename="music-export.json"')
    .send({ exportedAt: Date.now(), devices, entities });
});

const stopMaintenance = startMaintenance({ db, engine, config, log: app.log });

// Render's free web service sleeps after ~15 min without inbound traffic. A self-request through the
// public URL counts as traffic. Best effort: an external pinger (UptimeRobot) is more reliable.
let keepAliveTimer = null;
if (config.keepAlive && config.externalUrl) {
  keepAliveTimer = setInterval(() => {
    fetch(`${config.externalUrl}/healthz`).catch(() => {});
  }, 10 * 60_000);
  keepAliveTimer.unref();
}

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  stopMaintenance();
  if (keepAliveTimer) clearInterval(keepAliveTimer);
  hub.closeAll();
  try {
    await app.close();
    await db.close();
  } finally {
    process.exit(0);
  }
}
process.on('SIGTERM', () => shutdown('SIGTERM')); // Render sends SIGTERM on deploy/restart
process.on('SIGINT', () => shutdown('SIGINT'));

await app.listen({ port: config.port, host: config.host });

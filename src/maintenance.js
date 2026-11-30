import fs from 'node:fs';
import path from 'node:path';
import { blobPath } from './blobs.js';

const DAY = 86_400_000;

// Delete blobs no live track/playlist references (after a grace period so fresh uploads that are
// waiting for their metadata op are not collected).
export function gcBlobs(db, config, log) {
  const cutoff = Date.now() - config.blobGcGraceHours * 3_600_000;
  const orphans = db
    .prepare(
      `SELECT hash FROM blobs
        WHERE created_at < ?
          AND hash NOT IN (SELECT content_hash FROM entities WHERE deleted_hlc IS NULL AND content_hash IS NOT NULL)
          AND hash NOT IN (SELECT cover_hash   FROM entities WHERE deleted_hlc IS NULL AND cover_hash   IS NOT NULL)`
    )
    .all(cutoff);
  const del = db.prepare('DELETE FROM blobs WHERE hash=?');
  for (const { hash } of orphans) {
    fs.rmSync(blobPath(config.dataDir, hash), { force: true });
    del.run(hash);
  }
  if (orphans.length) log.info({ removed: orphans.length }, 'blob gc');
  return orphans.length;
}

// Consistent SQLite snapshot (safe while the DB is in use) + rotation.
export async function makeBackup(db, config, log) {
  const dir = path.join(config.dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const final = path.join(dir, `music-${stamp}.db`);
  if (fs.existsSync(final)) return final;
  const tmp = `${final}.tmp`;
  await db.backup(tmp);
  fs.renameSync(tmp, final);
  const files = fs.readdirSync(dir).filter((f) => /^music-\d{8}\.db$/.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - config.backupKeep))) fs.rmSync(path.join(dir, f), { force: true });
  log.info({ file: final }, 'backup written');
  return final;
}

export function startMaintenance({ db, engine, config, log }) {
  let lastDaily = 0;
  const tick = async () => {
    try {
      gcBlobs(db, config, log);
      if (Date.now() - lastDaily > DAY - 3_600_000) {
        lastDaily = Date.now();
        await makeBackup(db, config, log);
        const purged = engine.purgeTombstones();
        if (purged) log.info({ purged }, 'tombstones purged');
        db.prepare('DELETE FROM op_log WHERE received_at < ?').run(Date.now() - 90 * DAY);
        db.prepare('DELETE FROM pair_codes WHERE expires_at < ?').run(Date.now());
        // Stale half-written uploads
        const tmpDir = path.join(config.dataDir, 'tmp');
        for (const f of fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : []) {
          const p = path.join(tmpDir, f);
          if (Date.now() - fs.statSync(p).mtimeMs > DAY) fs.rmSync(p, { force: true });
        }
      }
    } catch (err) {
      log.error({ err }, 'maintenance failed');
    }
  };
  const first = setTimeout(tick, 60_000);
  const timer = setInterval(tick, 3_600_000);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

// Daily housekeeping. Deliberately infrequent so Neon's compute can sleep between syncs.
const DAY = 86_400_000;

export function startMaintenance({ db, engine, config, log }) {
  const run = async () => {
    try {
      const now = Date.now();
      const purged = await engine.purgeTombstones();
      if (purged) log.info({ purged }, 'tombstones purged');
      await db.query('DELETE FROM op_log WHERE received_at < $1', [now - 90 * DAY]);
      await db.query('DELETE FROM pair_codes WHERE expires_at < $1', [now]);
      // Cover images no live track/playlist references (after a grace period for in-flight uploads).
      const gc = await db.query(
        `DELETE FROM covers
          WHERE created_at < $1
            AND hash NOT IN (SELECT cover_hash FROM entities WHERE deleted_hlc IS NULL AND cover_hash IS NOT NULL)`,
        [now - config.coverGcGraceHours * 3_600_000]
      );
      if (gc.rowCount) log.info({ removed: gc.rowCount }, 'cover gc');
    } catch (err) {
      log.error({ err }, 'maintenance failed');
    }
  };
  const first = setTimeout(run, 5 * 60_000);
  const timer = setInterval(run, DAY);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

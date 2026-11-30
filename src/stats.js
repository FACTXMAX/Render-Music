// Aggregated listening analytics computed from the synced "play" entities.
// Clients use /v1/stats/tracks to drive Smart/Weighted and Least-Played shuffle, and suggestions.
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

export function registerStatsRoutes(app, { db, auth }) {
  const sinceFor = (days) => {
    const d = clamp(parseInt(days ?? '0', 10) || 0, 0, 3650);
    return d ? Date.now() - d * 86_400_000 : 0;
  };

  // Per-track counters. ?days=N limits to the last N days (0/omitted = all time).
  app.get('/v1/stats/tracks', { preHandler: auth.requireDevice }, async (req) => {
    const since = sinceFor(req.query.days);
    const { rows } = await db.query(
      `SELECT track_ref AS "trackId",
              COUNT(*) AS plays,
              COUNT(*) FILTER (WHERE data->>'completed' = 'true') AS completed,
              COUNT(*) FILTER (WHERE data->>'skipped'   = 'true') AS skips,
              COALESCE(SUM((data->>'listenedMs')::bigint), 0) AS "listenedMs",
              MAX(started_at) AS "lastPlayedAt",
              MIN(started_at) AS "firstPlayedAt"
         FROM entities
        WHERE type = 'play' AND started_at >= $1
        GROUP BY track_ref`,
      [since]
    );
    return { since, tracks: rows };
  });

  app.get('/v1/stats/summary', { preHandler: auth.requireDevice }, async (req) => {
    const since = sinceFor(req.query.days ?? '30');
    const totals = (
      await db.query(
        `SELECT COUNT(*) AS plays,
                COALESCE(SUM((data->>'listenedMs')::bigint), 0) AS "listenedMs",
                COUNT(DISTINCT track_ref) AS "distinctTracks"
           FROM entities WHERE type = 'play' AND started_at >= $1`,
        [since]
      )
    ).rows[0];
    const topTracks = (
      await db.query(
        `SELECT p.track_ref AS "trackId", t.data->>'title' AS title, t.data->>'artist' AS artist,
                COUNT(*) AS plays, COALESCE(SUM((p.data->>'listenedMs')::bigint), 0) AS "listenedMs"
           FROM entities p
           LEFT JOIN entities t ON t.type = 'track' AND t.id = p.track_ref
          WHERE p.type = 'play' AND p.started_at >= $1
          GROUP BY p.track_ref, t.data->>'title', t.data->>'artist'
          ORDER BY plays DESC, "listenedMs" DESC LIMIT 20`,
        [since]
      )
    ).rows;
    const daily = (
      await db.query(
        `SELECT to_char(to_timestamp(started_at / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                COUNT(*) AS plays, COALESCE(SUM((data->>'listenedMs')::bigint), 0) AS "listenedMs"
           FROM entities WHERE type = 'play' AND started_at >= $1
          GROUP BY 1 ORDER BY 1`,
        [since]
      )
    ).rows;
    const byDevice = (
      await db.query(
        `SELECT data->>'deviceId' AS "deviceId", COUNT(*) AS plays,
                COALESCE(SUM((data->>'listenedMs')::bigint), 0) AS "listenedMs"
           FROM entities WHERE type = 'play' AND started_at >= $1
          GROUP BY 1`,
        [since]
      )
    ).rows;
    return { since, totals, topTracks, daily, byDevice };
  });
}

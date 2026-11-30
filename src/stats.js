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
    const tracks = db
      .prepare(
        `SELECT track_ref AS trackId,
                COUNT(*) AS plays,
                COALESCE(SUM(json_extract(data,'$.completed')),0) AS completed,
                COALESCE(SUM(json_extract(data,'$.skipped')),0)   AS skips,
                COALESCE(SUM(json_extract(data,'$.listenedMs')),0) AS listenedMs,
                MAX(json_extract(data,'$.startedAt')) AS lastPlayedAt,
                MIN(json_extract(data,'$.startedAt')) AS firstPlayedAt
           FROM entities
          WHERE type='play' AND json_extract(data,'$.startedAt') >= ?
          GROUP BY track_ref`
      )
      .all(since);
    return { since, tracks };
  });

  app.get('/v1/stats/summary', { preHandler: auth.requireDevice }, async (req) => {
    const since = sinceFor(req.query.days ?? '30');
    const totals = db
      .prepare(
        `SELECT COUNT(*) AS plays,
                COALESCE(SUM(json_extract(data,'$.listenedMs')),0) AS listenedMs,
                COUNT(DISTINCT track_ref) AS distinctTracks
           FROM entities WHERE type='play' AND json_extract(data,'$.startedAt') >= ?`
      )
      .get(since);
    const topTracks = db
      .prepare(
        `SELECT p.track_ref AS trackId,
                json_extract(t.data,'$.title')  AS title,
                json_extract(t.data,'$.artist') AS artist,
                COUNT(*) AS plays,
                SUM(json_extract(p.data,'$.listenedMs')) AS listenedMs
           FROM entities p
           LEFT JOIN entities t ON t.type='track' AND t.id = p.track_ref
          WHERE p.type='play' AND json_extract(p.data,'$.startedAt') >= ?
          GROUP BY p.track_ref ORDER BY plays DESC, listenedMs DESC LIMIT 20`
      )
      .all(since);
    const daily = db
      .prepare(
        `SELECT strftime('%Y-%m-%d', json_extract(data,'$.startedAt')/1000, 'unixepoch') AS day,
                COUNT(*) AS plays,
                SUM(json_extract(data,'$.listenedMs')) AS listenedMs
           FROM entities WHERE type='play' AND json_extract(data,'$.startedAt') >= ?
          GROUP BY day ORDER BY day`
      )
      .all(since);
    const byDevice = db
      .prepare(
        `SELECT json_extract(data,'$.deviceId') AS deviceId, COUNT(*) AS plays,
                SUM(json_extract(data,'$.listenedMs')) AS listenedMs
           FROM entities WHERE type='play' AND json_extract(data,'$.startedAt') >= ?
          GROUP BY deviceId`
      )
      .all(since);
    return { since, totals, topTracks, daily, byDevice };
  });
}

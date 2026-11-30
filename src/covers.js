import crypto from 'node:crypto';

const HASH_RE = /^[0-9a-f]{64}$/;
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

/**
 * Cover art only (small images, kept in Postgres). Audio is never uploaded: every device downloads
 * songs itself with yt-dlp from the track's sourceId.
 */
export function registerCoverRoutes(app, { db, auth, config }) {
  // Which of these cover hashes does the server NOT have?
  app.post('/v1/covers/check', { preHandler: auth.requireDevice }, async (req, reply) => {
    const hashes = req.body?.hashes;
    if (!Array.isArray(hashes) || hashes.length > 2000 || !hashes.every((h) => typeof h === 'string' && HASH_RE.test(h))) {
      return reply.code(400).send({ error: 'bad_hashes' });
    }
    if (!hashes.length) return { missing: [] };
    const { rows } = await db.query('SELECT hash FROM covers WHERE hash = ANY($1::text[])', [hashes]);
    const have = new Set(rows.map((r) => r.hash));
    return { missing: hashes.filter((h) => !have.has(h)) };
  });

  // PUT raw image bytes to /v1/covers/<sha256-of-bytes>  with Content-Type: image/jpeg|png|webp
  app.put(
    '/v1/covers/:hash',
    { preHandler: auth.requireDevice, bodyLimit: config.maxCoverBytes + 1024 },
    async (req, reply) => {
      const { hash } = req.params;
      if (!HASH_RE.test(hash)) return reply.code(400).send({ error: 'bad_hash' });
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) return reply.code(400).send({ error: 'send_raw_image_bytes' });
      if (body.length > config.maxCoverBytes) return reply.code(413).send({ error: 'too_large', maxBytes: config.maxCoverBytes });
      const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!IMAGE_MIMES.has(mime)) return reply.code(415).send({ error: 'unsupported_image_type' });
      const digest = crypto.createHash('sha256').update(body).digest('hex');
      if (digest !== hash) return reply.code(422).send({ error: 'hash_mismatch', actual: digest });

      const used = await db.query('SELECT COALESCE(SUM(size),0) AS s FROM covers');
      if (Number(used.rows[0].s) + body.length > config.maxCoversTotalBytes) {
        return reply.code(507).send({ error: 'cover_storage_quota_exceeded' });
      }
      const r = await db.query(
        'INSERT INTO covers(hash,mime,size,data,created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (hash) DO NOTHING',
        [hash, mime, body.length, body, Date.now()]
      );
      return reply.code(r.rowCount ? 201 : 200).send({ status: r.rowCount ? 'stored' : 'exists', hash });
    }
  );

  app.get('/v1/covers/:hash', { preHandler: auth.requireDevice }, async (req, reply) => {
    const { hash } = req.params;
    if (!HASH_RE.test(hash)) return reply.code(404).send({ error: 'not_found' });
    const etag = `"${hash}"`;
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    const { rows } = await db.query('SELECT mime,data FROM covers WHERE hash=$1', [hash]);
    if (!rows[0]) return reply.code(404).send({ error: 'not_found' });
    return reply
      .header('ETag', etag)
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .header('Content-Type', rows[0].mime)
      .send(rows[0].data);
  });
}

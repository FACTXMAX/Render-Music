import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const HASH_RE = /^[0-9a-f]{64}$/;
const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,60}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,60}$/i;
const KINDS = new Set(['audio', 'cover', 'other']);

export function blobPath(dataDir, hash) {
  return path.join(dataDir, 'blobs', hash.slice(0, 2), hash.slice(2, 4), hash);
}

/**
 * Audio/cover files are stored by SHA-256 of their bytes => identical files are stored once, no matter
 * which device uploads them or what the track is called. Uploads are verified server-side.
 */
export function registerBlobRoutes(app, { db, auth, config }) {
  const q = {
    get: db.prepare('SELECT hash,size,mime,kind FROM blobs WHERE hash=?'),
    insert: db.prepare('INSERT OR IGNORE INTO blobs(hash,size,mime,kind,created_at,uploaded_by) VALUES (?,?,?,?,?,?)'),
    used: db.prepare('SELECT COALESCE(SUM(size),0) AS s FROM blobs'),
  };
  const heavy = { rateLimit: { max: 3000, timeWindow: '1 minute' } };
  const exists = (hash) => {
    const meta = q.get.get(hash);
    return meta && fs.existsSync(blobPath(config.dataDir, hash)) ? meta : null;
  };

  // Which of these hashes does the server NOT have? (dedup check before uploading; also lets a client
  // re-upload files if the server ever lost them.)
  app.post('/v1/blobs/check', { preHandler: auth.requireDevice }, async (req, reply) => {
    const hashes = req.body?.hashes;
    if (!Array.isArray(hashes) || hashes.length > 5000 || !hashes.every((h) => typeof h === 'string' && HASH_RE.test(h))) {
      return reply.code(400).send({ error: 'bad_hashes' });
    }
    return { missing: hashes.filter((h) => !exists(h)) };
  });

  app.head('/v1/blobs/:hash', { preHandler: auth.requireDevice, config: heavy }, async (req, reply) => {
    const { hash } = req.params;
    const meta = HASH_RE.test(hash) ? exists(hash) : null;
    if (!meta) return reply.code(404).send();
    return reply
      .code(200)
      .header('Content-Length', meta.size)
      .header('Content-Type', meta.mime)
      .header('Accept-Ranges', 'bytes')
      .header('ETag', `"${hash}"`)
      .send();
  });

  // Upload: PUT raw bytes with Content-Type: application/octet-stream
  //   /v1/blobs/<sha256>?kind=audio|cover|other&mime=audio/webm
  app.put(
    '/v1/blobs/:hash',
    { preHandler: auth.requireDevice, bodyLimit: config.maxUploadBytes + 1024, config: heavy },
    async (req, reply) => {
      const { hash } = req.params;
      if (!HASH_RE.test(hash)) return reply.code(400).send({ error: 'bad_hash' });
      const stream = req.body;
      if (!stream || typeof stream.pipe !== 'function') {
        return reply.code(415).send({ error: 'send_raw_bytes_as_application_octet_stream' });
      }

      const kind = req.query.kind ?? 'audio';
      if (!KINDS.has(kind)) {
        stream.resume();
        return reply.code(400).send({ error: 'bad_kind' });
      }
      let mime = req.query.mime || String(req.headers['content-type'] || '').split(';')[0].trim();
      if (!MIME_RE.test(mime)) mime = 'application/octet-stream';
      if (kind === 'cover' && !mime.startsWith('image/')) mime = 'image/jpeg';

      if (exists(hash)) {
        stream.resume(); // drain
        return { status: 'exists', hash };
      }

      const tmpDir = path.join(config.dataDir, 'tmp');
      fs.mkdirSync(tmpDir, { recursive: true });
      const tmp = path.join(tmpDir, `${hash}.${crypto.randomUUID()}.part`);
      const hasher = crypto.createHash('sha256');
      let size = 0;
      const meter = new Transform({
        transform(chunk, _enc, cb) {
          size += chunk.length;
          if (size > config.maxUploadBytes) return cb(new Error('too_large'));
          hasher.update(chunk);
          cb(null, chunk);
        },
      });

      try {
        await pipeline(stream, meter, fs.createWriteStream(tmp));
      } catch (err) {
        fs.rm(tmp, { force: true }, () => {});
        if (err.message === 'too_large') return reply.code(413).send({ error: 'too_large', maxBytes: config.maxUploadBytes });
        return reply.code(400).send({ error: 'upload_failed' });
      }

      const digest = hasher.digest('hex');
      if (size === 0 || digest !== hash) {
        fs.rm(tmp, { force: true }, () => {});
        return reply.code(422).send({ error: size === 0 ? 'empty_body' : 'hash_mismatch', actual: digest });
      }
      if (config.maxStorageBytes && q.used.get().s + size > config.maxStorageBytes) {
        fs.rm(tmp, { force: true }, () => {});
        return reply.code(507).send({ error: 'storage_quota_exceeded' });
      }

      const finalPath = blobPath(config.dataDir, hash);
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      fs.renameSync(tmp, finalPath); // same filesystem => atomic
      q.insert.run(hash, size, mime, kind, Date.now(), req.device.id);
      return reply.code(201).send({ status: 'stored', hash, size });
    }
  );

  // Download / stream with HTTP Range support (seeking, resumable downloads, ExoPlayer, ffmpeg).
  app.get('/v1/blobs/:hash', { preHandler: auth.requireDevice, config: heavy }, async (req, reply) => {
    const { hash } = req.params;
    const meta = HASH_RE.test(hash) ? exists(hash) : null;
    if (!meta) return reply.code(404).send({ error: 'not_found' });

    const total = meta.size;
    const etag = `"${hash}"`;
    reply
      .header('ETag', etag)
      .header('Accept-Ranges', 'bytes')
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .header('Content-Type', meta.mime);
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();

    let start = 0;
    let end = total - 1;
    const range = req.headers.range;
    if (range && !range.includes(',')) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!m || (m[1] === '' && m[2] === '')) {
        return reply.code(416).header('Content-Range', `bytes */${total}`).send();
      }
      if (m[1] === '') {
        start = Math.max(0, total - parseInt(m[2], 10)); // suffix range: last N bytes
      } else {
        start = parseInt(m[1], 10);
        if (m[2] !== '') end = Math.min(parseInt(m[2], 10), end);
      }
      if (start > end || start >= total) {
        return reply.code(416).header('Content-Range', `bytes */${total}`).send();
      }
      reply.code(206).header('Content-Range', `bytes ${start}-${end}/${total}`);
    }
    reply.header('Content-Length', end - start + 1);
    return reply.send(fs.createReadStream(blobPath(config.dataDir, hash), { start, end }));
  });
}

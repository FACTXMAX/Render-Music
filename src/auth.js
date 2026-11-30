import crypto from 'node:crypto';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Constant-time comparison of two secrets (hash first so lengths always match).
function safeEqual(a, b) {
  return crypto.timingSafeEqual(Buffer.from(sha256(a), 'hex'), Buffer.from(sha256(b), 'hex'));
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 symbols, no 0/O/1/I
function generateCode() {
  const bytes = crypto.randomBytes(8);
  let s = '';
  for (const b of bytes) s += CODE_ALPHABET[b & 31]; // 256 % 32 == 0 => unbiased
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
const normalizeCode = (c) => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Auth model
 *  - ADMIN_SECRET (env var, only you know it) can mint pairing codes and manage devices.
 *  - A pairing code is single-use, expires in minutes, and is stored hashed.
 *  - Redeeming a code yields a long random device token (stored only as SHA-256). Shown once.
 *  - Every data endpoint requires a valid, non-revoked device token.
 */
export function createAuth({ db, config, hub }) {
  // token-hash -> device, cached 60s so we do not hit the database on every request.
  const cache = new Map();
  const CACHE_MS = 60_000;

  async function lookupDevice(tokenHash) {
    const hit = cache.get(tokenHash);
    if (hit && hit.until > Date.now()) return hit.device;
    const { rows } = await db.query(
      'SELECT id,name,platform,last_seen_at FROM devices WHERE token_hash=$1 AND revoked_at IS NULL',
      [tokenHash]
    );
    if (!rows[0]) {
      cache.delete(tokenHash);
      return null;
    }
    const now = Date.now();
    const device = { id: rows[0].id, name: rows[0].name, platform: rows[0].platform };
    cache.set(tokenHash, { device, until: now + CACHE_MS });
    if (!rows[0].last_seen_at || now - Number(rows[0].last_seen_at) > 5 * 60_000) {
      db.query('UPDATE devices SET last_seen_at=$1 WHERE id=$2', [now, device.id]).catch(() => {});
    }
    return device;
  }

  const bearer = (req) => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    return m ? m[1] : null;
  };

  async function identify(req) {
    const token = bearer(req);
    if (!token) return null;
    if (safeEqual(token, config.adminSecret)) return { admin: true };
    const device = await lookupDevice(sha256(token));
    return device ? { device } : null;
  }

  const deny = (reply) => reply.code(401).header('WWW-Authenticate', 'Bearer').send({ error: 'unauthorized' });

  const requireDevice = async (req, reply) => {
    const who = await identify(req);
    if (!who?.device) return deny(reply);
    req.device = who.device;
  };
  const requireAdmin = async (req, reply) => {
    const who = await identify(req);
    if (!who?.admin) return deny(reply);
    req.isAdmin = true;
  };
  const requireDeviceOrAdmin = async (req, reply) => {
    const who = await identify(req);
    if (!who) return deny(reply);
    if (who.device) req.device = who.device;
    if (who.admin) req.isAdmin = true;
  };

  // Global failed-redeem throttle on top of the per-IP rate limit.
  const failures = [];
  const tooManyFailures = () => {
    const cutoff = Date.now() - 15 * 60_000;
    while (failures.length && failures[0] < cutoff) failures.shift();
    return failures.length >= 30;
  };

  const codeHash = (code) => sha256(`pair:${config.adminSecret}:${normalizeCode(code)}`);

  function register(app) {
    // Mint a pairing code (admin secret, or an already-paired device).
    app.post('/v1/pair/code', { preHandler: requireDeviceOrAdmin }, async (req, reply) => {
      const now = Date.now();
      await db.query('DELETE FROM pair_codes WHERE expires_at < $1 OR used_at IS NOT NULL', [now]);
      const active = await db.query('SELECT COUNT(*) AS c FROM pair_codes WHERE used_at IS NULL AND expires_at >= $1', [now]);
      if (Number(active.rows[0].c) >= 5) return reply.code(429).send({ error: 'too_many_active_codes' });
      const code = generateCode();
      const expiresAt = now + config.pairCodeTtlMin * 60_000;
      await db.query('INSERT INTO pair_codes(code_hash,created_at,expires_at,created_by) VALUES ($1,$2,$3,$4)', [
        codeHash(code),
        now,
        expiresAt,
        req.device?.id ?? 'admin',
      ]);
      return { code, expiresAt, expiresInSec: config.pairCodeTtlMin * 60 };
    });

    // Redeem a code from a new device. No auth header: the code IS the credential.
    app.post(
      '/v1/pair/redeem',
      { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } },
      async (req, reply) => {
        if (tooManyFailures()) return reply.code(429).send({ error: 'pairing_locked_try_later' });
        const body = req.body ?? {};
        const name = typeof body.deviceName === 'string' ? body.deviceName.trim().slice(0, 64) : '';
        const platform = ['windows', 'android', 'other'].includes(body.platform) ? body.platform : 'other';
        const normalized = normalizeCode(body.code);
        if (!name || normalized.length !== 8) return reply.code(400).send({ error: 'bad_request' });

        const hash = codeHash(normalized);
        const token = `mdt_${crypto.randomBytes(32).toString('base64url')}`;
        const deviceId = `d_${crypto.randomBytes(5).toString('hex')}`;
        const now = Date.now();

        const result = await db.tx(async (c) => {
          const found = await c.query('SELECT code_hash FROM pair_codes WHERE code_hash=$1 AND used_at IS NULL AND expires_at >= $2', [hash, now]);
          if (!found.rows[0]) return 'invalid_code';
          const n = await c.query('SELECT COUNT(*) AS c FROM devices WHERE revoked_at IS NULL');
          if (Number(n.rows[0].c) >= config.maxDevices) return 'device_limit_reached';
          await c.query('UPDATE pair_codes SET used_at=$1 WHERE code_hash=$2', [now, hash]);
          await c.query(
            'INSERT INTO devices(id,name,platform,token_hash,created_at,last_seen_at) VALUES ($1,$2,$3,$4,$5,$6)',
            [deviceId, name, platform, sha256(token), now, now]
          );
          return 'ok';
        });

        if (result === 'invalid_code') {
          failures.push(now);
          return reply.code(403).send({ error: 'invalid_or_expired_code' });
        }
        if (result !== 'ok') return reply.code(409).send({ error: result });
        // The token is returned exactly once and cannot be recovered later.
        return { deviceId, token, hlcNode: deviceId, serverTime: now };
      }
    );

    app.get('/v1/me', { preHandler: requireDevice }, async (req) => ({ device: req.device, serverTime: Date.now() }));

    app.get('/v1/devices', { preHandler: requireDeviceOrAdmin }, async (req) => {
      const { rows } = await db.query('SELECT id,name,platform,created_at,last_seen_at,revoked_at FROM devices ORDER BY created_at');
      return {
        devices: rows.map((d) => ({
          id: d.id,
          name: d.name,
          platform: d.platform,
          createdAt: d.created_at,
          lastSeenAt: d.last_seen_at,
          revokedAt: d.revoked_at,
          current: req.device?.id === d.id,
        })),
      };
    });

    app.delete('/v1/devices/:id', { preHandler: requireDeviceOrAdmin }, async (req, reply) => {
      const r = await db.query('UPDATE devices SET revoked_at=$1 WHERE id=$2 AND revoked_at IS NULL', [Date.now(), req.params.id]);
      if (!r.rowCount) return reply.code(404).send({ error: 'not_found' });
      cache.clear(); // revocation must take effect immediately
      hub.closeDevice(req.params.id);
      return { revoked: req.params.id };
    });
  }

  return { requireDevice, requireAdmin, requireDeviceOrAdmin, register };
}

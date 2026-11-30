const env = process.env;
const int = (key, fallback) => {
  const v = env[key];
  if (v === undefined || v === '') return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
};

export const config = {
  port: int('PORT', 10000),
  host: '0.0.0.0',
  databaseUrl: env.DATABASE_URL || '',
  adminSecret: env.ADMIN_SECRET || '',
  maxDevices: int('MAX_DEVICES', 4),
  pairCodeTtlMin: int('PAIR_CODE_TTL_MIN', 10),
  maxOpsPerSync: int('MAX_OPS_PER_SYNC', 300),
  pullPageSize: int('PULL_PAGE_SIZE', 500),
  clockSkewMs: int('MAX_CLOCK_SKEW_MIN', 10) * 60_000,
  tombstoneRetentionDays: int('TOMBSTONE_RETENTION_DAYS', 400),
  maxCoverBytes: int('MAX_COVER_KB', 2048) * 1024,
  maxCoversTotalBytes: int('MAX_COVERS_MB', 300) * 1024 * 1024,
  coverGcGraceHours: int('COVER_GC_GRACE_HOURS', 24),
  externalUrl: env.RENDER_EXTERNAL_URL || '',
  keepAlive: (env.KEEP_ALIVE ?? (env.RENDER_EXTERNAL_URL ? '1' : '0')) === '1',
  logLevel: env.LOG_LEVEL || 'info',
};

export function validateConfig() {
  if (config.adminSecret.length < 24) throw new Error('ADMIN_SECRET must be set and at least 24 characters long');
  if (!/^postgres(ql)?:\/\//.test(config.databaseUrl)) {
    throw new Error('DATABASE_URL must be set to your Postgres (Neon) connection string');
  }
}

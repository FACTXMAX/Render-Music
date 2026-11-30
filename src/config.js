import path from 'node:path';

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
  dataDir: path.resolve(env.DATA_DIR || './data'),
  adminSecret: env.ADMIN_SECRET || '',
  isRender: Boolean(env.RENDER),
  allowEphemeral: env.ALLOW_EPHEMERAL === '1',
  persistentMount: env.PERSISTENT_MOUNT || '/var/data',
  maxDevices: int('MAX_DEVICES', 4),
  pairCodeTtlMin: int('PAIR_CODE_TTL_MIN', 10),
  maxUploadBytes: int('MAX_UPLOAD_MB', 300) * 1024 * 1024,
  maxStorageBytes: int('MAX_STORAGE_GB', 0) * 1024 ** 3, // 0 = unlimited
  maxOpsPerSync: int('MAX_OPS_PER_SYNC', 1000),
  pullPageSize: int('PULL_PAGE_SIZE', 500),
  clockSkewMs: int('MAX_CLOCK_SKEW_MIN', 10) * 60_000,
  tombstoneRetentionDays: int('TOMBSTONE_RETENTION_DAYS', 400),
  blobGcGraceHours: int('BLOB_GC_GRACE_HOURS', 24),
  backupKeep: int('BACKUP_KEEP', 7),
  logLevel: env.LOG_LEVEL || 'info',
};

export function validateConfig() {
  if (config.adminSecret.length < 24) {
    throw new Error('ADMIN_SECRET must be set and at least 24 characters long');
  }
  if (config.isRender && !config.allowEphemeral) {
    const mount = path.resolve(config.persistentMount);
    if (config.dataDir !== mount && !config.dataDir.startsWith(mount + path.sep)) {
      throw new Error(
        `DATA_DIR (${config.dataDir}) is not on the persistent disk mounted at ${mount}. ` +
          "Render's filesystem is ephemeral, so data would be lost on every deploy/restart. " +
          'Attach a disk and set DATA_DIR to it (or set ALLOW_EPHEMERAL=1 for throwaway tests).'
      );
    }
  }
}

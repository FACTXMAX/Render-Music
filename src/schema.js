// Entity definitions + field validators. Every synced thing is an "entity" of one of these types.
// Fields are last-writer-wins (LWW) individually, ordered by the op's HLC.

export const ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
export const SETTING_ID_RE = /^[a-z0-9_.-]{1,100}$/;

// Postgres JSONB cannot store NUL characters, so reject them up front.
const clean = (s) => !s.includes('\u0000');
const str = (max, min = 0) => (v) => typeof v === 'string' && v.length >= min && v.length <= max && clean(v);
const nul = (f) => (v) => v === null || f(v);
const int = (min, max) => (v) => Number.isInteger(v) && v >= min && v <= max;
const num = (min, max) => (v) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const bool = (v) => typeof v === 'boolean';
const hash = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const tags = (v) =>
  Array.isArray(v) && v.length <= 100 && v.every((t) => typeof t === 'string' && t.length >= 1 && t.length <= 64);
const sourceId = (v) => typeof v === 'string' && /^[a-z0-9_-]{1,16}:[A-Za-z0-9_.\-]{1,200}$/.test(v);
const position = (v) => typeof v === 'string' && /^[0-9A-Za-z]{1,128}$/.test(v);
const json64k = (v) => {
  try {
    const s = JSON.stringify(v);
    return typeof s === 'string' && s.length <= 65536 && !s.includes('\\u0000');
  } catch {
    return false;
  }
};

export const ENTITIES = {
  track: {
    deletable: true,
    required: ['title'],
    immutable: [],
    fields: {
      title: str(500, 1),
      artist: nul(str(500)),
      album: nul(str(500)),
      albumArtist: nul(str(500)),
      genre: nul(str(200)),
      year: nul(int(0, 3000)),
      trackNo: nul(int(0, 9999)),
      discNo: nul(int(0, 999)),
      durationMs: nul(int(0, 1e9)),
      tags: tags,
      favorite: bool,
      sourceId: nul(sourceId), // canonical source, e.g. "yt:dQw4w9WgXcQ"
      sourceUrl: nul(str(2000)),
      contentHash: nul(hash), // sha256 hex of the stored audio file
      coverHash: nul(hash),
      mime: nul(str(100)),
      codec: nul(str(32)),
      bitrateKbps: nul(int(0, 100000)),
      sizeBytes: nul(int(0, 2 ** 50)),
      lyrics: nul(str(200000)),
      lyricsSynced: nul(str(200000)), // LRC text
      trimStartMs: nul(int(0, 1e9)),
      trimEndMs: nul(int(0, 1e9)),
      loudnessLufs: nul(num(-100, 50)),
      replayGainDb: nul(num(-60, 60)),
      bpm: nul(num(0, 400)),
      mood: nul(str(64)),
      energy: nul(num(0, 1)),
      addedAt: int(0, 2 ** 52),
    },
  },
  playlist: {
    deletable: true,
    required: ['name'],
    immutable: [],
    fields: {
      name: str(200, 1),
      description: nul(str(2000)),
      coverHash: nul(hash),
      sortMode: nul(str(32)),
    },
  },
  playlist_item: {
    deletable: true,
    required: ['playlistId', 'trackId', 'position'],
    immutable: ['playlistId', 'trackId'],
    fields: {
      playlistId: str(128, 1),
      trackId: str(128, 1),
      position: position, // fractional-index string; display order = (position, id)
    },
  },
  // One row per (track, device). id = `${trackId}:${deviceId}`; only that device may write it.
  download: {
    deletable: false,
    required: ['trackId', 'downloaded'],
    immutable: ['trackId'],
    fields: {
      trackId: str(128, 1),
      deviceId: str(64),
      downloaded: bool,
      sizeBytes: nul(int(0, 2 ** 50)),
      downloadedAt: nul(int(0, 2 ** 52)),
    },
  },
  // Small synced preferences (EQ presets, shuffle mode, ...). Never put secrets here.
  setting: {
    deletable: false,
    required: ['value'],
    immutable: [],
    fields: { value: json64k },
  },
  // Append-only listening history. id = client-generated uuid.
  play: {
    deletable: false,
    required: ['trackId', 'startedAt', 'listenedMs'],
    immutable: ['trackId', 'startedAt', 'listenedMs', 'completed', 'skipped', 'context'],
    fields: {
      trackId: str(128, 1),
      startedAt: int(0, 2 ** 52),
      listenedMs: int(0, 1e9),
      completed: bool,
      skipped: bool,
      context: nul(str(32)),
    },
  },
};

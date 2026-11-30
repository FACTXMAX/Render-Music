# music-sync-server (Part 1)

Private sync + file server for your Windows app and Android app. Node 20, Fastify, SQLite, deployed on Render.

```
music-sync-server/
├── package.json
├── render.yaml            Render Blueprint (service + persistent disk + generated ADMIN_SECRET)
├── .env.example
├── scripts/pair.mjs       prints a one-time pairing code
├── src/
│   ├── server.js          bootstrap, /v1/sync, /v1/events (SSE), admin backup
│   ├── config.js          env config + "refuse to run on ephemeral disk" guard
│   ├── db.js              SQLite schema + migrations
│   ├── schema.js          entity types + field validators
│   ├── hlc.js             hybrid logical clock
│   ├── sync.js            the sync engine (LWW, tombstones, dedupe, cascades, pull)
│   ├── auth.js            pairing codes, device tokens, revoke
│   ├── blobs.js           content-addressed upload / Range streaming
│   ├── stats.js           listening analytics
│   ├── events.js          SSE hub (realtime "sync now" nudges)
│   └── maintenance.js     daily DB backup, blob GC, tombstone purge
└── test/sync.test.js      12 engine tests (node --test)
```

## 1. How persistence works on Render

Render's container filesystem is wiped on every deploy and restart. Only a **Persistent Disk** survives. Everything durable lives under `DATA_DIR=/var/data` (the disk mount):

| Path | Contents |
|---|---|
| `/var/data/music.db` (+ `-wal`, `-shm`) | all playlists, tracks, tags, favorites, analytics, devices, op log |
| `/var/data/blobs/ab/cd/<sha256>` | audio files and cover art, stored by content hash |
| `/var/data/backups/music-YYYYMMDD.db` | daily consistent snapshots (last 7 kept) |

Guards: on Render the server **refuses to start** if `DATA_DIR` is not under the disk mount (set `ALLOW_EPHEMERAL=1` only for throwaway tests). A disk requires a paid instance (Starter, roughly $7/month plus about $0.25 per GB-month for the disk; check current pricing). The free tier has no disks and sleeps when idle, which would also kill the realtime stream.

Trade-offs of a disk: one instance only (no horizontal scaling) and a few seconds of downtime per deploy. Clients are offline-first, so they simply queue changes and retry.

Backups: the nightly snapshot protects against corruption, not against deleting the service or disk. Pull an off-site copy now and then:

```bash
curl -H "Authorization: Bearer $ADMIN_SECRET" -o music-backup.db https://<service>.onrender.com/v1/admin/backup
```

Audio is also resilient by design: your devices keep their downloaded copies, and clients call `POST /v1/blobs/check` with their local hashes and re-upload anything the server is missing.

## 2. Deploy on Render, step by step

1. Put this folder in a new GitHub repo (`git init && git add . && git commit -m init && git push`). Optionally run `npm install` once locally and commit `package-lock.json`.
2. Render dashboard → **New → Blueprint** → select the repo → **Apply**. `render.yaml` creates the web service in the Singapore region, a 10 GB disk at `/var/data`, and a random `ADMIN_SECRET`. (Add a payment method when asked.)
   - Manual alternative: New → Web Service. Build `npm install --omit=dev`, start `node src/server.js`, health check `/healthz`, add a Disk mounted at `/var/data`, and env vars `DATA_DIR=/var/data`, `NODE_VERSION=20.18.0`, `ADMIN_SECRET=<random 32+ chars>`.
3. Wait for the deploy, then open `https://<service>.onrender.com/healthz`. You should see `{"ok":true}`.
4. Dashboard → your service → **Environment** → reveal `ADMIN_SECRET` and save it in a password manager. This is the only master credential.
5. Create a pairing code (from any computer with Node 18+):
   ```bash
   SERVER=https://<service>.onrender.com ADMIN_SECRET=<secret> npm run pair
   ```
   or `curl -X POST -H "Authorization: Bearer <secret>" https://<service>.onrender.com/v1/pair/code`.
6. In the Windows app (and later the Android app) enter the server URL and the code. The app calls `/v1/pair/redeem` and stores the returned device token securely. Repeat step 5 for the second device. Codes are single-use and expire in 10 minutes.
7. Lost phone? `DELETE /v1/devices/<id>` with the admin secret (or from the other device) revokes it immediately and closes its live stream.

Updating: `git push` redeploys automatically; data on the disk is untouched. Never delete the disk. Deleting the service deletes it.

## 3. Security model

- Only holders of `ADMIN_SECRET` or an already-paired device can mint a pairing code. Codes are 8 symbols from a 32-symbol alphabet, single-use, expire in 10 minutes, stored hashed, and redemption is rate-limited per IP (10 per 15 min) and globally (30 failures per 15 min).
- Device tokens are 256-bit random values; only their SHA-256 is stored. Every data route needs a valid, non-revoked token. `MAX_DEVICES` (default 4) caps how many can be paired at once.
- Devices can only write their own `download` rows, and the HLC node in every op must equal the device id, so a device cannot impersonate another.
- Clock protection: ops more than 10 minutes in the future are rejected so a wrong clock cannot win every conflict.
- Always HTTPS (Render provides it). Treat the Discord bot token as a local secret in the Windows app; never sync it.

## 4. Data model

Everything synced is an **entity**: `(type, id)` with `data` (JSON), per-field `clocks`, an optional tombstone, and a `seq` (the sync cursor). Full SQL is in `src/db.js`.

| type | id | fields |
|---|---|---|
| `track` | client uuid | title\*, artist, album, albumArtist, genre, year, trackNo, discNo, durationMs, tags[], favorite, **sourceId** (`yt:<videoId>`), sourceUrl, **contentHash**, coverHash, mime, codec, bitrateKbps, sizeBytes, lyrics, lyricsSynced (LRC), trimStartMs, trimEndMs, loudnessLufs, replayGainDb, bpm, mood, energy, addedAt |
| `playlist` | client uuid | name\*, description, coverHash, sortMode |
| `playlist_item` | client uuid | playlistId\*, trackId\*, position\* (fractional-index string; order by `(position, id)`) |
| `download` | `<trackId>:<deviceId>` | trackId\*, downloaded\*, sizeBytes, downloadedAt (per device, so each app sees where a song is cached) |
| `setting` | key, e.g. `eq.presets` | value (any JSON up to 64 KB; no secrets) |
| `play` | client uuid | trackId\*, startedAt\*, listenedMs\*, completed, skipped, context (append-only analytics) |

\* required on create.

Sync semantics:

- **Per-field last-writer-wins** by HLC. Renaming a playlist on one device and reordering on another both survive.
- **Tombstones**: delete wins and an id is never revived. Edits, new items, or reorders aimed at a deleted playlist or track come back `rejected` (`tombstoned`, `playlist_deleted`, `track_deleted`). Deleting a playlist tombstones its items; deleting a track tombstones its items and download rows. Bulk delete is just many `delete` ops in one request (max 1000 per request).
- **Delete scopes**: *remove from playlist* = delete the `playlist_item`; *local only* = nothing is sent (set your `download` row to `downloaded:false` if you want other devices to know); *global* = delete the `track`.
- **No duplicate audio**: files are keyed by SHA-256. Tracks with the same `sourceId` or `contentHash` are folded into the oldest one; the loser becomes a tombstone with `mergedInto`, and items, plays, and downloads are repointed server-side. A create that duplicates an existing track only fills missing fields, so it never overwrites your edits.
- **No resurrection by stale creates**: a create whose clock is older than a tombstone for the same `sourceId`/`contentHash` is rejected (`deleted_before`). A deliberate re-add after the delete (newer clock) works and gets a new id.
- **Idempotent**: re-sending the same `opId` returns `duplicate`.
- Tombstones are kept 400 days. A device offline longer gets `resyncRequired` and must restart from cursor 0 (keeping its pending ops).

## 5. Client contract (Windows and Android must follow this)

**Hybrid logical clock.** Keep `(wall, counter)`; format `"%015d-%04x-<deviceId>"`, e.g. `000001764500000000-0003-d_a1b2c3d4e5`. To stamp a local change: `wall = max(now, lastWall)`; if equal to `lastWall`, `counter++`, else `counter = 0`. On every clock you receive (`clocks`, `createdHlc`, `deletedHlc` in pulled changes), advance your clock past it. The node part must be the `deviceId` from pairing.

**Local DB.** Store each entity with its per-field `clocks`, a `deleted` flag, and a pending-ops queue (`opId` = uuid, never reused for a different change). Apply your own edits immediately and enqueue the op. Merge pulled changes with the same rule as the server: per field, take the remote value if its clock is greater than the local clock for that field. Never un-delete a tombstone.

**Sync loop.**
```
POST /v1/sync   { "cursor": <saved>, "ops": [<up to 1000 queued>], "limit": 500 }
→ { results:[{opId,status,reason?,canonicalId?}], changes:[...], cursor, hasMore, resyncRequired, head }
```
1. Remove ops from the queue whose status is `applied`, `stale`, `merged`, or `duplicate`.
2. `rejected` with reason `tombstoned`, `playlist_deleted`, `track_deleted`, `deleted_before`, or `unknown_*`: drop the op and remove or repair the local entity. Other rejections (`invalid_field:*`, `missing_required:*`) are client bugs; log them and drop the op.
3. `merged` / `canonicalId`: remap the local id (and local files, playlist items) to the canonical track.
4. Apply `changes`. A change with `deleted:true` removes the entity; if it has `mergedInto`, remap references instead of just deleting.
5. Save `cursor`. While `hasMore`, call again with `ops: []`.
6. `resyncRequired`: set `cursor=0` and repeat (pending ops stay queued).
7. Open `GET /v1/events` with the bearer token (SSE). On `event: change`, run the loop immediately. Also sync on app start, on network regain, and every few minutes as a fallback. Reconnect the stream with backoff if it drops.

**Order ops** so parents come first (track and playlist before items). Batch an offline session in creation order.

**Positions.** Use fractional indexing (base-62 strings, e.g. the `fractional-indexing` algorithm): to insert between `a` and `b`, generate a key that sorts between them; reordering is just one `upsert` of `position`. Parts 2 and 3 include an implementation.

**Files.**
```
POST /v1/blobs/check  { "hashes": ["<sha256>", ...] }          → { "missing": [...] }
PUT  /v1/blobs/<sha256>?kind=audio&mime=audio/webm              (Content-Type: application/octet-stream, raw body)
GET  /v1/blobs/<sha256>                                         (Range supported; send "Authorization: Bearer")
```
Flow after downloading a song with yt-dlp: compute SHA-256 → `check` → `PUT` if missing → upsert the `track` with `contentHash` → upsert your `download` row. Cover art is the same with `kind=cover`. Do not send a JSON content-type on `PUT`.

**Auth header** on everything except `/healthz` and `/v1/pair/redeem`: `Authorization: Bearer <deviceToken>`. A `401` means the device was revoked: show the pairing screen.

## 6. API summary

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /healthz` | none | Render health check |
| `POST /v1/pair/code` | admin or device | create a one-time code |
| `POST /v1/pair/redeem` | none (code) | `{code, deviceName, platform}` → `{deviceId, token}` (token shown once) |
| `GET /v1/me` | device | verify token |
| `GET /v1/devices`, `DELETE /v1/devices/:id` | admin or device | list / revoke |
| `POST /v1/sync` | device | push ops + pull changes |
| `GET /v1/events` | device | SSE nudges |
| `POST /v1/blobs/check`, `HEAD/GET/PUT /v1/blobs/:hash` | device | dedup check, stream, upload |
| `GET /v1/stats/tracks?days=N` | device | per-track plays, skips, last played (for Smart / Forgotten Gems shuffle) |
| `GET /v1/stats/summary?days=N` | device | totals, top tracks, daily and per-device breakdown |
| `GET /v1/admin/backup` | admin | database snapshot download |

## 7. Configuration

| Env var | Default | Meaning |
|---|---|---|
| `ADMIN_SECRET` | required, 24+ chars | master credential for pairing and backups |
| `DATA_DIR` | `./data` | set to `/var/data` on Render |
| `MAX_DEVICES` | 4 | active paired devices allowed |
| `MAX_UPLOAD_MB` | 300 | per-file upload cap |
| `MAX_STORAGE_GB` | 0 (none) | total blob quota |
| `PAIR_CODE_TTL_MIN` | 10 | pairing code lifetime |
| `MAX_CLOCK_SKEW_MIN` | 10 | reject ops stamped further in the future |
| `TOMBSTONE_RETENTION_DAYS` | 400 | before old tombstones are purged |
| `BLOB_GC_GRACE_HOURS` | 24 | orphan files are deleted after this |
| `BACKUP_KEEP` | 7 | daily snapshots to retain |

## 8. Local run and tests

```bash
npm install
cp .env.example .env   # then export the vars, or: ADMIN_SECRET=... DATA_DIR=./data npm start
npm test
```

## 9. Known limits

- `tags` is a whole-field LWW value: two devices editing tags at the same moment, offline, keep the later edit rather than a union.
- Uploads are single-request (no resumable chunks). Fine for songs; large files on bad mobile networks just retry.
- One instance, one disk. If you ever outgrow it, swap `blobs.js` storage for S3/R2 and SQLite for Postgres.
- Playlist item order ties (identical `position`) are broken by item id.

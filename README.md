# music-sync-server (Part 1, v2: Render free + Neon Postgres)

A small, private **metadata sync server** for your Windows and Android music apps. It stores playlists, track metadata, tags, favorites, per-device download state and listening history. It does **not** store audio: each device downloads songs itself with yt-dlp from the track's `sourceId` (for example `yt:dQw4w9WgXcQ`). Only small cover images are kept (in the database).

```
music-sync-server/
├── package.json  render.yaml  .env.example  .node-version
├── scripts/pair.mjs        prints a one-time pairing code
├── src/
│   ├── server.js           bootstrap, POST /v1/sync, GET /v1/events (SSE), admin export, keep-alive
│   ├── config.js           env config + validation
│   ├── db.js               Postgres pool, write-serialising transactions, migrations (full SQL schema)
│   ├── schema.js           entity types + field validators
│   ├── hlc.js              hybrid logical clock
│   ├── sync.js             the sync engine (LWW, tombstones, dedupe, cascades, pull)
│   ├── auth.js             pairing codes, device tokens, revoke
│   ├── covers.js           cover-art upload/download (hash-verified)
│   ├── stats.js            listening analytics
│   ├── events.js           SSE hub (realtime "sync now" nudges)
│   └── maintenance.js      daily tombstone purge, log trim, cover GC
└── test/                   14 engine tests (node --test)
```

## 1. Why this survives Render restarts

Render's free web service has an ephemeral filesystem, so **nothing durable is written to it**. All state lives in Neon Postgres. The Render service is stateless: restarts, redeploys and sleeping lose nothing. Neon's free plan has a small storage limit, which is plenty for metadata. Covers are capped by `MAX_COVERS_MB` (default 300).

## 2. Deploy (free), step by step

1. **Neon:** create the project (Postgres on, Singapore). Click **Connect** and copy the connection string (`postgresql://...?sslmode=require`).
2. **GitHub:** push this folder to your repo. Make sure `.env` is *not* committed (it's in `.gitignore`).
3. **Render → your service → Environment**, add these three variables (the `.env` file is for local use only; Render does not read it):
   - `DATABASE_URL` = the Neon connection string
   - `ADMIN_SECRET` = a random string of 24+ characters (your master key; save it in a password manager)
   - `NODE_VERSION` = `20.18.0`
4. **Settings:** Build Command `npm install --omit=dev`, Start Command `node src/server.js`, Health Check Path `/healthz`. You do **not** need a disk anymore. Remove `ALLOW_EPHEMERAL` and `DATA_DIR` if you set them.
5. Deploy. Open `https://<service>.onrender.com/healthz?deep=1`. Expect `{"ok":true,"db":true}`.
6. **Stay awake:** the free web service sleeps after about 15 minutes without traffic. The server pings itself every 10 minutes, which usually works. For reliability, also add a free monitor (UptimeRobot) on `https://<service>.onrender.com/healthz` at a 5-minute interval. `/healthz` never touches the database, so pings don't keep Neon's compute awake.
7. **Pair your devices:**
   ```bash
   SERVER=https://<service>.onrender.com ADMIN_SECRET=<secret> npm run pair
   ```
   (or `curl -X POST -H "Authorization: Bearer <secret>" https://<service>.onrender.com/v1/pair/code`). Enter the server URL and code in each app. Codes are single-use and expire in 10 minutes.
8. Lost device: `DELETE /v1/devices/<id>` (admin secret, or from the other device).

Free-tier realities: the first request after a long idle can take 30+ seconds (Render wake-up) and about 1 second more if Neon was asleep. The apps are offline-first and just retry. Render free has a monthly instance-hour allowance and Neon free has a monthly compute allowance; this workload is tiny, but check each dashboard's current limits.

## 3. Security model

- Only holders of `ADMIN_SECRET` or an already-paired device can mint a pairing code. Codes: 8 symbols from a 32-symbol alphabet, single-use, 10-minute expiry, stored hashed. Redemption is rate-limited per IP (10 per 15 min) and globally (30 failures per 15 min).
- Device tokens are 256-bit random; only their SHA-256 is stored. `MAX_DEVICES` (default 4) caps active devices. Revocation takes effect immediately and closes the device's live stream.
- A device can write only its own `download` rows, and every op's clock must carry that device's id.
- Ops stamped more than 10 minutes in the future are rejected so a wrong clock cannot win every conflict.
- Keep the Discord bot token local in the Windows app. Never sync secrets (the `setting` entity is for preferences only).

## 4. Data model

Everything synced is an **entity** `(type, id)` with `data`, per-field `clocks`, an optional tombstone and a cursor `seq`.

| type | id | fields |
|---|---|---|
| `track` | client uuid | title\*, artist, album, albumArtist, genre, year, trackNo, discNo, durationMs, tags[], favorite, **sourceId** (`yt:<videoId>`), sourceUrl, contentHash, coverHash, mime, codec, bitrateKbps, sizeBytes, lyrics, lyricsSynced (LRC), trimStartMs, trimEndMs, loudnessLufs, replayGainDb, bpm, mood, energy, addedAt |
| `playlist` | client uuid | name\*, description, coverHash, sortMode |
| `playlist_item` | client uuid | playlistId\*, trackId\*, position\* (fractional-index string; order by `(position, id)`) |
| `download` | `<trackId>:<deviceId>` | trackId\*, downloaded\*, sizeBytes, downloadedAt (one row per device) |
| `setting` | key such as `eq.presets` | value (any JSON up to 64 KB) |
| `play` | client uuid | trackId\*, startedAt\*, listenedMs\*, completed, skipped, context (append-only) |

\* required on create. `contentHash` is only for files with no `sourceId` (local imports); yt-dlp tracks are identified by `sourceId`, since different devices may fetch slightly different bytes.

Rules:

- **Per-field last-writer-wins** by hybrid logical clock. Rename on one device and reorder on another both survive.
- **Tombstones:** delete wins, and an id is never revived. Edits, new items or reorders aimed at a deleted playlist or track come back `rejected` (`tombstoned`, `playlist_deleted`, `track_deleted`). Deleting a playlist tombstones its items; deleting a track tombstones its items and download rows.
- **Bulk delete** = many `delete` ops in one request (max `MAX_OPS_PER_SYNC`, default 300 per request; clients chunk).
- **Delete scopes:** *remove from playlist* = delete the `playlist_item`; *local only* = send nothing (set your `download` row to `downloaded:false` if other devices should know); *global* = delete the `track`.
- **No duplicate songs:** tracks with the same `sourceId` (or `contentHash`) are folded into the oldest one. The loser becomes a tombstone with `mergedInto`; items, plays and downloads are repointed. A duplicate create only fills missing fields, so it never overwrites your edits. Clients also check `sourceId` locally before downloading, so no file is fetched twice.
- **No resurrection by stale creates:** a create older than a tombstone for the same `sourceId` is rejected (`deleted_before`). A deliberate re-add later (newer clock, new id) works.
- **Idempotent:** the same `opId` returns `duplicate`.
- Tombstones are kept 400 days. A device offline longer gets `resyncRequired`.

## 5. Client contract (Windows and Android follow this)

**Clock.** Keep `(wall, counter)`; format `"%015d-%04x-<deviceId>"`, e.g. `000001764500000000-0003-d_a1b2c3d4e5`. To stamp a local change: `wall = max(now, lastWall)`; if equal to `lastWall` then `counter++`, else `counter = 0`. Whenever you receive a clock (`clocks`, `createdHlc`, `deletedHlc` in pulled changes), advance your own past it. The node part must be the `deviceId` from pairing.

**Local DB.** Store each entity with per-field `clocks`, a `deleted` flag, and a pending-ops queue (`opId` = uuid). Apply your own edits immediately and enqueue the op. Merge pulled changes with the server's rule: per field, take the remote value if its clock is greater than your local clock for that field. Never un-delete a tombstone.

**Sync loop.**
```
POST /v1/sync   { "cursor": <saved>, "ops": [<up to 300 queued>], "limit": 500 }
→ { results:[{opId,status,reason?,canonicalId?}], changes:[...], cursor, hasMore, resyncRequired, head }
```
1. Remove from the queue ops whose status is `applied`, `stale`, `merged` or `duplicate`.
2. `rejected` with `tombstoned`, `playlist_deleted`, `track_deleted`, `deleted_before` or `unknown_*`: drop the op and remove or repair the local entity. Other rejections (`invalid_field:*`, `missing_required:*`) are client bugs: log and drop.
3. `merged` / `canonicalId`: remap the local id (and local file, playlist items) to the canonical track.
4. Apply `changes`. `deleted:true` removes the entity; with `mergedInto`, remap references instead.
5. Save `cursor`. While `hasMore`, call again with `ops: []`.
6. `resyncRequired`: set `cursor = 0` and pull again. If the server was reset or restored (its data is older than yours), also re-send every live local entity as an upsert so the server is repopulated; the merge rules make this safe.
7. Open `GET /v1/events` (SSE, same bearer header). On `event: change`, sync immediately. Also sync on app start, on network regain, and every few minutes. Reconnect with backoff.

Send ops parents-first (track and playlist before items). Positions use fractional indexing (base-62 strings; Parts 2 and 3 include the implementation).

**Audio.** There is no audio endpoint. When a pulled track has a `sourceId` and this device has no file, download it with yt-dlp, then upsert your `download` row (`downloaded: true`). Played songs auto-cache the same way.

**Covers.** `POST /v1/covers/check {hashes}` → `{missing}`; `PUT /v1/covers/<sha256>` with `Content-Type: image/jpeg|png|webp` and raw bytes (max 2 MB); `GET /v1/covers/<sha256>`. Then set `coverHash` on the track or playlist.

**Auth header** on everything except `/healthz` and `/v1/pair/redeem`: `Authorization: Bearer <deviceToken>`. A `401` means the device was revoked: show the pairing screen. Don't send a JSON content-type on bodiless POSTs.

## 6. API summary

| Method and path | Auth | Purpose |
|---|---|---|
| `GET /healthz` (`?deep=1` checks the DB) | none | health / keep-alive |
| `POST /v1/pair/code` | admin or device | one-time code |
| `POST /v1/pair/redeem` | none (code) | `{code, deviceName, platform}` → `{deviceId, token}` (shown once) |
| `GET /v1/me` | device | verify token |
| `GET /v1/devices`, `DELETE /v1/devices/:id` | admin or device | list / revoke |
| `POST /v1/sync` | device | push ops + pull changes |
| `GET /v1/events` | device | SSE "sync now" nudges |
| `POST /v1/covers/check`, `PUT/GET /v1/covers/:hash` | device | cover art |
| `GET /v1/stats/tracks?days=N` | device | per-track plays, skips, last played (for Smart / Forgotten Gems shuffle) |
| `GET /v1/stats/summary?days=N` | device | totals, top tracks, daily and per-device breakdown |
| `GET /v1/admin/export` | admin | full metadata JSON export (off-site backup) |

## 7. Configuration

| Env var | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | required | Neon Postgres connection string |
| `ADMIN_SECRET` | required, 24+ chars | master credential |
| `MAX_DEVICES` | 4 | active paired devices |
| `MAX_OPS_PER_SYNC` | 300 | ops per request |
| `MAX_COVER_KB` / `MAX_COVERS_MB` | 2048 / 300 | cover size cap / total cover storage |
| `PAIR_CODE_TTL_MIN` | 10 | pairing code lifetime |
| `MAX_CLOCK_SKEW_MIN` | 10 | reject ops stamped further in the future |
| `TOMBSTONE_RETENTION_DAYS` | 400 | before tombstones are purged |
| `KEEP_ALIVE` | on when on Render | self-ping every 10 min |

## 8. Backups

Neon keeps short-term restore history on its own (check your plan's window). Your devices also each hold a full local copy of the metadata, which is why clients re-send local data after a reset. For an off-site copy, run occasionally:
```bash
curl -H "Authorization: Bearer $ADMIN_SECRET" -o music-export.json https://<service>.onrender.com/v1/admin/export
```

## 9. Local run and tests

```bash
npm install
# set DATABASE_URL (any Postgres) and ADMIN_SECRET, then:
npm start
npm test        # engine tests run on an in-memory SQLite adapter, no database needed
```

## 10. Known limits

- The unit tests cover the sync engine on SQLite. The Postgres layer (`db.js`, auth, covers, stats) is syntax-checked but only exercised by a real deploy, so check `/healthz?deep=1` and try pairing first.
- Write requests are serialised (one writer at a time). That is what keeps sync cursors safe, and it is plenty for two devices.
- Large first syncs (thousands of tracks) go in batches of 300 ops; each batch takes about a second or two against a remote database.
- `tags` merges as a whole field: simultaneous offline tag edits keep the later one rather than a union.
- Songs removed from YouTube cannot be re-downloaded on a new device; devices that already have the file keep it.

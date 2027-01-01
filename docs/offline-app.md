# Offline mode of the installed apps (branch offline-app, started 2026-12-31)

User's go: full implementation, free hand, only irreversible things need asking. Browser web app stays as it is.
Scope: Linux + Android + macOS (no Windows, no iOS). Quality only `mp3` (320k) or `original`.
Testing: Linux here, Android emulator on pve3 (`/home/lucas/android/emu`, built by agent "emulator"), macOS by the user.
Trial app = own identifier/name beside the current one, published as a PRERELEASE (never `latest`, or the installed apps offer it).

## Pieces
1. **Server** `app/routers/offline.py`, prefix `/api/offline`
   - `GET /ui-manifest` (no auth) `{version, build, size, sha256}`; `GET /ui-bundle` tar.gz of `index.html` + `static/` as served (after cache-bust).
   - `GET /audio?name&artist&quality=mp3|original` (session bearer) finished file only, waits for the MP3, Range + ETag; library tracks only (409 for YouTube-only).
   - `POST /playlist-merge` `{op_id, playlist_id|null, create?, details?, base:[ids], mine:[{id,name,artist,album}]}` three-way merge under the playlist lock, idempotent by op_id. Order: server's wins when it changed meanwhile.
   - `/api/player/stream?wait=1`: prefetch waits for the MP3 instead of taking the raw FLAC.
2. **Local server** crate `desktop/local-server` (lib + bin `ms-local` for tests without Tauri). axum on 127.0.0.1.
   - Three ports, same router: page/API/decks, events (SSE), prefetch. HTTP/1.1 allows 6 connections per origin, upstream was h2.
   - Cookie `ms_local` from `/__local/enter?k=`; Host header checked. Fixed ports (localStorage is per origin).
   - `/` and `/static` from the unpacked bundle; without one, proxied.
   - `/api/*` proxied; JSON GETs kept per user as the fallback; offline = answered at once.
   - audio: offline file first even online. BPM / waveform / cover / search / own tracks answered from the store offline.
   - rusqlite (bundled), reqwest rustls + webpki roots (no platform verifier: needs JNI).
   - Upstream state decided by ONE prober (`GET /api/version` must be JSON with `version`); 5xx from the proxy counts as down.
   - Pins: playlist | album | track | liked, plus the automatic part (kind `recent`), see As built. Rows leaving a pinned list are purged after 24 h; a 404 playlist needs 3 checks over 24 h.
   - Edits offline: likes (ops), playlists (base + edited copy -> /playlist-merge), queue (last write). Flushed BEFORE the state flips to online; a playlist with an unflushed edit keeps answering from the local copy.
3. **Client** `static/js/offline.js` + pure `offlinestate.js`; active only with `window.__msLocal` (injected into index.html by the local server).
   - playable(item) = offline file or prefetched blob; both engines skip unplayable rows while offline (also in the browser, from prefetched blobs).
4. **Apps** `lib.rs`: start local server, open `http://127.0.0.1:<port>/__local/enter?...`; fallback to the server URL when it does not come up or offline mode is switched off (command `set_offline_mode`).
   Android: cleartext to 127.0.0.1 only; macOS: NSAllowsLocalNetworking.

## As built

- **First start:** the app opens the server's page; after sign-in that page passes its localStorage to the shell
  (`offline_handover`), which starts the local server and moves the window there. Later starts go straight to the local
  address. If the local server does not start, or offline mode is off, the app opens the server directly.
- **Ports:** 17620-17622 regular app, 17640-17642 trial app. Below 32768, outside the range lent to outgoing connections.
- **Data:** one folder per server address, so typing in another one deletes nothing. `signed-out` in it tells the next direct
  page to drop its old sign-in.
- **Edits:** sent as they were until confirmed (`edits::to_send`), later changes follow as the next edit (`edits::merged`).
  An edit the server refuses is kept as a new playlist "… (offline)".
- **Automatic offline** (`auto.rs`, setting `auto_gb`, 5 by default, 0 = off): the next 50 tracks of the saved queue, then
  the often and lately played (the page reports 30 s of listening, `/__local/played`), then newly liked and downloaded, then
  what is here already. Opus 160k (`quality=opus`), MP3 320k where the web view does not play Opus (WebKit gets it in an MP4, `opus=2`: macOS cuts the end of an Ogg): the page tries it at every start (`opusTried`) and says so (setting `opus`); compact originals as they are.
  Marked music comes first and is never touched. A stored track goes only once a better one has ARRIVED, and `seen` keeps the
  real size of what went, so nothing is fetched and dropped in a circle. 2 GB of the device stay free. A lossless request
  gets the server's file while there is a connection. Its tempo comes from the server's cache only, it starts no analysis.
- **While a track plays its source does not change**, even when a download or another quality of it arrives.
- **Server load:** `/api/offline/audio` never asks YouTube, two builds at a time, a 200 MB cache of its own, page cache dropped.

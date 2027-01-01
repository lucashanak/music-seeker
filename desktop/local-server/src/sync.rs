//! What runs behind the page: is the server there, are the pinned lists current, fetch the files.
use crate::db::{item_key, now, text, Job};
use crate::{auto, edits, App};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

type A = Arc<App>;
const MB: i64 = 1024 * 1024;
/// Never fill the disk to the brim.
const RESERVE: u64 = 500 * 1024 * 1024;

/// The account a piece of work is done for, from its first request to its last: the page may
/// sign somebody else in meanwhile, and one's changes must never go out under the other.
struct Who { user: String, bearer: String, device: String }
fn who(app: &App) -> Option<Who> {
    let s = app.lock(&app.session);
    let refused = s.refused.is_some_and(|t| t.elapsed().as_secs() < 600);
    (!s.bearer.is_empty() && !refused).then(|| Who { user: s.user.clone(), bearer: s.bearer.clone(), device: s.device.clone() })
}
impl Who {
    fn still(&self, app: &App) -> bool {
        let s = app.lock(&app.session);
        s.user == self.user && !s.bearer.is_empty()
    }
    fn refused(&self, app: &App) {
        let mut s = app.lock(&app.session);
        if s.bearer == self.bearer { s.refused = Some(std::time::Instant::now()); }
    }
}
fn call(app: &App, w: &Who, m: Method, path: &str, secs: u64) -> reqwest::RequestBuilder {
    app.http.request(m, format!("{}{path}", app.cfg.server)).timeout(Duration::from_secs(secs))
        .bearer_auth(&w.bearer).header("X-Device-ID", if w.device.is_empty() { "default" } else { &w.device })
}

async fn answers(app: &App) -> bool {
    let r = app.http.get(format!("{}/api/version", app.cfg.server)).timeout(Duration::from_secs(5)).send().await;
    match r { Ok(r) if r.status() == 200 => r.json::<Value>().await.is_ok_and(|v| v["version"].is_string()), _ => false }
}

/// The one place that decides whether the server is there. Asked at once when a request failed,
/// often while it is away, rarely while all is well.
pub async fn watch_server(app: A) {
    let mut misses = 0u32;
    loop {
        if !app.forced.load(Ordering::Relaxed) {
            let was = app.reachable.load(Ordering::Relaxed);
            let is = answers(&app).await || (was && { tokio::time::sleep(Duration::from_millis(600)).await; answers(&app).await });
            misses = if is { 0 } else { misses + 1 };
            // Changes made here go first: the page must not read the server's older state.
            let first = !app.probed.load(Ordering::Relaxed);
            if is && (!was || first) {
                let user = app.user();
                app.db().reconnected(&user);
                *app.lock(&app.full_pass) = None;
                // Not for long: the rest follows from keep_lists, and what waits is shown from here anyway.
                let _ = tokio::time::timeout(Duration::from_secs(20), flush(&app)).await;
            }
            app.probed.store(true, Ordering::Relaxed);
            app.reachable.store(is, Ordering::Relaxed);
            if is != was { app.tell(); }
            if is && (!was || first) { app.resync.notify_one(); app.work.notify_waiters(); }
        }
        let wait = if app.reachable.load(Ordering::Relaxed) { 45 } else { [2, 3, 5, 8, 12, 15][misses.min(5) as usize] };
        let _ = tokio::time::timeout(Duration::from_secs(wait), app.kick.notified()).await;
    }
}

// ── Sending what was changed offline ──

pub async fn flush(app: &A) {
    let _one = app.flushing.lock().await;
    let Some(w) = who(app) else { return };
    let user = w.user.clone();
    // Err(STOP) = nothing gets through now; Err(LATER) = not this one, the next may.
    // keep_lists comes back to whatever stays.
    const STOP: bool = true;
    const LATER: bool = false;
    let took = |r: Result<reqwest::Response, reqwest::Error>| match r {
        Ok(r) if r.status() == StatusCode::UNAUTHORIZED => { w.refused(app); Err(STOP) }
        Ok(r) if r.status().is_server_error() || r.status() == StatusCode::TOO_MANY_REQUESTS => Err(LATER),
        Ok(r) => Ok(r),
        Err(e) if e.is_timeout() && !e.is_connect() => Err(LATER),
        Err(_) => Err(STOP),
    };
    let mut more = false;
    for (key, liked, body) in { let v = app.db().likes_out(&user); v } {
        if !w.still(app) { return; }
        let path = if liked { "/api/library/like" } else { "/api/library/unlike" };
        match took(call(app, &w, Method::POST, path, 20).header("content-type", "application/json").body(body).send().await) {
            Ok(_) => app.db().like_sent(&user, &key, liked),
            Err(STOP) => return,
            Err(_) => {}
        }
    }
    for e in { let v = app.db().edits(&user); v } {
        if !w.still(app) { return; }
        let body = { let d = app.db(); edits::to_send(&d, &user, &e.pid) };
        let Some(body) = body else {
            match took(call(app, &w, Method::DELETE, &edits::list_key(&e.pid), 30).send().await) {
                Ok(_) => app.db().drop_edit(&user, &e.pid),
                Err(STOP) => return,
                Err(_) => {}
            }
            continue;
        };
        let r = match took(call(app, &w, Method::POST, "/api/offline/playlist-merge", 120).json(&body).send().await) { Ok(r) => r, Err(STOP) => return, Err(_) => continue };
        let code = r.status();
        if !code.is_success() {
            let d = app.db();
            let copy = d.copy_json(&user, &edits::list_key(&e.pid)).unwrap_or(json!({}));
            let name = [text(&copy, "name"), text(&e.details, "name")].into_iter().find(|s| !s.is_empty()).unwrap_or("a playlist").to_string();
            let deleted = d.edit(&user, &e.pid).is_some_and(|e| e.deleted);
            let kept = edits::keep_as_new(&d, &user, &e.pid);
            drop(d);
            let why = if code == StatusCode::NOT_FOUND { "no longer exists on the server" } else { "could not be changed on the server" };
            if let Some(k) = kept { more = true; app.lock(&app.notices).push(format!("“{name}” {why}. Your version is saved as “{k}”.")); }
            else if !deleted { app.lock(&app.notices).push(format!("“{name}” {why}, your offline changes to it are lost.")); }
            continue;
        }
        // An answer that cannot be read is a lost one: the same is sent again.
        let Ok(v) = r.json::<Value>().await else { return };
        let real = Some(text(&v, "id")).filter(|s| !s.is_empty()).unwrap_or(&e.pid).to_string();
        // Until the last of them is in, the edit stays: the server knows the repeat by its op_id
        // and answers the same, and a track already there is not added twice.
        let mut all = true;
        let taken = edits::taken(&app.db(), &user, &e.pid);
        for t in v["missing"].as_array().into_iter().flatten().filter(|t| !taken.contains(&item_key(t))) {
            match took(call(app, &w, Method::POST, &format!("{}/add-and-download", edits::list_key(&real)), 60).json(t).send().await) {
                Ok(r) => {
                    if !r.status().is_success() { app.lock(&app.notices).push(format!("“{}” could not be added to the playlist.", text(t, "name"))); }
                    edits::note_taken(&app.db(), &user, &e.pid, t)
                }
                Err(STOP) => return,
                Err(_) => all = false,
            }
        }
        if !all { continue; }
        let d = app.db();
        let ids: Vec<String> = v["ids"].as_array().into_iter().flatten().filter_map(|i| i.as_str().map(String::from)).collect();
        edits::merged(&d, &user, &e.pid, &real, &ids);
        more = more || d.edit(&user, &real).is_some();
    }
    // What was changed while the above was on its way goes at once.
    if more { app.resync.notify_one(); }
    let queue = { let d = app.db(); d.get(&user, "queue_out").and_then(|_| d.copy(&user, "/api/player/queue")) };
    if let Some((_, body)) = queue {
        if !w.still(app) { return; }
        if took(call(app, &w, Method::PUT, "/api/player/queue", 20).header("content-type", "application/json").body(body.clone()).send().await).is_ok() {
            let d = app.db();
            if d.copy(&user, "/api/player/queue").is_some_and(|(_, b)| b == body) { d.del(&user, "queue_out"); }
        }
    }
}

// ── Pinned lists ──

pub async fn keep_lists(app: A) {
    let mut again = 0usize;
    loop {
        // Something the server did not take yet is offered again, less and less often.
        let user = app.user();
        let left = app.online() && app.db().unsent(&user);
        again = if left { again + 1 } else { 0 };
        let wait = if left { [15, 30, 60, 180, 600][again.min(5) - 1] } else { 900 };
        let _ = tokio::time::timeout(Duration::from_secs(wait), app.resync.notified()).await;
        tokio::time::sleep(Duration::from_millis(1500)).await;   // a burst of edits is one pass
        if app.online() && app.probed.load(Ordering::Relaxed) && who(&app).is_some() {
            let user = app.user();
            let unsent = app.db().unsent(&user);
            if unsent { flush(&app).await; }
            lists(&app).await;
        }
        let user = app.user();
        { let d = app.db(); let _ = d.refresh_wanted(&user); d.trim_copies(); }
        auto::refresh(&app, &user);
        purge(&app, &user);
        sweep(&app, false);
        app.work.notify_waiters();
        app.tell();
    }
}

async fn read(app: &A, w: &Who, path: &str) -> Result<Value, u16> {
    let user = w.user.as_str();
    let r = call(app, w, Method::GET, path, 40).send().await.map_err(|_| 0u16)?;
    if r.status() == StatusCode::UNAUTHORIZED { w.refused(app); }
    if !r.status().is_success() { return Err(r.status().as_u16()); }
    let mut v: Value = r.json().await.map_err(|_| 0u16)?;
    let d = app.db();
    if path == edits::LISTS { edits::with_unsent(&d, user, &mut v); }
    let busy = edits::playlist_path(path).is_some_and(|(p, _)| d.edit(user, p).is_some()) || (path == edits::LIKES && !d.likes_out(user).is_empty());
    if !busy { d.save_json(user, path, &v); }
    Ok(v)
}

async fn lists(app: &A) {
    let Some(w) = who(app) else { return };
    let user = w.user.clone();
    let pins = app.db().pins(&user);
    // Every playlist, not only the marked ones: at the start, after a reconnection and four times an hour.
    let full = app.lock(&app.full_pass).is_none_or(|t| t.elapsed().as_secs() > 840);
    // Who is signed in: the first thing a start without a connection asks.
    if full { let _ = read(app, &w, "/api/auth/me").await; }
    // One's own playlists open offline too, downloaded or not.
    let mut open: Vec<String> = vec![];
    if let Ok(v) = read(app, &w, edits::LISTS).await {
        open = v["playlists"].as_array().into_iter().flatten().filter(|p| p["own"] == true).take(150).map(|p| text(p, "id").to_string()).collect();
    }
    for p in &pins {
        let path = match p.kind.as_str() { "playlist" => edits::list_key(&p.id), "liked" => edits::LIKES.to_string(), _ => continue };
        open.retain(|id| id != &p.id);
        if p.id.starts_with(edits::NEW) { continue; }
        if !w.still(app) { return; }
        match read(app, &w, &path).await {
            Ok(v) => {
                let rows = v["tracks"].as_array().cloned().unwrap_or_default();
                let mut d = app.db();
                let _ = d.set_pin_tracks(&user, &p.kind, &p.id, &rows);
                if !text(&v, "name").is_empty() { d.rename_pin(&user, &p.kind, &p.id, text(&v, "name")); }
            }
            Err(404) => { let d = app.db(); if d.pin_gone(&user, &p.kind, &p.id) { let _ = d.unpin(&user, &p.kind, &p.id); } }
            Err(0) => { app.kick.notify_one(); return; }
            Err(_) => {}
        }
        app.work.notify_waiters();
        app.tell();
    }
    { let d = app.db(); let _ = d.refresh_wanted(&user); }
    app.work.notify_waiters();
    if !full || metered(app) || !w.still(app) { return; }
    *app.lock(&app.full_pass) = Some(std::time::Instant::now());
    let _ = read(app, &w, edits::LIKES).await;
    // What was downloaded lately, for the automatic part; the list costs the server a walk of the folder.
    let old = app.db().copy_at(&user, auto::NEWEST) < crate::db::now() - 3600;
    if old && app.settings()["auto_gb"].as_f64().unwrap_or(0.0) > 0.0 { let _ = read(app, &w, auto::NEWEST).await; }
    for id in open {
        if !app.online() || !w.still(app) || read(app, &w, &edits::list_key(&id)).await == Err(0) { return; }
    }
}

pub fn purge(app: &App, user: &str) {
    let files = app.db().purge(user);
    if files.is_empty() { return; }
    for f in files { if crate::http::in_use(app, &f) { continue; } let _ = std::fs::remove_file(app.files_dir().join(f)); }
    app.files_rev.fetch_add(1, Ordering::Relaxed);
}

/// Files nothing knows about (a crash between two steps, or replaced while it was playing), except
/// unfinished downloads. While running, a young one may just be waiting for its entry.
pub fn sweep(app: &App, starting: bool) {
    let known: std::collections::HashSet<String> = app.db().all_files().into_iter().collect();
    for f in std::fs::read_dir(app.files_dir()).into_iter().flatten().flatten() {
        let n = f.file_name().to_string_lossy().to_string();
        if crate::http::in_use(app, &n) { continue; }
        let young = f.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_none_or(|e| e.as_secs() < 600);
        if !starting && young { continue; }
        let old = f.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|e| e.as_secs() > 7 * 86400);
        if !known.contains(&n) && (!(n.ends_with(".part") || n.ends_with(".tag")) || old) { let _ = std::fs::remove_file(f.path()); }
    }
}

// ── Files ──

pub fn metered(app: &App) -> bool {
    // The session is released before the settings are read from the database (one order of locks).
    let net = app.lock(&app.session).net.clone();
    // On a phone nothing is fetched before the page has said what it is connected to.
    (net == "cellular" || (net.is_empty() && cfg!(target_os = "android"))) && app.settings()["wifi_only"] != false
}

fn blocked(app: &App, user: &str) -> &'static str {
    let max = app.settings()["max_gb"].as_f64().unwrap_or(0.0);
    if metered(app) { "wifi" }
    else if fs4::available_space(&app.cfg.data_dir).unwrap_or(u64::MAX) < RESERVE { "disk" }
    else if max > 0.0 && app.db().used(user) as f64 >= max * 1024.0 * MB as f64 { "limit" }
    else { "" }
}

pub async fn download(app: A) {
    loop {
        let mut job = None;
        let w = if app.online() && app.probed.load(Ordering::Relaxed) { who(&app) } else { None };
        let user = w.as_ref().map(|w| w.user.clone()).unwrap_or_default();
        if w.is_some() {
            let mut waiting = app.db().next_jobs(&user, 4);
            // The automatic part stops long before the device is full.
            if fs4::available_space(&app.cfg.data_dir).unwrap_or(u64::MAX) < auto::KEEP_FREE as u64 { waiting.retain(|j| !j.auto); }
            let why = if waiting.is_empty() { "" } else { blocked(&app, &user) };
            { let mut p = app.lock(&app.problem); if *p != why { *p = why.into(); drop(p); app.tell(); } }
            if why.is_empty() {
                let mut act = app.lock(&app.active);
                job = waiting.into_iter().find(|j| !act.contains_key(&j.key));
                if let Some(j) = &job { act.insert(j.key.clone(), (0, 0)); }
            }
        }
        let (Some(job), Some(w)) = (job, w) else {
            let _ = tokio::time::timeout(Duration::from_secs(30), app.work.notified()).await;
            continue;
        };
        let r = fetch(&app, &w, &job).await;
        app.lock(&app.active).remove(&job.key);
        match r {
            Ok(()) => { if job.auto { app.auto.notify_one(); } app.files_rev.fetch_add(1, Ordering::Relaxed); app.work.notify_waiters(); }
            Err((why, wait)) => {
                app.db().job_failed(&user, &job.key, &why, wait.unwrap_or([5, 20, 60, 300, 1800][job.tries.clamp(0, 4) as usize]));
                if why == "connection" { app.kick.notify_one(); tokio::time::sleep(Duration::from_secs(1)).await; }
            }
        }
        app.tell();
    }
}

async fn fetch(app: &A, w: &Who, job: &Job) -> Result<(), (String, Option<i64>)> {
    let user = w.user.as_str();
    use sha2::Digest;
    let conn = |_| ("connection".to_string(), None);
    let disk = |e: std::io::Error| (format!("disk: {e}"), None);
    let stem: String = sha2::Sha256::digest(format!("{user}\u{1}{}", job.key)).iter().take(16).map(|b| format!("{b:02x}")).collect::<String>() + "-" + &job.want;
    let dir = app.files_dir();
    let (part, tag) = (dir.join(format!("{stem}.part")), dir.join(format!("{stem}.tag")));
    let have = tokio::fs::metadata(&part).await.map(|m| m.len()).unwrap_or(0);
    let etag = tokio::fs::read_to_string(&tag).await.unwrap_or_default();
    let q = |s: &str| percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC).to_string();
    let small = app.db().small;
    let mut r = call(app, w, Method::GET, &format!("/api/offline/audio?name={}&artist={}&quality={}{}", q(&job.name), q(&job.artist), job.want, if small == "opus" { if cfg!(target_os = "android") { "&opus=1" } else { "&opus=2" } } else { "" }), 3600)
        .header("accept-encoding", "identity");
    if have > 0 && !etag.is_empty() { r = r.header("range", format!("bytes={have}-")).header("if-range", &etag); }
    let res = tokio::time::timeout(Duration::from_secs(180), r.send()).await.map_err(|_| ("connection".to_string(), None))?.map_err(conn)?;
    let code = res.status();
    if code == StatusCode::RANGE_NOT_SATISFIABLE { let _ = tokio::fs::remove_file(&part).await; return Err(("again".into(), Some(1))); }
    if code == StatusCode::UNAUTHORIZED { w.refused(app); return Err(("signed out".into(), Some(60))); }
    if code == StatusCode::CONFLICT { app.db().absent(user, &job.key); if job.auto { app.auto.notify_one(); } return Err(("not in the library".into(), Some(6 * 3600))); }
    if !code.is_success() { return Err((format!("server {}", code.as_u16()), None)); }
    let hdr = |n: &str| res.headers().get(n).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let resumed = code == StatusCode::PARTIAL_CONTENT;
    let mut got = if resumed { have } else { 0 };
    let total = res.content_length().map(|n| n + got).ok_or(("no length".to_string(), None))?;
    let (ext, mime) = (hdr("x-offline-ext"), hdr("content-type"));
    let ext = if ext.is_empty() || !ext.chars().all(|c| c.is_ascii_alphanumeric()) { "mp3".into() } else { ext };
    // Emptied before it gets the new tag: old bytes under a new tag would be resumed.
    let mut f = tokio::fs::OpenOptions::new().create(true).write(true).append(resumed).truncate(!resumed).open(&part).await.map_err(disk)?;
    if !resumed { f.sync_all().await.map_err(disk)?; }
    tokio::fs::write(&tag, hdr("etag")).await.map_err(disk)?;
    let mut res = res;
    let mut told = std::time::Instant::now();
    loop {
        match tokio::time::timeout(Duration::from_secs(40), res.chunk()).await {
            Ok(Ok(Some(b))) => { f.write_all(&b).await.map_err(disk)?; got += b.len() as u64; }
            Ok(Ok(None)) => break,
            _ => { let _ = f.flush().await; return Err(("connection".into(), None)); }
        }
        if told.elapsed().as_millis() > 700 {
            told = std::time::Instant::now();
            app.lock(&app.active).insert(job.key.clone(), (got, total));
            app.tell();
            if !app.online() || metered(app) { let _ = f.flush().await; return Err(("connection".into(), Some(2))); }
        }
    }
    f.sync_all().await.map_err(disk)?;
    drop(f);
    if got != total || got < 1024 { let _ = tokio::fs::remove_file(&part).await; return Err(("incomplete".into(), None)); }
    let name = format!("{stem}-{:x}.{ext}", now());
    tokio::fs::rename(&part, dir.join(&name)).await.map_err(disk)?;
    let _ = tokio::fs::remove_file(&tag).await;
    let old = app.db().job_done(user, &job.key, &name, &job.want, &mime, total as i64);
    // One that is playing stays until the next start (sweep).
    if let Some(o) = old { if !crate::http::in_use(app, &o) { let _ = tokio::fs::remove_file(dir.join(o)).await; } }
    Ok(())
}

/// Tempo, energy, beat grid, waveform and cover of what was downloaded, one track at a time.
pub async fn describe(app: A) {
    loop {
        let w = if app.online() && app.probed.load(Ordering::Relaxed) && !metered(&app) { who(&app) } else { None };
        let user = w.as_ref().map(|w| w.user.clone()).unwrap_or_default();
        let job = if w.is_some() { app.db().next_meta(&user) } else { None };
        let (Some(j), Some(w)) = (job, w) else {
            let _ = tokio::time::timeout(Duration::from_secs(60), app.work.notified()).await;
            continue;
        };
        let q = |s: &str| percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC).to_string();
        let arg = format!("name={}&artist={}", q(&j.name), q(&j.artist));
        let (mut all, mut reached) = (true, true);
        if j.image.starts_with("/api/library/cover/") && app.db().copy(&user, &j.image).is_none() {
            match call(&app, &w, Method::GET, &j.image, 30).send().await {
                Ok(r) if r.status().is_success() => {
                    let t = r.headers().get("content-type").and_then(|t| t.to_str().ok()).unwrap_or("image/jpeg").to_string();
                    if let Ok(b) = r.bytes().await { app.db().save_copy(&user, &j.image, &t, &b, true); }
                }
                Ok(r) if r.status() == StatusCode::UNAUTHORIZED => { w.refused(&app); all = false; reached = false; }
                Ok(r) if r.status().is_client_error() && r.status() != StatusCode::TOO_MANY_REQUESTS => {}
                r => { all = false; reached = reached && r.as_ref().map_or_else(|e| e.is_timeout() && !e.is_connect(), |_| true); }
            }
        }
        // For what came by itself only the analysis the server already has: hundreds of tracks
        // nobody asked for must not start one each.
        if j.auto {
            let r = call(&app, &w, Method::POST, "/api/bpm/lookup-by-name", 60).json(&json!({"tracks": [{"name": j.name, "artist": j.artist}]})).send().await;
            match r {
                Ok(r) if r.status().is_success() => if let Ok(v) = r.json::<Value>().await { for t in v["tracks"].as_array().into_iter().flatten() {
                    let mut t = t.clone();
                    if item_key(&t) != j.key { t["name"] = json!(j.name); t["artist"] = json!(j.artist); }
                    app.db().set_bpm(&user, &t);
                } },
                Ok(r) if r.status().is_client_error() && !matches!(r.status().as_u16(), 401 | 429) => {}
                r => { all = false; reached = reached && r.is_ok(); }
            }
        }
        for (path, secs) in [("/api/bpm/track", 280), ("/api/desk/waveform", 120)] {
            if j.auto { break; }
            if app.db().track_col(&user, &j.key, if path.contains("bpm") { "bpm" } else { "wave" }).is_some() { continue; }
            let extra = if path.contains("bpm") { "&bulk=1" } else { "" };
            match call(&app, &w, Method::GET, &format!("{path}?{arg}{extra}"), secs).send().await {
                Ok(r) if r.status().is_success() => if let Ok(mut v) = r.json::<Value>().await {
                    if path.contains("bpm") {
                        // Filed under the track's own name, whatever spelling the analysis used.
                        if item_key(&v) != j.key { v["name"] = json!(j.name); v["artist"] = json!(j.artist); }
                        app.db().set_bpm(&user, &v);
                    } else if v["owned"] != false { app.db().set_wave(&user, &j.key, &v.to_string()); }
                },
                Ok(r) if r.status() == StatusCode::UNAUTHORIZED => { w.refused(&app); all = false; reached = false; }
                Ok(r) if r.status().is_client_error() && r.status() != StatusCode::TOO_MANY_REQUESTS => {}
                r => { all = false; reached = reached && r.as_ref().map_or_else(|e| e.is_timeout() && !e.is_connect(), |_| true); }
            }
        }
        if all { app.db().meta_done(&user, &j.key); app.tell(); }
        else if reached { app.db().meta_failed(&user, &j.key); }
        else { app.kick.notify_one(); tokio::time::sleep(Duration::from_secs(20)).await; }
    }
}

use crate::db::{item_key, text, tkey, Db};
use crate::{auto, edits, sync, ui, App};
use axum::body::{to_bytes, Body, Bytes};
use axum::extract::{Request, State};
use axum::http::{header as h, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::Response;
use axum::Router;
use base64::Engine;
use futures_util::{StreamExt, TryStreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

type A = Arc<App>;
const BODY_MAX: usize = 64 * 1024 * 1024;
const COPY_MAX: usize = 8 * 1024 * 1024;

pub fn router(app: A) -> Router {
    Router::new().fallback(entry).with_state(app)
}

fn reply(code: u16, ctype: &str, body: impl Into<Body>) -> Response {
    Response::builder().status(code).header(h::CONTENT_TYPE, ctype).header(h::CACHE_CONTROL, "no-store").body(body.into()).unwrap()
}
fn js(code: u16, v: &Value) -> Response {
    reply(code, "application/json", v.to_string())
}
fn offline() -> Response {
    js(503, &json!({"detail": "You are offline", "offline": true}))
}

fn query(q: &str) -> HashMap<String, String> {
    q.split('&').filter(|p| !p.is_empty()).map(|p| {
        let (k, v) = p.split_once('=').unwrap_or((p, ""));
        let d = |s: &str| percent_encoding::percent_decode_str(&s.replace('+', " ")).decode_utf8_lossy().to_string();
        (d(k), d(v))
    }).collect()
}

async fn entry(State(app): State<A>, req: Request) -> Response {
    let hs = req.headers().clone();   // a borrow of the request would make this future !Send
    let hdr = |n: h::HeaderName| hs.get(n).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    // Only this machine's app: no other name for this address (DNS rebinding), and the cookie
    // that only the app's own window was given.
    if !app.cfg.ports.iter().any(|p| hdr(h::HOST) == format!("127.0.0.1:{p}")) { return reply(403, "text/plain", "wrong host"); }
    let path = req.uri().path().to_string();
    if path == "/__local/enter" {
        let q = req.uri().query().unwrap_or("").to_string();
        if query(&q).get("k") != Some(&app.secret) { return reply(403, "text/plain", "no"); }
        let rest: Vec<&str> = q.split('&').filter(|p| !p.is_empty() && !p.starts_with("k=")).collect();
        return Response::builder().status(302).header(h::LOCATION, format!("/?{}", rest.join("&")))
            .header(h::SET_COOKIE, format!("ms_local={}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000", app.secret)).body(Body::empty()).unwrap();
    }
    let cors = hdr(h::ORIGIN) == app.origin();
    let mut res = if req.method() == Method::OPTIONS && cors {
        reply(204, "text/plain", "")
    } else if !hdr(h::COOKIE).split(';').any(|c| c.trim().strip_prefix("ms_local=") == Some(app.secret.as_str())) {
        reply(403, "text/plain", "MusicSeeker app only")
    } else if path.starts_with("/__local/") {
        local(&app, &path, req).await
    } else if path.starts_with("/api/") {
        api(&app, req).await
    } else {
        page(&app, req).await
    };
    if cors {
        let m = res.headers_mut();
        m.insert(h::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_str(&app.origin()).unwrap());
        m.insert(h::ACCESS_CONTROL_ALLOW_CREDENTIALS, HeaderValue::from_static("true"));
        m.insert(h::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("authorization, content-type, x-device-id"));
        m.insert(h::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, POST, PUT, DELETE"));
    }
    res
}

// ── The page ──

async fn page(app: &A, req: Request) -> Response {
    let path = req.uri().path().to_string();
    if path == "/" {
        // A new build is worth a short wait: the page and the server then match. Slower than
        // that, or no connection: the stored one opens now and the new one next time.
        if app.online() {
            let (a, first) = (app.clone(), app.lock(&app.ui).is_none());
            let job = tokio::spawn(async move { ui::update(&a).await });
            let _ = tokio::time::timeout(Duration::from_millis(if first { 20000 } else { 4000 }), job).await;
        }
        let build = app.lock(&app.ui).clone();
        *app.lock(&app.page) = build.clone();
        if let Some(f) = build.and_then(|b| ui::file(app, &b, "static/index.html")) {
            if let Ok(html) = tokio::fs::read_to_string(f).await {
                return reply(200, "text/html; charset=utf-8", inject(app, &html));
            }
        }
        if !app.online() {
            return reply(503, "text/html; charset=utf-8", FIRST_RUN);
        }
        // A server without the bundle (older than this app): its page as it is, still through here.
        let res = forward(app, req, None).await;
        let (parts, body) = res.into_parts();
        let html = to_bytes(body, COPY_MAX).await.unwrap_or_default();
        return reply(parts.status.as_u16(), "text/html; charset=utf-8", inject(app, &String::from_utf8_lossy(&html)));
    }
    let build = app.lock(&app.page).clone().or_else(|| app.lock(&app.ui).clone());
    let rel = if path.starts_with("/favicon") { "static/favicon.svg" } else { &path[1..] };
    if let Some(f) = build.and_then(|b| ui::file(app, &b, rel)) {
        if let Ok(data) = tokio::fs::read(&f).await {
            let t = match rel.rsplit('.').next().unwrap_or("") {
                "js" | "mjs" => "text/javascript; charset=utf-8", "css" => "text/css; charset=utf-8", "svg" => "image/svg+xml",
                "png" => "image/png", "html" => "text/html; charset=utf-8", "json" => "application/json", "woff2" => "font/woff2", _ => "application/octet-stream",
            };
            return reply(200, t, data);
        }
        return reply(404, "text/plain", "not found");
    }
    forward(app, req, None).await
}

fn inject(app: &App, html: &str) -> String {
    let at = |p: u16| format!("http://127.0.0.1:{p}");
    let v = json!({"server": app.cfg.server, "events": at(app.cfg.ports[1]), "bulk": at(app.cfg.ports[2])});
    // Before any module of the page reads its storage.
    let moved = app.lock(&app.handover).take().and_then(|h| serde_json::from_str::<Value>(&h).ok()).filter(Value::is_object)
        .map(|h| format!("(function(h){{if(h.ms_token)for(var i of Object.keys(localStorage))if(/^ms_(token|party_session|recs_feedback|route|recent_searches)/.test(i))localStorage.removeItem(i);for(var k in h)try{{localStorage.setItem(k,h[k])}}catch(e){{}}}})({});", h.to_string().replace('<', "\\u003c"))).unwrap_or_default();
    html.replacen("<head>", &format!("<head>\n<script>window.__msLocal={v};{moved}</script>"), 1)
}

const FIRST_RUN: &str = r#"<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>MusicSeeker</title></head>
<body style="background:#0a0a0f;color:#e8e8f0;font:16px sans-serif;display:grid;place-content:center;min-height:90vh;text-align:center;padding:24px">
<h2>MusicSeeker needs a connection once</h2><p>After the first start it opens offline too.</p>
<button onclick="location.reload()" style="padding:12px 24px;border:0;border-radius:10px;background:#a2e640;font:600 16px sans-serif">Try again</button>
<script>setTimeout(function(){location.reload()},8000)</script></body></html>"#;

// ── /api ──

/// JSON answers worth keeping for a time without a connection.
fn kept(path: &str) -> bool {
    path.starts_with("/api/") && !["/api/remote/", "/api/player/stream", "/api/player/mix", "/api/player/resolve", "/api/jobs", "/api/search", "/api/bpm/",
        "/api/users", "/api/admin", "/api/feedback", "/api/import/harvest", "/api/clips/", "/api/dlna", "/api/library/tracks", "/api/library/check",
        "/api/mixes/search", "/api/desk/", "/api/library/cover/", "/api/offline/"].iter().any(|p| path.starts_with(p))
}

fn copy_key(path: &str, q: &str) -> String {
    let q: Vec<&str> = q.split('&').filter(|p| !p.is_empty() && !p.starts_with("token=") && !p.starts_with("_=")).collect();
    if q.is_empty() { path.to_string() } else { format!("{path}?{}", q.join("&")) }
}

fn sub(token: &str) -> Option<String> {
    let raw = token.split('.').next()?.trim_end_matches('=');
    let v: Value = serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(raw).ok()?).ok()?;
    Some(text(&v, "sub").to_string()).filter(|s| !s.is_empty())
}

/// The server's own page in the app has a sign-in of its own, handed over at the first start. The
/// app reads this when it opens that page again (offline mode off, or it did not start).
fn signed_out(app: &App) {
    let _ = std::fs::write(app.cfg.data_dir.join("signed-out"), "");
}

/// Whoever the page is signed in as; kept so that downloads go on after a restart.
fn note_session(app: &App, bearer: &str, device: &str) {
    let Some(user) = sub(bearer) else { return };
    let mut s = app.lock(&app.session);
    if s.bearer == bearer && (device.is_empty() || s.device == device) { return; }
    let other = s.user != user || s.refused.is_some() || s.bearer.is_empty();
    let changed = !s.user.is_empty() && s.user != user;
    s.user = user.clone();
    s.bearer = bearer.into();
    s.refused = None;
    if !device.is_empty() { s.device = device.into(); }
    let dev = s.device.clone();
    drop(s);
    { let d = app.db(); d.set("", "user", &user); d.set("", "bearer", bearer); d.set("", "device", &dev); }
    if changed { *app.lock(&app.full_pass) = None; signed_out(app); }
    if other { app.files_rev.fetch_add(1, Ordering::Relaxed); app.tell(); app.resync.notify_one(); }
}

/// The server's id of a playlist made offline, once it has one.
fn real_id(app: &App, user: &str, id: &str) -> Option<String> {
    if id.starts_with(edits::NEW) { app.db().get(user, &format!("alias:{id}")) } else { None }
}

async fn api(app: &A, req: Request) -> Response {
    let (mut path, method) = (req.uri().path().to_string(), req.method().clone());
    let q = req.uri().query().unwrap_or("").to_string();
    let hs = req.headers().clone();
    let head = |n: &str| hs.get(n).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    if let Some(b) = head("authorization").strip_prefix("Bearer ") { note_session(app, b, &head("x-device-id")); }
    // Asked before anybody is signed in, the same for all.
    let user = if path == "/api/version" { String::new() } else { app.user() };
    let read = method == Method::GET || method == Method::HEAD;
    if !app.online() && app.lock(&app.session).bearer.is_empty() { return offline(); }   // signed out

    if read && path == "/api/player/stream" {
        let p = query(&q);
        let (name, artist) = (p.get("name").cloned().unwrap_or_default(), p.get("artist").cloned().unwrap_or_default());
        let bulk = head("host").ends_with(&format!(":{}", app.cfg.ports[2]));
        if let Some(r) = stored_audio(app, &user, &tkey(&name, &artist), &hs, method == Method::HEAD, bulk, p.get("quality").is_some_and(|q| q == "lossless")).await {
            return r;
        }
        if !app.online() { return offline(); }
        let mut r = forward(app, req, None).await;
        // The same address may be answered from a stored file later: the browser must not put the two together.
        r.headers_mut().insert(h::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return r;
    }

    // A playlist made offline got its real id when it was sent; the open page may still use the old one.
    if let Some((pid, act)) = edits::playlist_path(&path) {
        if let Some(real) = real_id(app, &user, pid) {
            path = edits::list_key(&real) + if act.is_empty() { "" } else { "/" } + act;
        }
    }
    let waiting = edits::playlist_path(&path).is_some_and(|(pid, _)| app.db().edit(&user, pid).is_some());

    if read {
        if let Some(cover) = path.starts_with("/api/library/cover/").then(|| app.db().copy(&user, &path)).flatten() { return reply(200, &cover.0, cover.1); }
        if waiting || !app.online() { return stored_answer(app, &user, &path, &q); }
        // Saved here and not taken by the server yet: this one is the newer.
        if path == "/api/player/queue" && app.db().get(&user, "queue_out").is_some() { return stored_answer(app, &user, &path, &q); }
        let key = copy_key(&path, &q);
        return forward_to(app, req, &path, Some((user, key))).await;
    }

    let (parts, body) = req.into_parts();
    let Ok(mut bytes) = to_bytes(body, BODY_MAX).await else { return js(413, &json!({"detail": "Too large"})) };
    let mut v: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    for k in ["playlist_id", "from_id", "to_id"] {
        if let Some(real) = real_id(app, &user, text(&v, k)) { v[k] = json!(real); bytes = v.to_string().into(); }
    }
    if method == Method::PUT && path == "/api/player/queue" {
        let d = app.db();
        let moved = auto::moved(d.copy_json(&user, auto::QUEUE).as_ref(), &v);
        d.save_copy(&user, auto::QUEUE, "application/json", &bytes, true);
        d.set(&user, "queue_out", "1");
        drop(d);
        if moved { app.auto.notify_one(); }
    }
    let mentions_waiting = waiting || ["playlist_id", "from_id", "to_id"].iter().any(|k| {
        let id = text(&v, k); !id.is_empty() && app.db().edit(&user, id).is_some() });
    if mentions_waiting || !app.online() { return offline_write(app, &user, &method, &path, &v); }

    let fresh = Request::from_parts(parts, Body::from(bytes.clone()));
    let (res, sent) = send(app, fresh, &path).await;
    match res {
        Some(r) => {
            if r.status().is_success() {
                if path == "/api/player/queue" {
                    // Unless a newer one was saved while this was on its way.
                    let d = app.db();
                    if d.copy(&user, "/api/player/queue").is_some_and(|(_, b)| b[..] == bytes[..]) { d.del(&user, "queue_out"); }
                }
                if path == "/api/library/like" || path == "/api/library/unlike" {
                    let id = text(&v, "id");
                    app.db().like_settled(&user, &if id.is_empty() { item_key(&v) } else { id.to_string() });
                }
                if (path.starts_with("/api/library/") && path != "/api/library/check") || path.starts_with("/api/clips") {
                    *app.lock(&app.wrote) = Some(std::time::Instant::now());
                    app.resync.notify_one();
                }
                if path == "/api/bpm/lookup-by-name" { return keep_bpm(app, &user, r).await; }
            }
            r
        }
        // Never left this device: as good as offline. Otherwise it may have arrived.
        None if !sent => offline_write(app, &user, &method, &path, &v),
        None => js(504, &json!({"detail": "The server did not answer"})),
    }
}

fn offline_write(app: &A, user: &str, method: &Method, path: &str, v: &Value) -> Response {
    let d = app.db();
    let r = match path {
        "/api/player/queue" if method == Method::PUT => js(200, &json!({"status": "saved"})),
        "/api/player/queue" if method == Method::DELETE => {
            d.save_json(user, path, &json!({"queue": [], "current_index": -1, "position_seconds": 0.0}));
            d.set(user, "queue_out", "1");
            js(200, &json!({"status": "cleared"}))
        }
        "/api/bpm/lookup-by-name" => {
            let all: Vec<Value> = v["tracks"].as_array().into_iter().flatten().filter_map(|t| d.track_col(user, &item_key(t), "bpm")).collect();
            js(200, &json!({"found": all.len(), "requested": v["tracks"].as_array().map_or(0, Vec::len), "truncated": false, "tracks": all}))
        }
        _ => match edits::apply(&d, user, method.as_str(), path, v) {
            Some((code, body)) => { drop(d); app.tell(); return js(code, &body); }
            None => offline(),
        },
    };
    r
}

fn playable_rows(d: &Db, user: &str, q: &str) -> Vec<Value> {
    let words: Vec<String> = q.to_lowercase().split_whitespace().map(fold).collect();
    let mut all = d.ready(user);
    all.retain(|t| { let s = fold(&format!("{} {} {}", text(t, "name"), text(t, "artist"), text(t, "album"))); words.iter().all(|w| s.contains(w)) });
    all
}
fn fold(s: impl AsRef<str>) -> String {
    use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};
    s.as_ref().to_lowercase().nfd().filter(|c| !is_combining_mark(*c)).collect()
}

/// The answer to a read without the server.
fn stored_answer(app: &A, user: &str, path: &str, q: &str) -> Response {
    let p = query(q);
    let arg = |k: &str| p.get(k).map(String::as_str).unwrap_or("");
    let key = tkey(arg("name"), arg("artist"));
    let d = app.db();
    let v = match path {
        "/api/bpm/track" => d.track_col(user, &key, "bpm"),
        "/api/desk/waveform" => d.track_col(user, &key, "wave"),
        "/api/jobs" => Some(json!({"jobs": []})),
        "/api/player/resolve-source" => d.file(user, &key).map(|_| json!({"source": "local", "raw": true})),
        "/api/library/tracks" => {
            let all = playable_rows(&d, user, arg("q"));
            let (from, n) = (arg("offset").parse().unwrap_or(0), arg("limit").parse().unwrap_or(50));
            Some(json!({"total": all.len(), "tracks": all.into_iter().skip(from).take(n).collect::<Vec<_>>()}))
        }
        "/api/search/all" => {
            let rows: Vec<Value> = playable_rows(&d, user, arg("q")).into_iter().take(40).collect();
            Some(json!({"top": rows.first(), "tracks": rows, "artists": [], "albums": [], "playlists": [], "offline": true}))
        }
        "/api/search" => {
            let (from, n) = (arg("offset").parse().unwrap_or(0), arg("limit").parse().unwrap_or(20));
            let rows = if arg("type") == "track" || arg("type").is_empty() { playable_rows(&d, user, arg("q")).into_iter().skip(from).take(n).collect() } else { vec![] };
            Some(json!({"results": rows, "query": arg("q"), "type": arg("type"), "offline": true}))
        }
        _ => None,
    };
    if let Some(v) = v { return js(200, &v); }
    if let Some(pid) = path.strip_prefix("/api/bpm/playlist/") {
        if let Some(pl) = d.copy_json(user, &edits::list_key(pid)) {
            let rows: Vec<Value> = pl["tracks"].as_array().into_iter().flatten().filter_map(|t| d.track_col(user, &item_key(t), "bpm")).collect();
            return js(200, &json!({"playlist": pl["name"], "track_count": pl["tracks"].as_array().map_or(0, Vec::len), "analyzed": rows.len(), "tracks": rows}));
        }
    }
    match d.copy(user, &copy_key(path, q)) { Some((t, b)) => reply(200, &t, b), None => offline() }
}

async fn keep_bpm(app: &A, user: &str, r: Response) -> Response {
    let (parts, body) = r.into_parts();
    let b = to_bytes(body, BODY_MAX).await.unwrap_or_default();
    if let Ok(v) = serde_json::from_slice::<Value>(&b) {
        let d = app.db();
        for t in v["tracks"].as_array().into_iter().flatten() { d.set_bpm(user, t); }
        if v.get("bpm").is_some() { d.set_bpm(user, &v); }
    }
    Response::from_parts(parts, Body::from(b))
}

/// A player keeps one address for the whole track and asks for its parts. They must all come
/// from the same bytes, so what a track started from (a stored file, or the server) stays its
/// source while it is being asked for, even when a download or another quality arrives.
pub struct Playing { from: Option<(String, String)>, at: std::time::Instant }
/// As long as the address itself is good (the stream token): a pause of hours goes on in the same bytes.
const HOLD: Duration = Duration::from_secs(6 * 3600);

fn source(app: &App, user: &str, key: &str, bulk: bool, lossless: bool, from_start: bool) -> Option<(String, String)> {
    // Who asked for lossless gets it while there is a connection, not the small automatic copy.
    let small = lossless && app.online() && app.db().automatic(user, key);
    let now = if small { None } else { app.db().file(user, key) };
    let mut all = app.lock(&app.playing);
    all.retain(|_, p| p.at.elapsed() < HOLD);
    let k = format!("{user}\u{1}{key}\u{1}{lossless}");   // another quality is another address
    if let Some(p) = all.get_mut(&k) {
        let gone = match &p.from { None => !app.online(), Some((f, _)) => !app.files_dir().join(f).exists() };
        // Its middle cannot go on from another file: the player has to load it anew, from the start.
        if !gone || (p.from.is_none() && !from_start) { p.at = std::time::Instant::now(); return p.from.clone(); }
    }
    // The prefetch takes the whole track in one request, there is nothing to hold.
    if !bulk { all.insert(k, Playing { from: now.clone(), at: std::time::Instant::now() }); }
    now
}
pub fn in_use(app: &App, file: &str) -> bool {
    app.lock(&app.playing).values().any(|p| p.at.elapsed() < HOLD && p.from.as_ref().is_some_and(|(f, _)| f == file))
}

async fn stored_audio(app: &A, user: &str, key: &str, headers: &HeaderMap, head: bool, bulk: bool, lossless: bool) -> Option<Response> {
    let from_start = headers.get(h::RANGE).and_then(|r| r.to_str().ok()).is_none_or(|r| r.trim().starts_with("bytes=0-"));
    let (file, mime) = source(app, user, key, bulk, lossless, from_start)?;
    let mut f = match tokio::fs::File::open(app.files_dir().join(&file)).await {
        Ok(f) => f,
        Err(_) => { app.db().lost(user, key); app.files_rev.fetch_add(1, Ordering::Relaxed); app.work.notify_waiters(); app.tell(); return None; }
    };
    let len = f.metadata().await.ok()?.len();
    let range = headers.get(h::RANGE).and_then(|r| r.to_str().ok()).and_then(|r| r.trim().strip_prefix("bytes=")).filter(|r| !r.contains(','));
    let span = range.map(|r| {
        let (a, b) = r.split_once('-').unwrap_or((r, ""));
        match (a.trim().parse::<u64>(), b.trim().parse::<u64>()) {
            (Ok(a), Ok(b)) => (a, b.min(len.saturating_sub(1))),
            (Ok(a), Err(_)) => (a, len.saturating_sub(1)),
            (Err(_), Ok(n)) => (len.saturating_sub(n), len.saturating_sub(1)),
            _ => (0, len.saturating_sub(1)),
        }
    });
    let mut r = Response::builder().header(h::CONTENT_TYPE, mime).header(h::ACCEPT_RANGES, "bytes").header(h::CACHE_CONTROL, "no-store").header("x-stream-source", "offline");
    let (from, n) = match span {
        Some((a, b)) if a > b || a >= len => return Some(r.status(416).header(h::CONTENT_RANGE, format!("bytes */{len}")).body(Body::empty()).unwrap()),
        Some((a, b)) => { r = r.status(206).header(h::CONTENT_RANGE, format!("bytes {a}-{b}/{len}")); (a, b - a + 1) }
        None => (0, len),
    };
    r = r.header(h::CONTENT_LENGTH, n);
    if head { return Some(r.body(Body::empty()).unwrap()); }
    f.seek(std::io::SeekFrom::Start(from)).await.ok()?;
    Some(r.body(Body::from_stream(ReaderStream::with_capacity(f.take(n), 64 * 1024))).unwrap())
}

// ── Passing on ──

async fn forward(app: &A, req: Request, keep: Option<(String, String)>) -> Response {
    let p = req.uri().path().to_string();
    forward_to(app, req, &p, keep).await
}

async fn forward_to(app: &A, req: Request, path: &str, keep: Option<(String, String)>) -> Response {
    let (q, orig) = (req.uri().query().unwrap_or("").to_string(), path.to_string());
    // Not right after a write: the stored answer is from before it.
    let written = path.starts_with("/api/library/") && app.lock(&app.wrote).is_some_and(|t| t.elapsed().as_secs() < 120);
    let has_copy = !written && keep.as_ref().is_some_and(|(u, k)| kept(path) && app.db().copy(u, k).is_some());
    let wait = Duration::from_secs(if has_copy { 8 } else { 3600 });
    let res = tokio::time::timeout(wait, send(app, req, path)).await.unwrap_or((None, true)).0;
    let Some((user, key)) = keep else { return res.unwrap_or_else(offline) };
    match res {
        Some(r) if r.status().is_server_error() && has_copy => stored_answer(app, &user, &orig, &q),
        Some(r) if r.status() == StatusCode::OK && orig.starts_with("/api/bpm/") => keep_bpm(app, &user, r).await,
        Some(r) if r.status() == StatusCode::OK && kept(&orig) && r.headers().get(h::CONTENT_TYPE).is_some_and(|t| t.as_bytes().starts_with(b"application/json")) => {
            let (parts, body) = r.into_parts();
            match to_bytes(body, COPY_MAX).await {
                Ok(mut b) => {
                    let d = app.db();
                    if orig == edits::LISTS && d.pending(&user) > 0 {
                        if let Ok(mut v) = serde_json::from_slice::<Value>(&b) { edits::with_unsent(&d, &user, &mut v); b = v.to_string().into(); }
                    }
                    // Changed here while the answer was on its way: it is from before that.
                    let busy = edits::playlist_path(&orig).is_some_and(|(p, _)| d.edit(&user, p).is_some()) || (orig == edits::LIKES && !d.likes_out(&user).is_empty());
                    if busy && d.copy(&user, &key).is_some() { drop(d); return stored_answer(app, &user, &orig, &q); }
                    // The queue of a restart without a connection is the one last saved here.
                    if !(orig == "/api/player/queue" && d.get(&user, "queue_out").is_some()) { d.save_copy(&user, &key, "application/json", &b, orig == "/api/player/queue"); }
                    let mut parts = parts;
                    parts.headers.remove(h::CONTENT_LENGTH);
                    Response::from_parts(parts, Body::from(b))
                }
                Err(_) if has_copy => stored_answer(app, &user, &orig, &q),
                Err(_) => js(502, &json!({"detail": "The answer was cut short"})),
            }
        }
        Some(r) => r,
        None => stored_answer(app, &user, &orig, &q),
    }
}

/// (answer, did the request reach the network)
async fn send(app: &A, req: Request, path: &str) -> (Option<Response>, bool) {
    let (parts, body) = req.into_parts();
    let q = parts.uri.query().map(|q| format!("?{q}")).unwrap_or_default();
    let mut hs = HeaderMap::new();
    for (k, v) in &parts.headers {
        if ![h::HOST, h::COOKIE, h::CONNECTION, h::ORIGIN, h::REFERER, h::ACCEPT_ENCODING, h::CONTENT_LENGTH, h::TRANSFER_ENCODING, h::UPGRADE].contains(k) { hs.append(k.clone(), v.clone()); }
    }
    let audio = path.contains("stream") || path.contains("/audio");
    if audio { hs.insert(h::ACCEPT_ENCODING, HeaderValue::from_static("identity")); }
    let Ok(body) = to_bytes(body, BODY_MAX).await else { return (None, false) };
    let mut r = app.http.request(parts.method.clone(), format!("{}{path}{q}", app.cfg.server)).headers(hs);
    if !body.is_empty() { r = r.body(body); }
    match r.send().await {
        Ok(res) => {
            if matches!(res.status().as_u16(), 502..=504 | 520..=530) { app.kick.notify_one(); }
            if let Some(t) = res.headers().get("x-refresh-token").and_then(|t| t.to_str().ok()) {
                // A late answer must not bring back somebody who signed out meanwhile.
                let same = { let s = app.lock(&app.session); !s.bearer.is_empty() && sub(t).is_some_and(|u| u == s.user) };
                if same { note_session(app, t, ""); }
            }
            let mut out = Response::builder().status(res.status());
            for (k, v) in res.headers() {
                if ![h::CONNECTION, h::TRANSFER_ENCODING, h::SET_COOKIE, h::ALT_SVC, h::STRICT_TRANSPORT_SECURITY].contains(k) { out = out.header(k, v); }
            }
            (Some(out.body(Body::from_stream(res.bytes_stream().map_err(std::io::Error::other))).unwrap()), true)
        }
        Err(e) => { app.kick.notify_one(); (None, !e.is_connect()) }
    }
}

// ── The app's own calls ──

async fn local(app: &A, path: &str, req: Request) -> Response {
    let post = req.method() == Method::POST;
    if path == "/__local/events" {
        let rx = app.changed.subscribe();
        let a = app.clone();
        let s = futures_util::stream::unfold((rx, a, true), |(mut rx, a, first)| async move {
            if !first {
                // A line now and then: a page that went away is noticed.
                let _ = tokio::time::timeout(Duration::from_secs(20), rx.changed()).await;
                tokio::time::sleep(Duration::from_millis(250)).await;
                rx.borrow_and_update();
            }
            Some((Ok::<_, std::io::Error>(Bytes::from(format!("data: {}\n\n", a.status()))), (rx, a, false)))
        });
        return reply(200, "text/event-stream", Body::from_stream(s.boxed()));
    }
    let v: Value = if post { to_bytes(req.into_body(), BODY_MAX).await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null) } else { Value::Null };
    let user = app.user();
    match (post, path) {
        (false, "/__local/status") => return js(200, &app.status()),
        (false, "/__local/files") => {
            let rows: Vec<Value> = app.db().ready(&user).iter().map(|t| json!([text(t, "name"), text(t, "artist")])).collect();
            return js(200, &json!({"files": app.files_rev.load(Ordering::Relaxed), "tracks": rows}));
        }
        (true, "/__local/pin") => {
            let (kind, id) = (text(&v, "kind"), text(&v, "id"));
            let real = real_id(app, &user, id);
            let id = real.as_deref().unwrap_or(id);
            if user.is_empty() || id.is_empty() || !["playlist", "album", "track", "liked"].contains(&kind) { return js(400, &json!({"detail": "Bad pin"})); }
            let quality = match text(&v, "quality") { q @ ("mp3" | "original") => q.to_string(), _ => text(&app.settings(), "quality").to_string() };
            let mut d = app.db();
            let _ = d.pin(&user, kind, id, text(&v, "name"), &quality);
            if let Some(t) = v["tracks"].as_array() { let _ = d.set_pin_tracks(&user, kind, id, t); }
            let _ = d.refresh_wanted(&user);
            d.retry_all(&user);
            drop(d);
            app.resync.notify_one();
        }
        (true, "/__local/unpin") => {
            let _ = app.db().unpin(&user, text(&v, "kind"), text(&v, "id"));
            sync::purge(app, &user);
        }
        (true, "/__local/settings") => {
            let mut s = app.settings();
            for (k, x) in v.as_object().into_iter().flatten() { if s.get(k).is_some() { s[k] = x.clone(); } }
            { let mut d = app.db(); d.set("", "settings", &s.to_string()); if let Some(on) = s["opus"].as_bool() { d.plays_opus(on); } let _ = d.refresh_wanted(&user); }
            auto::refresh(app, &user);
            sync::purge(app, &user);
            app.resync.notify_one();
        }
        (true, "/__local/played") => {
            if user.is_empty() || text(&v, "name").is_empty() { return js(400, &json!({"detail": "Bad track"})); }
            app.db().note_played(&user, &v, crate::db::now());
            app.auto.notify_one();
        }
        (true, "/__local/clear-auto") => auto::clear(app, &user),
        (true, "/__local/offline") => {
            let on = v["on"].as_bool().unwrap_or(false);
            app.forced.store(on, Ordering::Relaxed);
            app.db().set("", "forced", if on { "1" } else { "0" });
            // Back: what was changed goes out before the page reads anything again.
            if !on { app.reachable.store(false, Ordering::Relaxed); app.kick.notify_one(); }
        }
        (true, "/__local/net") => { app.lock(&app.session).net = text(&v, "type").into(); app.kick.notify_one(); }
        (true, "/__local/retry") => { app.lock(&app.session).refused = None; app.db().retry_all(&user); app.resync.notify_one(); app.kick.notify_one(); }
        (true, "/__local/seen") => app.lock(&app.notices).clear(),
        (true, "/__local/logout") => {
            app.lock(&app.session).bearer.clear();
            signed_out(app);
            app.db().del("", "bearer");
        }
        _ => return js(404, &json!({"detail": "?"})),
    }
    app.work.notify_waiters();
    app.tell();
    js(200, &app.status())
}

//! MusicSeeker's local server. The app opens http://127.0.0.1:<port>/ instead of the real server:
//! the page comes from a stored copy, offline files from the disk, everything else is passed on.
//! See docs/offline-app.md.
pub mod auto;
pub mod db;
pub mod edits;
mod http;
mod sync;
mod ui;

use db::Db;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::sync::{watch, Notify};

#[derive(Clone, Debug)]
pub struct Config {
    pub data_dir: PathBuf,
    /// e.g. https://musicseeker.example.org
    pub server: String,
    /// page + API + decks, event streams, prefetch. A browser opens six connections to one
    /// origin; the event streams and the prefetch would use them up.
    pub ports: [u16; 3],
}

#[derive(Default)]
pub(crate) struct Session {
    pub user: String,
    pub bearer: String,
    pub device: String,
    /// "wifi" | "cellular" | "" as the page reports it
    pub net: String,
    /// The server refused this sign-in; asked again after a while.
    pub refused: Option<std::time::Instant>,
}

pub struct App {
    pub cfg: Config,
    pub(crate) secret: String,
    db: Mutex<Db>,
    pub(crate) http: reqwest::Client,
    pub(crate) session: Mutex<Session>,
    pub(crate) reachable: AtomicBool,
    pub(crate) probed: AtomicBool,
    pub(crate) forced: AtomicBool,
    pub(crate) kick: Notify,
    pub(crate) work: Notify,
    pub(crate) resync: Notify,
    pub(crate) auto: Notify,
    pub(crate) changed: watch::Sender<u64>,
    pub(crate) files_rev: AtomicU64,
    pub(crate) active: Mutex<HashMap<String, (u64, u64)>>,
    /// What a track is being played from, see http::source.
    pub(crate) playing: Mutex<HashMap<String, http::Playing>>,
    pub(crate) problem: Mutex<String>,
    pub(crate) notices: Mutex<Vec<String>>,
    pub(crate) ui: Mutex<Option<String>>,
    /// The build the open page came from: its modules must not come from a newer one.
    pub(crate) page: Mutex<Option<String>>,
    pub(crate) ui_busy: tokio::sync::Mutex<()>,
    pub(crate) flushing: tokio::sync::Mutex<()>,
    /// The last library write that went through here: older stored answers do not stand in for it.
    pub(crate) wrote: Mutex<Option<std::time::Instant>>,
    /// The last pass over every playlist, not only the marked ones.
    pub(crate) full_pass: Mutex<Option<std::time::Instant>>,
    /// What the page of the real server kept in the browser, for the next page opened here.
    pub(crate) handover: Mutex<Option<String>>,
}

pub const DEFAULTS: &str = r#"{"quality":"mp3","wifi_only":true,"max_gb":0,"auto_gb":5}"#;

impl App {
    pub(crate) fn db(&self) -> MutexGuard<'_, Db> {
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub(crate) fn user(&self) -> String {
        self.lock(&self.session).user.clone()
    }
    pub(crate) fn lock<'a, T>(&self, m: &'a Mutex<T>) -> MutexGuard<'a, T> {
        m.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn online(&self) -> bool {
        self.reachable.load(Ordering::Relaxed) && !self.forced.load(Ordering::Relaxed)
    }
    pub(crate) fn tell(&self) {
        self.changed.send_modify(|n| *n += 1);
    }
    pub(crate) fn settings(&self) -> Value {
        let mut v: Value = serde_json::from_str(DEFAULTS).unwrap_or_default();
        v["opus"] = (auto::quality() == "opus").into();
        if let Some(saved) = self.db().get("", "settings").and_then(|s| serde_json::from_str::<Value>(&s).ok()) {
            for (k, x) in saved.as_object().into_iter().flatten() { v[k] = x.clone(); }
        }
        v
    }
    pub(crate) fn files_dir(&self) -> PathBuf {
        self.cfg.data_dir.join("files")
    }
    /// `state`: a JSON object of localStorage entries.
    pub fn hand_over(&self, state: String) {
        // The server's page was in use: a queue still waiting here is the older one.
        if state.trim() != "{}" { self.db().del_all("queue_out"); }
        *self.lock(&self.handover) = Some(state);
    }
    pub fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.cfg.ports[0])
    }
    /// Where the app's window goes first: sets the cookie every other request needs.
    pub fn enter_url(&self, query: &str) -> String {
        format!("{}/__local/enter?k={}&{}", self.origin(), self.secret, query)
    }
    pub(crate) fn status(&self) -> Value {
        let user = self.user();
        let (pins, used, pending) = { let d = self.db(); (d.pin_status(&user), d.used(&user), d.pending(&user)) };
        let active: Vec<Value> = self.lock(&self.active).iter()
            .map(|(k, (got, all))| json!({"name": k.split('\u{1}').nth(1).unwrap_or(""), "got": got, "size": all})).collect();
        json!({
            "online": self.online(), "forced": self.forced.load(Ordering::Relaxed), "user": user, "server": self.cfg.server,
            "settings": self.settings(), "small": self.db().small, "pins": pins, "bytes": used, "free": fs4::available_space(&self.cfg.data_dir).unwrap_or(0),
            "active": active, "problem": self.lock(&self.problem).clone(), "pending": pending,
            "notices": self.lock(&self.notices).clone(), "files": self.files_rev.load(Ordering::Relaxed), "ui": self.lock(&self.ui).clone(),
        })
    }
}

/// The server on threads of its own; dropping it frees the ports.
pub struct Running {
    pub app: Arc<App>,
    rt: Option<tokio::runtime::Runtime>,
}
impl Running {
    /// Not from async code.
    pub fn start(cfg: Config) -> Result<Running, String> {
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().thread_name("ms-local").build().map_err(|e| e.to_string())?;
        let app = rt.block_on(start(cfg))?;
        Ok(Running { app, rt: Some(rt) })
    }
}
impl Drop for Running {
    fn drop(&mut self) {
        if let Some(rt) = self.rt.take() { rt.shutdown_timeout(std::time::Duration::from_secs(2)); }
    }
}

/// Bind the ports and serve in the background. Fails when a port is taken (a second copy of
/// the app): the caller then opens the real server directly.
pub async fn start(cfg: Config) -> Result<Arc<App>, String> {
    let e = |what: &str, e: &dyn std::fmt::Display| format!("{what}: {e}");
    let mut listeners = vec![];
    for p in cfg.ports {
        // A copy of the app that is just closing still holds them for a moment.
        let mut tries = 0;
        listeners.push(loop {
            match tokio::net::TcpListener::bind(("127.0.0.1", p)).await {
                Ok(l) => break l,
                Err(_) if tries < 6 => { tries += 1; tokio::time::sleep(std::time::Duration::from_millis(250)).await; }
                Err(x) => return Err(e("port", &x)),
            }
        });
    }
    std::fs::create_dir_all(cfg.data_dir.join("files")).map_err(|x| e("data folder", &x))?;
    // The database holds the sign-in.
    #[cfg(unix)]
    { use std::os::unix::fs::PermissionsExt; let _ = std::fs::set_permissions(&cfg.data_dir, std::fs::Permissions::from_mode(0o700)); }
    let db = Db::open(&cfg.data_dir.join("offline.db")).map_err(|x| e("database", &x))?;
    // Another server is another library: nothing stored for the old one applies.
    if db.get("", "server").is_some_and(|s| s != cfg.server) {
        let _ = db.c.execute_batch("DELETE FROM kv WHERE key<>'secret' AND key<>'settings'; DELETE FROM copies; DELETE FROM pins; DELETE FROM pin_tracks; DELETE FROM tracks; DELETE FROM recent; DELETE FROM seen; DELETE FROM likes_out; DELETE FROM edits;");
        let _ = std::fs::remove_dir_all(cfg.data_dir.join("ui"));
    }
    db.set("", "server", &cfg.server);
    let secret = db.get("", "secret").unwrap_or_else(|| { let s = edits::new_op() + &edits::new_op(); db.set("", "secret", &s); s });
    let session = Session {
        user: db.get("", "user").unwrap_or_default(), bearer: db.get("", "bearer").unwrap_or_default(),
        device: db.get("", "device").unwrap_or_default(), ..Default::default()
    };
    let forced = db.get("", "forced").as_deref() == Some("1");
    let http = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(6))
        .redirect(reqwest::redirect::Policy::none())
        // After sleep or another network the old connection is dead without a word.
        .http2_keep_alive_interval(std::time::Duration::from_secs(20))
        .http2_keep_alive_timeout(std::time::Duration::from_secs(8))
        .http2_keep_alive_while_idle(true)
        .pool_idle_timeout(std::time::Duration::from_secs(60))
        .user_agent("MusicSeekerApp")
        .build().map_err(|x| e("client", &x))?;
    let app = Arc::new(App {
        secret, db: Mutex::new(db), http, session: Mutex::new(session), reachable: AtomicBool::new(true), probed: AtomicBool::new(false),
        forced: AtomicBool::new(forced), kick: Notify::new(), work: Notify::new(), resync: Notify::new(), auto: Notify::new(), changed: watch::channel(0).0,
        files_rev: AtomicU64::new(1), active: Default::default(), playing: Default::default(), problem: Default::default(), notices: Default::default(),
        ui: Mutex::new(ui::current(&cfg.data_dir)), page: Default::default(), ui_busy: Default::default(), flushing: Default::default(), wrote: Default::default(), full_pass: Default::default(), handover: Default::default(), cfg,
    });
    sync::sweep(&app, true);
    let router = http::router(app.clone());
    for l in listeners {
        let r = router.clone();
        tokio::spawn(async move { let _ = axum::serve(l, r).await; });
    }
    tokio::spawn(sync::watch_server(app.clone()));
    tokio::spawn(sync::keep_lists(app.clone()));
    tokio::spawn(sync::download(app.clone()));
    tokio::spawn(sync::download(app.clone()));
    tokio::spawn(auto::follow(app.clone()));
    tokio::spawn(sync::describe(app.clone()));
    Ok(app)
}

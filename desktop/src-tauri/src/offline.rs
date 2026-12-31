//! Offline mode: the app opens its own local server (desktop/local-server) instead of the
//! real one. Everything here has the same way out: when anything is wrong, the app opens the
//! server directly, exactly as it did before there was an offline mode.
use std::sync::Mutex;
use tauri::Manager;

/// One per process. On Android the activity can be made again while the process lives on, and
/// the ports would still be taken by the first one.
static RUNNING: Mutex<Option<ms_local::Running>> = Mutex::new(None);
static PROBLEM: Mutex<String> = Mutex::new(String::new());

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<std::path::PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("offline"))
}

/// "off" is a file, so that it is known before any page loads.
fn off_file<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<std::path::PathBuf> {
    dir(app).map(|d| d.join("off"))
}

/// Fixed, because a page's own storage belongs to its address, port included. Another set for
/// the trial app, which runs beside the regular one.
fn ports<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> [u16; 3] {
    let first = if app.config().identifier == "org.hanaktech.musicseeker" { 47620 } else { 47640 };
    [first, first + 1, first + 2]
}

/// The address to open for `server`: the local one, or None = the server itself. The very first
/// time it is the server, whose page then hands its settings and sign-in over (`offline_handover`).
pub fn start_url<R: tauri::Runtime>(app: &tauri::AppHandle<R>, server: &str, query: &str) -> Option<String> {
    let base = dir(app)?;
    let ready = std::fs::read_to_string(base.join("server")).is_ok_and(|s| s.trim() == server);
    if off_file(app)?.exists() || !ready { return None; }
    open(app, server, None).map(|r| r.enter_url(query))
}

struct Opened(String);
impl Opened {
    fn enter_url(&self, query: &str) -> String { self.0.replace("{query}", query) }
}

fn open<R: tauri::Runtime>(app: &tauri::AppHandle<R>, server: &str, handover: Option<String>) -> Option<Opened> {
    let mut run = lock(&RUNNING);
    if run.as_ref().is_some_and(|r| r.app.cfg.server != server) { *run = None; }
    if run.is_none() {
        let cfg = ms_local::Config { data_dir: dir(app)?, server: server.to_string(), ports: ports(app) };
        match ms_local::Running::start(cfg) {
            Ok(r) => *run = Some(r),
            Err(e) => {
                eprintln!("MusicSeeker: no offline mode: {e}");
                *lock(&PROBLEM) = e;
                return None;
            }
        }
    }
    lock(&PROBLEM).clear();
    let r = run.as_ref()?;
    if let Some(h) = handover { r.app.hand_over(h); }
    crate::grant_ipc(app, "offline", &r.app.origin());
    Some(Opened(r.app.enter_url("{query}")))
}

/// "on", "off", or why it could not start.
#[tauri::command]
pub fn offline_mode<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> String {
    let problem = lock(&PROBLEM).clone();
    if off_file(&app).is_none_or(|f| f.exists()) { "off".into() } else if problem.is_empty() { "on".into() } else { problem }
}

/// The server's page gives what it keeps in the browser (settings, sign-in, this device's name)
/// to the local one, which has another address and would start empty; then the app moves there.
#[tauri::command]
pub fn offline_handover<R: tauri::Runtime>(app: tauri::AppHandle<R>, state: String) -> Result<(), String> {
    let server = crate::server_url(&app);
    let base = dir(&app).ok_or("No data folder")?;
    if off_file(&app).is_none_or(|f| f.exists()) { return Err("Offline mode is off".into()); }
    let opened = open(&app, &server, Some(state)).ok_or_else(|| lock(&PROBLEM).clone())?;
    std::fs::write(base.join("server"), &server).map_err(|e| e.to_string())?;
    crate::show_main(&app, &opened.enter_url(&crate::version_query(&app)))
}

/// Off: the app opens the server directly from now on; the stored music stays where it is.
#[tauri::command]
pub fn set_offline_mode<R: tauri::Runtime>(app: tauri::AppHandle<R>, on: bool) -> Result<(), String> {
    let file = off_file(&app).ok_or("No data folder")?;
    if on {
        let _ = std::fs::remove_file(&file);
    } else {
        if let Some(d) = file.parent() { std::fs::create_dir_all(d).map_err(|e| e.to_string())?; }
        std::fs::write(&file, "").map_err(|e| e.to_string())?;
    }
    let server = crate::server_url(&app);
    crate::open_main_window(&app, &server)?;
    if !on { *lock(&RUNNING) = None; }
    Ok(())
}

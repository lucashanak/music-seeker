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

/// Every server address has its own music and its own unsent changes: another one typed in must
/// not throw them away.
fn folder(server: &str) -> String {
    let host = server.split_once("://").map_or(server, |(_, h)| h);
    host.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' }).collect::<String>().trim_matches('.').to_string()
}

/// "off" is a file, so that it is known before any page loads.
fn off_file<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<std::path::PathBuf> {
    dir(app).map(|d| d.join("off"))
}

/// Fixed, because a page's own storage belongs to its address, port included. Another set for
/// the trial app, which runs beside the regular one.
/// Below 32768: from there up the system lends ports to outgoing connections, and one of these
/// would be taken now and then.
fn ports<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> [u16; 3] {
    let first = if app.config().identifier == "org.hanaktech.musicseeker" { 17620 } else { 17640 };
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

/// Somebody signed out on the local page: the server's page must not open as them.
pub fn direct_query<R: tauri::Runtime>(app: &tauri::AppHandle<R>, server: &str) -> &'static str {
    let Some(mark) = dir(app).map(|d| d.join(folder(server)).join("signed-out")) else { return "" };
    // The mark stays until the page says it has dropped the sign-in: it may not load at all.
    if mark.exists() { "&ms_signed_out=1" } else { "" }
}

/// `local`: the server's page has dropped the sign-in that ended on the local one. Otherwise
/// somebody signed out on the server's page: the local one must not open as them, so the next
/// sign-in is handed over whole.
#[tauri::command]
pub fn offline_signed_out<R: tauri::Runtime>(app: tauri::AppHandle<R>, local: bool) {
    let Some(base) = dir(&app) else { return };
    let _ = std::fs::remove_file(if local { base.join(folder(&crate::server_url(&app))).join("signed-out") } else { base.join("server") });
}

struct Opened(String);
impl Opened {
    fn enter_url(&self, query: &str) -> String { self.0.replace("{query}", query) }
}

fn open<R: tauri::Runtime>(app: &tauri::AppHandle<R>, server: &str, handover: Option<String>) -> Option<Opened> {
    let mut run = lock(&RUNNING);
    if run.as_ref().is_some_and(|r| r.app.cfg.server != server) { *run = None; }
    if run.is_none() {
        let cfg = ms_local::Config { data_dir: dir(app)?.join(folder(server)), server: server.to_string(), ports: ports(app) };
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
    let whole = state.trim() != "{}";
    // The page thinks it has handed over, but the local side last belonged to another server or sign-in.
    if !whole && !std::fs::read_to_string(base.join("server")).is_ok_and(|s| s.trim() == server) { return Err("send all".into()); }
    let opened = open(&app, &server, Some(state)).ok_or_else(|| lock(&PROBLEM).clone())?;
    std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    std::fs::write(base.join("server"), &server).map_err(|e| e.to_string())?;
    if whole { let _ = std::fs::remove_file(base.join(folder(&server)).join("signed-out")); }
    crate::show_main(&app, &opened.enter_url(&crate::version_query(&app)))
}

/// Off: the app opens the server directly from now on; the stored music stays where it is.
#[tauri::command]
pub fn set_offline_mode<R: tauri::Runtime>(app: tauri::AppHandle<R>, on: bool) -> Result<(), String> {
    let file = off_file(&app).ok_or("No data folder")?;
    lock(&PROBLEM).clear();
    if on && !file.exists() {
        // "Try again" after a failed start: nothing was switched, the local side is the newer.
    } else if on {
        let _ = std::fs::remove_file(&file);
        // The server's page was in use meanwhile, perhaps by somebody else: it hands over again.
        if let Some(d) = file.parent() { let _ = std::fs::remove_file(d.join("server")); }
    } else {
        if let Some(d) = file.parent() { std::fs::create_dir_all(d).map_err(|e| e.to_string())?; }
        std::fs::write(&file, "").map_err(|e| e.to_string())?;
    }
    let server = crate::server_url(&app);
    crate::open_main_window(&app, &server)?;
    if !on { *lock(&RUNNING) = None; }
    Ok(())
}

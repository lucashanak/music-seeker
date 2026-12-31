//! The page's own files: one bundle per server build, unpacked beside the old one and switched by
//! name. A page never sees a mix of two builds.
use crate::App;
use sha2::{Digest, Sha256};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

fn root(data: &Path) -> PathBuf {
    data.join("ui")
}
pub fn current(data: &Path) -> Option<String> {
    let b = std::fs::read_to_string(root(data).join("current")).ok()?.trim().to_string();
    root(data).join(&b).join("static/index.html").is_file().then_some(b)
}
pub fn file(app: &App, build: &str, rel: &str) -> Option<PathBuf> {
    let rel = Path::new(rel.trim_start_matches('/'));
    if !rel.components().all(|c| matches!(c, Component::Normal(_))) { return None; }
    Some(root(&app.cfg.data_dir).join(build).join(rel))
}

/// Fetch the server's build if it is another one. Ok(true) = a new one is in place.
pub async fn update(app: &App) -> Result<bool, String> {
    let _one = app.ui_busy.lock().await;
    let s = |e: reqwest::Error| e.to_string();
    let m: serde_json::Value = app.http.get(format!("{}/api/offline/ui-manifest", app.cfg.server)).timeout(Duration::from_secs(8))
        .send().await.map_err(s)?.error_for_status().map_err(s)?.json().await.map_err(s)?;
    let build = crate::db::text(&m, "build").to_string();
    if build.is_empty() || !build.chars().all(|c| c.is_ascii_alphanumeric()) { return Err("no build".into()); }
    if app.lock(&app.ui).as_deref() == Some(build.as_str()) { return Ok(false); }
    let data = app.http.get(format!("{}/api/offline/ui-bundle", app.cfg.server)).timeout(Duration::from_secs(60))
        .send().await.map_err(s)?.error_for_status().map_err(s)?.bytes().await.map_err(s)?;
    let sum: String = Sha256::digest(&data).iter().map(|b| format!("{b:02x}")).collect();
    if sum != crate::db::text(&m, "sha256") { return Err("bundle damaged".into()); }
    let base = root(&app.cfg.data_dir);
    let (dir, b2) = (base.clone(), build.clone());
    tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        let part = dir.join("part");
        let _ = std::fs::remove_dir_all(&part);
        std::fs::create_dir_all(&part)?;
        tar::Archive::new(flate2::read::GzDecoder::new(&data[..])).unpack(&part)?;   // refuses paths outside
        // On the disk for good before it counts: a power cut must not leave a half page.
        let mut todo = vec![part.clone()];
        while let Some(d) = todo.pop() {
            for f in std::fs::read_dir(d)?.flatten() {
                if f.path().is_dir() { todo.push(f.path()); } else { std::fs::OpenOptions::new().append(true).open(f.path())?.sync_all()?; }
            }
        }
        let _ = std::fs::remove_dir_all(dir.join(&b2));
        std::fs::rename(&part, dir.join(&b2))?;
        std::fs::write(dir.join("current.new"), &b2)?;
        std::fs::OpenOptions::new().append(true).open(dir.join("current.new"))?.sync_all()?;
        std::fs::rename(dir.join("current.new"), dir.join("current"))
    }).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    let old = app.lock(&app.ui).replace(build.clone());
    // The previous build stays: a page opened from it still loads modules on demand.
    if let Ok(all) = std::fs::read_dir(&base) {
        for d in all.flatten().filter(|d| d.path().is_dir()) {
            let n = d.file_name().to_string_lossy().to_string();
            if n != build && Some(&n) != old.as_ref() { let _ = std::fs::remove_dir_all(d.path()); }
        }
    }
    Ok(true)
}

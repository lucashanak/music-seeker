//! In-app update of the desktop builds: fetch the file of the latest release, compare its
//! SHA-256 with the one GitHub publishes, put it in place and start the new version.
//!
//! The page passes nothing that decides what is installed: any origin holding IPC can call the
//! commands, so the file, its address and its checksum come from the project's release here.
//! Downloading is curl's job; macOS and Linux both have it.

use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const API: &str = "https://api.github.com/repos/lucashanak/music-seeker/releases/latest";
const FILES: &str = "https://github.com/lucashanak/music-seeker/releases/download/";

#[derive(Debug, PartialEq)]
pub struct Asset {
    pub url: String,
    pub size: u64,
    pub sha256: String,
}

/// One install at a time: the strip and the buttons in Settings can both ask.
static RUNNING: AtomicBool = AtomicBool::new(false);

pub struct Running;

impl Running {
    pub fn start() -> Result<Self, String> {
        if RUNNING.swap(true, Ordering::SeqCst) {
            return Err("An update is already being installed".into());
        }
        Ok(Running)
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::SeqCst);
    }
}

/// The file `name` in GitHub's description of a release. Without a published checksum there is
/// nothing to compare the download with, so that is an error, not a reason to skip the check.
pub fn find_asset(json: &str, name: &str) -> Result<Asset, String> {
    let rel: serde_json::Value =
        serde_json::from_str(json).map_err(|e| format!("GitHub's answer is not readable: {e}"))?;
    let asset = rel["assets"]
        .as_array()
        .and_then(|all| all.iter().find(|a| a["name"] == name))
        .ok_or_else(|| format!("The release has no {name} yet, try again in a few minutes"))?;
    let url = asset["browser_download_url"].as_str().unwrap_or_default();
    if !url.starts_with(FILES) {
        return Err("The release points outside the project's files".into());
    }
    let sha256 = asset["digest"]
        .as_str()
        .and_then(|d| d.strip_prefix("sha256:"))
        .filter(|h| h.len() == 64)
        .ok_or("The release has no checksum to verify the download")?;
    Ok(Asset {
        url: url.into(),
        size: asset["size"].as_u64().unwrap_or(0),
        sha256: sha256.to_lowercase(),
    })
}

pub fn sha256_of(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    Ok(Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect())
}

fn mb(bytes: u64) -> String {
    format!("{:.1}", bytes as f64 / 1_048_576.0)
}

/// Downloads `name` of the latest release to `dest`. `progress` gets a percentage below 100 and
/// a text for the user. A file that fails the check does not stay on the disk.
pub fn fetch(name: &str, dest: &Path, progress: &dyn Fn(u8, &str)) -> Result<(), String> {
    let out = Command::new("curl")
        .args(["-fsSL", "--max-time", "30", "-H", "User-Agent: MusicSeeker", API])
        .output()
        .map_err(|e| format!("Cannot run curl: {e}"))?;
    if !out.status.success() {
        return Err(format!("GitHub is not reachable: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    let asset = find_asset(&String::from_utf8_lossy(&out.stdout), name)?;
    let done = download(&asset, dest, progress);
    if done.is_err() {
        let _ = fs::remove_file(dest);
    }
    done
}

pub fn download(asset: &Asset, dest: &Path, progress: &dyn Fn(u8, &str)) -> Result<(), String> {
    let _ = fs::remove_file(dest);
    // A dead connection must end: under 1 kB/s for 30 s is one.
    let mut curl = Command::new("curl")
        .args(["-fsSL", "--connect-timeout", "20", "--speed-limit", "1000", "--speed-time", "30", "-o"])
        .arg(dest)
        .arg(&asset.url)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Cannot run curl: {e}"))?;
    while curl.try_wait().map_err(|e| e.to_string())?.is_none() {
        let have = fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
        let pct = if asset.size > 0 { (have * 100 / asset.size).min(99) } else { 0 };
        progress(pct as u8, &format!("Downloading {} / {} MB", mb(have), mb(asset.size)));
        std::thread::sleep(Duration::from_millis(250));
    }
    let out = curl.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!("Download failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    if sha256_of(dest)? != asset.sha256 {
        return Err("The download is damaged (checksum mismatch)".into());
    }
    progress(99, "Installing…");
    Ok(())
}

/// The app now in place and the one it replaced, still on the disk.
#[derive(Debug, PartialEq)]
pub struct Installed {
    pub app: PathBuf,
    pub replaced: Option<PathBuf>,
}

/// The installed app `exe` runs from. An app opened straight from the DMG, or one macOS runs from
/// a hidden read-only copy (translocation), belongs in /Applications.
pub fn installed_app(exe: &Path) -> PathBuf {
    exe.ancestors()
        .find(|p| p.extension().is_some_and(|x| x == "app"))
        .filter(|p| !p.starts_with("/Volumes") && !p.to_string_lossy().contains("/AppTranslocation/"))
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("/Applications/MusicSeeker.app"))
}

/// Puts `bundle` in place of `app`: copied beside the old app first, swapped by two renames
/// only when the copy is whole, so any failure leaves the old app in its place. The replaced one
/// is left to `relaunch_script`, for this process still runs from it.
pub fn swap_bundle(
    bundle: &Path,
    app: &Path,
    copy: &dyn Fn(&Path, &Path) -> Result<(), String>,
) -> Result<Installed, String> {
    // Names of this run only: a leftover that cannot be removed must not block every later update.
    let beside = |what: &str| PathBuf::from(format!("{}.{what}-{}", app.display(), std::process::id()));
    let (fresh, old) = (beside("new"), beside("old"));
    if let Err(e) = copy(bundle, &fresh) {
        let _ = fs::remove_dir_all(&fresh);
        return Err(format!("Copy failed: {e}"));
    }
    let replacing = app.exists();
    if replacing {
        if let Err(e) = fs::rename(app, &old) {
            let _ = fs::remove_dir_all(&fresh);
            return Err(format!("Cannot replace {}: {e}", app.display()));
        }
    }
    if let Err(e) = fs::rename(&fresh, app) {
        if replacing && fs::rename(&old, app).is_err() {
            return Err(format!("Install failed, the previous app is in {}", old.display()));
        }
        let _ = fs::remove_dir_all(&fresh);
        return Err(format!("Cannot put the new app in place: {e}"));
    }
    Ok(Installed { app: app.to_path_buf(), replaced: replacing.then_some(old) })
}

pub fn quoted(path: &Path) -> String {
    format!("'{}'", path.to_string_lossy().replace('\'', "'\\''"))
}

/// Waits for process `pid` to end, removes the replaced app and runs `start`.
pub fn relaunch_script(pid: u32, replaced: Option<&Path>, start: &str) -> String {
    let remove = replaced.map(|p| format!("rm -rf {}\n", quoted(p))).unwrap_or_default();
    format!("#!/bin/bash\nwhile kill -0 {pid} 2>/dev/null; do sleep 0.5; done\n{remove}{start}\n")
}

pub fn relaunch(dir: &Path, script: &str) -> Result<(), String> {
    // The files of the update go with the script; bash holds the open script until it ends.
    let script = script.replacen("done\n", &format!("done\nrm -rf {}\n", quoted(dir)), 1);
    let file = dir.join("relaunch.sh");
    fs::write(&file, script).map_err(|e| e.to_string())?;
    Command::new("/bin/bash")
        .arg(&file)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not schedule the restart: {e}"))
}

/// A new directory only this user can enter: /tmp is shared on Linux, and what lies here is run.
pub fn work_dir() -> Result<PathBuf, String> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("musicseeker-update-{}-{now}", std::process::id()));
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ms-update-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn bundle(at: &Path, text: &str) -> PathBuf {
        fs::create_dir_all(at).unwrap();
        fs::write(at.join("bin"), text).unwrap();
        at.to_path_buf()
    }

    fn copy(from: &Path, to: &Path) -> Result<(), String> {
        fs::create_dir_all(to).map_err(|e| e.to_string())?;
        fs::copy(from.join("bin"), to.join("bin")).map(|_| ()).map_err(|e| e.to_string())
    }

    fn release(url: &str, digest: &str) -> String {
        format!(r#"{{"assets":[{{"name":"a","browser_download_url":"{url}","size":5,"digest":{digest}}}]}}"#)
    }

    #[test]
    fn asset_needs_a_checksum_and_the_projects_address() {
        let good = format!("\"sha256:{}\"", "a".repeat(64));
        let ours = format!("{FILES}v1/a");
        assert_eq!(find_asset(&release(&ours, &good), "a").unwrap().size, 5);
        assert!(find_asset(&release(&ours, &good), "b").unwrap_err().contains("no b yet"));
        assert!(find_asset(&release(&ours, "null"), "a").unwrap_err().contains("checksum"));
        assert!(find_asset(&release("https://evil.example/a", &good), "a").is_err());
        assert!(find_asset("<html>", "a").is_err());
    }

    #[test]
    fn download_is_checked() {
        let d = dir("download");
        fs::write(d.join("src"), "hello").unwrap();
        let url = format!("file://{}", d.join("src").display());
        let right = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
        let asset = |sha: &str| Asset { url: url.clone(), size: 5, sha256: sha.into() };
        assert_eq!(download(&asset(right), &d.join("out"), &|_, _| {}), Ok(()));
        let bad = download(&asset(&"0".repeat(64)), &d.join("out"), &|_, _| {});
        assert!(bad.unwrap_err().contains("checksum"));
        let gone = Asset { url: format!("{url}-none"), size: 5, sha256: right.into() };
        assert!(download(&gone, &d.join("out"), &|_, _| {}).unwrap_err().contains("Download failed"));
    }

    #[test]
    fn swap_replaces_and_keeps_the_old_one_for_the_script() {
        let d = dir("swap");
        let apps = d.join("Applications");
        bundle(&apps.join("M.app"), "old");
        let new = bundle(&d.join("dmg/M.app"), "new");
        let done = swap_bundle(&new, &apps.join("M.app"), &copy).unwrap();
        assert_eq!(fs::read_to_string(done.app.join("bin")).unwrap(), "new");
        assert_eq!(fs::read_to_string(done.replaced.unwrap().join("bin")).unwrap(), "old");
        assert_eq!(fs::read_dir(&apps).unwrap().count(), 2);
    }

    #[test]
    fn failed_copy_leaves_the_old_app() {
        let d = dir("failed");
        let apps = d.join("Applications");
        bundle(&apps.join("M.app"), "old");
        let new = bundle(&d.join("dmg/M.app"), "new");
        let half = |from: &Path, to: &Path| copy(from, to).and(Err("disk full".to_string()));
        assert!(swap_bundle(&new, &apps.join("M.app"), &half).unwrap_err().contains("disk full"));
        assert_eq!(fs::read_to_string(apps.join("M.app/bin")).unwrap(), "old");
        assert_eq!(fs::read_dir(&apps).unwrap().count(), 1);
    }

    #[test]
    fn the_app_is_updated_where_it_lives() {
        let of = |p: &str| installed_app(Path::new(p)).display().to_string();
        let usual = "/Applications/MusicSeeker.app";
        assert_eq!(of("/Users/x/Applications/M.app/Contents/MacOS/m"), "/Users/x/Applications/M.app");
        assert_eq!(of("/Volumes/MusicSeeker/MusicSeeker.app/Contents/MacOS/m"), usual);
        assert_eq!(of("/private/var/folders/a/AppTranslocation/B/d/MusicSeeker.app/Contents/MacOS/m"), usual);
        assert_eq!(of("/work/target/debug/music-seeker"), usual);
    }

    #[test]
    fn restart_waits_removes_the_old_app_and_cleans_up() {
        let d = dir("restart");
        let (work, old) = (d.join("work"), bundle(&d.join("M.app.old"), "old"));
        fs::create_dir_all(&work).unwrap();
        let mut running = Command::new("sleep").arg("1").spawn().unwrap();
        let start = format!("touch {}", quoted(&d.join("started")));
        relaunch(&work, &relaunch_script(running.id(), Some(&old), &start)).unwrap();
        std::thread::sleep(Duration::from_millis(400));
        assert!(old.exists() && !d.join("started").exists());
        running.wait().unwrap();
        std::thread::sleep(Duration::from_millis(1500));
        assert!(d.join("started").exists() && !old.exists() && !work.exists());
    }

    #[test]
    fn script_quotes_paths() {
        let s = relaunch_script(7, Some(Path::new("/A/it's.old")), "open '/A/x'");
        assert!(s.contains("kill -0 7 ") && s.contains(r"rm -rf '/A/it'\''s.old'") && s.ends_with("open '/A/x'\n"));
    }

    #[test]
    fn one_install_at_a_time() {
        let first = Running::start().unwrap();
        assert!(Running::start().is_err());
        drop(first);
        assert!(Running::start().is_ok());
    }
}

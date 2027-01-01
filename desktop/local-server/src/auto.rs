//! Automatic offline: what the app keeps on the device without being told. In this order, until
//! its space is used up: the tracks about to play, the ones played often and lately, newly liked
//! and newly downloaded ones, and what is here already. Anything marked by hand comes first and
//! is never touched.
use crate::db::{item_key, now, text, Db, AUTO_KIND};
use crate::{edits, sync, App};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

const MB: i64 = 1024 * 1024;
/// Never fills the device further than this.
pub const KEEP_FREE: i64 = 2048 * MB;
const AHEAD: usize = 50;
const FRESH: usize = 50;
pub const QUEUE: &str = "/api/player/queue";
pub const NEWEST: &str = "/api/library/tracks?offset=0&limit=100";
/// The small quality. Opus only where the web view is Chromium: some WebKits say they play it and then do not.
/// MS_AUTO_OPUS is for the tests, which open the page of `ms-local` in Chromium.
pub fn quality() -> &'static str {
    if cfg!(target_os = "android") || std::env::var_os("MS_AUTO_OPUS").is_some() { "opus" } else { "mp3" }
}

fn is_track(t: &Value) -> bool {
    !text(t, "name").is_empty() && text(t, "mix_url").is_empty() && matches!(text(t, "type"), "" | "track")
}

/// The saved queue from the playing track on, in the order it will play.
pub fn upcoming(q: &Value, n: usize) -> Vec<Value> {
    let Some(rows) = q["queue"].as_array() else { return vec![] };
    let at = q["current_index"].as_i64().unwrap_or(-1).max(0) as usize;
    let order: Vec<usize> = match q["shuffle_order"]["tail"].as_array() {
        Some(tail) => std::iter::once(at).chain(tail.iter().filter_map(|i| i.as_u64().map(|i| i as usize))).collect(),
        None => (at..rows.len()).collect(),
    };
    order.into_iter().filter_map(|i| rows.get(i)).filter(|t| is_track(t)).take(n).cloned().collect()
}

/// Newly liked and newly downloaded, newest first.
pub fn fresh(likes: &Value, newest: &Value, since: i64, n: usize) -> Vec<Value> {
    let mut all: Vec<(i64, &Value)> = vec![];
    for v in [likes, newest] {
        let mut some: Vec<(i64, &Value)> = v["tracks"].as_array().into_iter().flatten().filter(|t| is_track(t))
            .map(|t| (t["added"].as_f64().unwrap_or(0.0) as i64, t)).filter(|(t, _)| *t > since).collect();
        some.sort_by_key(|(t, _)| -t);
        all.extend(some.into_iter().take(n));
    }
    all.sort_by_key(|(t, _)| -t);
    all.into_iter().map(|(_, t)| t.clone()).collect()
}

/// The most it can be: a compact original comes as it is, up to 320k.
fn guess(t: &Value, quality: &str) -> i64 {
    let (flat, per_ms) = if quality == "original" { (35 * MB, 120) } else { (10 * MB, 41) };
    match t["duration_ms"].as_f64() { Some(ms) if ms > 0.0 => ms as i64 * per_ms, _ => flat }
}

/// What is known about a track: bytes on the disk (0 = not here), bytes it had when it was here
/// before, and whether the library was without it lately.
#[derive(Default, Clone, Copy, Debug)]
pub struct Known { pub here: i64, pub was: i64, pub absent: bool }

/// Walks `tiers` in order. A stored track stays while the better ones and it fit into `room`;
/// one that is not here is wanted if it would fit the same way, but takes nothing from those
/// stored: they go only once it has really arrived. So nothing is lost for a download that
/// fails, and what was let go for space is not fetched right back.
pub fn choose(tiers: &[Vec<Value>], known: &HashMap<String, Known>, marked: &HashMap<String, bool>, room: i64) -> Vec<Value> {
    let (mut stored, mut coming, mut seen, mut out) = (0, 0, HashSet::new(), vec![]);
    for t in tiers.iter().flatten() {
        let key = item_key(t);
        if marked.contains_key(&key) || seen.contains(&key) { continue; }
        let k = known.get(&key).copied().unwrap_or_default();
        // A row that says the library has it may still follow one that does not.
        if k.here == 0 && k.absent && t["owned"] != true { continue; }
        seen.insert(key);
        if k.here > 0 {
            if stored + k.here > room { continue; }
            stored += k.here;
        } else {
            let cost = if k.was > 0 { k.was } else { guess(t, "") };
            if stored + coming + cost > room { continue; }
            coming += cost;
        }
        out.push(t.clone());
    }
    out
}

/// Bytes the automatic part may take. Marked music still to come takes its place only when it can
/// come (`can_load`): without that, stored tracks would go for nothing.
pub fn room(d: &Db, user: &str, auto_gb: f64, max_gb: f64, free: i64, can_load: bool) -> i64 {
    let (known, marked) = (d.known(user), d.marked(user));
    let (mut have, mut missing) = (0, 0);
    for (key, original) in &marked {
        let k = known.get(key).copied().unwrap_or_default();
        if k.here > 0 { have += k.here } else if can_load && !k.absent { missing += guess(&Value::Null, if *original { "original" } else { "" }) }
    }
    let gb = |n: f64| (n * 1024.0) as i64 * MB;
    let mut r = gb(auto_gb).min(d.used(user) - have + free - KEEP_FREE - missing);
    if max_gb > 0.0 { r = r.min(gb(max_gb) - have - missing - 50 * MB); }
    r.max(0)
}

pub fn refresh(app: &App, user: &str) {
    if user.is_empty() { return; }
    let s = app.settings();
    let num = |k: &str| s[k].as_f64().unwrap_or(0.0);
    let can_load = app.online() && !sync::metered(app);
    let Ok(free) = fs4::available_space(&app.cfg.data_dir) else { return };
    let mut d = app.db();
    if num("auto_gb") <= 0.0 {
        if d.pins(user).iter().any(|p| p.kind == AUTO_KIND) { let _ = d.unpin(user, AUTO_KIND, AUTO_KIND); }
        return;
    }
    let since = d.get(user, "auto_since").and_then(|s| s.parse().ok()).unwrap_or(0);
    let json = |k: &str| d.copy_json(user, k).unwrap_or(Value::Null);
    let known = d.known(user);
    let here = d.auto_rows(user).into_iter().filter(|t| known.get(&item_key(t)).is_some_and(|k| k.here > 0)).collect();
    let tiers = [upcoming(&json(QUEUE), AHEAD), d.played(user, now()), fresh(&json(edits::LIKES), &json(NEWEST), since, FRESH), here];
    let room = room(&d, user, num("auto_gb"), num("max_gb"), free as i64, can_load);
    let rows = choose(&tiers, &known, &d.marked(user), room);
    let _ = d.set_auto(user, quality(), &rows);
}

/// Did the saved queue change, or only the place in the playing track?
pub fn moved(old: Option<&Value>, new: &Value) -> bool {
    old.is_none_or(|o| ["queue", "current_index", "shuffle_order"].iter().any(|k| o[*k] != new[*k]))
}

/// Everything automatic goes, and what it was chosen by with it: it starts again from what plays next.
pub fn clear(app: &App, user: &str) {
    { let d = app.db(); d.forget_played(user); d.set(user, "auto_since", &now().to_string()); let _ = d.unpin(user, AUTO_KIND, AUTO_KIND); }
    sync::purge(app, user);
}

/// The queue moved on, a track was heard, or one arrived.
pub async fn follow(app: Arc<App>) {
    loop {
        app.auto.notified().await;
        tokio::time::sleep(Duration::from_secs(4)).await;
        let user = app.user();
        refresh(&app, &user);
        sync::purge(&app, &user);
        app.work.notify_waiters();
        app.tell();
    }
}

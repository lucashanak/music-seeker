//! Everything the app remembers, in one SQLite file. All rows belong to an account.
use crate::auto::Known;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use unicode_normalization::UnicodeNormalization;

/// A track that left a pinned list keeps its file this long (an undo, a bad answer).
pub const PURGE_AFTER: i64 = 24 * 3600;
/// Priorities from here on belong to what the app keeps by itself (auto.rs): after everything marked.
pub const AUTO: i64 = 1_000_000;
pub const AUTO_KIND: &str = "recent";
const ABSENT_FOR: i64 = 24 * 3600;
const HALF_LIFE: f64 = 30.0 * 86400.0;
const COPIES_MAX: i64 = 80 * 1024 * 1024;

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn plain(s: &str) -> String {
    let s = if s.contains('&') {
        s.replace("&quot;", "\"").replace("&#39;", "'").replace("&#x27;", "'")
            .replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
    } else {
        s.to_string()
    };
    s.nfc().collect::<String>().trim().to_lowercase()
}

/// One spelling per track, the way the stream endpoint names it: artist + title.
pub fn tkey(name: &str, artist: &str) -> String {
    format!("{}\u{1}{}", plain(artist), plain(name))
}

pub fn item_key(t: &Value) -> String {
    tkey(text(t, "name"), text(t, "artist"))
}

pub fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn faded(score: f64, then: i64, at: i64) -> f64 {
    score * 0.5f64.powf((at - then).max(0) as f64 / HALF_LIFE)
}

pub struct Db {
    pub c: Connection,
    /// What the small quality ("mp3" in the marks) really is on this device.
    pub small: &'static str,
}

#[derive(Debug, Clone)]
pub struct Job {
    pub key: String,
    pub name: String,
    pub artist: String,
    pub want: String,
    pub image: String,
    pub tries: i64,
    pub auto: bool,
}

#[derive(Debug, Clone)]
pub struct Pin {
    pub kind: String,
    pub id: String,
    pub name: String,
    pub quality: String,
    pub gone: i64,
}

#[derive(Debug, Clone)]
pub struct Edit {
    pub pid: String,
    pub op: String,
    pub base: Value,
    pub details: Value,
    pub created: bool,
    pub deleted: bool,
    pub rev: i64,
    /// {"body", "rev"} of what was sent and not confirmed yet: repeated exactly as it was,
    /// so a lost answer costs nothing; what changed since goes in the next one.
    pub sent: Value,
}

type R<T> = rusqlite::Result<T>;

impl Db {
    pub fn open(path: &Path) -> R<Db> {
        let c = Connection::open(path)?;
        c.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
             CREATE TABLE IF NOT EXISTS kv(user TEXT, key TEXT, val TEXT, PRIMARY KEY(user,key));
             CREATE TABLE IF NOT EXISTS copies(user TEXT, key TEXT, ctype TEXT, body BLOB, keep INT, at INT,
                 PRIMARY KEY(user,key));
             CREATE TABLE IF NOT EXISTS pins(user TEXT, kind TEXT, id TEXT, name TEXT, quality TEXT, at INT,
                 gone INT DEFAULT 0, gone_at INT DEFAULT 0, PRIMARY KEY(user,kind,id));
             CREATE TABLE IF NOT EXISTS pin_tracks(user TEXT, kind TEXT, id TEXT, pos INT, tkey TEXT, item TEXT,
                 PRIMARY KEY(user,kind,id,pos));
             CREATE TABLE IF NOT EXISTS tracks(user TEXT, tkey TEXT, item TEXT, want TEXT, prio INT DEFAULT 0,
                 file TEXT, quality TEXT, mime TEXT, size INT DEFAULT 0, bpm TEXT, wave TEXT, meta INT DEFAULT 0, meta_tries INT DEFAULT 0, meta_next INT DEFAULT 0,
                 tries INT DEFAULT 0, next_try INT DEFAULT 0, error TEXT DEFAULT '', unref_at INT,
                 PRIMARY KEY(user,tkey));
             CREATE TABLE IF NOT EXISTS recent(user TEXT, tkey TEXT, item TEXT, at INT, PRIMARY KEY(user,tkey));
             CREATE TABLE IF NOT EXISTS seen(user TEXT, tkey TEXT, size INT DEFAULT 0, absent_at INT DEFAULT 0, PRIMARY KEY(user,tkey));
             CREATE TABLE IF NOT EXISTS likes_out(user TEXT, key TEXT, liked INT, body TEXT, at INT,
                 PRIMARY KEY(user,key));
             CREATE TABLE IF NOT EXISTS edits(user TEXT, pid TEXT, op TEXT, base TEXT, details TEXT, created INT,
                 deleted INT, rev INT DEFAULT 0, at INT, sent TEXT DEFAULT 'null', PRIMARY KEY(user,pid));",
        )?;
        // Since automatic offline: how often a track was played. Rows from before it were written for prefetched tracks as well.
        let _ = c.execute("ALTER TABLE recent ADD COLUMN score REAL DEFAULT 0.3", []);
        let mut d = Db { c, small: crate::auto::quality() };
        let saved = d.get("", "settings").and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
        if let Some(on) = saved.and_then(|s| s["opus"].as_bool()) { d.plays_opus(on); }
        Ok(d)
    }
    pub fn plays_opus(&mut self, on: bool) {
        self.small = if on { "opus" } else { "mp3" };
    }

    // ── small values ──
    pub fn get(&self, user: &str, key: &str) -> Option<String> {
        self.c.query_row("SELECT val FROM kv WHERE user=? AND key=?", [user, key], |r| r.get(0)).optional().ok().flatten()
    }
    pub fn set(&self, user: &str, key: &str, val: &str) {
        let _ = self.c.execute("INSERT OR REPLACE INTO kv VALUES(?,?,?)", [user, key, val]);
    }
    pub fn del_all(&self, key: &str) {
        let _ = self.c.execute("DELETE FROM kv WHERE key=?", [key]);
    }
    pub fn del(&self, user: &str, key: &str) {
        let _ = self.c.execute("DELETE FROM kv WHERE user=? AND key=?", [user, key]);
    }

    // ── last good answers ──
    pub fn copy(&self, user: &str, key: &str) -> Option<(String, Vec<u8>)> {
        self.c.query_row("SELECT ctype, body FROM copies WHERE user=? AND key=?", [user, key], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional().ok().flatten()
    }
    pub fn copy_at(&self, user: &str, key: &str) -> i64 {
        self.c.query_row("SELECT at FROM copies WHERE user=? AND key=?", [user, key], |r| r.get(0)).unwrap_or(0)
    }
    pub fn copy_json(&self, user: &str, key: &str) -> Option<Value> {
        serde_json::from_slice(&self.copy(user, key)?.1).ok()
    }
    pub fn save_copy(&self, user: &str, key: &str, ctype: &str, body: &[u8], keep: bool) {
        let _ = self.c.execute("INSERT OR REPLACE INTO copies VALUES(?,?,?,?,?,?)",
            params![user, key, ctype, body, keep, now()]);
    }
    pub fn save_json(&self, user: &str, key: &str, v: &Value) {
        self.save_copy(user, key, "application/json", v.to_string().as_bytes(), false);
    }
    pub fn trim_copies(&self) {
        let total: i64 = self.c.query_row("SELECT COALESCE(SUM(LENGTH(body)),0) FROM copies WHERE keep=0", [], |r| r.get(0)).unwrap_or(0);
        if total > COPIES_MAX {
            let _ = self.c.execute(
                "DELETE FROM copies WHERE keep=0 AND key NOT LIKE '/api/library/%' AND at < (SELECT at FROM copies WHERE keep=0 ORDER BY at LIMIT 1 OFFSET (SELECT COUNT(*)/3 FROM copies WHERE keep=0))", []);
        }
    }

    // ── pins ──
    pub fn pins(&self, user: &str) -> Vec<Pin> {
        let mut q = match self.c.prepare("SELECT kind,id,name,quality,gone FROM pins WHERE user=? ORDER BY at") { Ok(q) => q, Err(_) => return vec![] };
        q.query_map([user], |r| Ok(Pin { kind: r.get(0)?, id: r.get(1)?, name: r.get(2)?, quality: r.get(3)?, gone: r.get(4)? }))
            .map(|rows| rows.flatten().collect()).unwrap_or_default()
    }
    pub fn pin(&self, user: &str, kind: &str, id: &str, name: &str, quality: &str) -> R<()> {
        self.c.execute(
            "INSERT INTO pins(user,kind,id,name,quality,at) VALUES(?,?,?,?,?,?)
             ON CONFLICT(user,kind,id) DO UPDATE SET name=excluded.name, quality=excluded.quality",
            params![user, kind, id, name, quality, now()])?;
        Ok(())
    }
    pub fn rename_pin(&self, user: &str, kind: &str, id: &str, name: &str) {
        let _ = self.c.execute("UPDATE pins SET name=? WHERE user=? AND kind=? AND id=?", [name, user, kind, id]);
    }
    /// Unpinned by hand: what nothing else holds goes at the next purge, without the grace.
    pub fn unpin(&self, user: &str, kind: &str, id: &str) -> R<()> {
        let held: Vec<String> = {
            let mut q = self.c.prepare("SELECT tkey FROM pin_tracks WHERE user=? AND kind=? AND id=?")?;
            let rows = q.query_map([user, kind, id], |r| r.get(0))?.flatten().collect();
            rows
        };
        self.c.execute("DELETE FROM pins WHERE user=? AND kind=? AND id=?", [user, kind, id])?;
        self.c.execute("DELETE FROM pin_tracks WHERE user=? AND kind=? AND id=?", [user, kind, id])?;
        self.refresh_wanted(user)?;
        for k in held {
            self.c.execute("UPDATE tracks SET unref_at=1 WHERE user=? AND tkey=? AND unref_at IS NOT NULL", [user, k.as_str()])?;
        }
        Ok(())
    }
    pub fn set_pin_tracks(&mut self, user: &str, kind: &str, id: &str, items: &[Value]) -> R<()> {
        let tx = self.c.transaction()?;
        // Unpinned while its list was being read: it must not come back.
        if tx.query_row("SELECT COUNT(*) FROM pins WHERE user=? AND kind=? AND id=?", [user, kind, id], |r| r.get::<_, i64>(0))? == 0 { return Ok(()); }
        tx.execute("DELETE FROM pin_tracks WHERE user=? AND kind=? AND id=?", [user, kind, id])?;
        for (i, t) in items.iter().enumerate() {
            tx.execute("INSERT INTO pin_tracks VALUES(?,?,?,?,?,?)",
                params![user, kind, id, i as i64, item_key(t), t.to_string()])?;
        }
        tx.execute("UPDATE pins SET gone=0, gone_at=0 WHERE user=? AND kind=? AND id=?", [user, kind, id])?;
        tx.commit()
    }
    /// The server says the playlist is not there. Believed only after three answers over a day:
    /// one bad answer must not throw away gigabytes.
    pub fn pin_gone(&self, user: &str, kind: &str, id: &str) -> bool {
        let _ = self.c.execute("UPDATE pins SET gone=gone+1, gone_at=CASE gone WHEN 0 THEN ? ELSE gone_at END WHERE user=? AND kind=? AND id=?",
            params![now(), user, kind, id]);
        self.c.query_row("SELECT gone>=3 AND gone_at<? FROM pins WHERE user=? AND kind=? AND id=?",
            params![now() - PURGE_AFTER, user, kind, id], |r| r.get(0)).unwrap_or(false)
    }

    /// Bring `tracks` in line with the pins: which tracks, in which quality, near ones first.
    pub fn refresh_wanted(&self, user: &str) -> R<()> {
        let mut wanted: Vec<(String, String, String, bool)> = vec![];
        let mut at = std::collections::HashMap::new();
        {
            let mut q = self.c.prepare(
                "SELECT t.tkey, t.item, p.quality, p.kind='recent' FROM pin_tracks t JOIN pins p USING(user,kind,id) WHERE t.user=? ORDER BY p.kind='recent', p.at, t.pos")?;
            for row in q.query_map([user], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, bool>(3)?)))? {
                let (k, item, quality, auto) = row?;
                match at.get(&k) {
                    None => { at.insert(k.clone(), wanted.len()); wanted.push((k, item, quality, auto)); }
                    Some(&i) => { let w: &mut (String, String, String, bool) = &mut wanted[i]; if quality == "original" { w.2 = quality; } }
                }
            }
        }
        self.c.execute_batch("SAVEPOINT want")?;
        let done = (|| -> R<()> {
            self.c.execute("UPDATE tracks SET unref_at=COALESCE(unref_at,?) WHERE user=?", params![now(), user])?;
            for (i, (k, item, quality, auto)) in wanted.iter().enumerate() {
                // An MP3 from before Opus is replaced this way: it plays until the new file is here.
                let quality = if quality == "original" { "original" } else { self.small };
                self.c.execute(
                    "INSERT INTO tracks(user,tkey,item,want,prio) VALUES(?,?,?,?,?)
                     ON CONFLICT(user,tkey) DO UPDATE SET item=excluded.item, unref_at=NULL,
                       meta=CASE WHEN prio>=1000000 AND excluded.prio<1000000 THEN 0 ELSE meta END, prio=excluded.prio,
                       tries=CASE WHEN want<>excluded.want THEN 0 ELSE tries END,
                       next_try=CASE WHEN want<>excluded.want THEN 0 ELSE next_try END, want=excluded.want",
                    params![user, k, item, quality, i as i64 + if *auto { AUTO } else { 0 }])?;
            }
            // Not on the way any more and nothing on disk: forget it.
            self.c.execute("DELETE FROM tracks WHERE user=? AND unref_at IS NOT NULL AND file IS NULL", [user])?;
            Ok(())
        })();
        self.c.execute_batch(if done.is_ok() { "RELEASE want" } else { "ROLLBACK TO want; RELEASE want" })?;
        done
    }
    /// Rows whose files may go now; the caller deletes the files.
    pub fn purge(&self, user: &str) -> Vec<String> {
        let before = now() - PURGE_AFTER;
        let files: Vec<String> = self.c.prepare("SELECT file FROM tracks WHERE user=? AND unref_at IS NOT NULL AND unref_at<? AND file IS NOT NULL")
            .and_then(|mut q| q.query_map(params![user, before], |r| r.get(0)).map(|r| r.flatten().collect())).unwrap_or_default();
        let _ = self.c.execute("DELETE FROM tracks WHERE user=? AND unref_at IS NOT NULL AND unref_at<?", params![user, before]);
        files
    }
    pub fn all_files(&self) -> Vec<String> {
        self.c.prepare("SELECT file FROM tracks WHERE file IS NOT NULL")
            .and_then(|mut q| q.query_map([], |r| r.get(0)).map(|r| r.flatten().collect())).unwrap_or_default()
    }

    // ── tracks ──
    pub fn next_jobs(&self, user: &str, n: usize) -> Vec<Job> {
        self.c.prepare("SELECT tkey,item,want,tries,prio FROM tracks WHERE user=? AND unref_at IS NULL AND (file IS NULL OR quality<>want) AND next_try<=? ORDER BY prio>=1000000, file IS NOT NULL, prio LIMIT ?")
            .and_then(|mut q| q.query_map(params![user, now(), n as i64], |r| {
                let item: Value = serde_json::from_str(&r.get::<_, String>(1)?).unwrap_or(Value::Null);
                Ok(Job { key: r.get(0)?, name: text(&item, "name").into(), artist: text(&item, "artist").into(),
                    want: r.get(2)?, image: text(&item, "image").into(), tries: r.get(3)?, auto: r.get::<_, i64>(4)? >= AUTO })
            }).map(|r| r.flatten().collect())).unwrap_or_default()
    }
    pub fn job_failed(&self, user: &str, key: &str, error: &str, wait: i64) {
        let _ = self.c.execute("UPDATE tracks SET tries=tries+1, error=?, next_try=? WHERE user=? AND tkey=?",
            params![error, now() + wait, user, key]);
    }
    pub fn retry_all(&self, user: &str) {
        let _ = self.c.execute("UPDATE tracks SET next_try=0, tries=0, meta_next=0, meta_tries=0 WHERE user=?", [user]);
    }
    /// The connection is back: what only waited for it goes on at once.
    pub fn reconnected(&self, user: &str) {
        let _ = self.c.execute("UPDATE tracks SET next_try=0, tries=0 WHERE user=? AND error='connection'", [user]);
    }
    /// Returns the file that may go now: the one this replaces, or this one if nobody wants it.
    pub fn job_done(&self, user: &str, key: &str, file: &str, quality: &str, mime: &str, size: i64) -> Option<String> {
        let old: Option<String> = self.c.query_row("SELECT file FROM tracks WHERE user=? AND tkey=?", [user, key], |r| r.get(0)).optional().ok().flatten().flatten();
        let n = self.c.execute("UPDATE tracks SET file=?, quality=?, mime=?, size=?, error='', tries=0, next_try=0 WHERE user=? AND tkey=?",
            params![file, quality, mime, size, user, key]).unwrap_or(0);
        let _ = self.c.execute("INSERT OR REPLACE INTO seen(user,tkey,size) VALUES(?,?,?)", params![user, key, size]);
        if n == 0 { return Some(file.to_string()); }   // unpinned while it was coming
        old.filter(|o| o != file)
    }
    pub fn file(&self, user: &str, key: &str) -> Option<(String, String)> {
        self.c.query_row("SELECT file,mime FROM tracks WHERE user=? AND tkey=? AND file IS NOT NULL", [user, key], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional().ok().flatten()
    }
    /// A file that is not on the disk any more is fetched again.
    pub fn lost(&self, user: &str, key: &str) {
        let _ = self.c.execute("UPDATE tracks SET file=NULL, size=0, next_try=0 WHERE user=? AND tkey=?", [user, key]);
    }
    pub fn track_col(&self, user: &str, key: &str, col: &str) -> Option<Value> {
        let sql = match col { "bpm" => "SELECT bpm FROM tracks WHERE user=? AND tkey=?", _ => "SELECT wave FROM tracks WHERE user=? AND tkey=?" };
        let s: Option<String> = self.c.query_row(sql, [user, key], |r| r.get(0)).optional().ok().flatten().flatten();
        serde_json::from_str(&s?).ok()
    }
    pub fn set_bpm(&self, user: &str, entry: &Value) {
        if entry.get("bpm").is_some_and(|b| !b.is_null()) {
            let _ = self.c.execute("UPDATE tracks SET bpm=? WHERE user=? AND tkey=?", [&entry.to_string(), user, &item_key(entry)]);
        }
    }
    pub fn set_wave(&self, user: &str, key: &str, wave: &str) {
        let _ = self.c.execute("UPDATE tracks SET wave=? WHERE user=? AND tkey=?", [wave, user, key]);
    }
    pub fn next_meta(&self, user: &str) -> Option<Job> {
        self.c.query_row("SELECT tkey,item,want,tries,prio FROM tracks WHERE user=? AND file IS NOT NULL AND unref_at IS NULL AND meta=0 AND meta_next<=? ORDER BY prio LIMIT 1", params![user, now()], |r| {
            let item: Value = serde_json::from_str(&r.get::<_, String>(1)?).unwrap_or(Value::Null);
            Ok(Job { key: r.get(0)?, name: text(&item, "name").into(), artist: text(&item, "artist").into(),
                want: r.get(2)?, image: text(&item, "image").into(), tries: r.get(3)?, auto: r.get::<_, i64>(4)? >= AUTO })
        }).optional().ok().flatten()
    }
    /// One that keeps failing must not hold up the others.
    pub fn meta_failed(&self, user: &str, key: &str) {
        let _ = self.c.execute("UPDATE tracks SET meta_next=?+CASE meta_tries WHEN 0 THEN 60 WHEN 1 THEN 600 WHEN 2 THEN 3600 ELSE 21600 END, meta_tries=meta_tries+1 WHERE user=? AND tkey=?", params![now(), user, key]);
    }
    pub fn meta_done(&self, user: &str, key: &str) {
        let _ = self.c.execute("UPDATE tracks SET meta=1 WHERE user=? AND tkey=?", [user, key]);
    }
    /// Everything playable without a connection, in pin order.
    pub fn ready(&self, user: &str) -> Vec<Value> {
        self.c.prepare("SELECT item FROM tracks WHERE user=? AND file IS NOT NULL ORDER BY prio")
            .and_then(|mut q| q.query_map([user], |r| r.get::<_, String>(0)).map(|r| r.flatten().filter_map(|s| serde_json::from_str(&s).ok()).collect()))
            .unwrap_or_default()
    }
    pub fn used(&self, user: &str) -> i64 {
        self.c.query_row("SELECT COALESCE(SUM(size),0) FROM tracks WHERE user=?", [user], |r| r.get(0)).unwrap_or(0)
    }
    pub fn pin_status(&self, user: &str) -> Vec<Value> {
        self.c.prepare(
            "SELECT p.kind,p.id,p.name,p.quality,COUNT(DISTINCT x.tkey),COUNT(DISTINCT CASE WHEN t.file IS NOT NULL THEN x.tkey END),
                COUNT(DISTINCT CASE WHEN t.file IS NULL AND t.tries>0 THEN x.tkey END),
                COALESCE((SELECT SUM(size) FROM tracks s WHERE s.user=p.user AND s.tkey IN (SELECT tkey FROM pin_tracks y WHERE y.user=p.user AND y.kind=p.kind AND y.id=p.id)),0),
                COALESCE((SELECT error FROM tracks s WHERE s.user=p.user AND s.file IS NULL AND s.error<>'' AND s.tkey IN (SELECT tkey FROM pin_tracks y WHERE y.user=p.user AND y.kind=p.kind AND y.id=p.id) LIMIT 1),''),
                COUNT(DISTINCT CASE WHEN t.file IS NOT NULL AND t.quality<>t.want THEN x.tkey END)
             FROM pins p LEFT JOIN pin_tracks x USING(user,kind,id) LEFT JOIN tracks t ON t.user=x.user AND t.tkey=x.tkey
             WHERE p.user=? GROUP BY p.kind,p.id ORDER BY p.at")
            .and_then(|mut q| q.query_map([user], |r| Ok(json!({
                "kind": r.get::<_, String>(0)?, "id": r.get::<_, String>(1)?, "name": r.get::<_, String>(2)?,
                "quality": r.get::<_, String>(3)?, "total": r.get::<_, i64>(4)?, "ready": r.get::<_, i64>(5)?,
                "failed": r.get::<_, i64>(6)?, "bytes": r.get::<_, i64>(7)?, "error": r.get::<_, String>(8)?,
                "converting": r.get::<_, i64>(9)? }))).map(|r| r.flatten().collect())).unwrap_or_default()
    }

    // ── what was listened to ──
    /// Heard for a while (the page says so, not every request for a stream). A play counts half after 30 days.
    pub fn note_played(&self, user: &str, item: &Value, at: i64) {
        let k = item_key(item);
        let old: Option<(f64, i64)> = self.c.query_row("SELECT score, at FROM recent WHERE user=? AND tkey=?", [user, k.as_str()], |r| Ok((r.get(0)?, r.get(1)?))).optional().ok().flatten();
        let score = 1.0 + old.map_or(0.0, |(s, t)| faded(s, t, at));
        let _ = self.c.execute("INSERT OR REPLACE INTO recent(user,tkey,item,at,score) VALUES(?,?,?,?,?)", params![user, k, item.to_string(), at, score]);
        let _ = self.c.execute("DELETE FROM recent WHERE user=? AND at < (SELECT at FROM recent WHERE user=? ORDER BY at DESC LIMIT 1 OFFSET 3000)", [user, user]);
    }
    /// Most and latest played first.
    pub fn played(&self, user: &str, at: i64) -> Vec<Value> {
        let mut rows: Vec<(f64, String)> = self.c.prepare("SELECT score, at, item FROM recent WHERE user=? ORDER BY at DESC")
            .and_then(|mut q| q.query_map([user], |r| Ok((faded(r.get(0)?, r.get(1)?, at), r.get(2)?))).map(|r| r.flatten().collect())).unwrap_or_default();
        rows.sort_by(|a, b| b.0.total_cmp(&a.0));
        rows.into_iter().filter_map(|(_, s)| serde_json::from_str(&s).ok()).collect()
    }
    pub fn forget_played(&self, user: &str) {
        let _ = self.c.execute("DELETE FROM recent WHERE user=?", [user]);
    }

    // ── the automatic part ──
    pub fn known(&self, user: &str) -> std::collections::HashMap<String, Known> {
        let mut all: std::collections::HashMap<String, Known> = self.c.prepare("SELECT tkey, size, absent_at>? FROM seen WHERE user=?")
            .and_then(|mut q| q.query_map(params![now() - ABSENT_FOR, user], |r| Ok((r.get(0)?, Known { here: 0, was: r.get(1)?, absent: r.get(2)? }))).map(|r| r.flatten().collect())).unwrap_or_default();
        if let Ok(mut q) = self.c.prepare("SELECT tkey, size FROM tracks WHERE user=? AND file IS NOT NULL") {
            for (k, n) in q.query_map([user], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))).into_iter().flatten().flatten() {
                all.entry(k).or_default().here = n.max(1);
            }
        }
        all
    }
    /// The server has no file of it. Asked again tomorrow.
    pub fn absent(&self, user: &str, key: &str) {
        let _ = self.c.execute("INSERT INTO seen(user,tkey,absent_at) VALUES(?,?,?) ON CONFLICT(user,tkey) DO UPDATE SET absent_at=excluded.absent_at", params![user, key, now()]);
    }
    /// Not for the automatic part: marked by hand (key -> does a mark ask for the original), or
    /// just gone from a marked list and waiting for its day to pass.
    pub fn marked(&self, user: &str) -> std::collections::HashMap<String, bool> {
        self.c.prepare("SELECT t.tkey, MAX(p.quality='original') FROM pin_tracks t JOIN pins p USING(user,kind,id) WHERE t.user=?1 AND p.kind<>'recent' GROUP BY t.tkey
                        UNION ALL SELECT tkey, 0 FROM tracks WHERE user=?1 AND unref_at>1 AND file IS NOT NULL")
            .and_then(|mut q| q.query_map([user], |r| Ok((r.get(0)?, r.get(1)?))).map(|r| r.flatten().collect())).unwrap_or_default()
    }
    /// Stored by the app itself, not because somebody marked it.
    pub fn automatic(&self, user: &str, key: &str) -> bool {
        self.c.query_row("SELECT prio>=1000000 FROM tracks WHERE user=? AND tkey=?", [user, key], |r| r.get(0)).unwrap_or(false)
    }
    pub fn auto_rows(&self, user: &str) -> Vec<Value> {
        self.c.prepare("SELECT item FROM pin_tracks WHERE user=? AND kind='recent' ORDER BY pos")
            .and_then(|mut q| q.query_map([user], |r| r.get::<_, String>(0)).map(|r| r.flatten().filter_map(|s| serde_json::from_str(&s).ok()).collect())).unwrap_or_default()
    }
    /// The new choice; what it leaves out goes at the next purge, without the grace of a marked list.
    pub fn set_auto(&mut self, user: &str, quality: &str, rows: &[Value]) -> R<()> {
        let old: Vec<String> = self.auto_rows(user).iter().map(item_key).collect();
        let new: Vec<String> = rows.iter().map(item_key).collect();
        let same = old == new && self.pins(user).iter().any(|p| p.kind == AUTO_KIND && p.quality == quality);
        if same { return Ok(()); }
        self.pin(user, AUTO_KIND, AUTO_KIND, "Automatic", quality)?;
        self.set_pin_tracks(user, AUTO_KIND, AUTO_KIND, rows)?;
        self.refresh_wanted(user)?;
        let new: std::collections::HashSet<String> = new.into_iter().collect();
        for k in old.iter().filter(|k| !new.contains(*k)) {
            self.c.execute("UPDATE tracks SET unref_at=1 WHERE user=? AND tkey=? AND unref_at IS NOT NULL", [user, k.as_str()])?;
        }
        Ok(())
    }

    // ── edits made without a connection ──
    pub fn edits(&self, user: &str) -> Vec<Edit> {
        self.c.prepare("SELECT pid,op,base,details,created,deleted,rev,sent FROM edits WHERE user=? ORDER BY at, rowid")
            .and_then(|mut q| q.query_map([user], Self::edit_row).map(|r| r.flatten().collect())).unwrap_or_default()
    }
    pub fn edit(&self, user: &str, pid: &str) -> Option<Edit> {
        self.c.query_row("SELECT pid,op,base,details,created,deleted,rev,sent FROM edits WHERE user=? AND pid=?", [user, pid], Self::edit_row).optional().ok().flatten()
    }
    fn edit_row(r: &rusqlite::Row) -> R<Edit> {
        let j = |s: String| serde_json::from_str(&s).unwrap_or(Value::Null);
        Ok(Edit { pid: r.get(0)?, op: r.get(1)?, base: j(r.get(2)?), details: j(r.get(3)?), created: r.get(4)?, deleted: r.get(5)?, rev: r.get(6)?, sent: j(r.get(7)?) })
    }
    pub fn save_edit(&self, user: &str, e: &Edit) {
        let _ = self.c.execute(
            "INSERT INTO edits(user,pid,op,base,details,created,deleted,rev,at,sent) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user,pid) DO UPDATE SET op=excluded.op, base=excluded.base,
               details=excluded.details, created=excluded.created, deleted=excluded.deleted, rev=excluded.rev, sent=excluded.sent",
            params![user, e.pid, e.op, e.base.to_string(), e.details.to_string(), e.created, e.deleted, e.rev, now(), e.sent.to_string()]);
    }
    pub fn drop_edit(&self, user: &str, pid: &str) {
        let _ = self.c.execute("DELETE FROM edits WHERE user=? AND pid=?", [user, pid]);
    }
    pub fn like_out(&self, user: &str, key: &str, liked: bool, body: &Value) {
        let _ = self.c.execute("INSERT OR REPLACE INTO likes_out VALUES(?,?,?,?,?)", params![user, key, liked, body.to_string(), now()]);
    }
    pub fn likes_out(&self, user: &str) -> Vec<(String, bool, String)> {
        self.c.prepare("SELECT key,liked,body FROM likes_out WHERE user=? ORDER BY at, rowid")
            .and_then(|mut q| q.query_map([user], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map(|r| r.flatten().collect())).unwrap_or_default()
    }
    /// Said to the server directly: an older one waiting here must not undo it.
    pub fn like_settled(&self, user: &str, key: &str) {
        let _ = self.c.execute("DELETE FROM likes_out WHERE user=? AND key=?", [user, key]);
    }
    pub fn unsent(&self, user: &str) -> bool {
        self.pending(user) > 0 || self.get(user, "queue_out").is_some()
    }
    /// Only if it was not changed again while it was being sent.
    pub fn like_sent(&self, user: &str, key: &str, liked: bool) {
        let _ = self.c.execute("DELETE FROM likes_out WHERE user=? AND key=? AND liked=?", params![user, key, liked]);
    }
    pub fn pending(&self, user: &str) -> i64 {
        self.c.query_row("SELECT (SELECT COUNT(*) FROM likes_out WHERE user=?1)+(SELECT COUNT(*) FROM edits WHERE user=?1)", [user], |r| r.get(0)).unwrap_or(0)
    }
}

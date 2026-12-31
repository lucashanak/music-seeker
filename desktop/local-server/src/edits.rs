//! Edits made without a connection. A playlist edit changes the stored copy of the playlist, so
//! every later read shows it, and remembers what the list was before; the server merges the two
//! (POST /api/offline/playlist-merge). Answers have the server's own shapes.
use crate::db::{item_key, text, tkey, Db, Edit};
use serde_json::{json, Value};

pub const LIKES: &str = "/api/library/likes";
pub const LISTS: &str = "/api/library/playlists";
pub const NEW: &str = "offline-";

pub fn list_key(pid: &str) -> String {
    format!("/api/library/playlist/{pid}")
}

pub fn new_op() -> String {
    let mut b = [0u8; 12];
    let _ = getrandom::getrandom(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn ids(copy: &Value) -> Vec<String> {
    tracks(copy).iter().map(|t| text(t, "id").to_string()).filter(|i| !i.is_empty()).collect()
}
fn tracks(copy: &Value) -> Vec<Value> {
    copy.get("tracks").and_then(Value::as_array).cloned().unwrap_or_default()
}

pub type Answer = (u16, Value);
fn refuse(code: u16, why: &str) -> Answer {
    (code, json!({"detail": why, "offline": true}))
}
fn ok() -> Answer {
    (200, json!({"status": "ok"}))
}

/// The playlist an API path is about, and what it does with it.
pub fn playlist_path(path: &str) -> Option<(&str, &str)> {
    let rest = path.strip_prefix("/api/library/playlist/")?;
    Some(rest.split_once('/').unwrap_or((rest, "")))
}

struct Copy<'a> {
    db: &'a Db,
    user: &'a str,
    pid: String,
    data: Value,
    rows: Vec<Value>,
}

impl<'a> Copy<'a> {
    fn open(db: &'a Db, user: &'a str, pid: &str) -> Result<Copy<'a>, Answer> {
        let data = db.copy_json(user, &list_key(pid)).ok_or_else(|| refuse(503, "This playlist is not on this device, it cannot be changed offline"))?;
        let rows = tracks(&data);
        Ok(Copy { db, user, pid: pid.to_string(), data, rows })
    }
    fn edit(&self) -> Edit {
        self.db.edit(self.user, &self.pid).unwrap_or_else(|| Edit {
            pid: self.pid.clone(), op: new_op(), base: json!(ids(&self.data)), details: json!({}), created: false, deleted: false, rev: 0, sent: Value::Null,
        })
    }
    fn save(mut self) {
        let mut e = self.edit();
        e.rev += 1;
        self.db.save_edit(self.user, &e);
        self.data["tracks"] = Value::Array(self.rows.clone());
        self.db.save_json(self.user, &list_key(&self.pid), &self.data);
        let (n, ms) = (self.rows.len(), self.rows.iter().filter_map(|t| t.get("duration_ms")?.as_i64()).sum::<i64>());
        change_list(self.db, self.user, |all| {
            for p in all.iter_mut().filter(|p| text(p, "id") == self.pid) {
                for k in ["songCount"] {
                    if p.get(k).is_some() { p[k] = json!(n); }
                }
                if p.get("duration").is_some() { p["duration"] = json!(ms / 1000); }
            }
        });
    }
    fn holds(&self, t: &Value) -> bool {
        let (id, k) = (text(t, "id"), item_key(t));
        self.rows.iter().any(|r| (!id.is_empty() && text(r, "id") == id) || item_key(r) == k)
    }
}

fn change_list(db: &Db, user: &str, f: impl FnOnce(&mut Vec<Value>)) {
    let mut v = db.copy_json(user, LISTS).unwrap_or_else(|| json!({"playlists": []}));
    if let Some(all) = v.get_mut("playlists").and_then(Value::as_array_mut) {
        f(all);
        db.save_json(user, LISTS, &v);
    }
}

/// A track as the library knows it, looked for in everything stored here.
fn known(db: &Db, user: &str, hit: impl Fn(&Value) -> bool) -> Option<Value> {
    let bodies: Vec<Vec<u8>> = db.c
        .prepare("SELECT body FROM copies WHERE user=? AND (key LIKE '/api/library/playlist/%' OR key='/api/library/likes')")
        .and_then(|mut q| q.query_map([user], |r| r.get(0)).map(|r| r.flatten().collect())).unwrap_or_default();
    bodies.iter().filter_map(|b| serde_json::from_slice::<Value>(b).ok())
        .flat_map(|v| tracks(&v)).find(|t| !text(t, "id").is_empty() && hit(t))
}
fn by_name(db: &Db, user: &str, t: &Value) -> Value {
    let k = tkey(text(t, "name"), text(t, "artist"));
    known(db, user, |x| item_key(x) == k).unwrap_or_else(|| unknown(t))
}
fn unknown(t: &Value) -> Value {
    json!({
        "id": "", "name": text(t, "name"), "artist": text(t, "artist"), "album": text(t, "album"), "image": text(t, "image"),
        "duration_ms": t.get("duration_ms").cloned().unwrap_or(json!(0)), "type": "track", "pending": true})
}

pub fn is_temp(db: &Db, user: &str, pid: &str) -> bool {
    ["/api/library/upnext", "/api/library/radio"].iter().any(|k| db.copy_json(user, k).is_some_and(|v| text(&v, "id") == pid))
}

/// None = not an edit this can do without the server.
pub fn apply(db: &Db, user: &str, method: &str, path: &str, body: &Value) -> Option<Answer> {
    Some(match change(db, user, method, path, body)? { Ok(a) | Err(a) => a })
}

fn change(db: &Db, user: &str, method: &str, path: &str, body: &Value) -> Option<Result<Answer, Answer>> {
    match (method, path) {
        ("POST", "/api/library/like") => return Some(Ok(like(db, user, body, true))),
        ("POST", "/api/library/unlike") => return Some(Ok(like(db, user, body, false))),
        ("POST", "/api/library/playlist") => return Some(Ok(create(db, user, body))),
        ("POST", "/api/library/playlist-remove") => return Some(remove_at(db, user, body)),
        ("POST", "/api/library/playlist-transfer") => return Some(transfer(db, user, body)),
        _ => {}
    }
    let (pid, act) = playlist_path(path)?;
    if is_temp(db, user, pid) {
        // The queue's mirror on the server; it is written afresh once there is a connection.
        return (method != "GET").then(|| Ok((200, json!({"status": "ok", "added": 0, "queued": 0, "missing": [], "existing": 0}))));
    }
    Some(match (method, act) {
        ("PUT", "tracks") => add_ids(db, user, pid, body),
        ("DELETE", "tracks") => remove_rows(db, user, pid, body),
        ("POST", "add-by-name") | ("POST", "add-and-download") => add_one(db, user, pid, body),
        ("POST", "add-and-download-batch") => add_many(db, user, pid, body),
        ("POST", "remove-by-name") => remove_named(db, user, pid, body),
        ("PUT", "reorder") => reorder(db, user, pid, body),
        ("PUT", "details") | ("PUT", "rename") => details(db, user, pid, body),
        ("DELETE", "") => delete(db, user, pid),
        _ => return None,
    })
}

fn like(db: &Db, user: &str, body: &Value, liked: bool) -> Answer {
    let id = text(body, "id");
    let key = if id.is_empty() { item_key(body) } else { id.to_string() };
    let mut v = db.copy_json(user, LIKES).unwrap_or_else(|| json!({"tracks": []}));
    if let Some(all) = v.get_mut("tracks").and_then(Value::as_array_mut) {
        all.retain(|t| if id.is_empty() { item_key(t) != item_key(body) } else { text(t, "id") != id });
        if liked {
            let mut t = body.clone();
            t["type"] = json!("track");
            all.insert(0, t);
        }
    }
    db.save_json(user, LIKES, &v);
    db.like_out(user, &key, liked, body);
    (200, json!({"liked": liked}))
}

fn add_row(all: &mut Vec<Value>, pid: &str, name: &str, desc: &str) {
    // The row's own fields come from a neighbour, so the page finds what it always finds.
    let mut p = all.first().cloned().unwrap_or_else(|| json!({}));
    for (_, v) in p.as_object_mut().into_iter().flatten() {
        *v = match v { Value::Number(_) => json!(0), Value::String(_) => json!(""), Value::Bool(_) => json!(false), _ => Value::Null };
    }
    if p.get("songCount").is_none() { p["songCount"] = json!(0); }
    p["id"] = json!(pid); p["name"] = json!(name); p["description"] = json!(desc); p["own"] = json!(true);
    all.insert(0, p);
}

/// The server's list of playlists with what it does not know yet: made, renamed or deleted here.
pub fn with_unsent(db: &Db, user: &str, v: &mut Value) {
    let Some(all) = v.get_mut("playlists").and_then(Value::as_array_mut) else { return };
    for e in db.edits(user) {
        if e.deleted { all.retain(|p| text(p, "id") != e.pid); continue; }
        if e.created && !all.iter().any(|p| text(p, "id") == e.pid) { add_row(all, &e.pid, text(&e.details, "name"), text(&e.details, "description")); }
        let rows = db.copy_json(user, &list_key(&e.pid)).map(|c| tracks(&c).len());
        for p in all.iter_mut().filter(|p| text(p, "id") == e.pid) {
            for k in ["name", "description"] { if let Some(x) = e.details.get(k) { p[k] = x.clone(); } }
            if let (Some(n), true) = (rows, p.get("songCount").is_some()) { p["songCount"] = json!(n); }
        }
    }
}

/// Rows of the sent edit the server has taken for download already; a repeat leaves them out.
pub fn taken(db: &Db, user: &str, pid: &str) -> Vec<String> {
    db.edit(user, pid).and_then(|e| serde_json::from_value(e.sent["taken"].clone()).ok()).unwrap_or_default()
}
pub fn note_taken(db: &Db, user: &str, pid: &str, row: &Value) {
    let mut all = taken(db, user, pid);
    let Some(mut e) = db.edit(user, pid).filter(|e| !e.sent.is_null()) else { return };
    all.push(item_key(row));
    e.sent["taken"] = json!(all);
    db.save_edit(user, &e);
}

fn create(db: &Db, user: &str, body: &Value) -> Answer {
    let pid = format!("{NEW}{}", new_op());
    let (name, desc) = (text(body, "name"), text(body, "description"));
    db.save_edit(user, &Edit { pid: pid.clone(), op: new_op(), base: json!([]), details: json!({"name": name, "description": desc}), created: true, deleted: false, rev: 0, sent: Value::Null });
    db.save_json(user, &list_key(&pid), &json!({"id": pid, "name": name, "description": desc, "image": "", "tracks": []}));
    change_list(db, user, |all| add_row(all, &pid, name, desc));
    (200, json!({"status": "created", "id": pid}))
}

fn add_ids(db: &Db, user: &str, pid: &str, body: &Value) -> Result<Answer, Answer> {
    let mut c = Copy::open(db, user, pid)?;
    let held = ids(&c.data);
    let (mut added, mut existing) = (0, 0);
    for sid in body.get("song_ids").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
        if held.iter().any(|h| h == sid) { existing += 1; continue; }
        c.rows.push(known(db, user, |t| text(t, "id") == sid).unwrap_or_else(|| json!({"id": sid, "name": "", "artist": "", "type": "track"})));
        added += 1;
    }
    if added > 0 { c.save(); }
    Ok((200, json!({"status": "ok", "added": added, "existing": existing})))
}

fn add_one(db: &Db, user: &str, pid: &str, body: &Value) -> Result<Answer, Answer> {
    let mut c = Copy::open(db, user, pid)?;
    let t = by_name(db, user, body);
    if c.holds(&t) { return Ok((200, json!({"status": "exists", "skipped": true, "song_id": text(&t, "id")}))); }
    let id = text(&t, "id").to_string();
    c.rows.push(t);
    c.save();
    Ok((200, json!({"status": "added", "song_id": id})))
}

fn add_many(db: &Db, user: &str, pid: &str, body: &Value) -> Result<Answer, Answer> {
    let mut c = Copy::open(db, user, pid)?;
    let dedupe = body.get("dedupe").and_then(Value::as_bool).unwrap_or(true);
    let download = body.get("download").and_then(Value::as_bool).unwrap_or(true);
    let (mut added, mut existing, mut missing) = (0, 0, vec![]);
    let wanted: Vec<&Value> = body.get("tracks").and_then(Value::as_array).into_iter().flatten().collect();
    // Everything stored is read once, not once per track.
    let keys: std::collections::HashSet<String> = wanted.iter().map(|t| item_key(t)).collect();
    let found = std::cell::RefCell::new(std::collections::HashMap::<String, Value>::new());
    known(db, user, |x| { let k = item_key(x); if keys.contains(&k) { found.borrow_mut().entry(k).or_insert_with(|| x.clone()); } false });
    let found = found.into_inner();
    for want in wanted {
        let t = found.get(&item_key(want)).cloned().unwrap_or_else(|| unknown(want));
        if dedupe && c.holds(&t) { existing += 1; continue; }
        if text(&t, "id").is_empty() && !download { missing.push(want.clone()); continue; }
        c.rows.push(t);
        added += 1;
    }
    if added > 0 { c.save(); }
    Ok((200, json!({"added": added, "queued": 0, "missing": missing, "existing": existing})))
}

fn remove_rows(db: &Db, user: &str, pid: &str, body: &Value) -> Result<Answer, Answer> {
    let mut c = Copy::open(db, user, pid)?;
    let gone: Vec<usize> = body.get("indices").and_then(Value::as_array).into_iter().flatten().filter_map(|i| Some(i.as_u64()? as usize)).collect();
    let mut i = 0;
    c.rows.retain(|_| { i += 1; !gone.contains(&(i - 1)) });
    c.save();
    Ok(ok())
}

fn remove_named(db: &Db, user: &str, pid: &str, body: &Value) -> Result<Answer, Answer> {
    let mut c = Copy::open(db, user, pid)?;
    let k = item_key(body);
    let at = body.get("index").and_then(Value::as_u64).map(|i| i as usize).filter(|&i| c.rows.get(i).is_some_and(|r| item_key(r) == k))
        .or_else(|| c.rows.iter().position(|r| item_key(r) == k)).ok_or_else(|| refuse(404, "Track not found in playlist"))?;
    c.rows.remove(at);
    c.save();
    Ok((200, json!({"status": "removed"})))
}

fn row_at(c: &Copy, body: &Value, index: &str) -> Result<usize, Answer> {
    let i = body.get(index).and_then(Value::as_u64).unwrap_or(u64::MAX) as usize;
    if c.rows.get(i).is_some_and(|r| text(r, "id") == text(body, "song_id")) { Ok(i) } else { Err(refuse(409, "The playlist changed — reload it")) }
}

fn remove_at(db: &Db, user: &str, body: &Value) -> Result<Answer, Answer> {
    let mut c = Copy::open(db, user, text(body, "playlist_id"))?;
    let i = row_at(&c, body, "index")?;
    c.rows.remove(i);
    let rows = c.rows.clone();
    c.save();
    Ok((200, json!({"tracks": rows})))
}

fn transfer(db: &Db, user: &str, body: &Value) -> Result<Answer, Answer> {
    let (from, to) = (text(body, "from_id"), text(body, "to_id"));
    let copy = text(body, "mode") == "copy";
    let mut a = Copy::open(db, user, from)?;
    let i = row_at(&a, body, "from_index")?;
    let at = body.get("to_index").and_then(Value::as_u64).map(|x| x as usize);
    let row = a.rows[i].clone();
    if from == to {
        if !copy { a.rows.remove(i); }
        let n = a.rows.len();
        a.rows.insert(at.unwrap_or(n).min(n), row);
        let rows = a.rows.clone();
        a.save();
        return Ok((200, json!({"status": if copy {"copied"} else {"moved"}, "placed": true, "removed": true, "from": rows, "to": rows})));
    }
    let mut b = Copy::open(db, user, to)?;
    let already = b.holds(&row);
    if !already {
        let n = b.rows.len();
        b.rows.insert(at.unwrap_or(n).min(n), row);
    }
    let target = b.rows.clone();
    if !already { b.save(); }
    if !copy { a.rows.remove(i); }
    let source = a.rows.clone();
    if !copy { a.save(); }
    let status = if already { "already" } else if copy { "copied" } else { "moved" };
    Ok((200, json!({"status": status, "placed": true, "removed": true, "from": source, "to": target})))
}

fn reorder(db: &Db, user: &str, pid: &str, body: &Value) -> Result<Answer, Answer> {
    let mut c = Copy::open(db, user, pid)?;
    let want: Vec<&str> = body.get("song_ids").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
    let mut left = c.rows.clone();
    let mut out = vec![];
    for id in &want {
        let i = left.iter().position(|r| text(r, "id") == *id).ok_or_else(|| refuse(409, "The playlist changed meanwhile"))?;
        out.push(left.remove(i));
    }
    if left.iter().any(|r| !text(r, "id").is_empty()) { return Err(refuse(409, "The playlist changed meanwhile")); }
    out.extend(left);   // added offline by name: no id to sort by yet
    c.rows = out;
    c.save();
    Ok(ok())
}

fn details(db: &Db, user: &str, pid: &str, body: &Value) -> Result<Answer, Answer> {
    let mut c = Copy::open(db, user, pid)?;
    let mut e = c.edit();
    for k in ["name", "description"] {
        if let Some(v) = body.get(k).filter(|v| v.is_string()) {
            e.details[k] = v.clone();
            c.data[k] = v.clone();
            change_list(db, user, |all| for p in all.iter_mut().filter(|p| text(p, "id") == pid) { p[k] = v.clone(); });
        }
    }
    db.save_edit(user, &e);
    c.save();
    Ok(ok())
}

fn delete(db: &Db, user: &str, pid: &str) -> Result<Answer, Answer> {
    let mut e = Copy::open(db, user, pid)?.edit();
    e.deleted = true;
    e.rev += 1;
    // One that is on its way to the server gets its id first and is deleted there after that.
    if e.created && e.sent.is_null() { db.drop_edit(user, pid); } else { db.save_edit(user, &e); }
    change_list(db, user, |all| all.retain(|p| text(p, "id") != pid));
    let _ = db.c.execute("DELETE FROM copies WHERE user=? AND key=?", [user, &list_key(pid)]);
    Ok((200, json!({"status": "deleted"})))
}

/// What to send for one edited playlist, remembered as sent. None = nothing (or a plain delete).
pub fn to_send(db: &Db, user: &str, pid: &str) -> Option<Value> {
    let mut e = db.edit(user, pid)?;
    if !e.sent.is_null() { return Some(e.sent["body"].clone()); }
    if e.deleted { return None; }
    let mine: Vec<Value> = tracks(&db.copy_json(user, &list_key(pid)).unwrap_or_default()).iter()
        .map(|t| json!({"id": text(t, "id"), "name": text(t, "name"), "artist": text(t, "artist"), "album": text(t, "album")})).collect();
    let body = json!({"op_id": e.op, "playlist_id": if e.created { "" } else { pid }, "details": e.details, "base": e.base, "mine": mine});
    e.sent = json!({"body": body, "rev": e.rev});
    db.save_edit(user, &e);
    Some(body)
}

/// The server took what `to_send` gave: the list is `real` there. What was changed since then
/// becomes an edit of its own, on top of what was sent. `ids`: what the server found the sent rows
/// to be; a row added by name has no id here, and taking it away again has to say which song it was.
pub fn merged(db: &Db, user: &str, pid: &str, real: &str, ids: &[String]) {
    let Some(e) = db.edit(user, pid) else { return };
    if e.created && pid != real {
        db.set(user, &format!("alias:{pid}"), real);
        for t in ["pins", "pin_tracks"] { let _ = db.c.execute(&format!("UPDATE OR REPLACE {t} SET id=? WHERE user=? AND kind='playlist' AND id=?"), [real, user, pid]); }
        if let Some(mut c) = db.copy_json(user, &list_key(pid)) {
            c["id"] = json!(real);
            db.save_json(user, &list_key(real), &c);
        }
        let _ = db.c.execute("DELETE FROM copies WHERE user=? AND key=?", [user, &list_key(pid)]);
        change_list(db, user, |all| for p in all.iter_mut().filter(|p| text(p, "id") == pid) { p["id"] = json!(real); });
    }
    db.drop_edit(user, pid);
    if json!(e.rev) == e.sent["rev"] { return; }
    let body = &e.sent["body"];
    let sent: Vec<&str> = body["mine"].as_array().into_iter().flatten().map(|t| text(t, "id")).collect();
    let found = |i: usize| if ids.len() == sent.len() { ids[i].as_str() } else { sent[i] };
    let base: Vec<&str> = (0..sent.len()).map(found).filter(|i| !i.is_empty()).collect();
    // The rows still here get the same ids, or the next edit would read as taking them away.
    if let Some(mut c) = db.copy_json(user, &list_key(real)) {
        for (i, t) in body["mine"].as_array().into_iter().flatten().enumerate().filter(|(i, _)| sent[*i].is_empty() && !found(*i).is_empty()) {
            for r in c["tracks"].as_array_mut().into_iter().flatten().filter(|r| text(r, "id").is_empty() && item_key(r) == item_key(t)) { r["id"] = json!(found(i)); }
        }
        db.save_json(user, &list_key(real), &c);
    }
    let details: serde_json::Map<String, Value> = e.details.as_object().into_iter().flatten()
        .filter(|(k, v)| body["details"].get(k.as_str()) != Some(v)).map(|(k, v)| (k.clone(), v.clone())).collect();
    db.save_edit(user, &Edit { pid: real.into(), op: new_op(), base: json!(base), details: Value::Object(details), created: false, deleted: e.deleted, rev: 0, sent: Value::Null });
}

/// The server will not take the edit of this list (it is gone, or not ours any more). What the
/// user made is kept as a new list; Some(its name), None when there is nothing to keep.
pub fn keep_as_new(db: &Db, user: &str, pid: &str) -> Option<String> {
    let e = db.edit(user, pid)?;
    let copy = db.copy_json(user, &list_key(pid));
    db.drop_edit(user, pid);
    let copy = copy.filter(|c| !e.deleted && !e.created && !tracks(c).is_empty())?;
    let name = format!("{} (offline)", text(&copy, "name"));
    let made = create(db, user, &json!({"name": name, "description": text(&copy, "description")}));
    let new = text(&made.1, "id").to_string();
    let mut c = db.copy_json(user, &list_key(&new))?;
    c["tracks"] = copy["tracks"].clone();
    db.save_json(user, &list_key(&new), &c);
    Some(name)
}

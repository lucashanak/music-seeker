//! The parts that decide what is kept, what goes, and what an offline edit does.
use ms_local::db::{tkey, Db};
use ms_local::edits::{apply, list_key};
use serde_json::{json, Value};

fn db() -> Db { Db::open(std::path::Path::new(":memory:")).unwrap() }
fn t(id: &str, n: &str) -> Value { json!({"id": id, "name": n, "artist": "A", "duration_ms": 1000, "type": "track"}) }
fn names(d: &Db, pid: &str) -> Vec<String> {
    d.copy_json("u", &list_key(pid)).unwrap()["tracks"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().into()).collect()
}
fn with_list(d: &Db, pid: &str, rows: &[Value]) { d.save_json("u", &list_key(pid), &json!({"id": pid, "name": pid, "tracks": rows})); }
fn have(d: &Db, n: &str) { d.job_done("u", &tkey(n, "A"), &format!("{n}.mp3"), "mp3", "audio/mpeg", 10); }

#[test]
fn one_key_for_both_spellings() {
    assert_eq!(tkey("Divoka\u{301} ", "Kapela"), tkey("divok\u{e1}", "KAPELA"));
    assert_eq!(tkey("Rock &amp; Roll", "A"), tkey("Rock & Roll", "a"));
}

#[test]
fn a_track_in_two_pins_stays_until_the_last_one_goes() {
    let mut d = db();
    for p in ["p1", "p2"] { d.pin("u", "playlist", p, p, "mp3").unwrap(); }
    d.set_pin_tracks("u", "playlist", "p1", &[t("1", "one"), t("2", "two")]).unwrap();
    d.set_pin_tracks("u", "playlist", "p2", &[t("2", "two")]).unwrap();
    d.refresh_wanted("u").unwrap();
    assert_eq!(d.next_jobs("u", 9).len(), 2);
    have(&d, "one"); have(&d, "two");
    assert!(d.next_jobs("u", 9).is_empty());
    d.unpin("u", "playlist", "p1").unwrap();
    assert_eq!(d.purge("u"), vec!["one.mp3"]);
    assert_eq!(d.ready("u").len(), 1);
    // Another account sees none of it.
    assert!(d.ready("x").is_empty() && d.file("x", &tkey("two", "A")).is_none());
}

#[test]
fn a_track_gone_from_the_list_keeps_its_file_for_a_day() {
    let mut d = db();
    d.pin("u", "playlist", "p", "p", "mp3").unwrap();
    d.set_pin_tracks("u", "playlist", "p", &[t("1", "one")]).unwrap();
    d.refresh_wanted("u").unwrap();
    have(&d, "one");
    d.set_pin_tracks("u", "playlist", "p", &[]).unwrap();
    d.refresh_wanted("u").unwrap();
    assert!(d.purge("u").is_empty());
    d.set_pin_tracks("u", "playlist", "p", &[t("1", "one")]).unwrap();
    d.refresh_wanted("u").unwrap();
    assert!(d.next_jobs("u", 9).is_empty() && d.ready("u").len() == 1);
}

#[test]
fn the_higher_quality_wins_and_the_old_file_plays_meanwhile() {
    let mut d = db();
    d.pin("u", "playlist", "p", "p", "mp3").unwrap();
    d.set_pin_tracks("u", "playlist", "p", &[t("1", "one")]).unwrap();
    d.refresh_wanted("u").unwrap();
    have(&d, "one");
    d.pin("u", "track", "k", "one", "original").unwrap();
    d.set_pin_tracks("u", "track", "k", &[t("1", "one")]).unwrap();
    d.refresh_wanted("u").unwrap();
    assert_eq!(d.next_jobs("u", 9)[0].want, "original");
    assert!(d.file("u", &tkey("one", "A")).is_some());
    assert_eq!(d.job_done("u", &tkey("one", "A"), "one.flac", "original", "audio/flac", 50), Some("one.mp3".into()));
}

#[test]
fn one_missing_answer_does_not_unpin() {
    let d = db();
    d.pin("u", "playlist", "p", "p", "mp3").unwrap();
    assert!(!(0..5).any(|_| d.pin_gone("u", "playlist", "p")));
    d.c.execute("UPDATE pins SET gone_at=1", []).unwrap();
    assert!(d.pin_gone("u", "playlist", "p"));
}

#[test]
fn edits_change_the_copy_and_remember_the_first_state() {
    let d = db();
    with_list(&d, "p", &[t("1", "one"), t("2", "two"), t("3", "three")]);
    with_list(&d, "q", &[t("9", "nine")]);
    let go = |m: &str, p: &str, b: Value| apply(&d, "u", m, p, &b).unwrap();
    assert_eq!(go("PUT", "/api/library/playlist/p/reorder", json!({"song_ids": ["3", "1", "2"]})).0, 200);
    assert_eq!(go("POST", "/api/library/playlist-remove", json!({"playlist_id": "p", "index": 1, "song_id": "1"})).0, 200);
    assert_eq!(go("POST", "/api/library/playlist-remove", json!({"playlist_id": "p", "index": 1, "song_id": "1"})).0, 409);
    assert_eq!(go("POST", "/api/library/playlist/p/add-and-download", json!({"name": "nine", "artist": "a"})).1["song_id"], "9");
    assert_eq!(go("POST", "/api/library/playlist/p/add-and-download", json!({"name": "nine", "artist": "a"})).1["status"], "exists");
    assert_eq!(names(&d, "p"), ["three", "two", "nine"]);
    let e = d.edit("u", "p").unwrap();
    assert_eq!((e.base, e.rev), (json!(["1", "2", "3"]), 3));
    // Not stored here: refused, never guessed.
    assert_eq!(go("PUT", "/api/library/playlist/zz/tracks", json!({"song_ids": ["1"]})).0, 503);
}

#[test]
fn moving_between_lists_and_new_lists() {
    let d = db();
    with_list(&d, "p", &[t("1", "one"), t("2", "two")]);
    with_list(&d, "q", &[]);
    let go = |m: &str, p: &str, b: Value| apply(&d, "u", m, p, &b).unwrap();
    let r = go("POST", "/api/library/playlist-transfer", json!({"from_id": "p", "to_id": "q", "from_index": 0, "song_id": "1", "to_index": 0, "mode": "move"}));
    assert_eq!((r.0, r.1["status"].as_str()), (200, Some("moved")));
    assert_eq!((names(&d, "p"), names(&d, "q")), (vec!["two".to_string()], vec!["one".to_string()]));
    let id = go("POST", "/api/library/playlist", json!({"name": "New"})).1["id"].as_str().unwrap().to_string();
    go("PUT", &format!("/api/library/playlist/{id}/tracks"), json!({"song_ids": ["1", "2"]}));
    assert_eq!(names(&d, &id), ["one", "two"]);
    assert!(d.edit("u", &id).unwrap().created);
    go("DELETE", &format!("/api/library/playlist/{id}"), Value::Null);
    assert!(d.edit("u", &id).is_none());   // made and thrown away offline: the server never hears of it
}

#[test]
fn a_like_changed_while_it_was_sent_is_sent_again() {
    let d = db();
    apply(&d, "u", "POST", "/api/library/like", &t("1", "one"));
    apply(&d, "u", "POST", "/api/library/unlike", &t("1", "one"));
    d.like_sent("u", "1", true);
    assert_eq!(d.pending("u"), 1);
    d.like_sent("u", "1", false);
    assert_eq!(d.pending("u"), 0);
}

#[test]
fn recently_played_fits_its_limit_newest_first() {
    let d = db();
    for (i, n) in ["old", "mid", "new"].iter().enumerate() { d.note_recent("u", n, "A"); d.c.execute("UPDATE recent SET at=? WHERE tkey=?", [&i.to_string(), &tkey(n, "A")]).unwrap(); }
    let r: Vec<Value> = d.recent_fit("u", 25, 10);
    assert_eq!(r.iter().map(|t| t["name"].as_str().unwrap()).collect::<Vec<_>>(), ["new", "mid"]);
}

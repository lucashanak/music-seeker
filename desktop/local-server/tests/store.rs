//! The parts that decide what is kept, what goes, and what an offline edit does.
use ms_local::db::{tkey, Db};
use ms_local::edits::{apply, keep_as_new, list_key, merged, note_taken, taken, to_send, with_unsent};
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

fn add(d: &Db, pid: &str, n: &str) { assert_eq!(apply(d, "u", "POST", &format!("{}/add-by-name", list_key(pid)), &json!({"name": n, "artist": "A"})).unwrap().0, 200); }

#[test]
fn an_unconfirmed_edit_is_repeated_as_it_was_and_the_rest_follows() {
    let d = db();
    with_list(&d, "p", &[t("1", "one")]);
    with_list(&d, "other", &[t("2", "two"), t("3", "three")]);
    add(&d, "p", "two");
    let first = to_send(&d, "u", "p").unwrap();
    // The answer was lost; meanwhile one more track and a new name.
    add(&d, "p", "three");
    apply(&d, "u", "PUT", &format!("{}/details", list_key("p")), &json!({"name": "New"}));
    assert_eq!(to_send(&d, "u", "p").unwrap(), first);
    merged(&d, "u", "p", "p", &[]);
    let next = to_send(&d, "u", "p").unwrap();
    assert_ne!(next["op_id"], first["op_id"]);
    assert_eq!(next["base"], json!(["1", "2"]));
    assert_eq!(next["mine"].as_array().unwrap().len(), 3);
    assert_eq!(next["details"], json!({"name": "New"}));
    merged(&d, "u", "p", "p", &[]);
    assert_eq!(d.pending("u"), 0);
}

#[test]
fn a_new_list_changed_while_it_is_being_sent_keeps_the_change() {
    let mut d = db();
    with_list(&d, "other", &[t("2", "two")]);
    let pid = apply(&d, "u", "POST", "/api/library/playlist", &json!({"name": "Mine"})).unwrap().1["id"].as_str().unwrap().to_string();
    d.pin("u", "playlist", &pid, "Mine", "mp3").unwrap();
    d.set_pin_tracks("u", "playlist", &pid, &[]).unwrap();
    to_send(&d, "u", &pid).unwrap();
    add(&d, &pid, "two");
    merged(&d, "u", &pid, "real", &[]);
    assert_eq!(names(&d, "real"), ["two"]);
    assert_eq!(d.pins("u")[0].id, "real");
    let next = to_send(&d, "u", "real").unwrap();
    assert_eq!((next["playlist_id"].as_str(), next["mine"].as_array().unwrap().len()), (Some("real"), 1));
    assert_eq!(next["details"], json!({}));
}

#[test]
fn a_new_list_deleted_while_it_is_being_sent_is_deleted_there_too() {
    let d = db();
    let pid = apply(&d, "u", "POST", "/api/library/playlist", &json!({"name": "Mine"})).unwrap().1["id"].as_str().unwrap().to_string();
    let body = to_send(&d, "u", &pid).unwrap();
    apply(&d, "u", "DELETE", &list_key(&pid), &json!({}));
    assert_eq!(to_send(&d, "u", &pid).unwrap(), body);
    merged(&d, "u", &pid, "real", &[]);
    assert!(d.edit("u", "real").unwrap().deleted && to_send(&d, "u", "real").is_none());
}

#[test]
fn a_list_unpinned_while_it_was_being_read_does_not_come_back() {
    let mut d = db();
    d.pin("u", "playlist", "p", "p", "mp3").unwrap();
    d.unpin("u", "playlist", "p").unwrap();
    d.set_pin_tracks("u", "playlist", "p", &[t("1", "one")]).unwrap();
    d.rename_pin("u", "playlist", "p", "x");
    d.refresh_wanted("u").unwrap();
    assert!(d.pins("u").is_empty() && d.next_jobs("u", 9).is_empty());
}

#[test]
fn an_edit_the_server_will_not_take_is_kept_as_a_new_list() {
    let d = db();
    with_list(&d, "p", &[t("1", "one")]);
    with_list(&d, "other", &[t("2", "two")]);
    add(&d, "p", "two");
    to_send(&d, "u", "p");
    assert_eq!(keep_as_new(&d, "u", "p").as_deref(), Some("p (offline)"));
    let all = d.edits("u");
    assert!(all.len() == 1 && all[0].created && all[0].pid.starts_with("offline-"));
    assert_eq!(names(&d, &all[0].pid), ["one", "two"]);
    assert_eq!(to_send(&d, "u", &all[0].pid).unwrap()["mine"].as_array().unwrap().len(), 2);
}

#[test]
fn a_batch_finds_what_is_known_and_marks_the_rest() {
    let d = db();
    with_list(&d, "p", &[t("1", "one")]);
    with_list(&d, "other", &[t("2", "two")]);
    let (code, r) = apply(&d, "u", "POST", &format!("{}/add-and-download-batch", list_key("p")),
        &json!({"tracks": [{"name": "one", "artist": "A"}, {"name": "two", "artist": "A"}, {"name": "two", "artist": "A"}, {"name": "new", "artist": "A"}]})).unwrap();
    assert_eq!((code, r["added"].as_i64(), r["existing"].as_i64()), (200, Some(2), Some(2)));
    let rows = d.copy_json("u", &list_key("p")).unwrap()["tracks"].clone();
    assert_eq!((rows[1]["id"].as_str(), rows[2]["id"].as_str(), rows[2]["pending"].as_bool()), (Some("2"), Some(""), Some(true)));
}

#[test]
fn a_download_nobody_wants_any_more_leaves_no_file() {
    let d = db();
    assert_eq!(d.job_done("u", &tkey("x", "A"), "x.mp3", "mp3", "audio/mpeg", 1).as_deref(), Some("x.mp3"));
}

#[test]
fn one_track_without_its_details_does_not_hold_up_the_next() {
    let mut d = db();
    d.pin("u", "playlist", "p", "p", "mp3").unwrap();
    d.set_pin_tracks("u", "playlist", "p", &[t("1", "one"), t("2", "two")]).unwrap();
    d.refresh_wanted("u").unwrap();
    have(&d, "one"); have(&d, "two");
    let first = d.next_meta("u").unwrap();
    assert_eq!(first.name, "one");
    d.meta_failed("u", &first.key);
    assert_eq!(d.next_meta("u").unwrap().name, "two");
}

#[test]
fn the_servers_list_of_playlists_shows_what_it_does_not_know_yet() {
    let d = db();
    for p in ["p", "q"] { with_list(&d, p, &[t("1", "one")]); }
    apply(&d, "u", "POST", "/api/library/playlist", &json!({"name": "Mine"}));
    apply(&d, "u", "PUT", &format!("{}/details", list_key("p")), &json!({"name": "New"}));
    apply(&d, "u", "DELETE", &list_key("q"), &json!({}));
    let mut v = json!({"playlists": [{"id": "p", "name": "p", "songCount": 9}, {"id": "q", "name": "q", "songCount": 1}]});
    with_unsent(&d, "u", &mut v);
    let all: Vec<(&str, i64)> = v["playlists"].as_array().unwrap().iter().map(|p| (p["name"].as_str().unwrap(), p["songCount"].as_i64().unwrap())).collect();
    assert_eq!(all, [("Mine", 0), ("New", 1)]);
}

#[test]
fn a_track_accepted_for_download_is_not_asked_for_again() {
    let d = db();
    with_list(&d, "p", &[]);
    add(&d, "p", "far");
    let body = to_send(&d, "u", "p").unwrap();
    note_taken(&d, "u", "p", &t("", "far"));
    assert_eq!(taken(&d, "u", "p"), [tkey("far", "A")]);
    assert_eq!(to_send(&d, "u", "p").unwrap(), body);
}

#[test]
fn a_track_added_by_name_and_taken_away_while_it_was_being_sent_stays_away() {
    let d = db();
    with_list(&d, "p", &[t("1", "one")]);
    add(&d, "p", "two");
    add(&d, "p", "three");
    to_send(&d, "u", "p").unwrap();
    assert_eq!(apply(&d, "u", "POST", &format!("{}/remove-by-name", list_key("p")), &json!({"name": "two", "artist": "A"})).unwrap().0, 200);
    merged(&d, "u", "p", "p", &["1".into(), "22".into(), "33".into()]);
    let next = to_send(&d, "u", "p").unwrap();
    assert_eq!(next["base"], json!(["1", "22", "33"]));
    let mine: Vec<&str> = next["mine"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap()).collect();
    assert_eq!(mine, ["1", "33"]);
}

//! The parts that decide what is kept, what goes, and what an offline edit does.
use ms_local::auto::{self, choose, fresh, room, upcoming, Known};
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
fn stored_mp3s_become_opus_where_it_plays_and_play_meanwhile() {
    let mut d = db();
    d.pin("u", "playlist", "p", "p", "mp3").unwrap();
    d.pin("u", "playlist", "o", "o", "original").unwrap();
    d.set_pin_tracks("u", "playlist", "p", &[t("1", "one")]).unwrap();
    d.set_pin_tracks("u", "playlist", "o", &[t("2", "two")]).unwrap();
    d.refresh_wanted("u").unwrap();
    have(&d, "one");
    d.job_done("u", &tkey("two", "A"), "two.flac", "original", "audio/flac", 50);
    assert!(d.next_jobs("u", 9).is_empty());
    d.small = "opus";                       // the updated app
    d.refresh_wanted("u").unwrap();
    let j = d.next_jobs("u", 9);
    assert_eq!((j.len(), j[0].name.as_str(), j[0].want.as_str()), (1, "one", "opus"));
    assert_eq!(d.file("u", &tkey("one", "A")).unwrap().0, "one.mp3");
    assert_eq!(d.job_done("u", &tkey("one", "A"), "one.opus", "opus", "audio/ogg", 5), Some("one.mp3".into()));
    assert!(d.next_jobs("u", 9).is_empty());
}

#[test]
fn what_the_web_view_plays_survives_a_restart() {
    let dir = std::env::temp_dir().join(format!("ms-opus-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("o.db");
    for (saved, small) in [(r#"{"opus":true}"#, "opus"), (r#"{"opus":false}"#, "mp3")] {
        Db::open(&f).unwrap().set("", "settings", saved);
        assert_eq!(Db::open(&f).unwrap().small, small);
    }
    let _ = std::fs::remove_dir_all(&dir);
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

fn nm(r: &[Value]) -> Vec<&str> { r.iter().map(|t| t["name"].as_str().unwrap()).collect() }
const MB: i64 = 1024 * 1024;

#[test]
fn what_is_played_often_outlives_one_new_play() {
    let d = db();
    let day = 86400;
    for k in 0..5 { d.note_played("u", &t("1", "often"), 1000 + k * 600); }
    d.note_played("u", &t("2", "once"), 1000 + 20 * day);
    assert_eq!(nm(&d.played("u", 1000 + 20 * day)), ["often", "once"]);
    // Half a year later the old favourite has faded.
    d.note_played("u", &t("2", "once"), 1000 + 180 * day);
    assert_eq!(nm(&d.played("u", 1000 + 180 * day)), ["once", "often"]);
    d.forget_played("u");
    assert!(d.played("u", 0).is_empty());
}

#[test]
fn the_queue_counts_from_the_playing_track_in_the_order_it_plays() {
    let q = |order: Value| json!({"queue": [t("0","a"), t("1","b"), {"name": "set", "artist": "dj", "mix_url": "http://x"}, t("3","c"), t("4","d")], "current_index": 1, "shuffle_order": order});
    assert_eq!(nm(&upcoming(&q(Value::Null), 9)), ["b", "c", "d"]);
    assert_eq!(nm(&upcoming(&q(json!({"played": [3, 1], "tail": [4, 0, 77]})), 9)), ["b", "d", "a"]);
    assert_eq!(nm(&upcoming(&q(Value::Null), 2)), ["b", "c"]);
    assert!(upcoming(&Value::Null, 9).is_empty());
}

#[test]
fn newly_liked_and_downloaded_since_the_last_clearing() {
    let at = |n: &str, s: i64| { let mut v = t("", n); v["added"] = json!(s); v };
    let (l, n) = (json!({"tracks": [at("l1", 50), at("starred", 0), at("l2", 10)]}), json!({"tracks": [at("n1", 60), at("n2", 20)]}));
    assert_eq!(nm(&fresh(&l, &n, 0, 9)), ["n1", "l1", "n2", "l2"]);
    assert_eq!(nm(&fresh(&l, &n, 20, 9)), ["n1", "l1"]);
}

fn here(n: i64) -> Known { Known { here: n, ..Default::default() } }
fn was(n: i64) -> Known { Known { was: n, ..Default::default() } }

#[test]
fn the_choice_fits_its_room_and_leaves_marked_tracks_alone() {
    let key = |n: &str| tkey(n, "A");
    let known = [(key("q1"), here(30)), (key("yt"), Known { absent: true, ..Default::default() }), (key("p1"), here(30)), (key("old"), here(30)), (key("set"), here(190)), (key("old2"), here(30))].into();
    let marked = [(key("mine"), false)].into();
    let tiers = [vec![t("", "q1"), t("", "yt"), t("", "mine"), t("", "set")], vec![t("", "p1"), t("", "q1")], vec![], vec![t("", "old"), t("", "old2")]];
    assert_eq!(nm(&choose(&tiers, &known, &marked, 120)), ["q1", "p1", "old", "old2"]);
    assert_eq!(nm(&choose(&tiers, &known, &marked, 119)), ["q1", "p1", "old"]);
    assert!(choose(&tiers, &known, &marked, 0).is_empty());
    let mut owned = t("", "yt"); owned["owned"] = json!(true);
    assert_eq!(nm(&choose(&[vec![t("", "yt")], vec![owned]], &known, &marked, 100 * MB)), ["yt"]);
}

#[test]
fn stored_tracks_go_only_for_one_that_has_arrived_and_it_settles() {
    let key = |n: &str| tkey(n, "A");
    let mut known: std::collections::HashMap<String, Known> = [(key("new"), was(40)), (key("a"), here(50)), (key("b"), here(50))].into();
    let tiers = [vec![t("", "new")], vec![], vec![], vec![t("", "a"), t("", "b")]];
    assert_eq!(nm(&choose(&tiers, &known, &[].into(), 100)), ["new", "a", "b"]);
    known.insert(key("new"), here(40));
    assert_eq!(nm(&choose(&tiers, &known, &[].into(), 100)), ["new", "a"]);
    // The one that went is not fetched back: it would not fit.
    known.insert(key("b"), was(50));
    assert_eq!(nm(&choose(&tiers, &known, &[].into(), 100)), ["new", "a"]);
}

#[test]
fn any_order_of_arrivals_comes_to_rest() {
    // Random sizes, far from the guess: after every arrival the choice is made anew, and no track is fetched twice.
    let mut x = 7u64; let mut rnd = |n: u64| { x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407); (x >> 33) % n };
    for _ in 0..200 {
        let rows: Vec<Value> = (0..30).map(|i| t("", &format!("t{i}"))).collect();
        let size: Vec<i64> = (0..30).map(|_| (1 + rnd(25) as i64) * MB).collect();
        let mut known: std::collections::HashMap<String, Known> = Default::default();
        let mut fetched = vec![0; 30];
        loop {
            let got = choose(&[rows.clone()], &known, &[].into(), 120 * MB);
            let names = nm(&got);
            for (i, r) in rows.iter().enumerate() {
                let k = known.entry(tkey(r["name"].as_str().unwrap(), "A")).or_default();
                if k.here > 0 && !names.contains(&r["name"].as_str().unwrap()) { *k = was(size[i]); }
            }
            let next: Vec<usize> = (0..30).filter(|i| names.contains(&format!("t{i}").as_str()) && known[&tkey(&format!("t{i}"), "A")].here == 0).collect();
            if next.is_empty() { break; }
            let i = next[rnd(next.len().min(2) as u64) as usize];   // two at a time, the best first
            fetched[i] += 1;
            assert!(fetched[i] <= 2, "t{i} fetched again and again");
            known.insert(tkey(&format!("t{i}"), "A"), here(size[i]));
        }
        assert!(known.values().map(|k| k.here).sum::<i64>() <= 120 * MB);
    }
}

#[test]
fn only_a_queue_that_moved_counts() {
    let q = |i: i64, at: f64| json!({"queue": [t("1", "a")], "current_index": i, "shuffle_order": null, "position_seconds": at});
    assert!(auto::moved(None, &q(0, 0.0)) && auto::moved(Some(&q(0, 1.0)), &q(1, 1.0)));
    assert!(!auto::moved(Some(&q(0, 1.0)), &q(0, 31.0)));
}

#[test]
fn the_room_shrinks_for_marked_music_and_a_full_device() {
    let mut d = db();
    d.pin("u", "playlist", "p", "p", "mp3").unwrap();
    d.set_pin_tracks("u", "playlist", "p", &[t("1", "one"), t("2", "two")]).unwrap();
    d.refresh_wanted("u").unwrap();
    d.job_done("u", &tkey("one", "A"), "one.mp3", "mp3", "audio/mpeg", 100 * MB);
    let plenty = 100_000 * MB;
    assert_eq!(room(&d, "u", 1.0, 0.0, plenty, true), 1024 * MB);
    assert_eq!(room(&d, "u", 5.0, 1.0, plenty, true), (1024 - 100 - 10 - 50) * MB);
    assert_eq!(room(&d, "u", 5.0, 0.0, 2148 * MB, true), 90 * MB);
    assert_eq!(room(&d, "u", 5.0, 0.0, 500 * MB, true), 0);
    // What is marked but cannot come now takes no room yet.
    assert_eq!(room(&d, "u", 5.0, 0.0, 2148 * MB, false), 100 * MB);
    // A bad answer emptied the list for a moment: its files are not the automatic part's.
    d.set_pin_tracks("u", "playlist", "p", &[]).unwrap();
    d.refresh_wanted("u").unwrap();
    assert!(d.marked("u").contains_key(&tkey("one", "A")));
}

#[test]
fn the_automatic_part_waits_for_marked_music_and_leaves_at_once() {
    let mut d = db();
    d.small = "opus";
    d.set_auto("u", "opus", &[t("1", "one"), t("2", "two")]).unwrap();
    d.pin("u", "playlist", "p", "p", "original").unwrap();
    d.set_pin_tracks("u", "playlist", "p", &[t("3", "three"), t("2", "two")]).unwrap();
    d.refresh_wanted("u").unwrap();
    let jobs: Vec<_> = d.next_jobs("u", 9).into_iter().map(|j| (j.name, j.want, j.auto)).collect();
    assert_eq!(jobs, [("three".into(), "original".into(), false), ("two".into(), "original".into(), false), ("one".into(), "opus".to_string(), true)]);
    have(&d, "one"); have(&d, "three");
    d.set_auto("u", "opus", &[]).unwrap();
    assert_eq!(d.purge("u"), vec!["one.mp3"]);
    assert!(d.file("u", &tkey("three", "A")).is_some());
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

"""Headphones on another device: POST /api/remote/signal and GET /api/remote/ice.

Same harness as test_remote.py: the broker is driven directly, the endpoints run
through TestClient with the session dependency overridden.
"""
import asyncio
import json
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.routers import remote as remote_router
from app.services import auth, remote
from tests.test_remote import broker, client_for, collect  # noqa: F401  (broker is an autouse fixture)

SIGNAL = "/api/remote/signal"


def post(c, sender="pc", **body):
    body = {"target_device_id": "phone", "sid": "abc123", "kind": "invite", "tab_id": "tabA", **body}
    return c.post(SIGNAL, json=body, headers={"X-Device-ID": sender})


def signals(conn):
    out = list(conn.signals)
    conn.signals.clear()
    return out


def test_a_signal_reaches_the_target_stamped_with_the_sender():
    conn = remote.register_listener("alice", "phone", "t1")
    assert post(client_for("alice")).status_code == 202
    [m] = signals(conn)
    assert (m["kind"], m["sid"], m["from"], m["from_tab"], m["from_name"]) == ("invite", "abc123", "pc", "tabA", "PC")
    assert not conn.cmds, "a signal is not a playback command"


def test_another_users_device_is_out_of_reach():
    conn = remote.register_listener("alice", "phone", "t1")
    r = post(client_for("bob"), sender="tablet")
    assert r.status_code == 404
    assert not conn.signals


def test_it_needs_a_session_and_refuses_the_remote_token():
    app = FastAPI()
    app.include_router(remote_router.router)
    c = TestClient(app)
    assert post(c).status_code == 401
    assert c.get("/api/remote/ice").status_code == 401
    token = auth.create_remote_token("alice", "pc")
    r = c.post(SIGNAL, json={}, headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 401
    assert c.get("/api/remote/ice", headers={"Authorization": f"Bearer {token}"}).status_code == 401


def test_offline_and_unknown_tab_are_404():
    c = client_for("alice")
    assert post(c).status_code == 404
    remote.register_listener("alice", "phone", "t1")
    assert post(c, target_tab="other", kind="ringing").status_code == 404


def test_the_first_message_goes_to_the_delivery_tab_and_a_reply_to_the_named_one():
    idle = remote.register_listener("alice", "phone", "idle")
    playing = remote.register_listener("alice", "phone", "playing")
    remote.update_state("alice", "phone", remote.sanitize_state({"playing": True}), tab_id="playing")
    c = client_for("alice")
    assert post(c).status_code == 202
    assert [m["kind"] for m in signals(playing)] == ["invite"] and not idle.signals
    assert post(c, kind="bye", target_tab="idle", data={"reason": "closed"}).status_code == 202
    assert [m["data"] for m in signals(idle)] == [{"reason": "closed"}]


def test_signals_arrive_in_the_order_they_were_sent():
    conn = remote.register_listener("alice", "phone", "t1")
    c = client_for("alice")
    assert post(c, kind="offer", data={"gen": 1, "sdp": "v=0"}).status_code == 202
    for i in range(3):
        assert post(c, kind="ice", data={"gen": 1, "candidate": f"c{i}", "sdpMid": "0",
                                         "sdpMLineIndex": 0}).status_code == 202
    token = auth.create_remote_token("alice", "phone")
    events, _ = asyncio.run(collect(conn, token, ping=10, limit=0.2))
    got = [d for e, d in events if e == "signal"]
    assert [d["kind"] for d in got] == ["offer", "ice", "ice", "ice"]
    assert [d["data"].get("candidate") for d in got[1:]] == ["c0", "c1", "c2"]


def test_a_signal_outlives_the_5_s_command_rule_but_not_the_handshake():
    conn = remote.register_listener("alice", "phone", "t1")
    c = client_for("alice")
    post(c, sid="slow", kind="offer", data={"gen": 1, "sdp": "v=0"})
    post(c, sid="dead", kind="offer", data={"gen": 1, "sdp": "v=0"})
    conn.signals[0]["ts"] = time.time() - (remote.QUEUED_MAX_AGE + 5)
    conn.signals[1]["ts"] = time.time() - (remote.SIGNAL_MAX_AGE + 1)
    token = auth.create_remote_token("alice", "phone")
    events, _ = asyncio.run(collect(conn, token, ping=10, limit=0.2))
    assert [d["sid"] for e, d in events if e == "signal"] == ["slow"]


def test_a_reconnect_does_not_replay_an_invitation_its_sender_has_given_up_on():
    old = remote.register_listener("alice", "phone", "t1")
    c = client_for("alice")
    post(c, sid="old")
    post(c, sid="fresh")
    old.signals[0]["ts"] = time.time() - (remote.INVITE_MAX_AGE + 1)
    new = remote.register_listener("alice", "phone", "t1")
    token = auth.create_remote_token("alice", "phone")
    events, _ = asyncio.run(collect(new, token, ping=10, limit=0.2))
    assert [d["sid"] for e, d in events if e == "signal"] == ["fresh"]


def test_a_controlling_device_still_gets_signals_and_no_command():
    conn = remote.register_listener("alice", "phone", "t1")
    remote.update_state("alice", "phone", remote.sanitize_state({"controlling": "pc"}), tab_id="t1")
    c = client_for("alice")
    command = c.post("/api/remote/command", json={"target_device_id": "phone", "action": "play"},
                     headers={"X-Device-ID": "pc"})
    assert command.status_code == 409, "a command is refused"
    assert post(c).status_code == 202, "a signal is not"
    assert [m["kind"] for m in signals(conn)] == ["invite"] and not conn.cmds


def test_the_controlled_device_can_ask_its_controller_to_let_go():
    conn = remote.register_listener("alice", "phone", "t1")
    remote.update_state("alice", "phone", remote.sanitize_state({"controlling": "pc"}), tab_id="t1")
    r = post(client_for("alice"), kind="release", sid="release", data={"x": "y" * 100})
    assert r.status_code == 202
    [m] = signals(conn)
    assert (m["kind"], m["from"], m["data"]) == ("release", "pc", {})


def test_a_reconnect_of_the_same_tab_keeps_its_signals():
    old = remote.register_listener("alice", "phone", "t1")
    post(client_for("alice"))
    new = remote.register_listener("alice", "phone", "t1")
    assert not old.signals and [m["kind"] for m in signals(new)] == ["invite"]


@pytest.mark.parametrize("body", [
    {"kind": "play"},
    {"sid": "bad sid"},
    {"sid": "x" * 65},
    {"target_device_id": "../etc"},
    {"target_device_id": "pc"},                      # itself
    {"target_tab": "bad tab"},
    {"data": "no"},
    {"kind": "offer", "data": {"sdp": "v=0"}},       # no gen
    {"kind": "offer", "data": {"gen": True, "sdp": "v=0"}},
    {"kind": "offer", "data": {"gen": 1, "sdp": "x" * 20001}},
    {"kind": "answer", "data": {"gen": 1, "sdp": ""}},
    {"kind": "ice", "data": {"gen": 1, "candidate": "x" * 1025}},
    {"kind": "ice", "data": {"gen": 1, "candidate": "c", "sdpMid": "m" * 65}},
    {"kind": "ice", "data": {"gen": 1, "candidate": "c", "sdpMLineIndex": -1}},
])
def test_bad_messages_are_refused(body):
    conn = remote.register_listener("alice", "phone", "t1")
    assert post(client_for("alice"), **body).status_code == 400
    assert not conn.signals


def test_only_the_kinds_own_fields_travel():
    conn = remote.register_listener("alice", "phone", "t1")
    post(client_for("alice"), kind="invite", data={"junk": "x" * 100}, extra="y")
    post(client_for("alice"), kind="decline", data={"reason": "<script>"})
    assert [m["data"] for m in signals(conn)] == [{}, {}]


def test_an_oversized_body_is_413_also_when_chunked():
    remote.register_listener("alice", "phone", "t1")
    c = client_for("alice")
    big = json.dumps({"pad": "x" * 40000}).encode()
    assert c.post(SIGNAL, content=big).status_code == 413
    assert c.post(SIGNAL, content=iter([big[:20000], big[20000:]])).status_code == 413
    assert c.post(SIGNAL, content=b"[1]").status_code == 400
    assert c.post(SIGNAL, content=b"{nope").status_code == 400


def test_the_rate_and_the_queue_are_capped(monkeypatch):
    conn = remote.register_listener("alice", "phone", "t1")
    c = client_for("alice")
    monkeypatch.setattr(remote, "SIGNAL_QUEUE_MAX", 3)
    assert [post(c).status_code for _ in range(4)] == [202, 202, 202, 404]
    signals(conn)
    monkeypatch.setattr(remote, "SIGNAL_RATE", 6)
    assert [post(c).status_code for _ in range(3)] == [202, 202, 429]
    assert post(client_for("bob"), sender="x", target_device_id="tablet").status_code != 429, "per user"


def test_the_state_report_carries_whether_the_page_can_listen():
    assert remote.sanitize_state({"cue_listen": True})["cue_listen"] is True
    assert remote.sanitize_state({})["cue_listen"] is False
    assert remote.sanitize_state({"cue_listen": "yes"})["cue_listen"] is False


def test_ice_servers_default_to_none_and_come_from_the_environment(monkeypatch):
    c = client_for("alice")
    monkeypatch.delenv("DESK_ICE_SERVERS", raising=False)
    assert c.get("/api/remote/ice").json() == {"ice_servers": []}
    monkeypatch.setenv("DESK_ICE_SERVERS", json.dumps(
        [{"urls": "stun:stun.example:3478"}, {"urls": ["turn:t.example"], "username": "u", "credential": "p", "x": 1}]))
    assert c.get("/api/remote/ice").json() == {"ice_servers": [
        {"urls": ["stun:stun.example:3478"]},
        {"urls": ["turn:t.example"], "username": "u", "credential": "p"}]}
    for bad in ("{", "[1]", '[{"urls": "http://x"}]', '[{"urls": []}]', '{"urls": "stun:x"}'):
        monkeypatch.setenv("DESK_ICE_SERVERS", bad)
        assert c.get("/api/remote/ice").json() == {"ice_servers": []}, bad

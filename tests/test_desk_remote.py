"""Control of the DJ desk from another device: POST /api/remote/desk and the SSE `desk`
event. The broker is driven directly, the endpoint runs through TestClient with the
session dependency overridden (as test_desk_signal.py). The two ends of the protocol are
tests/js/desk_remote.test.mjs."""
import asyncio
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.routers import desk_remote
from app.routers import remote as remote_router
from app.services import auth, remote
from tests.test_remote import broker, collect  # noqa: F401  (broker is an autouse fixture)

URL = "/api/remote/desk"


def client(username: str | None = "alice") -> TestClient:
    app = FastAPI()
    app.include_router(remote_router.router)
    app.include_router(desk_remote.router)
    if username:
        async def _user():
            return {"username": username}
        app.dependency_overrides[auth.get_current_user] = _user
    return TestClient(app)


def post(c, sender="phone", **body):
    body = {"to": "pc", "to_tab": "t1", "kind": "ping", "sid": "link1", "tab_id": "tabP", **body}
    return c.post(URL, json=body, headers={"X-Device-ID": sender})


def host(username="alice", tab="t1", eligible=True):
    conn = remote.register_listener(username, "pc", tab)
    remote.update_state(username, "pc", remote.sanitize_state({"desk_host": eligible}), tab_id=tab)
    return conn


def taken(conn):
    out = list(conn.desk)
    conn.desk.clear()
    return out


def ctl(c, seq=1, v=0.5, t=None, control="fader", **extra):
    return post(c, kind="ctl", t=time.time() if t is None else t, items=[{"c": control, "seq": seq, "v": v}], **extra)


def act(c, name="mixNow", t=None, iid="link1:1", args=None, **extra):
    return post(c, kind="act", t=time.time() if t is None else t, id=iid, name=name, args=args or {}, **extra)


def test_attach_picks_the_tab_that_can_host_and_stamps_the_sender():
    other = remote.register_listener("alice", "pc", "idle")
    conn = host(tab="desk")
    r = post(client(), kind="attach", to_tab=None)
    assert r.status_code == 200 and r.json()["host_tab"] == "desk" and r.json()["server_time"] > 0
    [m] = taken(conn)
    assert (m["kind"], m["from"], m["from_tab"], m["sid"]) == ("attach", "phone", "tabP", "link1")
    assert not other.desk and not conn.cmds, "a desk message is not a remote command"


def test_no_host_on_a_device_without_the_dj_player():
    conn = host(eligible=False)
    assert post(client(), kind="attach").status_code == 404
    assert not conn.desk


def test_it_needs_a_session_and_refuses_the_remote_and_stream_tokens():
    conn = host()
    c = client(None)
    assert post(c).status_code == 401
    for token in (auth.create_remote_token("alice", "phone"), auth.create_stream_token("alice")):
        r = c.post(URL, json={}, headers={"Authorization": f"Bearer {token}", "X-Device-ID": "phone"})
        assert r.status_code == 401
    assert not conn.desk


def test_another_users_device_is_out_of_reach():
    conn = host("alice")
    c = client("bob")
    for r in (post(c, kind="attach"), post(c), ctl(c), act(c)):
        assert r.status_code == 404
    state = c.post(URL, json={"kind": "state", "sid": "*", "to": [{"device": "pc", "tab": "t1", "sid": "x"}], "data": {}},
                   headers={"X-Device-ID": "phone"})
    assert state.json()["sent"] == 0
    assert not conn.desk


@pytest.mark.parametrize("age,ok", [(0.0, True), (0.2, True), (0.4, False), (30.0, False), (-0.1, True), (-0.5, False), (-5.0, False)])
def test_a_continuous_value_older_than_300_ms_is_refused(age, ok):
    conn = host()
    r = ctl(client(), t=time.time() - age)
    assert r.status_code == (200 if ok else 409)
    assert len(taken(conn)) == (1 if ok else 0)


@pytest.mark.parametrize("age,ok", [(1.0, True), (2.5, False)])
def test_an_action_is_never_accepted_late(age, ok):
    conn = host()
    assert act(client(), t=time.time() - age).status_code == (200 if ok else 409)
    assert len(taken(conn)) == (1 if ok else 0)


def test_an_overtaken_value_is_dropped_and_values_are_bounded():
    conn = host()
    c = client()
    assert ctl(c, seq=2, v=7).status_code == 200
    assert ctl(c, seq=1, v=0.1).json()["dropped"] is True
    assert ctl(c, seq=3, v=0.2, control="cuevol").status_code == 200
    assert ctl(c, seq=1, v=0.3, sid="link2").status_code == 200, "another controller counts on its own"
    assert [(m["items"][0]["c"], m["items"][0]["v"]) for m in taken(conn)] == [("fader", 1.0), ("cuevol", 0.2), ("fader", 0.3)]


def test_a_message_that_waited_past_its_deadline_is_not_delivered():
    conn = host()
    c = client()
    assert ctl(c, seq=1).status_code == 200
    assert act(c).status_code == 200
    assert post(c, kind="ping").status_code == 200
    time.sleep(0.4)
    token = auth.create_remote_token("alice", "pc")
    events, _ = asyncio.run(collect(conn, token, ping=10, limit=0.2))
    assert [d["kind"] for e, d in events if e == "desk"] == ["act", "ping"]


def test_nothing_is_replayed_to_a_reconnected_host():
    old = host()
    c = client()
    assert act(c).status_code == 200
    new = remote.register_listener("alice", "pc", "t1")        # the same tab reconnects
    assert old.closed.is_set() and not new.desk
    remote.unregister_listener(new)
    assert act(c, iid="link1:2").status_code == 404, "nothing is held for a device without a stream"
    assert not remote.register_listener("alice", "pc", "t1").desk


def test_state_reaches_only_the_named_controllers():
    a = remote.register_listener("alice", "phone", "tabP")
    b = remote.register_listener("alice", "tablet", "tabT")
    bystander = remote.register_listener("alice", "laptop", "tabL")
    r = client().post(URL, headers={"X-Device-ID": "pc"}, json={
        "kind": "state", "sid": "*", "host_sid": "h1", "tab_id": "t1", "data": {"rev": 1},
        "to": [{"device": "phone", "tab": "tabP", "sid": "l1"}, {"device": "tablet", "tab": "tabT", "sid": "l2"}]})
    assert r.json()["sent"] == 2
    assert [(m["sid"], m["host_sid"], m["from_tab"]) for m in taken(a) + taken(b)] == [("l1", "h1", "t1"), ("l2", "h1", "t1")]
    assert not bystander.desk


def test_sizes_counts_and_rate_are_bounded():
    conn = host()
    c = client()
    assert post(c, kind="ping", pad="x" * 9000).status_code == 413
    assert c.post(URL, content=b"x" * (600 * 1024), headers={"X-Device-ID": "phone"}).status_code == 413
    many = [{"c": "fader", "seq": i + 1, "v": 0} for i in range(9)]
    assert post(c, kind="ctl", t=time.time(), items=many).status_code == 400
    five = [{"device": f"d{i}", "tab": "t", "sid": "l"} for i in range(5)]
    assert post(c, sender="pc", kind="state", to=five, data={}).status_code == 400
    remote._desk_times.clear()
    codes = []
    for _ in range(remote.DESK_RATE + 1):
        codes.append(post(c).status_code)
        taken(conn)
    assert codes[-1] == 429 and set(codes[:-1]) == {200}
    assert post(c, sender="tablet").status_code == 200, "the limit is per sending device"


@pytest.mark.parametrize("body", [
    {"kind": "nope"}, {"kind": "ctl", "items": [{"c": "volume", "seq": 1, "v": 1}]},
    {"kind": "ctl", "items": [{"c": "fader", "seq": -1, "v": 1}]},
    {"kind": "ctl", "items": [{"c": "fader", "seq": 1, "v": "1"}]},
    {"kind": "act", "id": "a", "name": "rm", "args": {}},
    {"kind": "act", "id": "a", "name": "load", "args": {"item": "x"}},
    {"kind": "act", "id": "a", "name": "load", "args": []},
    {"kind": "ping", "sid": "a b"}, {"kind": "ping", "to": "phone"}, {"kind": "ping", "to_tab": None},
])
def test_malformed_messages_are_refused(body):
    conn = host()
    assert post(client(), t=time.time(), **body).status_code == 400
    assert not conn.desk


def test_an_item_is_sanitised_like_a_queue_item():
    conn = host()
    item = {"name": "n" * 5000, "artist": "a", "nested": {"x": 1}, "bad key": 1}
    assert act(client(), name="load", args={"item": item, "qi": 2}).status_code == 200
    [m] = taken(conn)
    assert m["args"]["item"] == {"name": "n" * 1000, "artist": "a"} and m["args"]["qi"] == 2


def test_a_host_that_stopped_reading_is_not_piled_on():
    conn = host()
    c = client()
    codes = [post(c).status_code for _ in range(remote.DESK_QUEUE_MAX + 1)]
    assert codes[-1] == 404 and len(conn.desk) == remote.DESK_QUEUE_MAX


def test_a_message_reaches_the_named_tab_only():
    one, two = host(tab="t1"), host(tab="t2")
    assert post(client(), to_tab="t2").status_code == 200
    assert [m["kind"] for m in taken(two)] == ["ping"] and not one.desk
    assert post(client(), to_tab="t3").status_code == 404


def test_a_page_that_gives_up_on_its_request_is_no_error():
    from starlette.requests import Request

    async def receive():
        return {"type": "http.disconnect"}
    req = Request({"type": "http", "method": "POST", "path": URL, "query_string": b"",
                   "headers": [(b"x-device-id", b"phone")]}, receive)
    assert asyncio.run(desk_remote.relay(req, user={"username": "alice"})).status_code == 204

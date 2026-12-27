"""Control of the DJ desk from another device of the same user (static/js/deskremote.js).

The server only relays between the two ends — one POST in, one SSE `desk` event out — and
bounds what passes: same user, live stream required, sizes, rate, and an age limit on
everything that changes the mix. It keeps no desk state and holds nothing for later.
"""

import json
import re
import time

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from starlette.requests import ClientDisconnect

from app.dependencies import _DEVICE_ID_RE, _get_device_id
from app.routers.remote import sanitize_item
from app.services import auth, remote

router = APIRouter(prefix="/api/remote", tags=["remote"])

CTL_TTL = 0.3               # a fader move older than this never reaches the mix
ACT_TTL = 2.0               # nor does a button press older than this
_FUTURE = 0.25               # a sender's clock this far ahead is wrong
_FROM_HOST = {"state", "end"}
_FROM_CONTROLLER = {"attach", "ping", "sync", "detach", "ctl", "act"}
_MAX_HOST_BODY = 512 * 1024
_MAX_CONTROLLER_BODY = 8 * 1024
_MAX_TARGETS = 4
_MAX_ITEMS = 8
_ID_RE = re.compile(r'^[A-Za-z0-9_:-]{1,64}$')
_REASON_RE = re.compile(r'^[a-z]{1,24}$')
# control → (min, max)
_CONTROLS = {
    "fader": (0.0, 1.0),
    "rate_A": (0.5, 2.0), "rate_B": (0.5, 2.0),
    "nudge_A": (-1.0, 1.0), "nudge_B": (-1.0, 1.0),
    "cuevol": (0.0, 1.0), "cuemix": (0.0, 1.0),
}
_ACTIONS = {"play", "cue", "setcue", "pfl", "sync", "pitch0", "keylock", "seek", "mixNow", "phrase",
            "manual", "load", "cueRow", "next", "add", "filters", "pool", "lists", "outside", "energy"}


def _bad(why: str):
    raise HTTPException(400, why)


def _scalar(v):
    if v is None or isinstance(v, bool):
        return v
    if isinstance(v, (int, float)):
        return v if remote.is_finite_number(v) else _bad("Invalid number")
    if isinstance(v, str):
        return v[:remote.STR_CAP]
    return _bad("Invalid value")


def _args(v) -> dict:
    """An action's arguments: scalars, one queue item, one short dict or list of scalars."""
    if not isinstance(v, dict) or len(v) > 8:
        _bad("args must be a small object")
    out = {}
    for k, x in v.items():
        if not _ID_RE.match(k):
            _bad("Invalid argument")
        if k == "item":
            if not isinstance(x, dict):
                _bad("item must be an object")
            out[k] = sanitize_item(x)
        elif isinstance(x, dict) and len(x) <= 8:
            out[k] = {str(a)[:32]: _scalar(b) for a, b in x.items()}
        elif isinstance(x, list) and len(x) <= 100:
            out[k] = [_scalar(a) for a in x]
        else:
            out[k] = _scalar(x)
    return out


def _fresh(body: dict, ttl: float) -> float:
    """The deadline of a message that changes the mix, or 409: it is never applied late."""
    t = body.get("t")
    if not remote.is_finite_number(t):
        _bad("t is required")
    age = time.time() - t
    if age > ttl or age < -_FUTURE:
        raise HTTPException(409, "stale")
    return t + ttl


@router.post("/desk")
async def relay(request: Request, user: dict = Depends(auth.get_current_user)):
    username = user["username"]
    sender = _get_device_id(request)
    if not _DEVICE_ID_RE.match(sender):
        _bad("Invalid device ID")
    chunks, size = [], 0
    try:
        async for chunk in request.stream():      # capped while reading: a chunked body has no length
            size += len(chunk)
            if size > _MAX_HOST_BODY:
                raise HTTPException(413, "Message too large")
            chunks.append(chunk)
    except ClientDisconnect:                      # the page gave up on its own request
        return Response(status_code=204)
    try:
        body = json.loads(b"".join(chunks))
    except (ValueError, RecursionError):
        body = None
    if not isinstance(body, dict):
        _bad("Invalid message")
    kind, link = body.get("kind"), body.get("sid")
    if not isinstance(kind, str) or kind not in _FROM_HOST | _FROM_CONTROLLER:
        _bad("Invalid kind")
    if kind not in _FROM_HOST and size > _MAX_CONTROLLER_BODY:
        raise HTTPException(413, "Message too large")
    if not isinstance(link, str) or not (link == "*" and kind in _FROM_HOST or _ID_RE.match(link)):
        _bad("Invalid session ID")
    host_sid = body.get("host_sid")
    if host_sid is not None and not (isinstance(host_sid, str) and _ID_RE.match(host_sid)):
        _bad("Invalid host session ID")
    if not remote.desk_allowed(username, sender):
        raise HTTPException(429, "Too many messages")
    name = auth.get_user_devices(username).get(sender, {}).get("name", "")
    head = {"kind": kind, "from": sender, "from_tab": remote.norm_tab(body.get("tab_id")),
            "from_name": str(name)[:100], "host_sid": host_sid}
    now = {"server_time": time.time()}

    if kind in _FROM_HOST:
        targets = body.get("to")
        if not isinstance(targets, list) or not 0 < len(targets) <= _MAX_TARGETS:
            _bad("Invalid targets")
        data = body.get("data")
        if not isinstance(data, dict):
            _bad("data must be an object")
        if kind == "end":
            reason = data.get("reason")
            data = {"reason": reason} if isinstance(reason, str) and _REASON_RE.match(reason) else {}
        sent = 0
        for t in targets:
            if not isinstance(t, dict):
                _bad("Invalid targets")
            device, tab, to_link = t.get("device"), t.get("tab"), t.get("sid")
            if not (isinstance(device, str) and _DEVICE_ID_RE.match(device) and device != sender
                    and isinstance(tab, str) and remote.TAB_ID_RE.match(tab)
                    and isinstance(to_link, str) and _ID_RE.match(to_link)):
                _bad("Invalid targets")
            sent += remote.send_desk(username, device, tab, {**head, "sid": to_link, "data": data})
        return {**now, "sent": sent}

    target, target_tab = body.get("to"), body.get("to_tab")
    if not isinstance(target, str) or not _DEVICE_ID_RE.match(target) or target == sender:
        _bad("Invalid device ID")
    if target_tab is not None and not (isinstance(target_tab, str) and remote.TAB_ID_RE.match(target_tab)):
        _bad("Invalid tab ID")
    message = {**head, "sid": link}
    if kind == "attach":
        target_tab = remote.desk_host_tab(username, target)
        if not target_tab:
            raise HTTPException(404, "No DJ desk on that device")
    elif not target_tab:
        _bad("to_tab is required")
    if kind == "ctl":
        message["expires"] = _fresh(body, CTL_TTL)
        items = body.get("items")
        if not isinstance(items, list) or not 0 < len(items) <= _MAX_ITEMS:
            _bad("Invalid items")
        out = []
        for it in items:
            if not isinstance(it, dict) or it.get("c") not in _CONTROLS:
                _bad("Invalid control")
            seq, v, iid = it.get("seq"), it.get("v"), it.get("id")
            if not (isinstance(seq, int) and not isinstance(seq, bool) and 0 < seq < 2 ** 53):
                _bad("Invalid seq")
            if not remote.is_finite_number(v):
                _bad("Invalid value")
            if iid is not None and not (isinstance(iid, str) and _ID_RE.match(iid)):
                _bad("Invalid id")
            if not remote.desk_newest(username, sender, link, it["c"], seq):
                continue
            lo, hi = _CONTROLS[it["c"]]
            out.append({"c": it["c"], "seq": seq, "v": min(hi, max(lo, float(v))),
                        "final": it.get("final") is True, "id": iid})
        if not out:
            return {**now, "dropped": True}
        message["items"] = out
    elif kind == "act":
        message["expires"] = _fresh(body, ACT_TTL)
        iid, action = body.get("id"), body.get("name")
        if not (isinstance(iid, str) and _ID_RE.match(iid)):
            _bad("Invalid id")
        if action not in _ACTIONS:
            _bad("Invalid action")
        message.update(id=iid, name=action, args=_args(body.get("args", {})))
    if not remote.send_desk(username, target, target_tab, message):
        raise HTTPException(404, "Device offline")
    return {**now, "host_tab": target_tab}

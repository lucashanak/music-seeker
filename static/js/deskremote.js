// deskremote.js — the protocol of "control the DJ desk from another device": the two ends
// of the link, over POST /api/remote/desk → SSE `desk`. No DOM, no engine, no fetch:
// djdesk.js supplies them (tests/js/desk_remote.test.mjs).
//
// controller → host: attach, ping, sync, detach, ctl (continuous values), act (one-off)
// host → controllers: state (full or changed sections, with acks), end
//
// Rules: a continuous value is coalesced (~25 Hz), numbered per control, and only the
// newest counts; a one-off action carries an id and is applied once; both expire (the
// server's clock) and nothing is ever queued or re-sent across a lost link. After a loss
// the controller reads a full state before it may send again.

export const R = Object.freeze({
  SEND_MS: 40,          // continuous values: one message per 40 ms
  IN_FLIGHT: 3,
  CTL_TTL: 0.3,         // seconds, mirrored by the server (app/routers/desk_remote.py)
  ACT_TTL: 2.0,
  FINAL_ACK_MS: 1500,   // the last value of a gesture is confirmed within this, or reported
  ACT_ACK_MS: 5000,
  LOAD_ACK_MS: 12000,   // a load waits for the audio
  PING_MS: 2000,
  SILENT_MS: 3500,      // no state for this long = the link is down
  ATTACH_MS: 2000,
  GONE_MS: 15000,       // the host has no connection for this long = ended
  HOST_TICK_MS: 100,
  HOST_BEAT_MS: 1000,
  PUBLISH_MS: 40,       // the host posts no more often than this
  BACKOFF_MS: 250,      // after a refused state: doubled each time, up to
  BACKOFF_MAX_MS: 2000, // this (under SILENT_MS)
  HOST_DROP_MS: 8000,   // a controller not heard from
  MAX_CONTROLLERS: 4,
  DRIFT_S: 0.15,        // a position is re-sent when extrapolating it is off by this
});

const newId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

/** The server's clock, estimated from request round trips (the fastest of the last 8). */
export function serverClock(nowMs = () => Date.now()) {
  let samples = [];
  let offset = null;
  return {
    get known() { return offset !== null; },
    now() { return nowMs() / 1000 + (offset ?? 0); },
    sample(t0, t1, serverTime) {
      if (!Number.isFinite(serverTime)) return;
      const off = serverTime - (t0 + t1) / 2000;
      // A clock that jumped (sleep, a time change) invalidates what was measured before.
      // A stalled request disagrees too, but by no more than half its round trip.
      if (offset !== null && Math.abs(off - offset) > Math.max(0.5, (t1 - t0) / 2000)) samples = [];
      samples.push({ rtt: t1 - t0, off });
      if (samples.length > 8) samples.shift();
      offset = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).off;
    },
  };
}

async function timedPost(post, clock, nowMs, body) {
  const t0 = nowMs();
  const res = await post(body);
  clock.sample(t0, nowMs(), res && res.server_time);
  return res;
}

// ───────────────────────── controller ─────────────────────────

/** `post(body)` resolves the server's answer or rejects {status}. `onState(mirror)` after
 *  every state, `onStatus(status, reason)` joining | live | lost | ended, `onFail(msg)`. */
export function createController({ post, hostId, onState, onStatus, onFail, nowMs = () => Date.now() }) {
  const link = newId();
  const clock = serverClock(nowMs);
  let status = 'joining';
  let hostTab = null, hostSid = null, rev = -1;
  let mirror = {};
  let needFull = true;
  let lastStateAt = nowMs(), lastPingAt = 0, lastAttachAt = 0, goneSince = 0;
  let inFlight = 0, lastSendAt = 0, sendTimer = null, timer = null;
  let actN = 0;
  const pending = new Map();      // control → {v, seq, final, id}
  const seqs = new Map();         // control → last seq
  const held = new Set();         // controls a gesture is on
  const dead = new Set();         // gestures that outlived the link: ignored until released
  const waiting = new Map();      // id → {resolve, timer, control}

  function setStatus(s, reason) {
    if (status === s || status === 'ended') return;
    status = s;
    if (s === 'lost' || s === 'ended') dropAll('Not delivered — the connection was lost');
    onStatus(s, reason);
  }

  function dropAll(msg) {
    for (const c of held) dead.add(c);
    held.clear();
    pending.clear();
    let told = false;
    for (const id of [...waiting.keys()]) { settle(id, { ok: false, msg: told ? '' : msg }); told = true; }
    needFull = true;
  }

  function settle(id, result) {
    const w = waiting.get(id);
    if (!w) return;
    waiting.delete(id);
    clearTimeout(w.timer);
    if (!result.ok && result.msg) onFail(result.msg);
    w.resolve(result);
  }

  function wait(id, ms, control) {
    return new Promise((resolve) => {
      const timeout = setTimeout(() => settle(id, { ok: false, msg: 'No answer from the desk' }), ms);
      waiting.set(id, { resolve, timer: timeout, control });
    });
  }

  function body(kind, extra = {}) {
    const b = { to: hostId, kind, sid: link, ...extra };
    if (hostTab) b.to_tab = hostTab;
    if (hostSid) b.host_sid = hostSid;
    return b;
  }

  async function send(b) {
    try {
      const res = await timedPost(post, clock, nowMs, b);
      goneSince = 0;
      return res;
    } catch (e) {
      const code = e && e.status;
      if (code === 404 || code === 409 && b.kind === 'attach') {
        if (!goneSince) goneSince = nowMs();
        setStatus('lost');
      } else if (!code || code >= 500) setStatus('lost');
      throw e;
    }
  }

  async function attach() {
    lastAttachAt = nowMs();
    hostTab = null;
    try {
      const res = await send(body('attach'));
      if (res && res.host_tab) hostTab = res.host_tab;
    } catch { /* tried again from the tick */ }
  }

  function flush() {
    sendTimer = null;
    if (status !== 'live' || !pending.size) return;
    const since = nowMs() - lastSendAt;
    if (inFlight >= R.IN_FLIGHT || since < R.SEND_MS) return schedule(Math.max(5, R.SEND_MS - since));
    const items = [...pending].map(([c, p]) => ({ c, ...p }));
    pending.clear();
    lastSendAt = nowMs();
    inFlight++;
    send(body('ctl', { t: clock.now(), items }))
      .catch(() => { for (const it of items) if (it.final) settle(it.id, { ok: false, msg: 'Move not delivered' }); })
      .finally(() => { inFlight--; if (pending.size) schedule(0); });
  }

  function schedule(ms) {
    if (!sendTimer) sendTimer = setTimeout(flush, ms);
  }

  function push(control, v, final) {
    const seq = (seqs.get(control) || 0) + 1;
    seqs.set(control, seq);
    // A final value still waiting to be sent is superseded by this one: nothing was lost.
    const old = pending.get(control);
    if (old?.final) settle(old.id, { ok: true, msg: '' });
    const p = { v, seq };
    if (final) { p.final = true; p.id = `${link}:${++actN}`; }
    pending.set(control, p);
    const since = nowMs() - lastSendAt;
    if (since >= R.SEND_MS && inFlight < R.IN_FLIGHT) { clearTimeout(sendTimer); sendTimer = null; flush(); }
    else schedule(Math.max(5, R.SEND_MS - since));
    return p;
  }

  const api = {
    link,
    get status() { return status; },
    get mirror() { return mirror; },
    serverNow: () => clock.now(),
    /** A gesture is on this control (or its end is not confirmed yet): do not repaint it. */
    holds(control) {
      if (held.has(control)) return true;
      for (const w of waiting.values()) if (w.control === control) return true;
      return false;
    },
    /** A value of a running gesture. */
    move(control, v) {
      if (status !== 'live' || dead.has(control)) return false;
      held.add(control);
      push(control, v, false);
      return true;
    },
    /** The gesture ended at `v`: delivered and confirmed, or reported. */
    release(control, v) {
      const was = dead.delete(control);
      held.delete(control);
      if (was || status !== 'live') return Promise.resolve({ ok: false });
      const p = push(control, v, true);
      // The wait is on the books before the message can be answered.
      return wait(p.id, R.FINAL_ACK_MS, control);
    },
    /** A one-off action: sent once, never again. */
    act(name, args = {}) {
      if (status !== 'live') { onFail('Not connected to the desk'); return Promise.resolve({ ok: false }); }
      const id = `${link}:${++actN}`;
      const done = wait(id, name === 'load' || name === 'cueRow' ? R.LOAD_ACK_MS : R.ACT_ACK_MS);
      send(body('act', { t: clock.now(), id, name, args }))
        .catch((e) => settle(id, { ok: false, msg: e && e.status === 409 ? 'Too late — not applied' : 'Not delivered' }));
      return done;
    },
    receive(msg) {
      if (!msg || msg.sid !== link || status === 'ended') return;
      if (msg.kind === 'end') { setStatus('ended', msg.data && msg.data.reason); api.stop(true); return; }
      if (msg.kind !== 'state' || !msg.data) return;
      const d = msg.data;
      // A delayed state (a buffered proxy, a woken tab) must not rewind the picture.
      if (d.full) {
        if (msg.host_sid === hostSid && d.rev <= rev && !needFull) return;
        mirror = {};
      } else if (needFull || msg.host_sid !== hostSid || d.rev !== rev + 1) {
        if (!needFull) { needFull = true; send(body('sync')).catch(() => {}); }
        return;
      }
      hostSid = msg.host_sid;
      if (msg.from_tab) hostTab = msg.from_tab;
      rev = d.rev;
      needFull = false;
      Object.assign(mirror, d.sections || {});
      lastStateAt = nowMs();
      goneSince = 0;
      setStatus('live');
      onState(mirror);
      // After the state: the control it confirms is repainted from the value it produced.
      for (const a of d.acks || []) if (a.sid === link) settle(a.id, { ok: a.ok, msg: a.msg });
    },
    tick() {
      if (status === 'ended') return;
      const now = nowMs();
      if (status === 'live' && now - lastStateAt > R.SILENT_MS) setStatus('lost');
      if (goneSince && now - goneSince > R.GONE_MS) { setStatus('ended', 'gone'); api.stop(true); return; }
      if (status === 'live') {
        if (now - lastPingAt >= R.PING_MS) { lastPingAt = now; send(body('ping')).catch(() => {}); }
      } else if (now - lastAttachAt >= R.ATTACH_MS) attach();
    },
    /** The network went away: do not wait for the silence to say so. */
    offline() { setStatus('lost'); },
    start() {
      timer = setInterval(api.tick, 500);
      attach();
    },
    stop(silent = false) {
      clearInterval(timer);
      clearTimeout(sendTimer);
      sendTimer = null;
      for (const id of [...waiting.keys()]) settle(id, { ok: false, msg: '' });
      pending.clear();
      if (!silent && status !== 'ended') post(body('detach')).catch(() => {});
      status = 'ended';
    },
  };
  return api;
}

// ───────────────────────── host ─────────────────────────

/** Is the position worth sending again? */
function posChanged(prev, next, nowS) {
  if (!prev) return true;
  for (const k of ['A', 'B']) {
    const a = prev[k], b = next[k];
    if (!a !== !b) return true;
    if (!b) continue;
    if (a.paused !== b.paused || a.r !== b.r || a.d !== b.d) return true;
    const predicted = a.p + (a.paused ? 0 : (nowS - a.at) * a.r);
    if (Math.abs(predicted - b.p) > R.DRIFT_S) return true;
  }
  return false;
}

/** `snapshot(serverNow)` → sections (plain JSON; `pos` = {A:{p,r,paused,d,at}, B}).
 *  `apply(name, args)` → Promise<{ok,msg}>; `move(control, v)` → {ok,msg}; both act on the
 *  desk. `onControllers(names)` when the set of controllers changes. */
export function createHost({ post, snapshot, apply, move, onControllers, nameOf = (id, given) => given || id, nowMs = () => Date.now() }) {
  const clock = serverClock(nowMs);
  let sid = newId();
  let rev = 0;
  let timer = null;
  let sending = false, again = false, wantFull = false;
  let nextAt = 0, backoff = 0, later = null;
  let lastSentAt = 0;
  let sent = {};                    // section → JSON last sent
  let sentPos = null;
  let acks = [];
  const peers = new Map();          // link → {device, tab, name, seen, ids, seqs}

  // Asked at each change: a controller's name from Settings or its reported label, never
  // the raw device id (a 36-character UUID).
  const names = () => [...peers.values()].map((p) => nameOf(p.device, p.name));
  const targets = () => [...peers].map(([link, p]) => ({ device: p.device, tab: p.tab, sid: link }));

  function changed() {
    onControllers(names());
    if (peers.size && !timer) timer = setInterval(tick, R.HOST_TICK_MS);
    if (!peers.size && timer) {
      clearInterval(timer); clearTimeout(later);
      timer = later = null;
      sent = {}; sentPos = null; acks = []; nextAt = backoff = 0;
    }
  }

  function add(msg) {
    let p = peers.get(msg.sid);
    if (p) { p.seen = nowMs(); return p; }
    // The same device again (a reload) replaces its old link.
    for (const [link, q] of peers) if (q.device === msg.from && q.tab === msg.from_tab) peers.delete(link);
    if (peers.size >= R.MAX_CONTROLLERS) return null;
    p = { device: msg.from, tab: msg.from_tab, name: msg.from_name || '', seen: nowMs(), ids: new Set(), seqs: new Map() };
    peers.set(msg.sid, p);
    changed();
    return p;
  }

  async function publish(full = false) {
    if (full) wantFull = true;
    if (!peers.size) return;
    if (sending) { again = true; return; }
    const wait = nextAt - nowMs();
    if (wait > 0) { later ||= setTimeout(() => { later = null; publish(); }, wait); return; }
    const sections = snapshot(clock.now());
    if (!sections || !peers.size) return;      // the snapshot may find the desk over
    const out = {};
    const isFull = wantFull;
    for (const [k, v] of Object.entries(sections)) {
      if (k === 'pos') continue;
      const json = JSON.stringify(v);
      if (isFull || sent[k] !== json) { out[k] = v; sent[k] = json; }
    }
    const beat = nowMs() - lastSentAt >= R.HOST_BEAT_MS;
    if (sections.pos && (isFull || beat || posChanged(sentPos, sections.pos, clock.now()))) { out.pos = sections.pos; sentPos = sections.pos; }
    if (!isFull && !beat && !acks.length && !Object.keys(out).length) return;
    wantFull = false;
    lastSentAt = nowMs();
    const data = { rev: ++rev, full: isFull, sections: out, acks: acks.splice(0) };
    sending = true;
    nextAt = nowMs() + R.PUBLISH_MS;
    try {
      await timedPost(post, clock, nowMs, { kind: 'state', sid: '*', host_sid: sid, to: targets(), data });
      backoff = 0;
    } catch {
      backoff = Math.min(R.BACKOFF_MAX_MS, backoff * 2 || R.BACKOFF_MS);
      nextAt = nowMs() + backoff;
      wantFull = true;              // what was in it did not arrive
      acks = data.acks.concat(acks).slice(-20);
    } finally {
      sending = false;
      if (again) { again = false; publish(); }
    }
  }

  function tick() {
    const now = nowMs();
    let gone = false;
    for (const [link, p] of peers) if (now - p.seen > R.HOST_DROP_MS) { peers.delete(link); gone = true; }
    if (gone) changed();
    publish();
  }

  function ack(link, id, res) {
    acks.push({ sid: link, id, ok: !!res.ok, msg: res.msg || '' });
  }

  /** Has the message outlived itself? (The server drops most of these; a connection that
   *  buffered it is caught here.) */
  const late = (msg) => !!msg.expires && clock.known && clock.now() > msg.expires + 0.1;

  const host = {
    clock,
    get sid() { return sid; },
    get controllers() { return names(); },
    publish,
    receive(msg) {
      if (!msg || !msg.sid) return;
      if (msg.kind === 'detach') { if (peers.delete(msg.sid)) changed(); return; }
      if (msg.kind === 'attach' || msg.kind === 'sync' || msg.kind === 'ping') {
        const known = peers.has(msg.sid);
        if (!add(msg)) { post({ kind: 'end', sid: msg.sid, to: [{ device: msg.from, tab: msg.from_tab, sid: msg.sid }], data: { reason: 'full' } }).catch(() => {}); return; }
        if (msg.kind !== 'ping' || !known || msg.host_sid !== sid) publish(true);
        return;
      }
      const p = peers.get(msg.sid);
      if (!p) return;
      p.seen = nowMs();
      if (msg.kind === 'ctl') {
        for (const it of msg.items || []) {
          if (!(it.seq > (p.seqs.get(it.c) || 0))) continue;
          p.seqs.set(it.c, it.seq);
          const res = msg.host_sid !== sid ? { ok: false, msg: 'The desk restarted — try again' }
            : late(msg) ? { ok: false, msg: 'Move arrived too late' } : move(it.c, it.v);
          if (it.final && it.id) ack(msg.sid, it.id, res);
        }
        publish();
        return;
      }
      if (msg.kind === 'act') {
        if (!msg.id || p.ids.has(msg.id)) return;
        p.ids.add(msg.id);
        if (p.ids.size > 200) p.ids.delete(p.ids.values().next().value);
        const refuse = msg.host_sid !== sid ? 'The desk restarted — try again' : late(msg) ? 'Too late — not applied' : null;
        const run = refuse ? Promise.resolve({ ok: false, msg: refuse })
          : Promise.resolve(apply(msg.name, msg.args || {})).catch(() => ({ ok: false, msg: 'The desk could not do that' }));
        run.then((res) => { ack(msg.sid, msg.id, res); publish(); });
      }
    },
    /** The desk is over: tell every controller why. */
    end(reason) {
      if (!peers.size) return null;
      const body = { kind: 'end', sid: '*', host_sid: sid, to: targets(), data: { reason } };
      peers.clear();
      changed();
      sid = newId();                // nothing addressed to the old desk is applied
      rev = 0;
      post(body).catch(() => {});
      return body;
    },
  };
  return host;
}

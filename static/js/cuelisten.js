// cuelisten.js — the listening end of "headphones on another device": a small bar that
// offers the desk's headphone mix from another device of the same user, and plays it
// through a plain <audio>. Independent of the player engine: it imports neither, and
// whatever this device is playing stays as it is.
import { receiverStep, mungeSdp, candidateInfo, candidateSummary, statsSummary } from './deskrtc.js';
import { sendSignal, sendByeNow, iceServers, rtcLog, deviceName, canListen } from './cuesignal.js';
import { showToast } from './utils.js';

const VOL_KEY = 'ms_cue_listen_volume';
const NOTICE = {
  ended: (n) => `${n} stopped the headphones`,
  unreachable: (n) => `Could not reach ${n}`,
  lost: (n) => `Lost connection to ${n}`,
};

let _s = null;               // receiverStep's state
let _pc = null;
let _early = [];             // candidates ahead of the remote description
let _audio = null;
let _bar = null;
let _needTap = false;
let _inbox = Promise.resolve();
const _timers = new Map();
let _statsTimer = null;

const log = (ev, extra) => rtcLog('recv', ev, extra);

function volume() {
  let v = NaN;
  try { v = parseFloat(localStorage.getItem(VOL_KEY)); } catch {}
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
}

function clear(n) { clearTimeout(_timers.get(n)); _timers.delete(n); }

function dispatch(ev) {
  const before = _s;
  const res = receiverStep(_s, ev, { supported: canListen() });
  _s = res.s;
  for (const f of res.fx) perform(f, before);
  if ((before && before.phase) !== (_s && _s.phase)) log('phase', { phase: _s ? _s.phase : 'idle' });
  render();
}

function perform(f, before) {
  // A message about the session that just ended goes to ITS sender.
  const t = _s || before;
  if (f.e === 'send') {
    if (!t) return;
    const sid = t.sid;
    const kind = f.kind;
    // Is the message still wanted? The session may have moved on while it could not leave.
    const alive = () => {
      if (kind === 'decline') return !_s || _s.sid === sid;
      if (!_s || _s.sid !== sid) return false;
      if (kind === 'ringing') return _s.phase === 'ringing';
      return kind !== 'accept' || _s.gen === 0;     // the offer answers an accept
    };
    sendSignal(t.from, t.fromTab, sid, kind, f.data, { alive })
      .then((ok) => { if (!ok && kind !== 'bye' && _s && alive()) dispatch({ t: 'gone' }); });
  } else if (f.e === 'reply') sendSignal(f.to, f.tab, f.sid, f.kind, f.data);
  else if (f.e === 'timer') {
    clear(f.name);
    _timers.set(f.name, setTimeout(() => { _timers.delete(f.name); dispatch({ t: 'timeout' }); }, f.ms));
  } else if (f.e === 'cancel') clear(f.name);
  else if (f.e === 'close') closeMedia();
  else if (f.e === 'notice') {
    log('end', { why: f.code });
    showToast((NOTICE[f.code] || NOTICE.lost)(deviceName(before.from, f.name)), f.code !== 'ended');
  } else if (f.e === 'answer') queue(() => answer(f.gen, f.sdp));
  else if (f.e === 'ice') queue(() => addIce(f.data));
}

function queue(fn) {
  const sid = _s && _s.sid, gen = _s && _s.gen;
  _inbox = _inbox.then(fn).catch((e) => {
    log('error', { why: (e && e.name) || 'rtc' });
    // Work of a session or connection that is gone ends nothing.
    if (_s && _s.sid === sid && _s.gen === gen) dispatch({ t: 'error' });
  });
}

function closePc() {
  clearTimeout(_statsTimer);
  const old = _pc;
  _pc = null;
  _early = [];
  if (!old) return;
  old.onicecandidate = old.onconnectionstatechange = old.oniceconnectionstatechange = old.ontrack = null;
  try { old.close(); } catch {}
}

function closeMedia() {
  closePc();
  _needTap = false;
  if (_audio) {
    try { _audio.pause(); _audio.srcObject = null; _audio.remove(); } catch {}
    _audio = null;
  }
}

/** From the Listen tap itself: an element that was told to play inside a gesture may
 *  play when the track arrives a moment later. */
function prepareAudio() {
  _audio = document.createElement('audio');
  _audio.id = 'cueListenAudio';
  _audio.setAttribute('playsinline', '');
  _audio.volume = volume();
  document.body.appendChild(_audio);
  // Paused from outside (a call, audio focus, a pulled headset): say so and wait for
  // the tap; nothing is resumed by itself.
  const el = _audio;
  el.addEventListener('pause', () => {
    if (el !== _audio || !el.paused || el.ended || !_s || _s.phase === 'ringing') return;
    _needTap = true;
    render();
  });
  el.addEventListener('playing', () => {
    if (el !== _audio || !_needTap) return;
    _needTap = false;
    render();
  });
  try {
    _audio.srcObject = new MediaStream();
    const p = _audio.play();
    if (p && p.catch) p.catch(() => {});
  } catch {}
}

function play() {
  if (!_audio) return;
  const el = _audio;
  const p = el.play();
  if (!p || !p.then) return;
  p.then(() => { if (_audio === el && _needTap) { _needTap = false; render(); } })
    .catch((e) => {
      // AbortError: the source changed under an earlier play(); the next one counts.
      if (_audio !== el || (e && e.name === 'AbortError')) return;
      log('blocked', { why: (e && e.name) || '' });
      _needTap = true;
      render();
    });
}

async function answer(gen, sdp) {
  closePc();
  const sess = _s;
  if (!sess || sess.gen !== gen) return;
  const servers = await iceServers();
  if (!_s || _s.sid !== sess.sid || _s.gen !== gen) return;
  const conn = new RTCPeerConnection({ iceServers: servers });
  _pc = conn;
  const mine = [];
  let sent = false;
  const held = [];
  const alive = () => !!_s && _s.sid === sess.sid && _s.gen === gen;
  const ship = (c) => sendSignal(sess.from, sess.fromTab, sess.sid, 'ice', { gen, ...c }, { alive });
  conn.onicecandidate = (e) => {
    if (_pc !== conn) return;
    if (!e.candidate) { log('candidates', { own: candidateSummary(mine) }); return; }
    mine.push(candidateInfo(e.candidate.candidate));
    const c = { candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid, sdpMLineIndex: e.candidate.sdpMLineIndex };
    if (sent) ship(c); else held.push(c);
  };
  conn.oniceconnectionstatechange = () => { if (_pc === conn) log('ice', { state: conn.iceConnectionState }); };
  conn.onconnectionstatechange = () => {
    if (_pc !== conn) return;
    log('conn', { state: conn.connectionState });
    dispatch({ t: 'conn', state: conn.connectionState });
    if (conn.connectionState === 'connected') {
      clearTimeout(_statsTimer);
      _statsTimer = setTimeout(async () => {
        try { if (_pc === conn) log('stats', statsSummary(await conn.getStats())); } catch {}
      }, 3000);
    }
  };
  conn.ontrack = (e) => {
    if (_pc !== conn || !_audio) return;
    // As little buffering as the browser will give: this is for listening ahead.
    try { if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 0; } catch {}
    try { if ('playoutDelayHint' in e.receiver) e.receiver.playoutDelayHint = 0; } catch {}
    _audio.srcObject = e.streams[0] || new MediaStream([e.track]);
    play();
  };
  await conn.setRemoteDescription({ type: 'offer', sdp });
  for (const c of _early) await addIce(c);
  _early = [];
  const desc = await conn.createAnswer();
  const tuned = mungeSdp(desc.sdp);
  // The local answer is what makes Chromium decode in stereo; if an engine refuses
  // the edited text, its own goes in and only the sender is tuned.
  try { await conn.setLocalDescription({ type: 'answer', sdp: tuned }); }
  catch { await conn.setLocalDescription(desc); }
  if (_pc !== conn) return;
  sendSignal(sess.from, sess.fromTab, sess.sid, 'answer', { gen, sdp: tuned }, { alive })
    .then((ok) => { if (!ok && alive()) dispatch({ t: 'gone' }); });
  log('answer', { gen });
  sent = true;
  held.forEach(ship);
}

async function addIce(d) {
  const c = { candidate: d.candidate, sdpMid: d.sdpMid, sdpMLineIndex: d.sdpMLineIndex };
  if (!_pc || !_pc.remoteDescription) { _early.push(c); return; }
  try { await _pc.addIceCandidate(c); } catch (e) { log('badcand', { why: (e && e.name) || '' }); }
}

// ── the bar ──
function build() {
  const el = document.createElement('div');
  el.className = 'cue-listen';
  el.id = 'cueListen';
  el.setAttribute('role', 'region');
  el.setAttribute('aria-label', 'Headphones for another device');
  el.innerHTML = `
    <span class="cue-listen-text" data-r="text" aria-live="polite"></span>
    <input type="range" data-r="vol" min="0" max="100" step="1" aria-label="Headphone volume">
    <button type="button" class="cue-listen-btn cue-listen-primary" data-r="listen">Listen</button>
    <button type="button" class="cue-listen-btn cue-listen-primary" data-r="tap">Tap to play</button>
    <button type="button" class="cue-listen-btn" data-r="dismiss">Dismiss</button>
    <button type="button" class="cue-listen-btn" data-r="stop">Stop</button>`;
  const q = (r) => el.querySelector(`[data-r="${r}"]`);
  q('listen').addEventListener('click', () => {
    if (!_s || _s.phase !== 'ringing') return;
    prepareAudio();
    dispatch({ t: 'listen' });
  });
  q('tap').addEventListener('click', () => play());
  q('dismiss').addEventListener('click', () => dispatch({ t: 'dismiss' }));
  q('stop').addEventListener('click', () => dispatch({ t: 'stop' }));
  const vol = q('vol');
  vol.addEventListener('input', () => {
    const v = Number(vol.value) / 100;
    if (_audio) _audio.volume = v;
    try { localStorage.setItem(VOL_KEY, String(v)); } catch {}
  });
  // Its arrow keys are its own, not the player's seek keys.
  vol.addEventListener('keydown', (e) => e.stopPropagation());
  document.body.appendChild(el);
  return el;
}

function render() {
  if (!_s) {
    if (_bar) { _bar.remove(); _bar = null; document.body.classList.remove('cue-listening'); }
    return;
  }
  if (!_bar) _bar = build();
  const q = (r) => _bar.querySelector(`[data-r="${r}"]`);
  const name = deviceName(_s.from, _s.name);
  const text = {
    ringing: `Headphones for ${name}`,
    connecting: `Connecting headphones for ${name}…`,
    live: `Headphones for ${name}`,
    lost: `Reconnecting to ${name}…`,
  }[_s.phase];
  if (q('text').textContent !== text) q('text').textContent = text;
  const ringing = _s.phase === 'ringing';
  q('listen').hidden = q('dismiss').hidden = !ringing;
  q('stop').hidden = q('vol').hidden = ringing;
  q('tap').hidden = ringing || !_needTap;
  if (document.activeElement !== q('vol')) q('vol').value = Math.round(volume() * 100);
  _bar.dataset.phase = _s.phase;
  document.body.classList.add('cue-listening');
  document.body.style.setProperty('--cue-listen-h', `${_bar.offsetHeight + 8}px`);
}

export function init() {
  if (typeof document === 'undefined') return;
  document.addEventListener('remote:signal', (e) => {
    const m = e.detail || {};
    // ringing/accept/decline/answer are for the desk's end (cuesend.js).
    if (!['invite', 'offer', 'ice', 'bye'].includes(m.kind)) return;
    if (m.kind === 'invite') log('invite', { ok: canListen() });
    else if (m.kind === 'offer') log('offer');
    dispatch({ t: 'signal', msg: m });
  });
  // Signing out: the goodbye has to leave now, while the token is still there.
  document.addEventListener('remote:stopped', () => {
    if (!_s) return;
    sendByeNow(_s.from, _s.fromTab, _s.sid);
    dispatch({ t: 'stop', said: true });
  });
  window.addEventListener('pagehide', () => {
    if (_s) sendByeNow(_s.from, _s.fromTab, _s.sid);
  });
}

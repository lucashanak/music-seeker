// cuesend.js — the desk's end of "headphones on another device": a send-only
// RTCPeerConnection fed by the cue bus's MediaStreamDestination (cuebus.js builds and
// releases it; this module never touches the audio graph).
import { senderStart, senderStep, mungeSdp, candidateInfo, candidateSummary, statsSummary, MAX_BITRATE } from './deskrtc.js';
import { sendSignal, sendByeNow, iceServers, rtcLog, deviceName } from './cuesignal.js';

const FAIL_TEXT = {
  unreachable: (n) => `Could not reach ${n}`,
  noanswer: (n) => `${n} did not answer`,
  declined: (n) => `${n} declined`,
  busy: (n) => `${n} is listening to another device`,
  unsupported: (n) => `${n} cannot play the headphones`,
  stopped: (n) => `${n} stopped listening`,
  lost: (n) => `Lost connection to ${n}`,
  error: () => 'Could not send the headphone audio',
};

const newSid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

/**
 * Start sending `stream` to device `to`. Returns at once: the other side has to tap
 * Listen first. `onState(phase)` follows the handshake, `onFail(message)` is called
 * once when it is over for a reason the user should see.
 */
export function openSendPeer({ stream, to, name, onState = () => {}, onFail = () => {} }) {
  const sid = newSid();
  const who = deviceName(to, name);
  const timers = new Map();
  let state = null;
  let peerTab = null;
  let pc = null;
  let gen = 0;
  let pendingRemote = [];      // the peer's candidates that came before its answer
  let inbox = Promise.resolve();
  let statsTimer = null;

  const log = (ev, extra) => rtcLog('send', ev, extra);

  function run(res) {
    const before = state && state.phase;
    state = res.s;
    for (const f of res.fx) perform(f);
    if (state.phase !== before) { log('phase', { phase: state.phase }); onState(state.phase); }
  }
  const dispatch = (ev) => { if (state && state.phase !== 'ended') run(senderStep(state, ev)); };

  function clear(n) { clearTimeout(timers.get(n)); timers.delete(n); }

  function closePc() {
    clearTimeout(statsTimer);
    const old = pc;
    pc = null;
    pendingRemote = [];
    if (!old) return;
    old.onicecandidate = old.onconnectionstatechange = old.oniceconnectionstatechange = null;
    try { old.close(); } catch {}
  }

  function perform(f) {
    if (f.e === 'send') {
      const kind = f.kind;
      if (kind === 'invite') log('invite');
      sendSignal(to, peerTab, sid, kind, f.data).then((ok) => { if (!ok && kind !== 'bye') dispatch({ t: 'gone' }); });
    } else if (f.e === 'timer') {
      clear(f.name);
      timers.set(f.name, setTimeout(() => { timers.delete(f.name); dispatch({ t: 'timeout', name: f.name }); }, f.ms));
    } else if (f.e === 'cancel') clear(f.name);
    else if (f.e === 'offer') offer(f.gen).catch((e) => { log('error', { why: (e && e.name) || 'offer' }); dispatch({ t: 'error' }); });
    else if (f.e === 'close') dispose();
    else if (f.e === 'fail') {
      log('fail', { why: f.code });
      onFail(`${(FAIL_TEXT[f.code] || FAIL_TEXT.error)(who)} — cue is off`);
    }
  }

  async function offer(n) {
    closePc();
    gen = n;
    const servers = await iceServers();
    if (gen !== n || state.phase === 'ended') return;
    const conn = new RTCPeerConnection({ iceServers: servers });
    pc = conn;
    const mine = [];
    let sent = false;
    const held = [];
    const ship = (c) => sendSignal(to, peerTab, sid, 'ice', { gen: n, ...c });
    conn.onicecandidate = (e) => {
      if (pc !== conn) return;
      if (!e.candidate) { log('candidates', { own: candidateSummary(mine) }); return; }
      mine.push(candidateInfo(e.candidate.candidate));
      const c = { candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid, sdpMLineIndex: e.candidate.sdpMLineIndex };
      if (sent) ship(c); else held.push(c);
    };
    conn.oniceconnectionstatechange = () => { if (pc === conn) log('ice', { state: conn.iceConnectionState }); };
    conn.onconnectionstatechange = () => {
      if (pc !== conn) return;
      log('conn', { state: conn.connectionState });
      dispatch({ t: 'conn', state: conn.connectionState });
      if (conn.connectionState === 'connected') {
        clearTimeout(statsTimer);
        statsTimer = setTimeout(async () => {
          try { if (pc === conn) log('stats', statsSummary(await conn.getStats())); } catch {}
        }, 3000);
      }
    };
    for (const track of stream.getAudioTracks()) {
      try { track.contentHint = 'music'; } catch {}
      conn.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
    }
    const desc = await conn.createOffer();
    await conn.setLocalDescription(desc);
    if (pc !== conn) return;
    sendSignal(to, peerTab, sid, 'offer', { gen: n, sdp: mungeSdp(desc.sdp) })
      .then((ok) => { if (!ok) dispatch({ t: 'gone' }); });
    log('offer', { gen: n });
    sent = true;
    held.forEach(ship);
  }

  async function onAnswer(d) {
    const conn = pc;
    if (!conn || d.gen !== gen) return;
    log('answer', { gen: d.gen });
    await conn.setRemoteDescription({ type: 'answer', sdp: mungeSdp(d.sdp) });
    for (const c of pendingRemote) await addCandidate(conn, c);
    pendingRemote = [];
    try {
      for (const s of conn.getSenders()) {
        const p = s.getParameters();
        if (!p.encodings || !p.encodings.length) continue;
        p.encodings[0].maxBitrate = MAX_BITRATE;
        await s.setParameters(p);
      }
    } catch {}
  }

  async function addCandidate(conn, c) {
    try { await conn.addIceCandidate(c); } catch (e) { log('badcand', { why: (e && e.name) || '' }); }
  }

  async function handle(m) {
    const d = m.data || {};
    if (m.from_tab) peerTab = m.from_tab;
    if (m.kind === 'answer') await onAnswer(d);
    else if (m.kind === 'ice') {
      if (d.gen !== gen) return;
      const c = { candidate: d.candidate, sdpMid: d.sdpMid, sdpMLineIndex: d.sdpMLineIndex };
      if (pc && pc.remoteDescription) await addCandidate(pc, c); else pendingRemote.push(c);
    } else dispatch({ t: m.kind, reason: d.reason });
  }

  const onSignal = (e) => {
    const m = e.detail || {};
    if (m.sid !== sid || m.from !== to) return;
    inbox = inbox.then(() => handle(m)).catch((err) => { log('error', { why: (err && err.name) || 'signal' }); dispatch({ t: 'error' }); });
  };
  const onUnload = () => { if (state && state.phase !== 'ended') sendByeNow(to, peerTab, sid); };
  const onLogout = () => close();

  function dispose() {
    for (const n of [...timers.keys()]) clear(n);
    closePc();
    document.removeEventListener('remote:signal', onSignal);
    document.removeEventListener('remote:stopped', onLogout);
    window.removeEventListener('pagehide', onUnload);
  }

  function close() {
    dispatch({ t: 'stop' });
    dispose();
  }

  document.addEventListener('remote:signal', onSignal);
  document.addEventListener('remote:stopped', onLogout);
  window.addEventListener('pagehide', onUnload);
  run(senderStart());

  return { variant: 'peer', latency: null, name: who, phase: () => state.phase, close };
}

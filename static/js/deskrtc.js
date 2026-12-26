// deskrtc.js — the pure half of "headphones on another device": SDP tuning and the two
// signalling state machines. No DOM, no WebRTC, no imports (tests/js/desk_rtc.test.mjs).
// cuesend.js (the desk's device) and cuelisten.js (the listening device) do the effects.
//
// Protocol, over POST /api/remote/signal → SSE `signal`:
//   sender → invite ; receiver → ringing ; (tap Listen) receiver → accept
//   sender → offer{gen} ; receiver → answer{gen} ; both → ice{gen} ; either → bye
//   receiver → decline{reason: declined|busy|unsupported}
// The offer is made only AFTER the tap: nothing in the handshake waits on a human
// while ICE is running, and the 10 s connect timeout means what it says.

export const T = Object.freeze({
  REACH_MS: 10000,      // invite → ringing, offer → connected, listen → offer
  ANSWER_MS: 60000,     // ringing → accept (a person has to take the phone out)
  RING_MS: 65000,       // the receiver's banner; a little longer than ANSWER_MS
  GRACE_MS: 3000,       // 'disconnected' often heals by itself
  STABLE_MS: 30000,     // live this long = the one automatic reconnect is available again
  LOST_MS: 15000,       // receiver: no healing and no new offer
});

export const MAX_BITRATE = 256000;

// ── SDP ──
/** Music settings for every Opus payload of the audio section: stereo, high bit rate,
 *  in-band FEC, no DTX, 10 ms packets. fmtp in a description tells the OTHER side's
 *  encoder what to send, so it is the answer that decides what the desk sends. */
export function mungeSdp(sdp, { maxBitrate = MAX_BITRATE } = {}) {
  if (typeof sdp !== 'string' || !sdp) return sdp;
  const lines = sdp.split(/\r\n|\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  const start = lines.findIndex((l) => l.startsWith('m=audio'));
  if (start < 0) return sdp;
  let end = lines.findIndex((l, i) => i > start && l.startsWith('m='));
  if (end < 0) end = lines.length;
  const section = lines.slice(start, end).filter((l) => !l.startsWith('a=ptime:'));
  const pts = section.map((l) => /^a=rtpmap:(\d+) opus\//i.exec(l)).filter(Boolean).map((m) => m[1]);
  if (!pts.length) return sdp;
  const want = {
    stereo: '1', 'sprop-stereo': '1', maxaveragebitrate: String(maxBitrate),
    useinbandfec: '1', usedtx: '0',
  };
  for (const pt of pts) {
    const head = `a=fmtp:${pt} `;
    const at = section.findIndex((l) => l.startsWith(head));
    const params = new Map();
    if (at >= 0) {
      for (const p of section[at].slice(head.length).split(';')) {
        const eq = p.indexOf('=');
        const k = (eq < 0 ? p : p.slice(0, eq)).trim();
        if (k) params.set(k, eq < 0 ? null : p.slice(eq + 1).trim());
      }
    }
    for (const [k, v] of Object.entries(want)) params.set(k, v);
    const line = head + [...params].map(([k, v]) => (v === null ? k : `${k}=${v}`)).join(';');
    if (at >= 0) section[at] = line;
    else section.splice(section.findIndex((l) => l.startsWith(`a=rtpmap:${pt} `)) + 1, 0, line);
  }
  section.push('a=ptime:10');
  return [...lines.slice(0, start), ...section, ...lines.slice(end)].join('\r\n') + '\r\n';
}

/** What may be logged about a candidate line: its type and whether it hides behind an
 *  mDNS name. Never the address. */
export function candidateInfo(line) {
  const f = String(line || '').trim().replace(/^a=/, '').replace(/^candidate:/, '').split(/\s+/);
  const at = f.indexOf('typ');
  if (at < 0 || f.length < 6) return null;
  const type = ['host', 'srflx', 'prflx', 'relay'].includes(f[at + 1]) ? f[at + 1] : 'other';
  return { type, mdns: /\.local$/i.test(f[4]) };
}

/** "host:2,srflx:1 mdns:2" for the log. */
export function candidateSummary(infos) {
  const n = {};
  let mdns = 0;
  for (const i of infos) { if (!i) continue; n[i.type] = (n[i.type] || 0) + 1; if (i.mdns) mdns++; }
  return `${Object.entries(n).map(([k, v]) => `${k}:${v}`).join(',') || 'none'} mdns:${mdns}`;
}

/** One flat line out of a getStats() report: selected pair types, RTT, jitter buffer. */
export function statsSummary(report) {
  const all = [];
  if (report && typeof report.forEach === 'function') report.forEach((s) => all.push(s));
  const byId = new Map(all.map((s) => [s.id, s]));
  const transport = all.find((s) => s.type === 'transport' && s.selectedCandidatePairId);
  const pair = (transport && byId.get(transport.selectedCandidatePairId))
    || all.find((s) => s.type === 'candidate-pair' && (s.selected || (s.nominated && s.state === 'succeeded')));
  const type = (id) => (byId.get(id) || {}).candidateType || null;
  const ms = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10 : null);
  const inbound = all.find((s) => s.type === 'inbound-rtp' && (s.kind || s.mediaType) === 'audio');
  return {
    local: pair ? type(pair.localCandidateId) : null,
    remote: pair ? type(pair.remoteCandidateId) : null,
    rtt: pair ? ms(pair.currentRoundTripTime) : null,
    jbuf: inbound && inbound.jitterBufferEmittedCount > 0
      ? ms(inbound.jitterBufferDelay / inbound.jitterBufferEmittedCount) : null,
    lost: inbound && Number.isFinite(inbound.packetsLost) ? inbound.packetsLost : null,
  };
}

// ── sender ──
// step(state, event) → { s, fx }. Effects, performed in order by the caller:
//   send{kind,data} offer{gen} timer{name,ms} cancel{name} fail{code} close
const send = (kind, data = {}) => ({ e: 'send', kind, data });
const timer = (name, ms) => ({ e: 'timer', name, ms });
const cancel = (name) => ({ e: 'cancel', name });

export function senderStart() {
  return { s: { phase: 'inviting', gen: 0, retried: false }, fx: [send('invite'), timer('wait', T.REACH_MS)] };
}

function senderEnd(s, code, { bye = true } = {}) {
  const fx = [cancel('wait'), cancel('grace'), cancel('stable')];
  if (bye) fx.push(send('bye', { reason: code || 'closed' }));
  fx.push({ e: 'close' });
  if (code) fx.push({ e: 'fail', code });
  return { s: { ...s, phase: 'ended' }, fx };
}

function senderRetry(s) {
  if (s.retried) return senderEnd(s, 'lost');
  const gen = s.gen + 1;
  return {
    s: { ...s, phase: 'reconnecting', retried: true, gen },
    fx: [cancel('grace'), cancel('stable'), timer('wait', T.REACH_MS), { e: 'offer', gen }],
  };
}

export function senderStep(s, ev) {
  const none = { s, fx: [] };
  if (s.phase === 'ended') return none;
  const waiting = s.phase === 'inviting' || s.phase === 'ringing';
  switch (ev.t) {
    case 'stop': return senderEnd(s, null, { bye: !ev.said });
    case 'gone': return senderEnd(s, s.phase === 'live' || s.phase === 'reconnecting' ? 'lost' : 'unreachable', { bye: false });
    case 'error': return senderEnd(s, 'error');
    case 'bye': return senderEnd(s, ev.reason === 'replaced' ? 'replaced' : 'stopped', { bye: false });
    case 'decline':
      return senderEnd(s, ['busy', 'unsupported'].includes(ev.reason) ? ev.reason : 'declined', { bye: false });
    case 'ringing':
      return s.phase === 'inviting' ? { s: { ...s, phase: 'ringing' }, fx: [timer('wait', T.ANSWER_MS)] } : none;
    case 'accept':
      if (!waiting) return none;
      return { s: { ...s, phase: 'connecting', gen: s.gen + 1 }, fx: [timer('wait', T.REACH_MS), { e: 'offer', gen: s.gen + 1 }] };
    case 'timeout':
      if (ev.name === 'grace') return s.phase === 'live' ? senderRetry(s) : none;
      if (ev.name === 'stable') return s.phase === 'live' ? { s: { ...s, retried: false }, fx: [] } : none;
      if (s.phase === 'inviting' || s.phase === 'connecting') return senderEnd(s, 'unreachable');
      if (s.phase === 'ringing') return senderEnd(s, 'noanswer');
      if (s.phase === 'reconnecting') return senderEnd(s, 'lost');
      return none;
    case 'conn':
      if (waiting) return none;
      if (ev.state === 'connected') {
        // Healed by itself: the stable period starts over, or the reconnect is never earned back.
        if (s.phase === 'live') return { s, fx: [cancel('grace'), timer('stable', T.STABLE_MS)] };
        return { s: { ...s, phase: 'live' }, fx: [cancel('wait'), cancel('grace'), timer('stable', T.STABLE_MS)] };
      }
      if (ev.state === 'failed') return senderRetry(s);
      if (ev.state === 'disconnected' && s.phase === 'live') return { s, fx: [cancel('stable'), timer('grace', T.GRACE_MS)] };
      return none;
    default: return none;
  }
}

// ── receiver ──
// One session at a time. `s` = null (idle) or {phase, from, fromTab, name, sid, gen}.
// Effects also: answer{gen,sdp} ice{data} reply{to,tab,sid,kind,data} (a message to
// someone who is NOT the current session) notice{code,name}.
export function receiverStep(s, ev, { supported = true } = {}) {
  const none = { s, fx: [] };
  const end = (code, { bye = null } = {}) => {
    const fx = [cancel('wait')];
    if (bye) fx.push(send('bye', { reason: bye }));
    fx.push({ e: 'close' });
    if (code) fx.push({ e: 'notice', code, name: s.name });
    return { s: null, fx };
  };

  if (ev.t === 'signal') {
    const m = ev.msg || {};
    if (m.kind === 'invite') {
      const reply = (kind, data = {}) => ({ e: 'reply', to: m.from, tab: m.from_tab, sid: m.sid, kind, data });
      if (!supported) return { s, fx: [reply('decline', { reason: 'unsupported' })] };
      // One sender: another device is refused; the same device (reload, new desk
      // session) replaces its own earlier one.
      if (s && s.from !== m.from) return { s, fx: [reply('decline', { reason: 'busy' })] };
      if (s && s.sid === m.sid) return none;          // the same invitation, sent again
      // The replaced session (another window of that device) is told, or it would
      // reconnect to a listener that is gone.
      const bye = s ? [{ e: 'reply', to: s.from, tab: s.fromTab, sid: s.sid, kind: 'bye', data: { reason: 'replaced' } }, { e: 'close' }] : [];
      const next = { phase: 'ringing', from: m.from, fromTab: m.from_tab, name: m.from_name || '', sid: m.sid, gen: 0 };
      return {
        s: next,
        fx: [...bye, timer('wait', T.RING_MS), send('ringing')],
      };
    }
    if (!s || m.sid !== s.sid || m.from !== s.from) return none;
    const d = m.data || {};
    if (m.kind === 'bye') return end(s.phase === 'ringing' ? null : 'ended');
    if (m.kind === 'offer') {
      if (s.phase === 'ringing' || !(d.gen > s.gen)) return none;   // not tapped yet, or stale
      const fx = [{ e: 'answer', gen: d.gen, sdp: d.sdp }];
      if (s.phase !== 'live') fx.unshift(timer('wait', T.REACH_MS));
      return { s: { ...s, gen: d.gen }, fx };
    }
    if (m.kind === 'ice') return d.gen === s.gen ? { s, fx: [{ e: 'ice', data: d }] } : none;
    return none;
  }

  if (!s) return none;
  switch (ev.t) {
    case 'listen':
      if (s.phase !== 'ringing') return none;
      return { s: { ...s, phase: 'connecting' }, fx: [timer('wait', T.REACH_MS), send('accept')] };
    case 'dismiss':
      if (s.phase !== 'ringing') return none;
      return { s: null, fx: [cancel('wait'), send('decline', { reason: 'declined' }), { e: 'close' }] };
    case 'stop':
      return end(null, { bye: ev.said ? null : 'stopped' });
    case 'gone': return end('unreachable');
    case 'error': return end('unreachable', { bye: 'error' });
    case 'conn':
      if (s.phase === 'ringing') return none;
      if (ev.state === 'connected') return { s: { ...s, phase: 'live' }, fx: [cancel('wait')] };
      if ((ev.state === 'failed' || ev.state === 'disconnected') && s.phase === 'live') {
        return { s: { ...s, phase: 'lost' }, fx: [timer('wait', T.LOST_MS)] };
      }
      return none;
    case 'timeout':
      if (s.phase === 'ringing') return end(null);
      if (s.phase === 'connecting') return end('unreachable', { bye: 'unreachable' });
      if (s.phase === 'lost') return end('lost', { bye: 'lost' });
      return none;
    default: return none;
  }
}

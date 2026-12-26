// "Headphones on another device": SDP tuning and the signalling state machines
// (static/js/deskrtc.js). Run: node --test tests/js/desk_rtc.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../../static/js/deskrtc.js';

const CHROME = [
  'v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111 63 9', 'c=IN IP4 0.0.0.0', 'a=ptime:20',
  'a=rtpmap:111 opus/48000/2', 'a=rtcp-fb:111 transport-cc', 'a=fmtp:111 minptime=10;useinbandfec=1;usedtx=1;stereo=0',
  'a=rtpmap:63 red/48000/2', 'a=fmtp:63 111/111', 'a=rtpmap:9 G722/8000',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'a=sctp-port:5000', '',
].join('\r\n');

test('sdp: music settings on Opus, 10 ms packets, everything else as it was', () => {
  const out = R.mungeSdp(CHROME);
  const fmtp = out.split('\r\n').find((l) => l.startsWith('a=fmtp:111 '));
  for (const p of ['minptime=10', 'stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=256000', 'useinbandfec=1', 'usedtx=0']) {
    assert.ok(fmtp.slice('a=fmtp:111 '.length).split(';').includes(p), `${p} in ${fmtp}`);
  }
  assert.equal(out.match(/a=ptime:/g).length, 1);
  assert.ok(out.indexOf('a=ptime:10') < out.indexOf('m=application'), 'inside the audio section');
  assert.ok(out.includes('a=fmtp:63 111/111\r\n'), 'another payload untouched');
  assert.ok(out.endsWith('a=sctp-port:5000\r\n'));
  assert.equal(R.mungeSdp(out), out, 'a second pass changes nothing');
});

test('sdp: an Opus line without fmtp gets one; no audio or no Opus is left alone', () => {
  const bare = 'v=0\nm=audio 9 RTP 109\na=rtpmap:109 opus/48000/2\n';
  const out = R.mungeSdp(bare, { maxBitrate: 192000 });
  const lines = out.split('\r\n');
  assert.equal(lines[lines.indexOf('a=rtpmap:109 opus/48000/2') + 1].startsWith('a=fmtp:109 stereo=1;'), true);
  assert.ok(out.includes('maxaveragebitrate=192000'));
  assert.equal(R.mungeSdp('v=0\r\nm=video 9 RTP 96\r\n'), 'v=0\r\nm=video 9 RTP 96\r\n');
  assert.equal(R.mungeSdp('v=0\r\nm=audio 9 RTP 0\r\na=rtpmap:0 PCMU/8000\r\n'), 'v=0\r\nm=audio 9 RTP 0\r\na=rtpmap:0 PCMU/8000\r\n');
  assert.equal(R.mungeSdp(undefined), undefined);
});

test('candidates and stats: types and mDNS only, never an address', () => {
  assert.deepEqual(R.candidateInfo('candidate:1 1 udp 2113937151 1a2b-3c.local 5000 typ host generation 0'), { type: 'host', mdns: true });
  assert.deepEqual(R.candidateInfo('a=candidate:2 1 udp 1 203.0.113.7 5001 typ srflx raddr 0.0.0.0 rport 0'), { type: 'srflx', mdns: false });
  assert.equal(R.candidateInfo(''), null);
  const line = R.candidateSummary([{ type: 'host', mdns: true }, { type: 'host', mdns: false }, null]);
  assert.equal(line, 'host:2 mdns:1');
  const rep = new Map([
    ['T', { id: 'T', type: 'transport', selectedCandidatePairId: 'P' }],
    ['P', { id: 'P', type: 'candidate-pair', localCandidateId: 'L', remoteCandidateId: 'Q', currentRoundTripTime: 0.0042 }],
    ['L', { id: 'L', type: 'local-candidate', candidateType: 'host', address: '10.0.0.1' }],
    ['Q', { id: 'Q', type: 'remote-candidate', candidateType: 'prflx', address: '10.0.0.2' }],
    ['I', { id: 'I', type: 'inbound-rtp', kind: 'audio', jitterBufferDelay: 2, jitterBufferEmittedCount: 100, packetsLost: 3 }],
  ]);
  const st = R.statsSummary(rep);
  assert.deepEqual(st, { local: 'host', remote: 'prflx', rtt: 4.2, jbuf: 20, lost: 3 });
  assert.ok(!JSON.stringify(st).includes('10.0.0'));
  assert.equal(R.statsSummary(new Map()).local, null);
});

// ── sender ──
const run = (s, ...events) => {
  let fx = [];
  for (const ev of events) { const r = R.senderStep(s, typeof ev === 'string' ? { t: ev } : ev); s = r.s; fx = r.fx; }
  return { s, fx };
};
const kinds = (fx) => fx.map((f) => (f.e === 'send' ? `send:${f.kind}` : f.e === 'timer' ? `timer:${f.name}:${f.ms}` : f.e === 'fail' ? `fail:${f.code}` : f.e));
const conn = (state) => ({ t: 'conn', state });
const timeout = (name = 'wait') => ({ t: 'timeout', name });
const live = () => run(R.senderStart().s, 'ringing', 'accept', conn('connected')).s;

test('sender: invite → ringing → accept → offer → live', () => {
  const a = R.senderStart();
  assert.deepEqual(kinds(a.fx), ['send:invite', 'timer:wait:10000']);
  const b = run(a.s, 'ringing');
  assert.deepEqual([b.s.phase, kinds(b.fx)], ['ringing', ['timer:wait:60000']]);
  const c = run(b.s, 'accept');
  assert.deepEqual([c.s.phase, c.s.gen, kinds(c.fx)], ['connecting', 1, ['timer:wait:10000', 'offer']]);
  assert.equal(run(c.s, conn('connecting')).s.phase, 'connecting');
  const d = run(c.s, conn('connected'));
  assert.equal(d.s.phase, 'live');
  assert.ok(kinds(d.fx).includes('timer:stable:30000'));
  assert.equal(run(a.s, 'accept').s.phase, 'connecting', 'a lost "ringing" does not stall it');
});

test('sender: every way it can fail ends once, with its reason', () => {
  const inviting = R.senderStart().s;
  const failed = (r) => [r.s.phase, kinds(r.fx).find((k) => k.startsWith('fail')), kinds(r.fx).includes('send:bye')];
  assert.deepEqual(failed(run(inviting, timeout())), ['ended', 'fail:unreachable', true]);
  assert.deepEqual(failed(run(inviting, 'gone')), ['ended', 'fail:unreachable', false]);
  assert.deepEqual(failed(run(inviting, 'ringing', timeout())), ['ended', 'fail:noanswer', true]);
  assert.deepEqual(failed(run(inviting, 'ringing', 'accept', timeout())), ['ended', 'fail:unreachable', true]);
  assert.deepEqual(failed(run(inviting, { t: 'decline', reason: 'declined' })), ['ended', 'fail:declined', false]);
  assert.deepEqual(failed(run(inviting, { t: 'decline', reason: 'busy' })), ['ended', 'fail:busy', false]);
  assert.deepEqual(failed(run(inviting, { t: 'decline', reason: 'unsupported' })), ['ended', 'fail:unsupported', false]);
  assert.deepEqual(failed(run(live(), 'bye')), ['ended', 'fail:stopped', false]);
  const stopped = run(live(), 'stop');
  assert.deepEqual(failed(stopped), ['ended', undefined, true]);
  assert.deepEqual(run(stopped.s, 'bye', conn('failed'), timeout()).fx, [], 'nothing after the end');
});

test('sender: one automatic reconnect, then it gives up; a stable stretch earns another', () => {
  const l = live();
  const gone = run(l, conn('disconnected'));
  assert.deepEqual([gone.s.phase, kinds(gone.fx)], ['live', ['cancel', 'timer:grace:3000']]);
  assert.deepEqual(kinds(run(gone.s, conn('connected')).fx), ['cancel', 'timer:stable:30000'], 'healed by itself');
  const re = run(gone.s, timeout('grace'));
  assert.deepEqual([re.s.phase, re.s.gen, re.s.retried], ['reconnecting', 2, true]);
  assert.ok(kinds(re.fx).includes('offer'));
  assert.equal(run(re.s, timeout()).s.phase, 'ended');
  assert.ok(kinds(run(re.s, timeout()).fx).includes('fail:lost'));
  assert.ok(kinds(run(re.s, conn('failed')).fx).includes('fail:lost'));
  const back = run(re.s, conn('connected'));
  assert.equal(back.s.phase, 'live');
  assert.ok(kinds(run(back.s, conn('failed')).fx).includes('fail:lost'), 'dropping again at once: no second try');
  const later = run(back.s, timeout('stable'), conn('failed'));
  assert.deepEqual([later.s.phase, later.s.gen], ['reconnecting', 3]);
});

// ── receiver ──
const msg = (kind, extra = {}) => ({ t: 'signal', msg: { kind, sid: 's1', from: 'desk', from_tab: 't1', from_name: 'Mac', data: {}, ...extra } });
const rrun = (s, ...events) => {
  let fx = [];
  for (const ev of events) { const r = R.receiverStep(s, typeof ev === 'string' ? { t: ev } : ev); s = r.s; fx = r.fx; }
  return { s, fx };
};
const rlive = () => rrun(null, msg('invite'), 'listen', msg('offer', { data: { gen: 1, sdp: 'x' } }), conn('connected')).s;

test('receiver: nothing is accepted or answered before the tap', () => {
  const a = rrun(null, msg('invite'));
  assert.deepEqual([a.s.phase, kinds(a.fx)], ['ringing', ['timer:wait:65000', 'send:ringing']]);
  assert.deepEqual(rrun(a.s, msg('offer', { data: { gen: 1, sdp: 'x' } })).fx, []);
  const b = rrun(a.s, 'listen');
  assert.deepEqual([b.s.phase, kinds(b.fx)], ['connecting', ['timer:wait:10000', 'send:accept']]);
  const c = rrun(b.s, msg('offer', { data: { gen: 1, sdp: 'x' } }));
  assert.ok(kinds(c.fx).includes('answer'));
  assert.deepEqual(rrun(c.s, msg('ice', { data: { gen: 1 } })).fx.map((f) => f.e), ['ice']);
  assert.deepEqual(rrun(c.s, msg('ice', { data: { gen: 2 } })).fx, [], 'another generation');
  assert.equal(rrun(c.s, conn('connected')).s.phase, 'live');
});

test('receiver: one sender — another is busy, the same device replaces itself', () => {
  for (const s of [rrun(null, msg('invite')).s, rlive()]) {
    const other = rrun(s, msg('invite', { sid: 's2', from: 'laptop' }));
    assert.equal(other.s, s);
    assert.deepEqual(other.fx, [{ e: 'reply', to: 'laptop', tab: 't1', sid: 's2', kind: 'decline', data: { reason: 'busy' } }]);
    const again = rrun(s, msg('invite', { sid: 's3' }));
    assert.deepEqual([again.s.sid, again.s.phase], ['s3', 'ringing']);
    assert.ok(kinds(again.fx).includes('close'));
  }
  const no = R.receiverStep(null, msg('invite'), { supported: false });
  assert.equal(no.s, null);
  assert.equal(no.fx[0].data.reason, 'unsupported');
  assert.deepEqual(rrun(rlive(), msg('bye', { sid: 'old' })).fx, [], 'a stranger session id is ignored');
});

test('receiver: dismiss, stop, bye, timeouts, reconnect', () => {
  const ring = rrun(null, msg('invite')).s;
  assert.deepEqual(kinds(rrun(ring, 'dismiss').fx), ['cancel', 'send:decline', 'close']);
  assert.deepEqual(kinds(rrun(ring, timeout()).fx), ['cancel', 'close']);
  assert.deepEqual(kinds(rrun(ring, msg('bye')).fx), ['cancel', 'close']);
  assert.deepEqual(kinds(rrun(rlive(), 'stop').fx), ['cancel', 'send:bye', 'close']);
  const bye = rrun(rlive(), msg('bye'));
  assert.equal(bye.s, null);
  assert.equal(bye.fx.find((f) => f.e === 'notice').code, 'ended');
  const conning = rrun(ring, 'listen').s;
  assert.equal(rrun(conning, timeout()).fx.find((f) => f.e === 'notice').code, 'unreachable');
  const lost = rrun(rlive(), conn('failed'));
  assert.deepEqual([lost.s.phase, kinds(lost.fx)], ['lost', ['timer:wait:15000']]);
  assert.equal(rrun(lost.s, timeout()).fx.find((f) => f.e === 'notice').code, 'lost');
  const re = rrun(lost.s, msg('offer', { data: { gen: 2, sdp: 'y' } }), conn('connected'));
  assert.deepEqual([re.s.phase, re.s.gen], ['live', 2]);
  assert.deepEqual(rrun(re.s, msg('offer', { data: { gen: 2, sdp: 'y' } })).fx, [], 'a repeated offer');
});

test('sender: a blip that heals earns the reconnect back after the stable period', () => {
  const live = { phase: 'live', gen: 2, retried: true };
  const down = R.senderStep(live, { t: 'conn', state: 'disconnected' });
  const up = R.senderStep(down.s, { t: 'conn', state: 'connected' });
  assert.ok(up.fx.some((f) => f.e === 'timer' && f.name === 'stable' && f.ms === R.T.STABLE_MS), JSON.stringify(up.fx));
});

test('receiver: another window of the same device takes over and the first one is told', () => {
  const invite = (sid, tab, from = 'desk') => ({ t: 'signal', msg: { kind: 'invite', from, from_tab: tab, sid } });
  const first = R.receiverStep(null, invite('a', 't1')).s;
  const second = R.receiverStep(first, invite('b', 't2'));
  assert.deepEqual(second.fx.find((f) => f.e === 'reply'), { e: 'reply', to: 'desk', tab: 't1', sid: 'a', kind: 'bye', data: { reason: 'replaced' } });
  assert.equal(second.s.sid, 'b');
  assert.deepEqual(R.receiverStep(second.s, invite('b', 't2')).fx, [], 'the same invitation again changes nothing');
  const told = R.senderStep({ phase: 'live', gen: 1 }, { t: 'bye', reason: 'replaced' });
  assert.equal(told.fx.find((f) => f.e === 'fail').code, 'replaced');
});

test('receiver: the right session id from another device is ignored', () => {
  const s = { phase: 'live', from: 'desk', fromTab: 't', sid: 'a', gen: 1 };
  for (const kind of ['bye', 'offer', 'ice']) {
    const res = R.receiverStep(s, { t: 'signal', msg: { kind, from: 'other', sid: 'a', data: { gen: 2 } } });
    assert.deepEqual(res, { s, fx: [] }, kind);
  }
});

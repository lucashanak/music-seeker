// cuesignal.js — the wire of "headphones on another device": signalling over the
// remote-control channel, the ICE server list, and the diagnostics line.
import { store } from './store.js';
import { apiJson, authHeaders } from './api.js';
import { peerName } from './devname.js';

const RETRY_MS = 1500;
const RETRIES = 2;            // a 404 while the peer's stream reconnects
const RETRY_WINDOW_MS = 12000;   // past the attempt's own 10 s timer, which normally ends it first
const POST_TIMEOUT_MS = 8000;
const LOG_PER_MIN = 13;       // both ends together stay under the server's 30 per user,
const LOG_MINOR = 8;          // which the mix playback shares; state chatter gets less
const MINOR = new Set(['phase', 'ice']);
let _chain = Promise.resolve();
let _logTimes = [];

export const canListen = () => typeof RTCPeerConnection === 'function';

/** What another device is called in the desk and headphone UIs (devname.js): the
 *  name a message carried, its name from Settings, the label it reports ("Chrome on
 *  Android"), else "Device 3f9a1c" — never the raw id. */
export function deviceName(id, given = '') {
  return peerName((store.remoteDevices || {})[id], id, given);
}

function body(to, tab, sid, kind, data) {
  const b = { target_device_id: to, tab_id: store.tabId, sid, kind, data };
  if (tab) b.target_tab = tab;
  return b;
}

/** A failure that may pass: no network, no answer in time, a busy or failing server. */
const transient = (e) => !!e && (e.status === 429 || e.status >= 500
  || (!e.status && ['TypeError', 'TimeoutError', 'AbortError'].includes(e.name)));

/** Send one message; messages leave in the order they were asked for. false = it did
 *  not get through. It is tried again while `alive()` says the attempt it belongs to
 *  still waits for it. A goodbye is tried once. */
export function sendSignal(to, tab, sid, kind, data = {}, { alive = () => true } = {}) {
  const until = Date.now() + RETRY_WINDOW_MS;
  const run = async () => {
    for (let i = 0; ; i++) {
      if (i && !alive()) return false;
      try {
        await apiJson('/api/remote/signal', {
          method: 'POST', body: body(to, tab, sid, kind, data),
          signal: AbortSignal.timeout ? AbortSignal.timeout(POST_TIMEOUT_MS) : undefined,
        });
        return true;
      } catch (e) {
        // 404: the peer has no stream. An offer means it just had one, so it gets the whole window.
        const away = !!e && e.status === 404 && (i < RETRIES || kind === 'offer');
        if (kind === 'bye' || !(away || transient(e)) || Date.now() + RETRY_MS > until || !alive()) return false;
        await new Promise((r) => setTimeout(r, RETRY_MS));
      }
    }
  };
  const p = _chain.then(run, run);
  _chain = p.catch(() => {});
  return p;
}

/** A goodbye from a page that is going away. */
export function sendByeNow(to, tab, sid) {
  try {
    fetch('/api/remote/signal', {
      method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(body(to, tab, sid, 'bye', { reason: 'unload' })),
    }).catch(() => {});
  } catch {}
}

export async function iceServers() {
  try {
    const d = await apiJson('/api/remote/ice', AbortSignal.timeout ? { signal: AbortSignal.timeout(3000) } : {});
    return Array.isArray(d && d.ice_servers) ? d.ice_servers : [];
  } catch { return []; }
}

/** One line in the server log (musicseeker.mixstream). Fixed words and numbers only:
 *  never an address, a URL or a token. */
export function rtcLog(role, ev, extra = {}) {
  try {
    const now = Date.now();
    _logTimes = _logTimes.filter((t) => now - t < 60000);
    if (_logTimes.length >= (MINOR.has(ev) ? LOG_MINOR : LOG_PER_MIN)) return;
    _logTimes.push(now);
    fetch('/api/player/client-log', {
      method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ k: 'cuertc', role, ev, ...extra }),
    }).catch(() => {});
  } catch {}
}

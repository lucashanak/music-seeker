// cuesignal.js — the wire of "headphones on another device": signalling over the
// remote-control channel, the ICE server list, and the diagnostics line.
import { store } from './store.js';
import { apiJson, authHeaders } from './api.js';

const RETRY_MS = 1500;
const RETRIES = 2;            // a 404 while the peer's stream reconnects
const POST_TIMEOUT_MS = 8000;
const LOG_PER_MIN = 20;       // under the server's own 30 per user
let _chain = Promise.resolve();
let _logTimes = [];

export const canListen = () => typeof RTCPeerConnection === 'function';

export function deviceName(id, given = '') {
  const d = (store.remoteDevices || {})[id];
  return given || (d && d.name) || `Device ${String(id).slice(0, 6)}`;
}

function body(to, tab, sid, kind, data) {
  const b = { target_device_id: to, tab_id: store.tabId, sid, kind, data };
  if (tab) b.target_tab = tab;
  return b;
}

/** Send one message; messages leave in the order they were asked for. false = the
 *  peer cannot be reached. */
export function sendSignal(to, tab, sid, kind, data = {}) {
  const run = async () => {
    for (let i = 0; ; i++) {
      try {
        await apiJson('/api/remote/signal', {
          method: 'POST', body: body(to, tab, sid, kind, data),
          signal: AbortSignal.timeout ? AbortSignal.timeout(POST_TIMEOUT_MS) : undefined,
        });
        return true;
      } catch (e) {
        if (!(e && e.status === 404) || kind === 'bye' || i >= RETRIES) return false;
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
    if (_logTimes.length >= LOG_PER_MIN) return;
    _logTimes.push(now);
    fetch('/api/player/client-log', {
      method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ k: 'cuertc', role, ev, ...extra }),
    }).catch(() => {});
  } catch {}
}

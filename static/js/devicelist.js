// devicelist.js — pure helpers for the Devices popover and the "controlled from" sign.
// No DOM, no store: remote.js passes everything in (node-tested).

/** A readable default name from the user agent: "Chrome on Android", "MusicSeeker app
 *  on Mac". Used while a device has no name from Settings, instead of "Device 3f9a1c". */
export function uaLabel(ua = '', { app = false } = {}) {
  const s = String(ua || '');
  let os = '';
  if (/Android/i.test(s)) os = 'Android';
  else if (/iPhone/i.test(s)) os = 'iPhone';
  else if (/iPad/i.test(s)) os = 'iPad';
  else if (/Mac OS X|Macintosh/i.test(s)) os = 'Mac';
  else if (/Windows/i.test(s)) os = 'Windows';
  else if (/CrOS/i.test(s)) os = 'Chromebook';
  else if (/Linux/i.test(s)) os = 'Linux';
  let browser = '';
  if (app) browser = 'MusicSeeker app';
  else if (/Edg\//.test(s)) browser = 'Edge';
  else if (/OPR\/|Opera/.test(s)) browser = 'Opera';
  else if (/Firefox\/|FxiOS/.test(s)) browser = 'Firefox';
  else if (/Chrome\/|CriOS/.test(s)) browser = 'Chrome';
  else if (/Safari\//.test(s)) browser = 'Safari';
  if (browser && os) return `${browser} on ${os}`;
  return browser || os || '';
}

/** What a row is called: the name from Settings, else the device's own label, else the
 *  id's first characters (an old client that reports no label). */
export function deviceLabel(dev, id) {
  const d = dev || {};
  return d.name || d.label || `Device ${String(id || '').slice(0, 6)}`;
}

/** This device first, then devices online (most recently reporting first), then the
 *  offline ones — those are folded away in the popover. */
export function orderDevices(devices, thisId) {
  const all = devices || {};
  const ids = Object.keys(all);
  const t = (id) => Number((all[id] || {}).updated_at) || 0;
  const online = ids.filter((id) => id !== thisId && all[id] && all[id].online).sort((a, b) => t(b) - t(a));
  const offline = ids.filter((id) => id !== thisId && !(all[id] && all[id].online)).sort((a, b) => t(b) - t(a));
  return { self: ids.includes(thisId) ? thisId : null, online, offline };
}

/** The online devices whose report says they are controlling `thisId`. */
export function controllersOf(devices, thisId) {
  const all = devices || {};
  return Object.keys(all).filter((id) => id !== thisId && all[id] && all[id].online && all[id].controlling === thisId);
}

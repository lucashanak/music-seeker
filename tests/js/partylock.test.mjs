// Party lock (partylock.js): when it asks, what each answer does, and the padlock button.
//   node --test tests/js/partylock.test.mjs
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const byId = new Map(), docOn = {}, winOn = {}, saved = {}, posts = [];
let focused = null;
const sent = [];                // remote:* events
class El {
  constructor() {
    this.on = {}; this.attrs = {}; this.dataset = {}; this.children = []; this.className = ''; this._text = ''; this._html = '';
    this.style = { setProperty() {} }; this.hidden = false; this.parts = new Map(); this.isConnected = true;
    const names = () => this.className.split(' ').filter(Boolean);
    this.classList = { contains: (c) => names().includes(c),
      add: (c) => { this.className = [...new Set([...names(), c])].join(' '); },
      remove: (c) => { this.className = names().filter((n) => n !== c).join(' '); },
      toggle: (c, on) => this.classList[on ? 'add' : 'remove'](c) };
  }
  get textContent() { return this._text; }
  set textContent(t) { this._text = t; this._html = String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  get innerHTML() { return this._html; }
  set innerHTML(h) {
    this._html = h; this.parts.clear();
    for (const m of h.matchAll(/<button class="([^" ]+)/g)) { const b = new El(); b.owner = this; this.parts.set('.' + m[1], b); }
  }
  querySelector(s) { return this.parts.get(s) || null; }
  querySelectorAll() { return []; }
  appendChild(e) { this.children.push(e); }
  append(...e) { this.children.push(...e); }
  remove() { document.body.children = document.body.children.filter((c) => c !== this); }
  contains(e) { return !!e && (e === this || this.children.some((c) => c === e || c === e.owner)); }
  closest() { return this.owner ? this : null; }
  setAttribute(k, v) { this.attrs[k] = v; } getAttribute(k) { return this.attrs[k] ?? null; } removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(t, f) { (this.on[t] ||= []).push(f); }
  removeEventListener() {}
  replaceChildren() {} insertBefore() {} getBoundingClientRect() { return {}; } getClientRects() { return []; }
  focus() { focused = this; } play() { return Promise.resolve(); } pause() {} load() {}
  fire(type, o = {}) { const e = { type, target: this, preventDefault() { this.stopped = true; }, ...o }; for (const f of this.on[type] || []) f(e); return e; }
}
for (const id of ['fpPartyLock', 'playerLock', 'fullPlayer', 'toastMsg', 'audioElement']) byId.set(`#${id}`, new El());
const btn = byId.get('#fpPartyLock'), mark = byId.get('#playerLock');
const toast = () => byId.get('#toastMsg').textContent;
const key = (k, o = {}) => { const e = { key: k, target: document.body, preventDefault() {}, ...o }; for (const f of [...(docOn.keydown || [])]) f(e); };
const dialog = () => document.body.children.at(-1)?.children[0] || null;
const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));

let P, Q, store, keepAwake;
before(async () => {
  globalThis.window = globalThis;
  Object.assign(globalThis, { innerWidth: 1280, innerHeight: 800, removeEventListener() {},
    addEventListener: (t, f) => { (winOn[t] ||= []).push(f); }, dispatchEvent: (e) => { for (const f of winOn[e.type] || []) f(e); return true; },
    matchMedia: () => ({ matches: false, addEventListener() {} }), history: { pushState() {}, back() {}, go() {} }, Audio: El,
    location: { href: 'http://x/', origin: 'http://x', search: '' },
    localStorage: { getItem: (k) => saved[k] ?? null, setItem: (k, v) => { saved[k] = String(v); }, removeItem: (k) => { delete saved[k]; } } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: '', wakeLock: { request: async () => new El() } } });
  globalThis.document = { hidden: false, visibilityState: 'visible', activeElement: null, body: new El(), documentElement: new El(),
    addEventListener: (t, f) => { (docOn[t] ||= []).push(f); }, dispatchEvent: (e) => { sent.push([e.type, e.detail]); },
    removeEventListener: (t, f) => { docOn[t] = (docOn[t] || []).filter((g) => g !== f); },
    createElement: () => new El(), getElementById: (id) => byId.get(`#${id}`) || null, querySelector: (s) => byId.get(s) || null, querySelectorAll: () => [] };
  globalThis.fetch = async (url, o = {}) => {
    if (o.method && o.method !== 'GET') posts.push(String(url));
    return { ok: true, status: 200, statusText: '', headers: { get: () => null }, json: async () => ({}) };
  };
  ({ store } = await import('../../static/js/store.js'));
  keepAwake = await import('../../static/js/keepawake.js');
  Q = await import('../../static/js/queue.js');
  P = await import('../../static/js/partylock.js');
  Q.setPlayerRefs({ loadAndPlay() {}, hidePlayerBar() {}, saveQueueDebounced() {}, audio: null, getAudio: () => null });
  P.init();
});

const T = (n) => ({ id: `id-${n}`, name: `song ${n}`, artist: 'x', type: 'track' });
const names = () => store.playerQueue.map((t) => t.name.slice(5)).join('');
beforeEach(() => {
  Object.assign(store, { playerQueue: ['a', 'b'].map(T), playerIndex: 0, remoteTarget: null, deskControlling: false, shuffleEnabled: false, playlistMode: null });
  store.dialogStack.length = 0;
  document.body.children = [];
  docOn.keydown = [];
  P.setOn(true);
  posts.length = sent.length = 0;
  store.remoteDevices = {}; store.remoteQueue = null;
});

test('it asks only while it is on, music is loaded here and no other device is driven', async () => {
  assert.equal(P.shouldAsk(), true);
  for (const o of [{ playerQueue: [] }, { playerIndex: -1 }, { remoteTarget: 'tv' }, { deskControlling: 'desk' }]) {
    const was = { ...store };
    Object.assign(store, o);
    assert.equal(P.shouldAsk(), false, JSON.stringify(o));
    assert.deepEqual([await P.askReplace({ tracks: [T('z')] }), await P.askSkip({}), await P.askClear()], [true, true, true]);
    for (const k of Object.keys(o)) store[k] = was[k];
  }
  P.setOn(false);
  assert.equal(P.shouldAsk(), false);
  assert.equal(saved.ms_party_lock, '0');
  assert.equal(document.body.children.length, 0, 'no dialog');
});

test('switching it on keeps the screen on, switching it off leaves that alone', () => {
  keepAwake.setOn(false);
  P.setOn(true);
  assert.equal(keepAwake.isOn(), true);
  P.setOn(false);
  assert.equal(keepAwake.isOn(), true);
});

test('Play next: focused, done here, the caller must not replace', async () => {
  const p = P.askReplace({ tracks: [T('z')], title: '<b>z</b>' });
  assert.match(dialog().innerHTML, /“&lt;b&gt;z&lt;\/b&gt;”/);
  await flush(50);
  assert.equal(focused, dialog().querySelector('.plock-next'));
  dialog().querySelector('.plock-next').fire('click');
  assert.equal(await p, false);
  assert.equal(names(), 'azb');
  assert.match(toast(), /play next/i);
  assert.equal(document.body.children.length, 0);
});

test('Add to queue never writes into a named playlist that plays', async () => {
  store.playlistMode = { id: 'P', name: 'Mine' };
  const tracks = [T('y'), T('z')];
  const p = P.askReplace({ tracks, title: 'Album' });
  assert.match(dialog().innerHTML, /“Album” \(2 tracks\)/);
  dialog().querySelector('.plock-add').fire('click');
  assert.equal(await p, false);
  assert.equal(names(), 'abyz');
  assert.equal(tracks[0].desk, undefined, 'the caller’s rows are not marked');
  assert.deepEqual(posts.filter((u) => /playlist/.test(u)), []);
  assert.match(toast(), /Added 2 tracks to the queue/);
});

test('Replace answers true; Cancel, Escape, the backdrop and Back answer false', async () => {
  let p = P.askReplace({ tracks: [T('z')] });
  dialog().querySelector('.plock-replace').fire('click');
  assert.equal(await p, true);
  for (const close of [
    () => dialog().querySelector('.plock-cancel').fire('click'),
    () => key('Escape'),
    () => document.body.children[0].fire('click'),
    () => store.dialogStack.at(-1).cancel(true),
  ]) {
    p = P.askReplace({ tracks: [T('z')] });
    close();
    assert.equal(await p, false);
    assert.equal(names(), 'ab');
    assert.equal(store.dialogStack.length, 0);
  }
});

test('Enter is Play next, never Replace; a held Enter is nothing', async () => {
  let p = P.askReplace({ tracks: [T('z')] });
  key('Enter', { repeat: true });
  assert.equal(store.dialogStack.length, 1);
  key('Enter');
  assert.equal(await p, false);
  assert.equal(names(), 'azb');
  p = P.askReplace({ tracks: null, title: 'Radio' });
  assert.equal(dialog().querySelector('.plock-next'), null);
  assert.equal(dialog().querySelector('.plock-add'), null);
  key('Enter');
  assert.equal(await p, false);
  for (const title of ['2 tracks', '']) {   // a list without a title is not called by its first song
    p = P.askReplace({ tracks: [T('y'), T('z')], title });
    assert.match(dialog().innerHTML, />Playing 2 tracks would/);
    key('Escape');
    await p;
  }
});

test('the second tap of a double tap does not answer; a second question answers false', async () => {
  const p = P.askReplace({ tracks: [T('z')] });
  document.body.children[0].fire('click', { detail: 2 });
  dialog().querySelector('.plock-replace').fire('click', { detail: 1 });
  assert.equal(store.dialogStack.length, 1);
  assert.equal(await P.askReplace({ tracks: [T('y')] }), false);
  assert.equal(document.body.children.length, 1);
  key('Escape');
  assert.equal(await p, false);
});

test('skip and clear are confirms resting on Cancel', async () => {
  for (const ask of [() => P.askSkip({ title: 'z' }), () => P.askClear()]) {
    let p = ask();
    key('Enter');
    assert.equal(await p, false);
    p = ask();
    dialog().querySelector('.confirm-ok').fire('click');
    assert.equal(await p, true);
  }
});

test('the second tap of a double tap does not answer skip and clear either', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  for (const ask of [() => P.askSkip({ title: 'z' }), () => P.askClear()]) {
    const p = ask();
    const ok = dialog().querySelector('.confirm-ok');
    ok.fire('click', { detail: 1 });
    dialog().querySelector('.confirm-cancel').fire('click', { detail: 1 });
    document.body.children[0].fire('click', { detail: 2 });
    assert.equal(store.dialogStack.length, 1);
    t.mock.timers.tick(400);
    ok.fire('click', { detail: 1 });
    assert.equal(await p, true);
  }
});

const press = () => btn.fire('pointerdown', { button: 0 });
const release = () => { btn.fire('pointerup'); btn.fire('click', { detail: 1 }); };

test('the button: a tap locks, a tap does not unlock, a held press does', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  P.setOn(false);
  assert.equal(mark.hidden, true);
  press(); release();
  assert.equal(P.isOn(), true);
  assert.equal(mark.hidden, false);
  assert.equal(btn.attrs['aria-pressed'], 'true');
  assert.match(btn.innerHTML, /data-ico="lock"/);
  assert.match(toast(), /^Party lock is on: nothing replaces the queue without asking/);

  press();
  assert.ok(btn.classList.contains('holding'));
  t.mock.timers.tick(900);
  release();
  assert.equal(toast(), 'Hold to unlock');
  t.mock.timers.tick(500);
  assert.equal(P.isOn(), true);

  for (const cancel of ['pointercancel', 'pointerleave']) {
    press(); btn.fire(cancel);
    t.mock.timers.tick(1500);
    assert.equal(P.isOn(), true, cancel);
  }

  press();
  t.mock.timers.tick(1000);
  assert.equal(P.isOn(), false);
  assert.ok(!btn.classList.contains('holding'));
  release();
  assert.equal(P.isOn(), false, 'the click of the same press does not lock again');
  press(); release();
  assert.equal(P.isOn(), true, 'the next one does');
  assert.equal(btn.fire('contextmenu').stopped, true);
});

test('from the keyboard unlocking is a confirm', async () => {
  btn.fire('click', { detail: 0 });
  dialog().querySelector('.confirm-cancel').fire('click');
  await flush();
  assert.equal(P.isOn(), true);
  btn.fire('click', { detail: 0 });
  dialog().querySelector('.confirm-ok').fire('click');
  await flush();
  assert.equal(P.isOn(), false);
});

test('the toast speaks of the screen only where the layout holds it', () => {
  for (const [layout, says] of [['tabs', true], ['phone', false]]) {
    byId.get('#fullPlayer').dataset.fpLayout = layout;
    P.setOn(false);
    press(); release();
    assert.equal(/screen stays on/.test(toast()), says, layout);
  }
});

test('markup and styles: the button, the mark, one hold time', () => {
  const src = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
  const html = src('static/index.html');
  assert.match(html, /id="fpKeepAwake"[^\n]*\n\s*<button class="fp-mode-btn fp-lock-btn" id="fpPartyLock"/);
  assert.match(html, /id="playerLock"[^>]* hidden>/);
  assert.match(src('static/js/partylock.js'), /HOLD_MS = 1000/);
  assert.match(src('static/css/player.css'), /\.fp-lock-btn\.holding::before \{[^}]*transform 1s linear/);
});

const control = (dev = {}, rq = {}) => {
  store.remoteDevices = { tv: { name: 'TV', queue_len: 2, party_lock: true, ...dev }, pc: { name: 'PC' } };
  store.remoteQueue = { queue: ['a', 'b'].map(T), playlist_mode: null, ...rq };
  store.remoteTarget = 'tv';
};

test('controller: either lock asks, about the music of the target only', () => {
  P.setOn(false);
  control();
  assert.equal(P.shouldAsk(), true, 'target only');
  store.playerQueue = []; store.playerIndex = -1;
  assert.equal(P.shouldAsk(), true, 'the local scratch list says nothing');
  store.deskControlling = true;
  assert.equal(P.shouldAsk(), false, 'desk');
  store.deskControlling = false;
  for (const party_lock of [false, undefined]) {
    control({ party_lock });
    assert.equal(P.shouldAsk(), false, `neither (${party_lock})`);
  }
  P.setOn(true);
  assert.equal(P.shouldAsk(), true, 'own only');
  control({ queue_len: 0, track: null }, { queue: [] });
  store.playerQueue = [T('x')]; store.playerIndex = 0;
  assert.equal(P.shouldAsk(), false, 'nothing plays there');
  control({ queue_len: 0, track: T('r') }, { queue: [] });
  assert.equal(P.shouldAsk(), true, 'a track outside the queue');
});

test('controller: Play next and Add to queue go to the target', async () => {
  control();
  let p = P.askReplace({ tracks: [T('z')] });
  assert.match(dialog().innerHTML, /replace the queue on TV\. What plays there now/);
  dialog().querySelector('.plock-next').fire('click');
  assert.equal(await p, false);
  p = P.askReplace({ tracks: [T('y')] });
  dialog().querySelector('.plock-add').fire('click');
  assert.equal(await p, false);
  const out = sent.filter(([t]) => t === 'remote:cmd' || t === 'remote:enqueue');
  assert.deepEqual(out.map(([t, d]) => (t === 'remote:cmd' ? [d.value.op, d.value.items[0].name] : [t, d[0].name])),
    [['insert_next', 'song z'], ['remote:enqueue', 'song y']]);
  assert.equal(names(), 'ab');
  assert.match(toast(), /to the queue on TV/);
});

test('controller: no Add to queue where the target would write it into its playlist', async () => {
  for (const [mode, shown] of [[{ id: 'P', name: 'Mine' }, false], [{ id: 'U', name: 'Up Next' }, true], [{ id: 'U', name: '__upnext_x' }, true]]) {
    control({}, { playlist_mode: mode });
    const p = P.askReplace({ tracks: [T('z')] });
    assert.equal(!!dialog().querySelector('.plock-add'), shown, mode.name);
    assert.ok(dialog().querySelector('.plock-next'));
    key('Escape'); await p;
  }
  control();
  let p = P.askReplace({ tracks: [T('z')] });
  store.remoteQueue = { queue: [], playlist_mode: { id: 'P', name: 'Mine' } };   // started meanwhile
  dialog().querySelector('.plock-add').fire('click');
  assert.equal(await p, false);
  assert.deepEqual(sent.filter(([t]) => t === 'remote:enqueue'), []);
  control();
  p = P.askReplace({ tracks: Array.from({ length: 201 }, (_, i) => T(i)) });
  assert.equal(dialog().querySelector('.plock-next'), null, 'more than one command takes');
  key('Escape'); await p;
});

test('controller: another target under the question drops the answer', async () => {
  for (const to of [null, 'pc']) {
    for (const [ask, cls] of [[() => P.askReplace({ tracks: [T('z')] }), '.plock-replace'],
      [() => P.askReplace({ tracks: [T('z')] }), '.plock-next'], [() => P.askSkip({ title: 'z' }), '.confirm-ok']]) {
      control();
      const p = ask();
      store.remoteTarget = to;
      dialog().querySelector(cls).fire('click');
      assert.equal(await p, false, `${cls} ${to}`);
    }
  }
  assert.deepEqual(sent.filter(([t]) => /^remote:/.test(t)), []);
  assert.equal(names(), 'ab');
});

test('sending the music to a locked device that plays asks, with the own lock off too', async () => {
  P.setOn(false);
  control(); store.remoteTarget = null;
  assert.equal(P.locksOut('tv'), true);
  assert.equal(P.locksOut('pc'), false);
  const p = P.askSkip({ sendTo: 'tv', okLabel: 'Send' });
  assert.match(dialog().innerHTML + document.body.children[0].innerHTML, /TV/);
  key('Escape');
  assert.equal(await p, false);
  assert.equal(await P.askSkip({ sendTo: 'pc' }), true);
});

test('controller: the padlock shows either lock; the one of the target is unlocked there', () => {
  P.setOn(false);
  control();
  P.paintLock();
  assert.equal(mark.hidden, false);
  assert.equal(btn.attrs['aria-pressed'], 'true');
  assert.match(btn.title, /on TV: unlock it there/);
  press(); release();
  assert.equal(toast(), 'Locked on TV. Unlock it there');
  assert.equal(P.isOn(), false);
  byId.get('#toastMsg').textContent = '';
  btn.fire('click', { detail: 0 });
  assert.equal(toast(), 'Locked on TV. Unlock it there');
  P.setOn(true);
  assert.match(btn.title, /on this device and on TV: hold to unlock this device/);
  control({ party_lock: false }); P.paintLock();
  assert.match(btn.title, /on this device: hold to unlock$/);
  P.setOn(false);
  assert.equal(mark.hidden, true);
  press(); release();
  assert.equal(P.isOn(), true, 'the own lock toggles as before');
});

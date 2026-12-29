// UX review 2026-12-29, wave 2B misc: DJ desk rows on phones (DJMIX-16), the desk's
// tab panels (DJMIX-3) and Clear History only while there is history (SHELL-6).
// Run by file path: node --test tests/js/uxr2b_misc.test.mjs
//
// The real deskbrowser.js and downloads.js run here; only the browser is faked: a
// document that knows a handful of elements by id, and fetch.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

class El {
  constructor(id = '') {
    this.id = id; this.dataset = {}; this.style = {}; this.hidden = false; this.innerHTML = '';
    this.textContent = ''; this.value = ''; this.attrs = {}; this._l = {}; this.cls = new Set(); this.parentElement = null;
    const cls = this.cls;
    this.classList = {
      add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c),
      toggle: (c, on) => { const v = on === undefined ? !cls.has(c) : !!on; if (v) cls.add(c); else cls.delete(c); return v; },
    };
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, fn) { (this._l[t] ||= []).push(fn); }
  fire(t, ev) { for (const fn of this._l[t] || []) fn(ev); }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  contains(x) { return x === this; }
  focus() { globalThis.document.activeElement = this; }
  blur() {}
}

const els = {};
const byId = (id) => (els[id] ||= new El(id));
let tabButtons = [];
let fetchJobs = [];
const settings = {};

before(() => {
  globalThis.localStorage = { getItem: (k) => (k in settings ? settings[k] : null), setItem: (k, v) => { settings[k] = String(v); }, removeItem: (k) => { delete settings[k]; } };
  globalThis.document = {
    activeElement: null,
    getElementById: (id) => els[id] || null,
    querySelector: (s) => (/^#[\w-]+$/.test(s) ? byId(s.slice(1)) : null),
    querySelectorAll: (s) => (s === '#ddTabs [data-tab]' ? tabButtons : []),
    addEventListener() {}, dispatchEvent() {},
    createElement: () => new El(), body: new El('body'),
  };
  globalThis.window = globalThis;
  globalThis.addEventListener = () => {};
  globalThis.dispatchEvent = () => true;
  if (typeof globalThis.CustomEvent !== 'function') globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  globalThis.history = { pushState() {}, back() {} };
  globalThis.fetch = async (url) => ({
    ok: true, status: 200, headers: { get: () => null },
    json: async () => (String(url).includes('/api/jobs') ? { jobs: fetchJobs } : {}),
    text: async () => '{}',
  });
  tabButtons = ['queue', 'suggest', 'playlists', 'library', 'search', 'played'].map((t) => {
    const b = new El('ddTab-' + t); b.dataset.tab = t; return b;
  });
});

// ── the desk browser ──
let B, store;
const acts = [];
const Q = [{ name: 'Live', artist: 'A' }, { name: 'Two', artist: 'B' }, { name: 'Three', artist: 'C' }];
const host = {
  info: () => ({ index: 0, next: 1, deskNext: null, manual: false }),
  live: () => null, loaded: () => ({}), djmix: () => null, engine: () => null, env: null,
  act: (act, item, idx) => acts.push([act, item.name, idx]),
};

/** The rows of a painted box, split per row (one string each). */
const rowsOf = (id) => els[id].innerHTML.split(/(?=<div class="dd-row[ "])/).filter((r) => /^<div class="dd-row[ "]/.test(r));

async function desk() {
  if (B) return;
  B = await import('../../static/js/deskbrowser.js');
  ({ store } = await import('../../static/js/store.js'));
  store.playerQueue = Q.slice();
  store.playerIndex = 0;
  store.deskOpen = true;
  B.init(host);
  B.render(true);
}

/** The queue box's rows as elements: one list, a row and its ⋯ per queue index. */
const list = new El();
const made = {};
list.querySelectorAll = (s) => (s === '.dd-row-open' ? Object.values(made).map((m) => m.row).filter((r) => r.classList.contains('dd-row-open')) : []);
function rowEl(qi) {
  if (made[qi]) return made[qi];
  const row = new El(), more = new El();
  row.dataset.qi = String(qi); row.parentElement = list; more.dataset.act = 'more';
  row.querySelector = (s) => (s === '[data-act="more"]' ? more : null);
  return (made[qi] = { row, more });
}

/** A click on the row's button `act`, as the box's delegated listener sees it. */
function press(boxId, qi, act) {
  const { row, more } = rowEl(qi);
  const btn = act === 'more' ? more : new El();
  btn.dataset.act = act;
  btn.closest = (s) => (s === 'button[data-act]' ? btn : s === '.dd-row' ? row : null);
  els[boxId].fire('click', { target: { closest: (s) => (s === '[data-more]' ? null : btn.closest(s)) } });
  return { row, btn: more };
}

test('DJMIX-16: every row but the live one has a ⋯ button, closed', async () => {
  await desk();
  const rows = rowsOf('ddQueue');
  assert.equal(rows.length, 3);
  assert.ok(!rows[0].includes('data-act="more"'), 'the live row has no actions, so no ⋯');
  for (const r of rows.slice(1)) {
    assert.match(r, /data-act="more" aria-expanded="false"/);
    assert.match(r, /aria-label="More actions"/);
    // The row keeps all its buttons in the markup: CSS chooses which ones a phone shows.
    for (const a of ['load', 'cue', 'next']) assert.ok(r.includes(`data-act="${a}"`), a);
    assert.ok(!r.includes('dd-row-open'));
  }
});

test('DJMIX-16: ⋯ opens the row on the row itself, without acting, and a redraw keeps it open', async () => {
  await desk();
  acts.length = 0;
  const { row, btn } = press('ddQueue', 1, 'more');
  assert.equal(acts.length, 0, '⋯ never reaches the host');
  assert.ok(row.classList.contains('dd-row-open'));
  assert.equal(btn.getAttribute('aria-expanded'), 'true');
  B.render(true);
  const rows = rowsOf('ddQueue');
  assert.match(rows[1], /dd-row-open/);
  assert.match(rows[1], /aria-expanded="true"/);
  assert.ok(!rows[2].includes('dd-row-open'), 'only the pressed row is open');
});

test('DJMIX-16: an action on an open row runs once and closes the row', async () => {
  await desk();
  acts.length = 0;
  const { row, btn } = press('ddQueue', 1, 'more');   // closes it again (it was open)
  assert.ok(!row.classList.contains('dd-row-open'));
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
  press('ddQueue', 1, 'more');                          // open
  const r = press('ddQueue', 1, 'load');
  assert.deepEqual(acts, [['load', 'Two', 1]]);
  assert.ok(!r.row.classList.contains('dd-row-open'));
  B.render(true);
  assert.ok(!rowsOf('ddQueue')[1].includes('dd-row-open'));
});

test('DJMIX-16: one row is open at a time, and an action on another row closes it', async () => {
  await desk();
  acts.length = 0;
  const a = press('ddQueue', 1, 'more');
  const b = press('ddQueue', 2, 'more');
  assert.ok(!a.row.classList.contains('dd-row-open'));
  assert.equal(a.btn.getAttribute('aria-expanded'), 'false');
  assert.ok(b.row.classList.contains('dd-row-open'));
  press('ddQueue', 1, 'next');
  assert.deepEqual(acts, [['next', 'Two', 1]]);
  assert.ok(!b.row.classList.contains('dd-row-open'));
  assert.equal(b.btn.getAttribute('aria-expanded'), 'false');
  B.render(true);
  assert.ok(!els.ddQueue.innerHTML.includes('dd-row-open'));
});

test('DJMIX-16: the chips sit in an element of their own, so a phone can give them a full line', async () => {
  await desk();
  const [live, next, plain] = rowsOf('ddQueue');
  assert.match(live, /class="dd-row[^"]* has-tags/);
  assert.match(next, /class="dd-row[^"]* has-tags/);
  assert.match(next, /<div class="dd-row-sub">[^<]* <span class="dd-row-tags"><span class="dd-chip dd-chip-next">NEXT<\/span><\/span><\/div>/);
  assert.ok(!plain.includes('has-tags') && !plain.includes('dd-row-tags'), 'no chips, no extra line');
});

test('DJMIX-3: rows are a list inside the tab panel; the shared panel is named by the chosen tab', async () => {
  await desk();
  assert.match(els.ddQueue.innerHTML, /^<div class="dd-rows-list" role="list">/);
  for (const t of ['library', 'played', 'playlists']) {
    els.ddTabs.fire('click', { target: { closest: () => ({ dataset: { tab: t } }) } });
    assert.equal(els.ddOther.getAttribute('aria-labelledby'), `ddTab-${t}`);
    assert.equal(els.ddOther.hidden, false);
    assert.equal(els.ddQueue.hidden, true);
  }
  els.ddTabs.fire('click', { target: { closest: () => ({ dataset: { tab: 'queue' } }) } });
  assert.equal(els.ddQueue.hidden, false);
  assert.equal(els.ddOther.getAttribute('aria-labelledby'), 'ddTab-playlists', 'left as it was while hidden');
});

// ── Clear History (SHELL-6) ──
let D;
async function jobs(list) {
  D ||= await import('../../static/js/downloads.js');
  store.authToken = 't';
  fetchJobs = list;
  await D.refreshJobs();
  return els.clearHistory.style.display === 'none';
}

test('SHELL-6: Clear History shows only while a finished job exists', async () => {
  await desk();
  els.clearHistory = new El('clearHistory');
  assert.equal(await jobs([]), true, 'empty list');
  assert.equal(await jobs([{ id: 'a', status: 'running', title: 'x' }]), true, 'only running');
  assert.equal(await jobs([{ id: 'a', status: 'running', title: 'x' }, { id: 'b', status: 'failed', title: 'y' }]), false, 'a failed one');
  assert.equal(await jobs([{ id: 'b', status: 'done', title: 'y' }]), false, 'a done one');
  assert.equal(await jobs([]), true, 'cleared again');
});

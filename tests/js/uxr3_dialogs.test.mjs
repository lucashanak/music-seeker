// UX review 2026-12-29, wave 3 / dialogs. Run by file path:
//   node --test tests/js/uxr3_dialogs.test.mjs
//   VISUAL-8   the JS dialogs share .dlg-overlay / .dlg / .dlg-btn, the action is the last button
//   PLAYER-8   the full player keeps asking for the focus until something in it has it
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = (p) => readFileSync(new URL('../../' + p, import.meta.url), 'utf8');
const made = [];
const mkEl = () => {
  const e = { style: { setProperty() {} }, dataset: {}, className: '', innerHTML: '', classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute: () => null, removeAttribute() {}, appendChild() {}, remove() {},
    querySelector: () => mkEl(), querySelectorAll: () => [], contains: () => false, focus() {}, select() {} };
  made.push(e);
  return e;
};
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.addEventListener = () => {};
globalThis.dispatchEvent = () => true;
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.history = { pushState() {}, back() {}, go() {} };
let close = null;
globalThis.document = { hidden: false, activeElement: null, body: mkEl(), addEventListener() {}, removeEventListener() {}, createElement: mkEl,
  getElementById: () => null, querySelectorAll: () => [], querySelector: (s) => (s === '#fpClose' ? close : null) };

const { store } = await import('../../static/js/store.js');
const utils = await import('../../static/js/utils.js');
const { focusInto } = await import('../../static/js/fullplayer.js');

const buttons = (html) => [...html.slice(html.indexOf('class="dlg-actions')).matchAll(/<button[^>]*class="([^"]*)"/g)].map((m) => m[1]);

test('confirm, name, playlist form and picker: shared classes, Cancel first, the action last', () => {
  for (const [open, action, kind] of [
    [() => utils.showConfirmModal('Delete?', 'x'), 'confirm-ok', 'dlg-btn-danger'],
    [() => utils.showInputModal('Name'), 'input-modal-ok', 'dlg-btn-primary'],
    [() => utils.showPlaylistFormModal({}), 'pl-form-ok', 'dlg-btn-primary'],
    [() => utils.showPlaylistPicker([{ id: 'a', name: 'A' }]), 'pl-pick-add', 'dlg-btn-primary'],
  ]) {
    made.length = 0;
    open();
    const overlay = made.find((e) => /modal-overlay/.test(e.className));
    assert.match(overlay.className, /\bopen\b.*\bdlg-overlay dlg-top\b/, action);
    assert.equal(overlay.style.cssText, undefined, `${action}: the look comes from modal.css`);
    const modal = made.find((e) => /class="dlg-actions/.test(e.innerHTML));
    assert.match(modal.className, /^dlg\b/);
    const b = buttons(modal.innerHTML);
    assert.equal(b.length, 2, action);
    assert.match(b[0], /-cancel dlg-btn$/, action);
    assert.ok(b[1].includes(action) && b[1].includes(kind), b[1]);
    store.dialogStack.length = 0;
  }
});

test('a harmless confirm has the accent, not the danger button', () => {
  made.length = 0;
  utils.showConfirmModal('Replace?', '', { danger: false, okLabel: 'Replace' });
  const b = buttons(made.find((e) => /class="dlg-actions/.test(e.innerHTML)).innerHTML);
  assert.match(b[1], /dlg-btn-primary/);
  store.dialogStack.length = 0;
});

test('no dialog writes its own layer; every one stays under the toast', () => {
  for (const f of ['utils', 'cast', 'plexport', 'shortcutshelp', 'feedback', 'party', 'settings', 'cuesetup']) {
    assert.ok(!/position:fixed;inset:0/.test(src(`static/js/${f}.js`)), f);
  }
  const css = src('static/css/modal.css');
  const top = +/\.dlg-overlay\.dlg-top \{ z-index: (\d+)/.exec(css)[1];
  const toast = +/--z-toast: (\d+);/.exec(src('static/css/variables.css'))[1];
  assert.ok(top < toast, `${top} < ${toast}`);
  assert.match(src('static/js/plexport.js'), /'Escape' && isTopDialog\(entry\)/);
});

test('the player asks for the focus again while its button is still hidden', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let shown = false, asked = 0;
  close = { focus() { asked++; if (shown) document.activeElement = close; } };
  const fp = { contains: (e) => e === close };
  store.fullPlayerOpen = true;
  document.activeElement = null;
  focusInto(fp);
  t.mock.timers.tick(60); t.mock.timers.tick(60);
  assert.equal(asked, 2, 'refused twice (visibility still hidden), asked twice');
  shown = true;
  t.mock.timers.tick(60);
  assert.equal(document.activeElement, close);
  t.mock.timers.tick(5000);
  assert.equal(asked, 3, 'and then it leaves the focus alone');

  document.activeElement = null; shown = false; asked = 0;
  focusInto(fp);
  t.mock.timers.tick(60);
  store.fullPlayerOpen = false;            // closed again before it was painted
  for (let i = 0; i < 30; i++) t.mock.timers.tick(60);
  assert.equal(asked, 1, 'a closed player asks for nothing');

  store.fullPlayerOpen = true; asked = 0;
  focusInto(fp);
  for (let i = 0; i < 60; i++) t.mock.timers.tick(60);
  assert.equal(asked, 21, 'bounded');
  store.fullPlayerOpen = false;
});

// Wave 2 of the UX review, player (PLAYER-11, -12, -13). Run by file path:
//   node --test tests/js/uxr2_player.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
globalThis.document = { addEventListener() {} };   // seekkeys.js listens for Tab / pointer
const { shortcutList, isHelpKey, SHORTCUT_NOTES } = await import('../../static/js/shortcuts.js');
const { SEEK_STEP_S } = await import('../../static/js/seekkeys.js');
const pe = await import('../../static/js/playelsewhere.js');
const { smartQueueState, smartOn, SMART_DEPENDENT } = await import('../../static/js/djpaneldeps.js');

const root = new URL('../../', import.meta.url);
const src = (p) => readFileSync(new URL(p, root), 'utf8');

// ── PLAYER-11: the shortcut list ──
test('the list names every key the engines answer, with the real seek step', () => {
  const keys = shortcutList().flatMap((r) => r.keys);
  for (const k of ['Space', '←', '→', 'Shift + ←', 'Shift + →', '↑', '↓', '/', 'Esc', '?']) assert.ok(keys.includes(k), k);
  assert.match(shortcutList()[1].what, new RegExp(`${SEEK_STEP_S} s`));
});

test('the keys listed are the keys both engines and the router really handle', () => {
  for (const eng of ['static/js/player.js', 'static/js/player_v3.js']) {
    const s = src(eng);
    for (const code of ["case 'Space'", "case 'ArrowRight'", "case 'ArrowLeft'", "case 'ArrowUp'", "case 'ArrowDown'"]) assert.ok(s.includes(code), `${eng}: ${code}`);
    assert.ok(s.includes('arrowIntent(e'), `${eng} uses seekkeys for the arrows`);
  }
  const r = src('static/js/router.js');
  assert.ok(r.includes("e.key === '/'") && r.includes("e.key === 'Escape'"));
  assert.ok(SHORTCUT_NOTES.some((n) => /DJ desk/.test(n)));
});

test('"?" opens the list only outside fields, dialogs and the desk, without modifiers', () => {
  const k = (over = {}) => ({ key: '?', target: { tagName: 'BODY' }, ...over });
  assert.equal(isHelpKey(k()), true);
  assert.equal(isHelpKey(k({ key: '/' })), false);
  for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) assert.equal(isHelpKey(k({ target: { tagName } })), false, tagName);
  assert.equal(isHelpKey(k({ target: { tagName: 'DIV', isContentEditable: true } })), false);
  for (const m of ['ctrlKey', 'metaKey', 'altKey', 'repeat', 'defaultPrevented']) assert.equal(isHelpKey(k({ [m]: true })), false, m);
  assert.equal(isHelpKey(k(), { dialogOpen: true }), false);
  assert.equal(isHelpKey(k(), { deskOpen: true }), false);
  assert.equal(isHelpKey(k(), { loggedIn: false }), false);
  assert.equal(isHelpKey(null), false);
});

test('the help dialog goes on the dialog stack and has an entry point in Settings', () => {
  const h = src('static/js/shortcutshelp.js');
  assert.ok(h.includes('pushDialog(entry, modal)') && h.includes('popDialog(entry, fromPopstate)') && h.includes('isTopDialog(entry)'));
  assert.ok(src('frontend/partials/61-settings-playback.html').includes('id="settingShortcutsBtn"'));
  assert.ok(src('static/js/app.js').includes('initShortcutsHelp()'));
});

test('play/pause, prev/next, seek and volume tooltips name their keys', () => {
  const bar = src('frontend/partials/80-player-bar.html');
  assert.match(bar, /id="playerPrev" title="Previous \(Shift\+←\)"/);
  assert.match(bar, /id="playerNext" title="Next \(Shift\+→\)"/);
  assert.match(bar, /title="Seek \(← \/ → 5 s\)"/);
  assert.match(bar, /title="Volume \(↑ \/ ↓\)"/);
  for (const eng of ['static/js/player.js', 'static/js/player_v3.js']) {
    assert.ok(src(eng).includes("b.title = `${label} (Space)`; b.setAttribute?.('aria-label', label)"), eng);
  }
});

test('the full player names the same keys as the bar', () => {
  const tag = (html, id) => new RegExp(`<[^>]*id="${id}"[^>]*>`).exec(html)[0];
  const keys = (t) => [/ title="([^"]*)"/.exec(t)[1], /aria-keyshortcuts="([^"]*)"/.exec(t)[1]];
  const bar = src('frontend/partials/80-player-bar.html'), fp = src('frontend/partials/90-full-player.html');
  for (const [b, f] of [['playerPrev', 'fpPrev'], ['playerNext', 'fpNext'], ['playerProgressBar', 'fpProgressBar'], ['playerVolume', 'fpVolume']]) {
    assert.deepEqual(keys(tag(fp, f)), keys(tag(bar, b)));
  }
  assert.ok(tag(fp, 'fpDevicesBtn').includes(`title="${pe.DEVICES_TITLE}"`) && tag(fp, 'fpCastBtn').includes(`title="${pe.castTitle()}"`));
});

// ── PLAYER-12: one "play elsewhere" story ──
test('both buttons say which kind of target they reach', () => {
  assert.match(pe.devicesTitle(), /^Play on… .*speaker/);
  assert.equal(pe.devicesTitle(['Kitchen']), 'Controlled from Kitchen');
  assert.match(pe.castTitle(), /^Speakers: cast to /);
  assert.equal(pe.castTitle({ lastSpeaker: 'Onkyo' }), 'Speakers: cast to Onkyo');
  assert.equal(pe.castTitle({ castingTo: 'Onkyo', lastSpeaker: 'Onkyo' }), 'Stop casting to Onkyo');
  assert.equal(pe.castTitle({ castingTo: '' }), 'Stop casting to the speaker');
});

test('the Play on… popover offers speakers only where Cast can be used', () => {
  assert.equal(pe.offerSpeakers('default', null), true);
  assert.equal(pe.offerSpeakers('dlna_only', null), true);
  assert.equal(pe.offerSpeakers('local', null), false);
  assert.equal(pe.offerSpeakers('default', 'dev-b'), false);
});

test('while casting, the speakers row says so and offers to stop, never to start', () => {
  assert.equal(pe.speakersRow().button, 'Cast to a speaker…');
  assert.deepEqual(pe.speakersRow('Onkyo'), { hint: 'This device is casting to Onkyo.', button: 'Stop casting' });
  assert.match(pe.speakersRow('').hint, /casting to a speaker/);
  assert.ok(src('static/js/remote.js').includes('speakersSection(store.castDevice ?'));
});

test('each popover links to the other one, and the markup titles match', () => {
  const r = src('static/js/remote.js');
  assert.ok(r.includes('data-remote-action="speakers"') && r.includes("act === 'speakers'"));
  const c = src('static/js/cast.js');
  assert.ok(c.includes('cast-pick-devices') && c.includes('await historySettled()'));
  const bar = src('frontend/partials/80-player-bar.html');
  assert.ok(bar.includes(`id="playerDevicesBtn" title="${pe.DEVICES_TITLE}"`));
  assert.ok(bar.includes(`id="playerCastBtn" title="${pe.castTitle()}"`));
});

// ── PLAYER-13: DJ drawer ──
test('Smart Queue off disables what only it reads, and says why', () => {
  assert.deepEqual(SMART_DEPENDENT, ['#fpDjTempoPref', '#fpDjEnergyWeight', '#fpDjEnergyDir']);
  for (const m of ['off', '', null, undefined]) {
    assert.equal(smartOn(m), false);
    const s = smartQueueState(m);
    assert.equal(s.dependentsOff, true);
    assert.match(s.hint, /Turn on Smart Queue to steer tempo and energy/);
  }
  for (const m of ['bpm', 'bpm_key']) {
    const s = smartQueueState(m);
    assert.equal(s.dependentsOff, false);
    assert.match(s.hint, /instead of playlist order/);
    assert.doesNotMatch(s.hint, /^Tracks marked/);
  }
  assert.match(smartQueueState('off', 'Kitchen').hint, /^Off on Kitchen/);
});

test('the drawer re-applies on a Smart Queue change and on every sync; touch buttons are 40 px', () => {
  const d = src('static/js/djpanel.js');
  assert.ok(d.includes("if (key === 'smart_queue') _applySmartDeps(el.value);"));
  assert.ok(d.includes("_applySmartDeps($('#fpDjSmartQueue')?.value);"));
  assert.ok(d.includes("label.textContent = 'Offline'"));
  const css = src('static/css/settings.css');
  assert.match(css, /@media \(pointer: coarse\) \{\s*#fpDjPanel \.fp-dj-preload-btn \{ min-height: 40px; \}/);
});

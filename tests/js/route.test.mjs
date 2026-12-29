// route.js: the page in the address bar (SHELL-2), the tab title (SHELL-13), when Back may
// leave (SHELL-18).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeHash, parseRoute, pageTitle, isNativeShell, startRoute } from '../../static/js/route.js';

test('routeHash names the page, and the sub-tab only for Library', () => {
  assert.equal(routeHash('search'), '#/search');
  assert.equal(routeHash('settings'), '#/settings');
  assert.equal(routeHash('library'), '#/library');
  assert.equal(routeHash('library', 'mixes'), '#/library/mixes');
  assert.equal(routeHash('library', 'nonsense'), '#/library');
  assert.equal(routeHash('discover', 'mixes'), '#/discover');
  assert.equal(routeHash('downloads'), '#/search');   // the panel is not a page
  assert.equal(routeHash(undefined), '#/search');
});

test('parseRoute reads back what routeHash writes', () => {
  for (const [p, s] of [['search'], ['discover'], ['settings'], ['library'], ['library', 'mixes'], ['library', 'manager']]) {
    assert.deepEqual(parseRoute(routeHash(p, s)), { page: p, sub: s || null });
  }
});

test('parseRoute refuses what is not one of ours', () => {
  for (const h of ['', '#', '#/', '#foo', '#/admin', '#/library/../x', 'library', null, undefined, '#/search/extra/more']) {
    assert.equal(parseRoute(h), null, String(h));
  }
  assert.deepEqual(parseRoute('#/library/unknown'), { page: 'library', sub: null });
  assert.deepEqual(parseRoute('#/discover/mixes'), { page: 'discover', sub: null });
  assert.deepEqual(parseRoute('#/Library/Mixes/'), { page: 'library', sub: 'mixes' });
});

test('pageTitle', () => {
  assert.equal(pageTitle('library'), 'Library · MusicSeeker');
  assert.equal(pageTitle('x'), 'MusicSeeker');
  assert.equal(pageTitle('library', { name: 'Siwo', artist: 'Kassav' }), '▶ Siwo – Kassav · MusicSeeker');
  assert.equal(pageTitle('library', { name: 'Siwo', artist: '' }), '▶ Siwo · MusicSeeker');
  assert.equal(pageTitle('library', ''), 'Library · MusicSeeker');
});

test('isNativeShell: Android bridge, Tauri core, or the app_version the shells load with', () => {
  assert.equal(isNativeShell({}, ''), false);
  assert.equal(isNativeShell({}, '?_=1'), false);
  assert.equal(isNativeShell({ AndroidBridge: {} }, ''), true);
  assert.equal(isNativeShell({ __TAURI__: { core: {} } }, ''), true);
  assert.equal(isNativeShell({ __TAURI__: {} }, ''), false);
  assert.equal(isNativeShell({}, '?_=1&app_version=1.2.3'), true);
});

test('startRoute: the URL first, then a native shell\'s saved place, else Search', () => {
  assert.deepEqual(startRoute('#/settings', '#/library/mixes', true), { page: 'settings', sub: null });
  assert.deepEqual(startRoute('', '#/library/mixes', true), { page: 'library', sub: 'mixes' });
  assert.deepEqual(startRoute('', '#/library/mixes', false), { page: 'search', sub: null });
  assert.deepEqual(startRoute('', 'garbage', true), { page: 'search', sub: null });
  assert.deepEqual(startRoute('#nope', null, false), { page: 'search', sub: null });
});

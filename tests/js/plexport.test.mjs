// The playlist export (plexportfmt.js): what a transfer site reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { playlistAsText, playlistAsCsv, exportFileName, exportStats } from '../../static/js/plexportfmt.js';

const T = [
  { name: 'Siwo', artist: "Kassav'", album: 'Majestik Zouk', isrc: 'FRX208900001', duration_ms: 245000 },
  { name: 'Hello, "World"', artist: 'A, B', album: '', isrc: '', duration_ms: 61000 },
  { name: 'Line\nbreak', artist: '', album: 'X', duration_ms: 0 },
  { name: '', artist: 'Nobody' },
];

test('text is one "Artist - Title" line per track, in order', () => {
  assert.equal(playlistAsText(T), "Kassav' - Siwo\nA, B - Hello, \"World\"\nLine break\n");
});

test('CSV has a header, quotes what needs it, keeps the ISRC', () => {
  const lines = playlistAsCsv(T).split('\r\n');
  assert.equal(lines[0], 'Track name,Artist name,Album,ISRC,Duration');
  assert.equal(lines[1], "Siwo,Kassav',Majestik Zouk,FRX208900001,4:05");
  assert.equal(lines[2], '"Hello, ""World""","A, B",,,1:01');
  assert.equal(lines[3], 'Line break,,X,,');
  assert.equal(lines.length, 5);          // 3 tracks + header + the final CRLF
  assert.equal(lines[4], '');
});

test('a track without a title is left out of both', () => {
  assert.ok(!playlistAsText(T).includes('Nobody'));
  assert.ok(!playlistAsCsv(T).includes('Nobody'));
  assert.deepEqual(exportStats(T), { total: 3, isrc: 1 });
});

test('file names are safe and never empty', () => {
  assert.equal(exportFileName('My/Zouk: "best" ', 'csv'), 'My Zouk best.csv');
  assert.equal(exportFileName('  ...  ', 'csv'), 'playlist.csv');
  assert.equal(exportFileName('Léto 2026', 'txt'), 'Léto 2026.txt');
});

test('a long name is cut by code point, never through an emoji', () => {
  const n = 'a'.repeat(79) + '🎵🎵';
  const f = exportFileName(n, 'csv');
  assert.equal(f, 'a'.repeat(79) + '🎵.csv');
  assert.ok(!/[\uD800-\uDFFF](?![\uDC00-\uDFFF])/.test(f.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')));
  assert.equal(exportFileName('x'.repeat(79) + ' tail', 'csv'), 'x'.repeat(79) + '.csv');
});

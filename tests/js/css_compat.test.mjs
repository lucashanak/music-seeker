// WebKit before 16 (Safari 15, the macOS app on macOS 10.15) drops `overflow: hidden auto`
// as invalid: what it should have made scroll then does not.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const dir = new URL('../../static/css/', import.meta.url);

test('overflow is never set with two values in one declaration', () => {
  const bad = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.css'))) {
    for (const m of fs.readFileSync(new URL(f, dir), 'utf8').matchAll(/(?<![\w-])overflow\s*:\s*(\w+)\s+(?!important)\w+/g)) bad.push(`${f}: ${m[0]}`);
  }
  assert.deepEqual(bad, []);
});

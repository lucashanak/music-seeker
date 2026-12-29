// devname.js: what another device is called in the DJ desk and headphone UIs (DJMIX-11).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { peerName, distinctNames } from '../../static/js/devname.js';

const UUID = '1111fbad-d7b6-4c1e-9d0a-2b3c4d5e6f70';

test('a name from Settings wins, then the reported label, then a short id — never the raw id', () => {
  assert.equal(peerName({ name: 'Kitchen', label: 'Chrome on Android' }, UUID), 'Kitchen');
  assert.equal(peerName({ name: '', label: 'Chrome on Android' }, UUID), 'Chrome on Android');
  assert.equal(peerName({}, UUID), 'Device 1111fb');
  assert.equal(peerName(undefined, UUID), 'Device 1111fb');
  assert.ok(!peerName({}, UUID).includes(UUID));
});

test('a name a message carried beats the label, but the old fallback does not hide a label', () => {
  assert.equal(peerName({ label: 'Safari on Mac' }, UUID, 'Studio Mac'), 'Studio Mac');
  assert.equal(peerName({ label: 'Safari on Mac' }, UUID, 'Device 1111fb'), 'Safari on Mac');
  assert.equal(peerName({}, UUID, 'Device 1111fb'), 'Device 1111fb');
  assert.equal(peerName({ label: 'Safari on Mac' }, UUID, '  '), 'Safari on Mac');
});

test('a remembered label does not hide the name the device was given since', () => {
  assert.equal(peerName({ name: 'Kitchen', label: 'Chrome on Android' }, UUID, 'Chrome on Android'), 'Kitchen');
});

test('two devices that read the same are told apart by what they play, then by the id', () => {
  const devs = {
    a1: { label: 'Chrome on Android', track: { name: 'Get Lucky' } },
    b2: { label: 'Chrome on Android', track: { name: 'One More Time' } },
    c3: { label: 'Safari on iPhone' },
  };
  const n = distinctNames(['a1', 'b2', 'c3'], devs);
  assert.equal(n.get('a1'), 'Chrome on Android — Get Lucky');
  assert.equal(n.get('b2'), 'Chrome on Android — One More Time');
  assert.equal(n.get('c3'), 'Safari on iPhone');
});

test('ids that share their first characters still end up distinct', () => {
  const devs = { 'e2e-uxr-djmix': {}, 'e2e-uxr-djctl': {} };
  const n = distinctNames(Object.keys(devs), devs);
  assert.notEqual(n.get('e2e-uxr-djmix'), n.get('e2e-uxr-djctl'));
  assert.equal(new Set(n.values()).size, 2);
});

test('a custom name function is used as given', () => {
  const n = distinctNames(['x'], {}, () => 'Remembered phone');
  assert.equal(n.get('x'), 'Remembered phone');
});

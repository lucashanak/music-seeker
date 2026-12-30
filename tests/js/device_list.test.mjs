// The Devices popover's names and order, and who controls this device (devicelist.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uaLabel, deviceLabel, orderDevices, controllersOf } from '../../static/js/devicelist.js';

test('a default name from the user agent instead of "Device 3f9a1c"', () => {
  assert.equal(uaLabel('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36'), 'Chrome on Android');
  assert.equal(uaLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'), 'Safari on iPhone');
  assert.equal(uaLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)', { app: true }), 'MusicSeeker app on Mac');
  assert.equal(uaLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0'), 'Firefox on Windows');
  assert.equal(uaLabel('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0'), 'Edge on Linux');
  assert.equal(uaLabel(''), '');
});

test('a row is called by its Settings name, else its label, else the id', () => {
  assert.equal(deviceLabel({ name: 'Kitchen', label: 'Chrome on Linux' }, 'abc'), 'Kitchen');
  assert.equal(deviceLabel({ name: '', label: 'Chrome on Linux' }, 'abc'), 'Chrome on Linux');
  assert.equal(deviceLabel({}, '3f9a1c77-x'), 'Device 3f9a1c');
});

test('this device first, online by name whoever reported last, offline apart', () => {
  const devs = {
    a: { online: false, updated_at: 50 },
    me: { online: true, updated_at: 1 },
    b: { online: true, updated_at: 10, name: 'Phone' },
    c: { online: true, updated_at: 30, name: 'Tablet' },
    e: { online: true, updated_at: 20, name: 'Phone' },
    d: { online: false, updated_at: 90 },
  };
  assert.deepEqual(orderDevices(devs, 'me'), { self: 'me', online: ['b', 'e', 'c'], offline: ['d', 'a'] });
  devs.c.updated_at = 5; devs.e.updated_at = 99;
  assert.deepEqual(orderDevices(devs, 'me').online, ['b', 'e', 'c'], 'a report moves nothing');
  assert.deepEqual(orderDevices({}, 'me'), { self: null, online: [], offline: [] });
});

test('the controllers of this device are the online ones that say so', () => {
  const devs = {
    me: { online: true, controlling: null },
    phone: { online: true, controlling: 'me' },
    old: { online: false, controlling: 'me' },
    tab: { online: true, controlling: 'other' },
  };
  assert.deepEqual(controllersOf(devs, 'me'), ['phone']);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHHMM, logicalDate, inOpenWindow, beforeDeadline } = require('../server/config');
test('overnight windows and deadline stay on the previous service day', () => {
  const cfg = { sessionRollover: '05:00', deadline: '01:30', openWindows: [{ start: '22:00', end: '02:00' }] };
  const now = new Date(2026, 11, 2, 1, 0);
  assert.equal(logicalDate(now, cfg), '2026-12-01');
  assert.equal(inOpenWindow(now, cfg), true);
  assert.equal(beforeDeadline(now, cfg), true);
  assert.equal(beforeDeadline(new Date(2026, 11, 2, 1, 31), cfg), false);
  assert.equal(inOpenWindow(new Date(2026, 11, 2, 12), cfg), false);
  assert.equal(parseHHMM('24:00'), null);
});

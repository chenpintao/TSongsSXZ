'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHHMM, logicalDate, inOpenWindow, beforeDeadline, sessionDeadline, nextWindowStart } = require('../server/config');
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

test('weekly schedule uses ISO weekdays, latest end as deadline, and next slot', () => {
  const cfg = {
    sessionRollover: '05:00', deadline: '23:59', openWindows: [],
    weeklySchedule: [
      { days: [1], start: '16:00', end: '16:30' },
      { days: [1], start: '19:00', end: '20:00' },
    ],
  };
  const monOpen = new Date(2026, 11, 7, 16, 15);
  assert.equal(logicalDate(monOpen, cfg), '2026-12-07');
  assert.equal(inOpenWindow(monOpen, cfg), true);
  assert.equal(sessionDeadline(monOpen, cfg).getTime(), new Date(2026, 11, 7, 20, 0, 0, 0).getTime());
  assert.equal(beforeDeadline(monOpen, cfg), true);
  const gap = new Date(2026, 11, 7, 16, 45);
  assert.equal(inOpenWindow(gap, cfg), false);
  assert.equal(new Date(nextWindowStart(gap, cfg)).getTime(), new Date(2026, 11, 7, 19, 0, 0, 0).getTime());
  const after = new Date(2026, 11, 7, 20, 1);
  assert.equal(beforeDeadline(after, cfg), false);
  assert.equal(new Date(nextWindowStart(after, cfg)).getTime(), new Date(2026, 11, 14, 16, 0, 0, 0).getTime());
});

test('weekly overnight slot belongs to the previous service day', () => {
  const cfg = {
    sessionRollover: '05:00', deadline: '23:59', openWindows: [],
    weeklySchedule: [{ days: [7], start: '22:00', end: '01:00' }],
  };
  const sundayLate = new Date(2026, 11, 7, 0, 30);
  assert.equal(logicalDate(sundayLate, cfg), '2026-12-06');
  assert.equal(inOpenWindow(sundayLate, cfg), true);
  assert.equal(sessionDeadline(sundayLate, cfg).getTime(), new Date(2026, 11, 7, 1, 0, 0, 0).getTime());
  assert.equal(beforeDeadline(sundayLate, cfg), true);
  const ended = new Date(2026, 11, 7, 1, 30);
  assert.equal(inOpenWindow(ended, cfg), false);
  assert.equal(beforeDeadline(ended, cfg), false);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { seal, open } = require('../server/transport');
test('transport preserves Unicode and compresses repetitive payloads', () => {
  const payload = { text: '校园点歌'.repeat(200) };
  const envelope = seal(payload, 'test-session', 'student-1');
  assert.equal(envelope.z, 1);
  assert.deepEqual(open(envelope, 'test-session', 'student-1'), payload);
  assert.notEqual(seal(payload, 'test-session', 'student-1').iv, envelope.iv);
});
test('transport rejects incorrect session and identity', () => {
  const envelope = seal({ ok: true }, 'test-session', 'student-1');
  assert.throws(() => open(envelope, 'other-session', 'student-1'), /bad mac/);
  assert.throws(() => open(envelope, 'test-session', 'student-2'), /bad mac/);
});

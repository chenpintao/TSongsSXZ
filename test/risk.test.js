'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateSubmission, computeK, normalizeText, cpLen } = require('../server/risk');

const song = { id: '186016', name: '晴天', singer: '周杰伦', platform: 'netease', durationSec: 269 };

test('祝福语最多20字', () => {
  const r = validateSubmission({ target: '同学', blessing: '一'.repeat(21), song });
  assert.equal(r.ok, false);
  assert.match(r.error, /20字/);
});

test('链接与联系方式被拒绝', () => {
  const r1 = validateSubmission({ target: '同学', blessing: ' http://evil.com ', song });
  assert.equal(r1.ok, false);
  const r2 = validateSubmission({ target: '同学', blessing: '加微信12345', song });
  assert.equal(r2.ok, false);
});

test('禁止换行', () => {
  const r = validateSubmission({ target: '同学', blessing: '你好\n世界', song });
  assert.equal(r.ok, false);
});

test('正常祝福语通过', () => {
  const r = validateSubmission({ target: '班长', blessing: '生日快乐，祝你天天开心', song });
  assert.equal(r.ok, true);
  assert.ok(r.keyword.K > 0);
});

test('正向词与具体性提升权重', () => {
  const plain = computeK('', '你好呀朋友');
  const specific = computeK('班长', '生日快乐，祝班长前程似锦');
  assert.ok(specific.K > plain.K);
});

test('规范化去掉标点与空白', () => {
  assert.equal(normalizeText('  生日，快乐！ '), '生日快乐');
  assert.equal(cpLen('🎂生日'), 3);
});

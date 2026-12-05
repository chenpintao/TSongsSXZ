'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('file:// 入口用数字密钥 + 版本号签名校验，不写死页面哈希', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'song.html'), 'utf8');
  assert.doesNotMatch(html, /trustedHash\s*=\s*'[a-f0-9]{64}'/);
  assert.doesNotMatch(html, /const trustedHash/);
  assert.match(html, /const PAGE_KEY = \d+;/);
  assert.match(html, /hmacSha256\(PAGE_KEY/);
  assert.match(html, /data\.sig/);
  assert.match(html, /pageSignature\(version, expectedHash\)/);
});

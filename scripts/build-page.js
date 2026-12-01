'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WEB_DIR, normalizeForHash } = require('../server/config');
const { savePage } = require('../server/db');

const file = path.join(WEB_DIR, 'song.html');
let html = fs.readFileSync(file, 'utf8');

const hash = crypto.createHash('sha256').update(normalizeForHash(html)).digest('hex');
html = html.replace(/('v1'\s*:\s*)'PLACEHOLDER_HASH'/, `$1'${hash}'`);
if (!html.includes(hash)) {
  html = html.replace(/('v1'\s*:\s*)'[a-f0-9]{64}'/, `$1'${hash}'`);
}
fs.writeFileSync(file, html, 'utf8');

savePage('v1', html, hash);
console.log(`song.html trusted hash: ${hash}`);
console.log('已将 v1 写入 TRUSTED_HASHES 并更新数据库活动页面。');

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ROOT, WEB_DIR, normalizeForHash } = require('../server/config');
const { savePage } = require('../server/db');

const file = path.join(WEB_DIR, 'song.html');
let html = fs.readFileSync(file, 'utf8');

const hash = crypto.createHash('sha256').update(normalizeForHash(html)).digest('hex');
html = html.replace(/(v2\s*:\s*)'PLACEHOLDER_HASH'/, `$1'${hash}'`);
if (!html.includes(hash)) {
  html = html.replace(/(v2\s*:\s*)'[a-f0-9]{64}'/, `$1'${hash}'`);
}
fs.writeFileSync(file, html, 'utf8');

savePage('v2', html, hash);

const entry = path.join(ROOT, 'web', 'song.html');
const fullHash = crypto.createHash('sha256').update(html).digest('hex');
let loader = fs.readFileSync(entry, 'utf8');
const localCrypto = fs.readFileSync(path.join(WEB_DIR, 'client-crypto.js'), 'utf8');
if (!loader.includes('<!-- LOCAL_CRYPTO_START -->')) throw new Error('入口缺少本地校验组件标记');
loader = loader.replace(/<!-- LOCAL_CRYPTO_START -->[\s\S]*?<!-- LOCAL_CRYPTO_END -->/, () =>
  '<!-- LOCAL_CRYPTO_START -->\n<script>\n' + localCrypto.replace(/<\/script/gi, '<\\/script') + '\n</script>\n<!-- LOCAL_CRYPTO_END -->');
if (!/const trustedHash = '(?:BUILD_HASH|[a-f0-9]{64})';/.test(loader)) throw new Error('点歌入口缺少可信哈希');
loader = loader.replace(/const trustedHash = '(?:BUILD_HASH|[a-f0-9]{64})';/, `const trustedHash = '${fullHash}';`);
fs.writeFileSync(entry, loader, 'utf8');

console.log(`song.html trusted hash: ${hash}`);
console.log(`web/song.html full hash: ${fullHash}`);
console.log('已将 v2 写入 TRUSTED_HASHES、数据库活动页面和 file:// 入口。');

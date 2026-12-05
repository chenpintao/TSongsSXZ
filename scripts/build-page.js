'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ROOT, WEB_DIR, PAGE_KEY, normalizeForHash } = require('../server/config');
const { savePage } = require('../server/db');

// 先校验入口，避免密钥不一致时已经把页面和数据库改掉。
const entry = path.join(ROOT, 'web', 'song.html');
let loader = fs.readFileSync(entry, 'utf8');
const keyMatch = loader.match(/const PAGE_KEY = (\d+);/);
if (!keyMatch) throw new Error('点歌入口缺少数字密钥');
if (keyMatch[1] !== String(PAGE_KEY)) throw new Error('点歌入口数字密钥与 TSONGS_PAGE_KEY 不一致');
if (!loader.includes('<!-- LOCAL_CRYPTO_START -->')) throw new Error('入口缺少本地校验组件标记');

const file = path.join(WEB_DIR, 'song.html');
let html = fs.readFileSync(file, 'utf8');

const hash = crypto.createHash('sha256').update(normalizeForHash(html)).digest('hex');
html = html.replace(/(v2\s*:\s*)'PLACEHOLDER_HASH'/, `$1'${hash}'`);
if (!html.includes(hash)) {
  html = html.replace(/(v2\s*:\s*)'[a-f0-9]{64}'/, `$1'${hash}'`);
}
fs.writeFileSync(file, html, 'utf8');

savePage('v2', html, hash);

const localCrypto = fs.readFileSync(path.join(WEB_DIR, 'client-crypto.js'), 'utf8');
loader = loader.replace(/<!-- LOCAL_CRYPTO_START -->[\s\S]*?<!-- LOCAL_CRYPTO_END -->/, () =>
  '<!-- LOCAL_CRYPTO_START -->\n<script>\n' + localCrypto.replace(/<\/script/gi, '<\\/script') + '\n</script>\n<!-- LOCAL_CRYPTO_END -->');
fs.writeFileSync(entry, loader, 'utf8');

console.log(`song.html hash: ${hash}`);
console.log('已更新数据库活动页面；file:// 入口使用数字密钥 + 版本号动态验签。');

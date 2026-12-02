'use strict';

/**
 * 静态数据加密：AES-256-GCM。
 *
 * 主密钥优先取环境变量 TSONGS_MASTER_KEY（64 位 hex 或 base64），
 * 否则在 data/master.key 生成并持久化（权限 0600）。
 * 所有密文都带 v1: 前缀与随机 IV，避免把密钥或明文写进数据库/日志。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR } = require('./config');

const KEY_FILE = path.join(DATA_DIR, 'master.key');
const PREFIX = 'v1:';

function parseKey(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, 'hex');
  try {
    const buf = Buffer.from(value, 'base64');
    if (buf.length === 32) return buf;
  } catch { /* ignore */ }
  // 任意口令：做一次 SHA-256 派生，保证至少 32 字节。
  if (value.length >= 16) return crypto.createHash('sha256').update(value, 'utf8').digest();
  return null;
}

function loadMasterKey() {
  const fromEnv = parseKey(process.env.TSONGS_MASTER_KEY);
  if (fromEnv) return fromEnv;
  try {
    const existing = parseKey(fs.readFileSync(KEY_FILE, 'utf8'));
    if (existing) return existing;
  } catch { /* generate below */ }
  const key = crypto.randomBytes(32);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(KEY_FILE, key.toString('hex'), { mode: 0o600, flag: 'wx' });
    try { fs.chmodSync(KEY_FILE, 0o600); } catch { /* windows best effort */ }
  } catch (err) {
    if (err && err.code !== 'EEXIST') throw err;
    // 并发启动时另一个进程已写入，重新读取。
    const existing = parseKey(fs.readFileSync(KEY_FILE, 'utf8'));
    if (existing) return existing;
    throw err;
  }
  return key;
}

const MASTER_KEY = loadMasterKey();

function encrypt(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', MASTER_KEY, iv);
  const body = Buffer.concat([cipher.update(String(plaintext ?? ''), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, body]).toString('base64');
}

function decrypt(value) {
  const text = String(value ?? '');
  if (!text.startsWith(PREFIX)) {
    // 兼容旧库：未加密内容按原文返回，便于迁移脚本一次性重写。
    return text;
  }
  const raw = Buffer.from(text.slice(PREFIX.length), 'base64');
  if (raw.length < 28) throw new Error('ciphertext too short');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const body = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', MASTER_KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

function encryptJSON(value) {
  return encrypt(JSON.stringify(value === undefined ? null : value));
}

function decryptJSON(value, fallback = null) {
  try {
    return JSON.parse(decrypt(value));
  } catch {
    return fallback;
  }
}

/** 身份 id 不可逆索引：同一 uid 始终得到同一 hash，但无法从 hash 反推。 */
function hashUid(uid) {
  return crypto.createHmac('sha256', MASTER_KEY).update(String(uid), 'utf8').digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest();
}

function timingSafeEqual(a, b) {
  const left = Buffer.isBuffer(a) ? a : Buffer.from(String(a));
  const right = Buffer.isBuffer(b) ? b : Buffer.from(String(b));
  if (left.length !== right.length) {
    // 仍执行一次比较，避免长度差异提前返回带来的时序侧信道。
    crypto.timingSafeEqual(left, left);
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

/** 用于设置页回显：只保留末 4 位。 */
function maskSecret(value) {
  const text = String(value || '');
  if (!text) return '';
  if (text.length <= 4) return '••••';
  return '••••••••' + text.slice(-4);
}

module.exports = {
  KEY_FILE,
  MASTER_KEY,
  encrypt,
  decrypt,
  encryptJSON,
  decryptJSON,
  hashUid,
  hmac,
  sha256,
  timingSafeEqual,
  maskSecret,
};

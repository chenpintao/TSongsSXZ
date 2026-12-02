'use strict';

/**
 * 传输层加密：会话 token + 身份 id 派生密钥。
 *   base   = SHA256(token + '|' + uid + '|tsongs-transport-v1')
 *   encKey = base
 *   macKey = SHA256(base + ':mac')
 * 明文 JSON -> 可选 gzip -> ChaCha20 -> HMAC-SHA256(encrypt-then-MAC)。
 * 信封：{ __enc: 1, v: 1, z: 0|1, iv, data, mac }
 */

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { chacha20 } = require('./chacha');

const VERSION = 1;
const GZIP_MIN_BYTES = 256;

function deriveKeys(token, uid) {
  const base = crypto.createHash('sha256')
    .update(`${token}|${uid}|tsongs-transport-v1`, 'utf8')
    .digest();
  const macKey = crypto.createHash('sha256')
    .update(Buffer.concat([base, Buffer.from(':mac', 'utf8')]))
    .digest();
  return { encKey: base, macKey };
}

function canonical(z, iv, data) {
  return Buffer.from(`${VERSION}|${z}|${iv}|${data}`, 'utf8');
}

function seal(payload, token, uid) {
  const { encKey, macKey } = deriveKeys(token, uid);
  const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload), 'utf8');
  let body = raw;
  let z = 0;
  if (raw.length >= GZIP_MIN_BYTES) {
    const gz = zlib.gzipSync(raw, { level: 6 });
    if (gz.length < raw.length) { body = gz; z = 1; }
  }
  const iv = crypto.randomBytes(12);
  const cipher = chacha20(encKey, iv, body);
  const data = cipher.toString('base64');
  const ivB64 = iv.toString('base64');
  const mac = crypto.createHmac('sha256', macKey).update(canonical(z, ivB64, data)).digest('base64');
  return { __enc: 1, v: VERSION, z, iv: ivB64, data, mac };
}

function open(envelope, token, uid) {
  if (!envelope || envelope.__enc !== 1 || envelope.v !== VERSION) {
    throw new Error('bad envelope');
  }
  const z = Number(envelope.z) === 1 ? 1 : 0;
  const ivB64 = String(envelope.iv || '');
  const data = String(envelope.data || '');
  const mac = String(envelope.mac || '');
  const { encKey, macKey } = deriveKeys(token, uid);
  const expected = crypto.createHmac('sha256', macKey).update(canonical(z, ivB64, data)).digest();
  const actual = Buffer.from(mac, 'base64');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    throw new Error('bad mac');
  }
  const iv = Buffer.from(ivB64, 'base64');
  if (iv.length !== 12) throw new Error('bad iv');
  const body = chacha20(encKey, iv, Buffer.from(data, 'base64'));
  const raw = z ? zlib.gunzipSync(body, { maxOutputLength: 4 * 1024 * 1024 }) : body;
  return JSON.parse(raw.toString('utf8'));
}

function isEnvelope(body) {
  return Boolean(body && typeof body === 'object' && body.__enc === 1);
}

module.exports = { VERSION, deriveKeys, seal, open, isEnvelope };

'use strict';

/**
 * 认证：
 * - 管理端：challenge -> PBKDF2 verifier -> HMAC proof，密码明文永不离开浏览器；
 *   challenge 60 秒有效、一次性、绑定 IP+UA；verifier 以 AES-GCM 密文落库。
 * - 点歌端：WebView 身份签名 + HMAC 会话 token。
 * - 改密后 auth version +1，旧管理 token 立即失效。
 */

const crypto = require('node:crypto');
const { SECRETS } = require('./config');
const { encrypt, decrypt, encryptJSON, decryptJSON, timingSafeEqual, hmac, sha256, hashUid } = require('./secure');
const { getAdminAuth, setAdminAuth } = require('./db');

const CHALLENGE_TTL = 60_000;
const USER_TTL = 12 * 3600_000;
const ADMIN_TTL = 8 * 3600_000;
const ITERATIONS = 210_000;

const challenges = new Map();
const seenIdentities = new Map();

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function parseB64url(value) {
  try { return Buffer.from(String(value), 'base64url'); } catch { return Buffer.alloc(0); }
}

function pbkdf2(password, salt, iterations = ITERATIONS) {
  return crypto.pbkdf2Sync(String(password), Buffer.from(String(salt), 'base64'), Number(iterations) || ITERATIONS, 32, 'sha256');
}

function initAdminAuth() {
  if (getAdminAuth()) return false;
  const salt = crypto.randomBytes(16).toString('base64');
  const verifier = pbkdf2(SECRETS.adminPassword, salt, ITERATIONS);
  setAdminAuth({ salt, verifierEnc: encrypt(verifier.toString('base64')), iterations: ITERATIONS });
  if (SECRETS.adminPassword === 'admin123') {
    console.warn('[auth] 正在使用默认管理密码 admin123，请立即在设置页修改。');
  }
  return true;
}

function sweepChallenges() {
  const now = Date.now();
  for (const [id, item] of challenges) {
    if (item.expiresAt <= now || item.used) challenges.delete(id);
  }
  for (const [key, ts] of seenIdentities) {
    if (now - ts > 10 * 60_000) seenIdentities.delete(key);
  }
}

function createChallenge(bind = '') {
  sweepChallenges();
  const auth = getAdminAuth();
  if (!auth) throw new Error('admin auth not initialized');
  const id = crypto.randomBytes(18).toString('base64url');
  const challenge = crypto.randomBytes(32).toString('base64');
  const expiresAt = Date.now() + CHALLENGE_TTL;
  challenges.set(id, { challenge, bind: String(bind), expiresAt, used: false });
  return {
    challengeId: id,
    challenge,
    salt: auth.salt,
    iterations: auth.iterations,
    algorithm: 'PBKDF2-SHA256',
    proof: 'HMAC-SHA256(verifier, challenge)',
    expiresAt,
  };
}

function takeChallenge(id, bind) {
  const item = challenges.get(String(id));
  if (!item) return { ok: false, error: 'challenge 不存在或已过期' };
  if (item.used || item.expiresAt <= Date.now()) {
    challenges.delete(String(id));
    return { ok: false, error: 'challenge 已使用或已过期' };
  }
  if (item.bind !== String(bind)) {
    return { ok: false, error: 'challenge 与当前会话不匹配' };
  }
  item.used = true;
  challenges.delete(String(id));
  return { ok: true, item };
}

function verifyProof(proof, challenge, verifierB64) {
  const verifier = Buffer.from(String(verifierB64 || ''), 'base64');
  if (verifier.length !== 32) return false;
  const expected = crypto.createHmac('sha256', verifier).update(String(challenge)).digest();
  const actual = parseB64url(proof);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function login({ challengeId, proof, bind }) {
  const taken = takeChallenge(challengeId, bind);
  if (!taken.ok) return { ok: false, error: taken.error };
  const auth = getAdminAuth();
  const verifierB64 = decrypt(auth.verifierEnc);
  if (!verifyProof(proof, taken.item.challenge, verifierB64)) {
    return { ok: false, error: '密码校验失败' };
  }
  return { ok: true, token: signAdmin(auth.version), expiresAt: Date.now() + ADMIN_TTL };
}

/** 改密：必须先用旧密码通过 challenge 校验，再写入新 verifier。 */
function changePassword({ challengeId, proof, bind, newSalt, newVerifier }) {
  const taken = takeChallenge(challengeId, bind);
  if (!taken.ok) return { ok: false, error: taken.error };
  const auth = getAdminAuth();
  const oldVerifier = decrypt(auth.verifierEnc);
  if (!verifyProof(proof, taken.item.challenge, oldVerifier)) {
    return { ok: false, error: '当前密码校验失败' };
  }
  let saltBuf;
  let verifierBuf;
  try {
    saltBuf = Buffer.from(String(newSalt || ''), 'base64');
    verifierBuf = Buffer.from(String(newVerifier || ''), 'base64');
  } catch {
    return { ok: false, error: '新密码参数格式错误' };
  }
  if (saltBuf.length < 16 || verifierBuf.length !== 32) {
    return { ok: false, error: '新密码参数长度错误' };
  }
  const next = setAdminAuth({ salt: saltBuf.toString('base64'), verifierEnc: encrypt(verifierBuf.toString('base64')), iterations: auth.iterations });
  return { ok: true, version: next.version, token: signAdmin(next.version), expiresAt: Date.now() + ADMIN_TTL };
}

function signToken(payload) {
  const body = b64url(JSON.stringify(payload));
  return `${body}.${b64url(hmac(SECRETS.session, body))}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const expected = b64url(hmac(SECRETS.session, parts[0]));
  if (!timingSafeEqual(parts[1], expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!payload || !payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function signUser({ uid, name = '', deviceId = '', uaHash = '' }) {
  return signToken({
    role: 'user', uid: String(uid), uidHash: hashUid(uid), name: String(name).slice(0, 40),
    deviceId: String(deviceId).slice(0, 80), uaHash: String(uaHash).slice(0, 32),
    iat: Date.now(), exp: Date.now() + USER_TTL,
  });
}

function verifyUser(token) {
  const payload = verifyToken(token);
  if (!payload || payload.role !== 'user' || !payload.uid) return null;
  return payload;
}

function signAdmin(version) {
  return signToken({ role: 'admin', v: Number(version) || 1, iat: Date.now(), exp: Date.now() + ADMIN_TTL });
}

function verifyAdmin(token) {
  const payload = verifyToken(token);
  if (!payload || payload.role !== 'admin') return null;
  const auth = getAdminAuth();
  if (auth && Number(payload.v) !== Number(auth.version)) return null;
  return payload;
}

function verifyIdentity({ uid, name = '', deviceId = '', ts, sign }) {
  if (!uid) return { ok: false, error: '缺少身份信息' };
  const timestamp = Number(ts);
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > 5 * 60_000) {
    return { ok: false, error: '身份签名时间戳超出允许范围' };
  }
  const expected = hmac(SECRETS.identity, `${uid}|${name}|${deviceId}|${timestamp}`).toString('base64url');
  if (!timingSafeEqual(sign, expected)) return { ok: false, error: '身份签名校验失败' };
  const replayKey = sha256(`${uid}|${deviceId}|${timestamp}`).toString('hex');
  if (seenIdentities.has(replayKey)) return { ok: false, error: '身份签名已使用' };
  seenIdentities.set(replayKey, Date.now());
  return { ok: true };
}

module.exports = {
  CHALLENGE_TTL,
  USER_TTL,
  ADMIN_TTL,
  ITERATIONS,
  pbkdf2,
  initAdminAuth,
  createChallenge,
  login,
  changePassword,
  signToken,
  verifyToken,
  signUser,
  verifyUser,
  signAdmin,
  verifyAdmin,
  verifyIdentity,
  b64url,
};

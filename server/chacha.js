'use strict';

/**
 * ChaCha20（RFC 8439，96-bit nonce + 32-bit counter）。
 * 浏览器端 client-crypto.js 有逐字节一致的实现；
 * 不要换成 Node 内置实现，避免两端字节序/轮数不一致。
 */

function rotl(v, n) {
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

function quarterRound(s, a, b, c, d) {
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl(s[b] ^ s[c], 7);
}

function block(key, nonce, counter) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('chacha20 key must be 32 bytes');
  if (!Buffer.isBuffer(nonce) || nonce.length !== 12) throw new Error('chacha20 nonce must be 12 bytes');
  const state = new Uint32Array(16);
  state[0] = 0x61707865; state[1] = 0x3320646e; state[2] = 0x79622d32; state[3] = 0x6b206574;
  for (let i = 0; i < 8; i += 1) state[4 + i] = key.readUInt32LE(i * 4);
  state[12] = counter >>> 0;
  state[13] = nonce.readUInt32LE(0);
  state[14] = nonce.readUInt32LE(4);
  state[15] = nonce.readUInt32LE(8);
  const work = new Uint32Array(state);
  for (let i = 0; i < 10; i += 1) {
    quarterRound(work, 0, 4, 8, 12);
    quarterRound(work, 1, 5, 9, 13);
    quarterRound(work, 2, 6, 10, 14);
    quarterRound(work, 3, 7, 11, 15);
    quarterRound(work, 0, 5, 10, 15);
    quarterRound(work, 1, 6, 11, 12);
    quarterRound(work, 2, 7, 8, 13);
    quarterRound(work, 3, 4, 9, 14);
  }
  const out = Buffer.allocUnsafe(64);
  for (let i = 0; i < 16; i += 1) out.writeUInt32LE((work[i] + state[i]) >>> 0, i * 4);
  return out;
}

function chacha20(key, nonce, data, counter = 0) {
  const input = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const out = Buffer.allocUnsafe(input.length);
  let offset = 0;
  let ctr = counter >>> 0;
  while (offset < input.length) {
    const stream = block(key, nonce, ctr);
    const take = Math.min(64, input.length - offset);
    for (let i = 0; i < take; i += 1) out[offset + i] = input[offset + i] ^ stream[i];
    offset += take;
    ctr = (ctr + 1) >>> 0;
  }
  return out;
}

module.exports = { chacha20, block };

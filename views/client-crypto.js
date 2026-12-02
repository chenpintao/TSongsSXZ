/* TSongsSXZ 浏览器端密码学工具（Chrome 99 / 非安全上下文可用）。
 * 内网 HTTP 下 crypto.subtle 不可用，因此 SHA-256 / HMAC / PBKDF2 / ChaCha20
 * 全部提供纯 JS 实现；只有在安全上下文才优先使用 WebCrypto 加速 PBKDF2。
 * 与 server/chacha.js、server/transport.js 字节级一致。
 */
(function (global) {
  'use strict';

  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  function utf8(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(str));
    var s = unescape(encodeURIComponent(String(str)));
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i += 1) out[i] = s.charCodeAt(i);
    return out;
  }

  function utf8Decode(bytes) {
    if (typeof TextDecoder !== 'undefined') return new TextDecoder().decode(bytes);
    var s = '';
    for (var i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]);
    try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
  }

  function isBytes(value) {
    return Boolean(value) && typeof value === 'object' && value.BYTES_PER_ELEMENT === 1;
  }

  function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }

  function sha256(bytes) {
    var data = isBytes(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
    var len = data.length;
    var bitLen = len * 8;
    var withPad = new Uint8Array(((len + 9 + 63) >> 6) << 6);
    withPad.set(data);
    withPad[len] = 0x80;
    var dv = new DataView(withPad.buffer);
    dv.setUint32(withPad.length - 8, Math.floor(bitLen / 0x100000000), false);
    dv.setUint32(withPad.length - 4, bitLen >>> 0, false);

    var h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    var h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    var w = new Uint32Array(64);

    for (var off = 0; off < withPad.length; off += 64) {
      for (var i = 0; i < 16; i += 1) w[i] = dv.getUint32(off + i * 4, false);
      for (i = 16; i < 64; i += 1) {
        var s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        var s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      var a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (i = 0; i < 64; i += 1) {
        var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        var ch = (e & f) ^ (~e & g);
        var t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
        var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }
    var out = new Uint8Array(32);
    var odv = new DataView(out.buffer);
    odv.setUint32(0, h0, false); odv.setUint32(4, h1, false);
    odv.setUint32(8, h2, false); odv.setUint32(12, h3, false);
    odv.setUint32(16, h4, false); odv.setUint32(20, h5, false);
    odv.setUint32(24, h6, false); odv.setUint32(28, h7, false);
    return out;
  }

  function hmacSha256(key, data) {
    var k = isBytes(key) ? new Uint8Array(key.buffer, key.byteOffset, key.byteLength) : utf8(key);
    if (k.length > 64) k = sha256(k);
    var pad = new Uint8Array(64);
    pad.set(k);
    var inner = new Uint8Array(64 + (data.length || 0));
    var outer = new Uint8Array(64 + 32);
    for (var i = 0; i < 64; i += 1) {
      inner[i] = pad[i] ^ 0x36;
      outer[i] = pad[i] ^ 0x5c;
    }
    inner.set(data, 64);
    outer.set(sha256(inner), 64);
    return sha256(outer);
  }

  function pbkdf2Sync(password, salt, iterations, dkLen) {
    var pass = isBytes(password) ? new Uint8Array(password.buffer, password.byteOffset, password.byteLength) : utf8(password);
    var saltBytes = isBytes(salt) ? new Uint8Array(salt.buffer, salt.byteOffset, salt.byteLength) : utf8(salt);
    var need = dkLen || 32;
    var blocks = Math.ceil(need / 32);
    var out = new Uint8Array(blocks * 32);
    for (var b = 1; b <= blocks; b += 1) {
      var input = new Uint8Array(saltBytes.length + 4);
      input.set(saltBytes);
      input[saltBytes.length] = (b >>> 24) & 0xff;
      input[saltBytes.length + 1] = (b >>> 16) & 0xff;
      input[saltBytes.length + 2] = (b >>> 8) & 0xff;
      input[saltBytes.length + 3] = b & 0xff;
      var u = hmacSha256(pass, input);
      var t = new Uint8Array(u);
      for (var i = 1; i < iterations; i += 1) {
        u = hmacSha256(pass, u);
        for (var j = 0; j < 32; j += 1) t[j] ^= u[j];
      }
      out.set(t, (b - 1) * 32);
    }
    return out.subarray(0, need);
  }

  async function deriveVerifier(password, saltB64, iterations) {
    var salt = b64decode(saltB64);
    if (global.crypto && global.crypto.subtle && global.crypto.subtle.importKey) {
      try {
        var key = await global.crypto.subtle.importKey('raw', utf8(password), 'PBKDF2', false, ['deriveBits']);
        var bits = await global.crypto.subtle.deriveBits(
          { name: 'PBKDF2', salt: salt, iterations: Number(iterations) || 210000, hash: 'SHA-256' }, key, 256
        );
        return new Uint8Array(bits);
      } catch (e) { /* fall through */ }
    }
    return pbkdf2Sync(password, salt, Number(iterations) || 210000, 32);
  }

  function rotl(v, n) { return ((v << n) | (v >>> (32 - n))) >>> 0; }

  function quarter(s, a, b, c, d) {
    s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl(s[d] ^ s[a], 16);
    s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl(s[b] ^ s[c], 12);
    s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl(s[d] ^ s[a], 8);
    s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl(s[b] ^ s[c], 7);
  }

  function chachaBlock(key, nonce, counter) {
    var st = new Uint32Array(16);
    st[0] = 0x61707865; st[1] = 0x3320646e; st[2] = 0x79622d32; st[3] = 0x6b206574;
    var kd = new DataView(key.buffer, key.byteOffset, key.byteLength);
    var nd = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
    for (var i = 0; i < 8; i += 1) st[4 + i] = kd.getUint32(i * 4, true);
    st[12] = counter >>> 0;
    st[13] = nd.getUint32(0, true); st[14] = nd.getUint32(4, true); st[15] = nd.getUint32(8, true);
    var w = new Uint32Array(st);
    for (i = 0; i < 10; i += 1) {
      quarter(w, 0, 4, 8, 12); quarter(w, 1, 5, 9, 13); quarter(w, 2, 6, 10, 14); quarter(w, 3, 7, 11, 15);
      quarter(w, 0, 5, 10, 15); quarter(w, 1, 6, 11, 12); quarter(w, 2, 7, 8, 13); quarter(w, 3, 4, 9, 14);
    }
    var out = new Uint8Array(64);
    var od = new DataView(out.buffer);
    for (i = 0; i < 16; i += 1) od.setUint32(i * 4, (w[i] + st[i]) >>> 0, true);
    return out;
  }

  function chacha20(key, nonce, data, counter) {
    var out = new Uint8Array(data.length);
    var ctr = counter || 0;
    for (var off = 0; off < data.length; off += 64, ctr += 1) {
      var stream = chachaBlock(key, nonce, ctr);
      var take = Math.min(64, data.length - off);
      for (var i = 0; i < take; i += 1) out[off + i] = data[off + i] ^ stream[i];
    }
    return out;
  }

  function b64encode(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  function b64decode(text) {
    var s = atob(String(text || ''));
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i += 1) out[i] = s.charCodeAt(i);
    return out;
  }

  function b64url(bytes) {
    return b64encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function concat(a, b) {
    var out = new Uint8Array(a.length + b.length);
    out.set(a); out.set(b, a.length);
    return out;
  }

  function deriveKeys(token, uid) {
    var base = sha256(utf8(token + '|' + uid + '|tsongs-transport-v1'));
    var macKey = sha256(concat(base, utf8(':mac')));
    return { encKey: base, macKey: macKey };
  }

  async function gzipBytes(bytes) {
    if (typeof CompressionStream === 'undefined' || typeof Blob === 'undefined' || typeof Response === 'undefined') return null;
    try {
      var stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (e) { return null; }
  }

  async function gunzipBytes(bytes) {
    if (typeof DecompressionStream === 'undefined') throw new Error('浏览器不支持解压');
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  function randomBytes(n) {
    var out = new Uint8Array(n);
    global.crypto.getRandomValues(out);
    return out;
  }

  async function seal(payload, token, uid) {
    var keys = deriveKeys(token, uid);
    var raw = utf8(JSON.stringify(payload));
    var body = raw;
    var z = 0;
    if (raw.length >= 256) {
      var gz = await gzipBytes(raw);
      if (gz && gz.length < raw.length) { body = gz; z = 1; }
    }
    var iv = randomBytes(12);
    var cipher = chacha20(keys.encKey, iv, body);
    var ivB64 = b64encode(iv);
    var dataB64 = b64encode(cipher);
    var mac = hmacSha256(keys.macKey, utf8('1|' + z + '|' + ivB64 + '|' + dataB64));
    return { __enc: 1, v: 1, z: z, iv: ivB64, data: dataB64, mac: b64encode(mac) };
  }

  async function open(envelope, token, uid) {
    if (!envelope || envelope.__enc !== 1 || Number(envelope.v) !== 1) throw new Error('无效的加密响应');
    var keys = deriveKeys(token, uid);
    var z = Number(envelope.z) === 1 ? 1 : 0;
    var expected = hmacSha256(keys.macKey, utf8('1|' + z + '|' + envelope.iv + '|' + envelope.data));
    if (b64encode(expected) !== envelope.mac) throw new Error('响应完整性校验失败');
    var plain = chacha20(keys.encKey, b64decode(envelope.iv), b64decode(envelope.data));
    var raw = z ? await gunzipBytes(plain) : plain;
    return JSON.parse(utf8Decode(raw));
  }

  var api = {
    base: (global.location && global.location.protocol === 'file:') ? 'http://127.0.0.1:3000' : '',
    utf8: utf8,
    sha256: sha256,
    sha256Hex: function (data) {
      return Array.prototype.map.call(sha256(typeof data === 'string' ? utf8(data) : data), function (b) {
        return ('0' + b.toString(16)).slice(-2);
      }).join('');
    },
    hmacSha256: hmacSha256,
    pbkdf2: pbkdf2Sync,
    deriveVerifier: deriveVerifier,
    chacha20: chacha20,
    b64encode: b64encode,
    b64decode: b64decode,
    b64url: b64url,
    seal: seal,
    open: open,
    randomBytes: randomBytes,
    resolve: function (url) {
      if (/^https?:\/\//i.test(url)) return url;
      return String(api.base || '').replace(/\/+$/, '') + (String(url).charAt(0) === '/' ? url : '/' + url);
    },
    secureFetch: async function (url, options) {
      var opts = options || {};
      var token = opts.token || '';
      var uid = opts.uid || '';
      var headers = Object.assign({}, opts.headers || {});
      if (token) {
        headers.Authorization = 'Bearer ' + token;
        headers['X-TSongs-Enc'] = '1';
      }
      var body;
      if (opts.body !== undefined && opts.body !== null) {
        headers['Content-Type'] = 'application/json';
        if (token && uid) body = JSON.stringify(await seal(opts.body, token, uid));
        else body = JSON.stringify(opts.body);
      }
      var response = await fetch(api.resolve(url), {
        method: opts.method || (body ? 'POST' : 'GET'),
        headers: headers,
        body: body,
        cache: 'no-store',
        credentials: 'omit',
      });
      var type = response.headers.get('content-type') || '';
      if (type.indexOf('application/json') >= 0) {
        var data = await response.json();
        if (data && data.__enc === 1) {
          if (!token || !uid) throw new Error('响应已加密但缺少会话');
          data = await open(data, token, uid);
        }
        return { response: response, data: data };
      }
      return { response: response, data: null };
    },
  };

  global.TSongsCrypto = api;
})(typeof window !== 'undefined' ? window : this);

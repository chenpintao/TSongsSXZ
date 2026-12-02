'use strict';

/**
 * 最小 tar/tar.gz 解包器，只支持普通文件与目录。
 * 所有条目做路径穿越校验，绝不写到目标目录之外。
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

function readString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

function parseOctal(buf, start, length) {
  const text = readString(buf, start, length).trim();
  if (!text) return 0;
  const value = parseInt(text, 8);
  return Number.isFinite(value) ? value : 0;
}

function safeJoin(root, name) {
  const normalized = String(name).replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.split('/').includes('..')) return null;
  const target = path.resolve(root, normalized);
  const base = path.resolve(root);
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  return target;
}

function extractTar(buffer, destDir) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  fs.mkdirSync(destDir, { recursive: true });
  let offset = 0;
  let pendingName = '';
  let count = 0;
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const size = parseOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 48);
    const fullName = pendingName || (prefix ? `${prefix}/${name}` : name);
    const bodyStart = offset + 512;
    const body = data.subarray(bodyStart, bodyStart + size);
    offset = bodyStart + Math.ceil(size / 512) * 512;

    if (type === 'L') { pendingName = readString(body, 0, body.length); continue; }
    if (type === 'x' || type === 'g') {
      // PAX 扩展头：只取 path 字段。
      const text = body.toString('utf8');
      const m = /\d+ path=([^\n]+)\n/.exec(text);
      if (m) pendingName = m[1];
      continue;
    }
    pendingName = '';
    if (type !== '0' && type !== '\0' && type !== '5') continue;
    const target = safeJoin(destDir, fullName);
    if (!target) continue;
    if (type === '5') {
      fs.mkdirSync(target, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body);
    }
    count += 1;
  }
  return count;
}

function extractTarGz(buffer, destDir) {
  return extractTar(zlib.gunzipSync(buffer), destDir);
}

module.exports = { extractTar, extractTarGz, safeJoin };

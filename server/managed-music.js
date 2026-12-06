'use strict';

// The managed binary must be built from our patched upstream, not the old distribution binary.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { ROOT, DATA_DIR } = require('./config');

let child = null;
let base = '';
let token = '';
let lastError = '';
let starting = null;
let generation = 0;
const binary = path.join(ROOT, 'bin', `tsongs-managed-music${process.platform === 'win32' ? '.exe' : ''}`);

function status() {
  return { running: Boolean(child && base), starting: Boolean(starting && !base), installed: fs.existsSync(binary), error: lastError };
}

async function start() {
  if (child && base) return status();
  if (starting) return starting;
  const current = ++generation;
  starting = (async () => {
    if (!fs.existsSync(binary)) throw new Error('托管版音乐服务未构建，请先构建 tsongs-managed-music');
    const port = await new Promise((resolve, reject) => {
      const socket = net.createServer();
      socket.once('error', reject);
      socket.listen(0, '127.0.0.1', () => { const p = socket.address().port; socket.close(() => resolve(p)); });
    });
    const dir = process.env.TSONGS_MUSIC_DATA_DIR || path.join(DATA_DIR, 'go-music-api');
    if (generation !== current) throw new Error('音乐服务启动已取消');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const secret = crypto.randomBytes(32).toString('hex');
    const url = `http://127.0.0.1:${port}`;
    const proc = spawn(binary, [], { cwd: dir, env: { ...process.env, GO_MUSIC_API_LISTEN: `127.0.0.1:${port}`, GO_MUSIC_API_TOKEN: secret }, stdio: 'ignore', windowsHide: true });
    child = proc;
    proc.once('error', (err) => { lastError = err.message; if (child === proc) { child = null; base = ''; token = ''; } });
    proc.once('exit', () => { if (child === proc) { child = null; base = ''; token = ''; lastError = '音乐服务已退出'; } });
    for (let i = 0; i < 60; i++) {
      if (generation !== current) { proc.kill(); throw new Error('音乐服务启动已取消'); }
      if (child !== proc || proc.exitCode !== null) throw new Error(lastError || '音乐服务启动失败');
      try {
        const r = await fetch(`${url}/api/v1/system/cookies`, { headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(500) });
        if (r.ok) { base = url; token = secret; lastError = ''; return status(); }
      } catch { /* wait for process */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    proc.kill();
    throw new Error('音乐服务启动超时');
  })().catch((err) => { lastError = err.message; throw err; }).finally(() => { starting = null; });
  return starting;
}

function stop() {
  generation++;
  const proc = child;
  child = null; base = ''; token = '';
  if (proc) proc.kill();
}

function connection() { return base ? { base, token } : null; }

async function request(endpoint, { method = 'GET', body } = {}) {
  const conn = connection();
  if (!conn) throw new Error('托管音乐服务未运行');
  const response = await fetch(`${conn.base}${endpoint}`, { method, headers: { Authorization: `Bearer ${conn.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000), redirect: 'error' });
  if (!response.ok) throw new Error(`音乐服务请求失败 (${response.status})`);
  return response.json();
}

module.exports = { status, start, stop, connection, request };

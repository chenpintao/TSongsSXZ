'use strict';

// Opt-in integration test: contacts third-party services and downloads real audio.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { mkdtemp, readFile, rm, stat } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { seal, open } = require('../server/transport');

test('live music search and queued download', { skip: process.env.TSONGS_LIVE_MUSIC_TEST !== '1', timeout: 90000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tsongs-live-music-'));
  const env = { ...process.env, PORT: '0', HOST: '127.0.0.1', DEV_MODE: '1',
    TSONGS_DB: path.join(dir, 'test.db'), TSONGS_DOWNLOAD_DIR: path.join(dir, 'audio'),
    TSONGS_MASTER_KEY: crypto.randomBytes(32).toString('hex'), ADMIN_PASSWORD: 'live-test-password',
    SESSION_SECRET: crypto.randomBytes(32).toString('hex'), IDENTITY_SECRET: crypto.randomBytes(32).toString('hex') };
  delete env.GO_MUSIC_API_BASE_URL;
  delete env.MUSIC_API_BASE_URL;
  const child = spawn(process.execPath, ['server/index.js'], { cwd: path.resolve(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    const base = await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('Server startup timeout: ' + stderr)), 8000);
      child.once('error', err => { clearTimeout(timer); reject(err); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error('Server exited: ' + stderr)); });
      child.stdout.on('data', chunk => {
        output += chunk;
        const match = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
    });
    async function api(route, { method = 'GET', body, token, uid } = {}) {
      const headers = { 'content-type': 'application/json' };
      if (token) { headers.authorization = 'Bearer ' + token; headers['X-TSongs-Enc'] = '1'; }
      const response = await fetch(base + route, { method, headers,
        body: body === undefined ? undefined : JSON.stringify(token ? seal(body, token, uid) : body) });
      let data = await response.json();
      if (data.__enc) data = open(data, token, uid);
      assert.equal(response.status, 200, route + ': ' + JSON.stringify(data));
      return data;
    }
    const challenge = await api('/api/admin/challenge');
    const verifier = crypto.pbkdf2Sync('live-test-password', Buffer.from(challenge.salt, 'base64'), challenge.iterations, 32, 'sha256');
    const proof = crypto.createHmac('sha256', verifier).update(challenge.challenge).digest('base64url');
    const login = await api('/api/admin/login', { method: 'POST', body: { challengeId: challenge.challengeId, proof } });
    const admin = { token: login.token, uid: 'admin' };
    await api('/api/admin/config', { ...admin, method: 'PUT', body: { config: {
      musicPlatform: 'netease', openWindows: [{ start: '00:00', end: '23:59' }],
      sessionRollover: '00:00', deadline: '23:59', dailySongs: 1,
      nextOpenAt: '2000-01-01T00:00:00.000Z',
    } } });
    const identity = await api('/api/dev/identity?uid=LIVE001');
    const session = await api('/api/session', { method: 'POST', body: identity });
    const user = { token: session.token, uid: 'LIVE001' };
    const found = await api('/api/music/search?q=' + encodeURIComponent('晴天'), user);
    const song = found.items.find(item => item.id === '2668397359');
    assert.ok(song, 'known test song was not returned by the live provider');
    const submitted = await api('/api/songs', { ...user, method: 'POST', body: { song, target: '同学', blessing: '', grade: '高一' } });
    await api('/api/admin/select', { ...admin, method: 'POST', body: {} });
    await api('/api/admin/downloads/enqueue', { ...admin, method: 'POST', body: {} });
    let task;
    const deadline = Date.now() + 60000;
    do {
      const queue = await api('/api/admin/downloads', admin);
      task = queue.items.find(item => item.submissionId === submitted.id);
      if (task && ['success', 'failed', 'canceled'].includes(task.status)) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    } while (Date.now() < deadline);
    assert.equal(task?.status, 'success', JSON.stringify(task));
    assert.ok(path.resolve(task.path).startsWith(path.resolve(dir) + path.sep));
    const file = await stat(task.path);
    assert.ok(file.size > 120 * 1024, 'download is too small to be a full track');
    assert.equal(file.size, task.bytes);
    const bytes = await readFile(task.path);
    assert.ok(bytes.subarray(0, 3).toString() === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0), 'missing MP3 signature');
    console.log(`Live download: ${song.platform} ${song.id}, ${file.size} bytes`);
  } finally {
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

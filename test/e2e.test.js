'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { seal, open } = require('../server/transport');
const { PAGE_KEY, normalizeForHash } = require('../server/config');

test('isolated API flow: encrypted request, selection, publication, notices and queue', { timeout: 25000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tsongs-e2e-'));
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DEV_MODE: '1',
      TSONGS_DB: path.join(dir, 'test.db'), TSONGS_DOWNLOAD_DIR: path.join(dir, 'audio'), TSONGS_MUSIC_DATA_DIR: path.join(dir, 'music'),
      TSONGS_MASTER_KEY: crypto.randomBytes(32).toString('hex'), ADMIN_PASSWORD: 'e2e-password',
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'), IDENTITY_SECRET: crypto.randomBytes(32).toString('hex') },
  });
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
    const latest = await api('/api/latest-page');
    assert.match(latest.sig, /^[a-f0-9]{64}$/);
    assert.equal(latest.sig, crypto.createHmac('sha256', PAGE_KEY)
      .update(latest.version + '|' + latest.hash).digest('hex'));
    assert.equal(crypto.createHash('sha256').update(normalizeForHash(latest.html)).digest('hex'), latest.hash);
    assert.match(latest.version, /^(file-|v2$|hot-)/);

    const challenge = await api('/api/admin/challenge');
    const verifier = crypto.pbkdf2Sync('e2e-password', Buffer.from(challenge.salt, 'base64'), challenge.iterations, 32, 'sha256');
    const proof = crypto.createHmac('sha256', verifier).update(challenge.challenge).digest('base64url');
    const login = await api('/api/admin/login', { method: 'POST', body: { challengeId: challenge.challengeId, proof } });
    const admin = { token: login.token, uid: 'admin' };
    if (require('node:fs').existsSync(path.join(__dirname, '..', 'bin', `tsongs-managed-music${process.platform === 'win32' ? '.exe' : ''}`))) {
      const start = await api('/api/admin/music/service/start', { ...admin, method: 'POST', body: {} });
      assert.equal(start.status.running, true);
      assert.equal((await api('/api/admin/config', admin)).musicBackend, 'managed');
      await api('/api/admin/music/service/cookie', { ...admin, method: 'POST', body: { platform: 'netease', cookie: 'test-cookie=isolated' } });
      const musicStatus = await api('/api/admin/music/service', admin);
      assert.equal(musicStatus.cookies.netease, true);
      assert.ok(!JSON.stringify(musicStatus).includes('test-cookie'));
      const quality = await api('/api/admin/music/service/qualities?platform=netease', admin);
      assert.ok(Array.isArray(quality.data.qualities));
      await api('/api/admin/music/service/cookie', { ...admin, method: 'POST', body: { platform: 'netease', cookie: '' } });
      assert.equal((await api('/api/admin/music/service/stop', { ...admin, method: 'POST', body: {} })).status.running, false);
    }
    await api('/api/admin/config', { ...admin, method: 'PUT', body: { config: { sources: { qq: { token: 'preserved-secret' } }, audioQuality: 'high', preferLossless: true } } });
    await api('/api/admin/config', { ...admin, method: 'PUT', body: { config: { musicDlBaseUrl: '', musicDlToken: '' } } });
    const preserved = await api('/api/admin/config', admin);
    assert.equal(preserved.config.sources.qq.hasToken, true);
    assert.equal(preserved.config.audioQuality, 'high');
    assert.equal(preserved.config.preferLossless, true);
    const invalidProbe = await fetch(base + '/api/admin/music/precheck', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + admin.token },
      body: JSON.stringify({ song: { id: '186016', name: '晴天', singer: '周杰伦', platform: 'all' } }),
    });
    assert.equal(invalidProbe.status, 400);
    await api('/api/admin/config', { ...admin, method: 'PUT', body: { config: {
      musicPlatform: 'all', openWindows: [{ start: '00:00', end: '23:59' }],
      sessionRollover: '00:00', deadline: '23:59', dailySongs: 1,
      nextOpenAt: '2000-01-01T00:00:00.000Z',
    } } });
    const staleStatus = await api('/api/status');
    assert.ok(Date.parse(staleStatus.nextOpenAt) > Date.now(), 'past manual nextOpenAt must fall back to schedule');
    const identity = await api('/api/dev/identity?uid=E2E00101');
    const session = await api('/api/session', { method: 'POST', body: identity });
    const user = { token: session.token, uid: 'E2E00101' };
    const found = { items: [{ id: '186016', name: '晴天', singer: '周杰伦', platform: 'netease', durationSec: 269 }] };
    const stopped = await api('/api/admin/request-mode', { ...admin, method: 'POST', body: { mode: 'closed' } });
    assert.equal(stopped.phase, 'paused');
    assert.ok(Date.parse(stopped.manualUntil) > Date.now());
    assert.equal((await api('/api/status')).phase, 'paused');
    const denied = await fetch(base + '/api/songs', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + user.token, 'X-TSongs-Enc': '1' },
      body: JSON.stringify(seal({ song: found.items[0], target: '同学', blessing: '', grade: '高一' }, user.token, user.uid)),
    });
    assert.equal(denied.status, 403);
    const opened = await api('/api/admin/request-mode', { ...admin, method: 'POST', body: { mode: 'open' } });
    assert.equal(opened.phase, 'open');
    assert.equal((await api('/api/status')).openNow, true);
    const automatic = await api('/api/admin/request-mode', { ...admin, method: 'POST', body: { mode: 'auto' } });
    assert.equal(automatic.manualUntil, '');
    assert.equal(automatic.phase, 'open');
    const submitted = await api('/api/songs', { ...user, method: 'POST', body: { song: found.items[0], target: '同学', blessing: '', grade: '高一' } });
    assert.ok(submitted.id);
    const requests = await api('/api/admin/requests', admin);
    assert.equal(requests.items.length, 1);
    assert.equal(requests.items[0].downloadOk, false);
    const customSeed = '0123456789abcdef'.repeat(4);
    const selected = await api('/api/admin/select', { ...admin, method: 'POST', body: { seed: customSeed } });
    assert.equal(selected.items.length, 1);
    assert.equal(selected.seed, customSeed);
    const allocation = await api('/api/allocation');
    assert.equal(allocation.seed, selected.seed);
    assert.match(allocation.seedSource, /管理员指定/);
    const reselected = await api('/api/admin/select', { ...admin, method: 'POST', body: { seed: customSeed } });
    assert.equal(reselected.finalSeed, selected.finalSeed);
    assert.deepEqual(reselected.items.map((item) => item.id), selected.items.map((item) => item.id));
    await api('/api/admin/publish', { ...admin, method: 'POST', body: {} });
    const published = await api('/api/results');
    assert.equal(published.published, true);
    assert.equal(published.items.length, 1);
    await api('/api/admin/playlist/' + submitted.id, { ...admin, method: 'DELETE' });
    assert.equal((await api('/api/results')).items.length, 0);
    await api('/api/admin/playlist/add', { ...admin, method: 'POST', body: { submissionId: submitted.id } });
    assert.equal((await api('/api/results')).items[0].submissionId, submitted.id);
    assert.ok((await api('/api/admin/downloads', admin)).items.some(item => item.submissionId === submitted.id));
    const notice = await api('/api/admin/notices', { ...admin, method: 'POST', body: { title: '测试', content: '**点歌** $x^2$', enabled: true } });
    const notices = await api('/api/notices');
    assert.match(notices.items[0].html, /katex/);
    await api('/api/admin/notices/' + notice.item.id, { ...admin, method: 'DELETE' });
    const blocked = await api('/api/admin/blacklist', { ...admin, method: 'POST', body: { singer: '周杰伦', name: '晴天' } });
    assert.equal((await api('/api/results')).items.length, 0);
    const excluded = await api('/api/admin/select', { ...admin, method: 'POST', body: { seed: customSeed } });
    assert.equal(excluded.items.length, 0);
    assert.equal((await api('/api/results')).items.length, 0);
    await api('/api/admin/blacklist/' + blocked.id, { ...admin, method: 'DELETE' });
    await api('/api/admin/select', { ...admin, method: 'POST', body: { seed: customSeed } });
    await api('/api/admin/downloads/enqueue', { ...admin, method: 'POST', body: {} });
    const queue = await api('/api/admin/downloads', admin);
    assert.equal(queue.items.length, 1);
    const history = await api('/api/admin/history', admin);
    assert.equal(history.dates.length, 1);
    await api('/api/admin/logs/verify', admin);
  } finally {
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

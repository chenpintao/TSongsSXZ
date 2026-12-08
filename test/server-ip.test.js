'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { applyServerOrigin, normalizeServerOrigin, serverNoteText } = require('../scripts/set-server-ip');

function makeRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsongs-ip-'));
  for (const name of ['song.html', 'admin.html']) {
    fs.mkdirSync(path.join(dir, 'web'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', 'web', name), path.join(dir, 'web', name));
  }
  fs.mkdirSync(path.join(dir, 'views'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'views', 'song.html'), path.join(dir, 'views', 'song.html'));
  return dir;
}

test('服务器地址规范化：补协议、保留端口、拒绝路径', () => {
  assert.equal(normalizeServerOrigin('192.168.1.50'), 'http://192.168.1.50');
  assert.equal(normalizeServerOrigin('192.168.1.50:3000'), 'http://192.168.1.50:3000');
  assert.equal(normalizeServerOrigin('https://songs.example.com/'), 'https://songs.example.com');
  assert.throws(() => normalizeServerOrigin('http://192.168.1.50:3000/song.html'), /不能带路径/);
  assert.throws(() => normalizeServerOrigin(''), /缺少服务器/);
});

test('打包替换两个 song.html 和管理入口的服务器地址', () => {
  const root = makeRoot();
  try {
    const origin = applyServerOrigin({ root, origin: '192.168.1.50:3000' });
    assert.equal(origin, 'http://192.168.1.50:3000');

    const webSong = fs.readFileSync(path.join(root, 'web', 'song.html'), 'utf8');
    assert.match(webSong, /const server = 'http:\/\/192\.168\.1\.50:3000';/);
    assert.match(webSong, /base: \(global\.location && global\.location\.protocol === 'file:'\) \? 'http:\/\/192\.168\.1\.50:3000' : ''/);

    const viewsSong = fs.readFileSync(path.join(root, 'views', 'song.html'), 'utf8');
    assert.match(viewsSong, /return location\.protocol === 'file:' \? 'http:\/\/192\.168\.1\.50:3000' : '';/);

    const webAdmin = fs.readFileSync(path.join(root, 'web', 'admin.html'), 'utf8');
    assert.match(webAdmin, /href="http:\/\/192\.168\.1\.50:3000\/admin\.html"/);
    assert.match(webAdmin, /location\.replace\('http:\/\/192\.168\.1\.50:3000\/admin\.html'\)/);

    applyServerOrigin({ root, origin: 'https://songs.example.com' });
    const webSong2 = fs.readFileSync(path.join(root, 'web', 'song.html'), 'utf8');
    assert.match(webSong2, /const server = 'https:\/\/songs\.example\.com';/);
    assert.match(webSong2, /\? 'https:\/\/songs\.example\.com' : ''/);

    assert.match(serverNoteText('https://songs.example.com'), /https:\/\/songs\.example\.com\/song\.html/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

'use strict';

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const musicDir = path.join(__dirname, '..', 'server', 'go-music-api');
const bundledBinary = path.join(__dirname, '..', 'bin', `go-music-api${process.platform === 'win32' ? '.exe' : ''}`);
let binary = process.env.GO_MUSIC_API_BIN || (fs.existsSync(bundledBinary) ? bundledBinary : '');
if (!binary) {
  binary = path.join(os.tmpdir(), `tsongs-go-music-api${process.platform === 'win32' ? '.exe' : ''}`);
  const build = spawnSync('go', ['build', '-o', binary, '.'], {
    cwd: musicDir,
    env: { ...process.env, GOWORK: 'off' },
    stdio: 'inherit',
  });
  if (build.error || build.status !== 0) {
    console.error('编译音乐服务失败:', build.error?.message || `退出码 ${build.status}`);
    process.exit(1);
  }
}
const music = spawn(binary, [], {
  cwd: musicDir,
  env: process.env,
  stdio: 'inherit',
});
const app = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
  env: { ...process.env, GO_MUSIC_API_BASE_URL: 'http://127.0.0.1:8080' },
  stdio: 'inherit',
});

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  music.kill();
  app.kill();
  process.exitCode = code;
}
for (const child of [music, app]) {
  child.on('error', (err) => {
    console.error('启动服务失败:', err.message);
    stop(1);
  });
  child.on('exit', (code, signal) => {
    if (!stopping) {
      console.error(`服务已退出 (${signal || code})`);
      stop(code || 1);
    }
  });
}
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());

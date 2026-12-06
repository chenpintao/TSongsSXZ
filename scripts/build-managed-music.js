'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const source = path.join(root, 'server', 'go-music-api');
const dir = path.join(root, 'bin');
const output = path.join(dir, `tsongs-managed-music${process.platform === 'win32' ? '.exe' : ''}`);
fs.mkdirSync(dir, { recursive: true });
const vendored = fs.existsSync(path.join(source, 'vendor', 'modules.txt'));
const result = spawnSync(process.env.GO_BIN || 'go', ['build', '-buildvcs=false', ...(vendored ? ['-mod=vendor'] : []), '-o', output, '.'], { cwd: source, env: { ...process.env, GOWORK: 'off' }, stdio: 'inherit' });
if (result.error || result.status !== 0) {
  console.error('构建托管音乐服务失败：', result.error?.message || result.status);
  process.exit(1);
}
const base = JSON.parse(fs.readFileSync(path.join(source, 'TSR-BASE.json'), 'utf8'));
fs.writeFileSync(path.join(dir, 'tsongs-managed-music.json'), JSON.stringify({ commit: base.commit, modified: base.modified, builtAt: new Date().toISOString() }, null, 2));
console.log(`托管音乐服务已构建：${output}`);

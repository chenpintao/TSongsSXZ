'use strict';

/**
 * 把点歌入口里硬编码的服务器地址改成部署机实际地址。
 *
 * 用法：
 *   node scripts/set-server-ip.js 192.168.1.50
 *   node scripts/set-server-ip.js http://192.168.1.50:3000 --note
 *   node scripts/set-server-ip.js 192.168.1.50 --root dist/TSongsSXZ --note
 *
 * 打包脚本通过 --root 指向临时目录，只在部署包内替换，不修改源码。
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const NOTE_NAME = '服务器地址.txt';

function normalizeServerOrigin(value) {
  let text = String(value || '').trim();
  if (!text) throw new Error('缺少服务器 IP 或地址');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('服务器地址格式不正确');
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error('只支持 http:// 或 https:// 地址');
  if (url.username || url.password) throw new Error('服务器地址不能包含账号或密码');
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('服务器地址只能填写 IP/主机和端口，不能带路径');
  return url.origin;
}

function targetsFor(origin) {
  return [
    {
      file: ['web', 'song.html'],
      edits: [
        {
          label: '入口 server 常量',
          pattern: /const server = '[^']*';/,
          replace: `const server = '${origin}';`,
        },
        {
          label: '入口 TSongsCrypto.base',
          pattern: /(base: \(global\.location && global\.location\.protocol === 'file:'\) \? ')[^']*(' : '')/,
          replace: (match, before, after) => `${before}${origin}${after}`,
        },
      ],
    },
    {
      file: ['views', 'song.html'],
      edits: [
        {
          label: '点歌页 resolveBase 回退地址',
          pattern: /(return location\.protocol === 'file:' \? ')[^']*(' : '';)/,
          replace: (match, before, after) => `${before}${origin}${after}`,
        },
      ],
    },
    {
      file: ['web', 'admin.html'],
      edits: [
        {
          label: '管理入口链接',
          pattern: /(<a href=")[^"]+(">手动打开<\/a>)/,
          replace: (match, before, after) => `${before}${origin}/admin.html${after}`,
        },
        {
          label: '管理入口跳转',
          pattern: /(location\.replace\(')[^']+('\);)/,
          replace: (match, before, after) => `${before}${origin}/admin.html${after}`,
        },
      ],
    },
  ];
}

function applyServerOrigin({ root = DEFAULT_ROOT, origin } = {}) {
  const normalized = normalizeServerOrigin(origin);
  for (const target of targetsFor(normalized)) {
    const file = path.join(root, ...target.file);
    let html = fs.readFileSync(file, 'utf8');
    for (const edit of target.edits) {
      if (!edit.pattern.test(html)) {
        throw new Error(`${target.file.join('/')} 缺少可替换位置：${edit.label}`);
      }
      html = html.replace(edit.pattern, edit.replace);
    }
    fs.writeFileSync(file, html, 'utf8');
  }
  return normalized;
}

function serverNoteText(origin) {
  const normalized = normalizeServerOrigin(origin);
  return [
    'TSongsSXZ 部署服务器地址',
    '',
    `服务地址：${normalized}`,
    `点歌入口：${normalized}/song.html`,
    `管理入口：${normalized}/admin.html`,
    '',
    '说明：本文件由打包脚本生成；包内 web/song.html、views/song.html 和 web/admin.html',
    '中的服务器地址已替换为上面的地址。若服务器 IP 或端口变化，请重新打包并指定新的地址。',
    '',
  ].join('\r\n');
}

function writeServerNote(root, origin) {
  fs.writeFileSync(path.join(root, NOTE_NAME), serverNoteText(origin), 'utf8');
}

function usage() {
  return '用法: node scripts/set-server-ip.js <IP或地址> [--root 目录] [--note]';
}

function main(argv) {
  const args = argv.slice(2);
  let root = DEFAULT_ROOT;
  let note = false;
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--root') {
      const value = args[i + 1];
      if (!value) throw new Error('--root 缺少目录');
      root = path.resolve(value);
      i += 1;
    } else if (args[i] === '--note') {
      note = true;
    } else if (args[i] === '--help' || args[i] === '-h') {
      console.log(usage());
      return;
    } else {
      positional.push(args[i]);
    }
  }
  if (positional.length !== 1) throw new Error(usage());
  const origin = applyServerOrigin({ root, origin: positional[0] });
  if (note) writeServerNote(root, origin);
  console.log(origin);
}

if (require.main === module) {
  try {
    main(process.argv);
  } catch (err) {
    console.error(`设置服务器地址失败：${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  DEFAULT_ROOT,
  NOTE_NAME,
  normalizeServerOrigin,
  applyServerOrigin,
  serverNoteText,
  writeServerNote,
};

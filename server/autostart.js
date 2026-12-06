'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { ROOT } = require('./config');

const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
// Each installation controls only its own registry value.
const name = 'TSongsSXZ-' + crypto.createHash('sha256').update(ROOT.toLowerCase()).digest('hex').slice(0, 12);
const command = `"${process.execPath}" "${path.join(ROOT, 'server', 'index.js')}"`;

function reg(args) {
  return execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe'), args, { encoding: 'utf8', windowsHide: true });
}

function status() {
  if (process.platform !== 'win32') return { supported: false, enabled: false };
  try {
    const output = reg(['query', key, '/v', name]);
    const line = output.split(/\r?\n/).find((item) => item.trim().startsWith(name + ' '));
    if (!line) throw new Error('无法读取自启动注册表项');
    const match = line.trim().match(/^\S+\s+REG_SZ\s+(.*)$/);
    return { supported: true, enabled: Boolean(match && match[1].trim() === command), conflict: !match || match[1].trim() !== command };
  } catch (err) {
    // reg query returns exit code 1 when the value does not exist. Confirm via
    // the key listing so access errors are not mistaken for a disabled switch.
    if (err.status !== 1) throw err;
    const output = reg(['query', key]);
    if (output.split(/\r?\n/).some((item) => item.trim().startsWith(name + ' '))) throw err;
    return { supported: true, enabled: false };
  }
}

function setEnabled(enabled) {
  if (process.platform !== 'win32') throw new Error('仅支持 Windows 当前用户登录自启动');
  if (enabled) reg(['add', key, '/v', name, '/t', 'REG_SZ', '/d', command, '/f']);
  else {
    const current = status();
    if (current.conflict) throw new Error('自启动项已被其他程序修改，请手动检查注册表');
    if (current.enabled) reg(['delete', key, '/v', name, '/f']);
  }
  const result = status();
  if (result.enabled !== enabled || result.conflict) throw new Error('自启动状态校验失败');
  return result;
}

module.exports = { status, setEnabled };

'use strict';

const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const WEB_DIR = path.join(ROOT, 'views');
const DB_PATH = process.env.TSONGS_DB || path.join(DATA_DIR, 'tsongs.db');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const SERVER = {
  port: Number(process.env.PORT || 3000),
  // 内网无 HTTPS：点歌端单 HTML 中也会硬编码同一地址。
  origin: process.env.SERVER_ORIGIN || 'http://127.0.0.1:3000',
};

const SECRETS = {
  adminToken: process.env.ADMIN_TOKEN || 'tsongs-admin-2026',
  adminPassword: process.env.ADMIN_PASSWORD || 'admin123',
  identity: process.env.IDENTITY_SECRET || 'tsongs-identity-dev-secret',
  session: process.env.SESSION_SECRET || 'tsongs-session-dev-secret',
};

const FLAGS = {
  devMode: process.env.DEV_MODE === '1',
  verifyIdentity: process.env.VERIFY_IDENTITY !== '0',
  mockMusic: process.env.MUSIC_PROVIDER !== 'real',
};

const DEFAULT_CONFIG = {
  openWindows: [
    { start: '09:40', end: '10:10' },
    { start: '10:20', end: '10:50' },
    { start: '14:40', end: '15:10' },
    { start: '15:20', end: '15:50' },
  ],
  deadline: '23:59',
  showTarget: true,
  showBlessing: true,
  musicPlatform: 'mock',
  cookie: '',
  allowSameSong: false,
  minSongs: 8,
  maxSongs: 9,
  targetDurationSec: 1200,
  devMode: FLAGS.devMode,
  forcePaused: false,
  sourceCredit: { mock: 1, netease: 0.95, qq: 0.95 },
};

function normalizeForHash(html) {
  return String(html).replace(/const TRUSTED_HASHES\s*=\s*\{[\s\S]*?\};/, 'const TRUSTED_HASHES = {};');
}

function localDate(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseHHMM(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

function deadlineMinutes(value, date = new Date()) {
  const parsed = parseHHMM(value);
  if (parsed !== null) return parsed;
  const ts = Date.parse(value);
  if (!Number.isNaN(ts)) {
    const d = new Date(ts);
    if (localDate(d) === localDate(date)) return d.getHours() * 60 + d.getMinutes();
    return localDate(d) < localDate(date) ? -1 : 24 * 60;
  }
  return 24 * 60;
}

function inOpenWindow(now = new Date(), config = DEFAULT_CONFIG) {
  const minutes = now.getHours() * 60 + now.getMinutes();
  const windows = Array.isArray(config.openWindows) ? config.openWindows : [];
  return windows.some((w) => {
    const a = parseHHMM(w.start);
    const b = parseHHMM(w.end);
    return a !== null && b !== null && minutes >= a && minutes <= b;
  });
}

function beforeDeadline(now = new Date(), config = DEFAULT_CONFIG) {
  return now.getHours() * 60 + now.getMinutes() <= deadlineMinutes(config.deadline, now);
}

module.exports = {
  ROOT,
  DATA_DIR,
  WEB_DIR,
  DB_PATH,
  SERVER,
  SECRETS,
  FLAGS,
  DEFAULT_CONFIG,
  normalizeForHash,
  localDate,
  parseHHMM,
  deadlineMinutes,
  inOpenWindow,
  beforeDeadline,
};

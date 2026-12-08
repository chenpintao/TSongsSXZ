'use strict';

const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
// 安装为系统服务时可将运行数据放在安装目录之外，卸载或升级时保留。
const DATA_DIR = process.env.TSONGS_DATA_DIR ? path.resolve(process.env.TSONGS_DATA_DIR) : path.join(ROOT, 'data');
const WEB_DIR = path.join(ROOT, 'views');
const DB_PATH = process.env.TSONGS_DB || path.join(DATA_DIR, 'tsongs.db');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

let VERSION = '2.0.0';
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || VERSION;
} catch { /* keep default */ }

// 点歌入口的签名密钥：只用于校验“版本号 + 页面哈希”，不是用户身份密钥。
// 纯数字，便于在 file:// 入口中显示与排查；部署时可用环境变量覆盖，
// 但必须保证入口文件里的 PAGE_KEY 与服务端一致。
const PAGE_KEY = String(process.env.TSONGS_PAGE_KEY || '12042026');

const SERVER = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  // 内网无 HTTPS 时点歌端仍会硬编码这个地址；部署时改成实际内网 IP。
  origin: process.env.SERVER_ORIGIN || 'http://127.0.0.1:3000',
};

const SECRETS = {
  // 旧版脚本 token 默认关闭；只有显式设置 ADMIN_TOKEN 才启用。
  adminToken: process.env.ADMIN_TOKEN || '',
  adminPassword: process.env.ADMIN_PASSWORD || 'admin123',
  identity: process.env.IDENTITY_SECRET || 'tsongs-identity-dev-secret',
  session: process.env.SESSION_SECRET || 'tsongs-session-dev-secret',
  masterKey: process.env.TSONGS_MASTER_KEY || '',
};

const FLAGS = {
  devMode: process.env.DEV_MODE === '1',
  verifyIdentity: process.env.VERIFY_IDENTITY !== '0',
  autoRestart: process.env.AUTO_RESTART === '1',
  mockMusic: process.env.MUSIC_PROVIDER !== 'real',
};

const MUSIC_PLATFORMS = ['mock', 'netease', 'qq', 'kuwo', 'kugou', 'joox'];

const EMPTY_SOURCES = {
  mock: { cookie: '', token: '' },
  netease: { cookie: '', token: '' },
  qq: { cookie: '', token: '' },
  kuwo: { cookie: '', token: '' },
  kugou: { cookie: '', token: '' },
  joox: { cookie: '', token: '' },
};

const DEFAULT_CONFIG = {
  // 点歌“服务日”滚动时刻。凌晨 5 点前仍算前一天，避免跨夜点歌被 24 点切断。
  sessionRollover: '05:00',
  openWindows: [
    { start: '09:40', end: '10:10' },
    { start: '10:20', end: '10:50' },
    { start: '14:40', end: '15:10' },
    { start: '15:20', end: '15:50' },
  ],
  // 按星期设置开放时段；每项 { days:[1..7], start:'16:00', end:'16:30' }。
  // days 使用 ISO 星期：1=周一 … 7=周日。非空时优先于 openWindows/deadline。
  weeklySchedule: [],
  deadline: '23:59',
  // 可选的“下一次点歌开启时间”（ISO 字符串）；为空时按 openWindows 计算。
  nextOpenAt: '',
  forcePaused: false,
  manualMode: '',
  manualUntil: '',
  showTarget: true,
  showBlessing: true,
  musicPlatform: 'mock',
  allowSameSong: false,
  // 每天最终抽取的歌曲数量；管理员在设置中修改。
  dailySongs: 8,
  // 兼容旧配置，算法优先使用 dailySongs。
  minSongs: 8,
  maxSongs: 9,
  targetDurationSec: 1200,
  dailyLimit: 2,
  sources: EMPTY_SOURCES,
  sourceCredit: { mock: 1, netease: 0.95, qq: 0.95, kuwo: 1, kugou: 1, joox: 1 },
  updateEnabled: false,
  updateRepo: process.env.UPDATE_REPO || '',
  autoUpdate: false,
  updateChannel: 'stable',
  logRetentionDays: 30,
  logMaxRows: 20000,
  devMode: FLAGS.devMode,
  // 下载：借鉴 go-music-dl 的持久队列、断点续传、自动换源与文件名模板。
  downloadDir: process.env.TSONGS_DOWNLOAD_DIR || '',
  downloadConcurrency: 4,
  downloadRetries: 3,
  downloadFilenameTemplate: '{name} - {artist}',
  audioQuality: 'auto',
  managedMusicEnabled: false,
  preferLossless: true,
  musicDlBaseUrl: process.env.GO_MUSIC_DL_BASE_URL || '',
  musicDlToken: process.env.GO_MUSIC_DL_TOKEN || '',
  // 点歌端触控特效；滚动区域保留原生滚动。
  touchEffects: true,
};

// 这些配置在 SQLite 中以 AES-256-GCM 密文保存。
const SENSITIVE_CONFIG_KEYS = new Set(['sources', 'musicDlToken']);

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

/**
 * 逻辑“服务日”：跨夜点歌在 rollover 之前仍属于前一天。
 * 例如 rollover=05:00，则 2026-12-02 01:30 仍算 2026-12-01。
 */
function logicalDate(date = new Date(), config = DEFAULT_CONFIG) {
  const d = date instanceof Date ? date : new Date(date);
  const rollover = parseHHMM(config && config.sessionRollover);
  const minutes = d.getHours() * 60 + d.getMinutes();
  if (rollover !== null && minutes < rollover) {
    const prev = new Date(d);
    prev.setDate(prev.getDate() - 1);
    return localDate(prev);
  }
  return localDate(d);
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

/**
 * 支持跨夜时段：start > end 表示 22:00 -> 01:00。
 */
function inOpenWindow(now = new Date(), config = DEFAULT_CONFIG) {
  const minutes = now.getHours() * 60 + now.getMinutes();
  const slots = weeklySlotsForServiceDate(now, config);
  const windows = slots || (Array.isArray(config.openWindows) ? config.openWindows : []);
  return windows.some((w) => {
    const a = parseHHMM(w.start);
    const b = parseHHMM(w.end);
    if (a === null || b === null) return false;
    if (a === b) return minutes === a;
    if (a < b) return minutes >= a && minutes <= b;
    return minutes >= a || minutes <= b;
  });
}

/* ---------------- 按星期排期 ---------------- */

function weekdayOf(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const day = d.getDay();
  return day === 0 ? 7 : day;
}

function normalizeDays(value) {
  const days = Array.isArray(value) ? value : [];
  const out = [];
  for (const raw of days) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= 7 && !out.includes(n)) out.push(n);
  }
  return out.sort((a, b) => a - b);
}

function weeklyEnabled(config = DEFAULT_CONFIG) {
  return Array.isArray(config.weeklySchedule) && config.weeklySchedule.length > 0;
}

function serviceDateStart(now = new Date(), config = DEFAULT_CONFIG) {
  const [y, m, d] = logicalDate(now, config).split('-').map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0);
}

/**
 * 返回当前服务日匹配的星期时段；未启用按星期排期时返回 null。
 */
function weeklySlotsForServiceDate(now = new Date(), config = DEFAULT_CONFIG) {
  if (!weeklyEnabled(config)) return null;
  const day = weekdayOf(serviceDateStart(now, config));
  return config.weeklySchedule
    .filter((slot) => normalizeDays(slot.days).includes(day))
    .filter((slot) => parseHHMM(slot.start) !== null && parseHHMM(slot.end) !== null)
    .map((slot) => ({ start: slot.start, end: slot.end, days: normalizeDays(slot.days) }));
}

/**
 * 当前服务日的截止时刻（绝对时间）。
 * 截止时间早于 rollover 时，表示落在“次日凌晨”，例如 05:00 滚动、00:30 截止。
 */
function sessionDeadline(now = new Date(), config = DEFAULT_CONFIG) {
  const session = logicalDate(now, config);
  const [y, m, d] = session.split('-').map(Number);
  const rollover = parseHHMM(config.sessionRollover) ?? 0;
  const slots = weeklySlotsForServiceDate(now, config);
  let minutes;
  if (slots) {
    if (!slots.length) {
      minutes = 24 * 60;
    } else {
      minutes = 0;
      for (const slot of slots) {
        const start = parseHHMM(slot.start);
        const end = parseHHMM(slot.end);
        // start > end 表示跨夜：00:30 记为 24:30，确保截止日期落到次日。
        const absoluteEnd = end < start ? end + 24 * 60 : end;
        if (absoluteEnd > minutes) minutes = absoluteEnd;
      }
    }
  } else {
    minutes = deadlineMinutes(config.deadline, now);
  }
  const deadline = new Date(y, m - 1, d, Math.floor(minutes / 60), minutes % 60, 0, 0);
  if (minutes < rollover) deadline.setDate(deadline.getDate() + 1);
  return deadline;
}

function beforeDeadline(now = new Date(), config = DEFAULT_CONFIG) {
  return now.getTime() <= sessionDeadline(now, config).getTime();
}

/**
 * 找到下一个开放时段的开始时间（ISO），用于点歌端倒计时。
 */
function nextWindowStart(now = new Date(), config = DEFAULT_CONFIG) {
  const weekly = weeklyEnabled(config);
  if (weekly) {
    let best = null;
    for (let offset = 0; offset <= 8; offset += 1) {
      const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
      const wd = weekdayOf(day);
      for (const slot of config.weeklySchedule) {
        if (!normalizeDays(slot.days).includes(wd)) continue;
        const start = parseHHMM(slot.start);
        if (start === null) continue;
        const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(start / 60), start % 60, 0, 0);
        if (candidate.getTime() <= now.getTime()) continue;
        if (!best || candidate.getTime() < best.getTime()) best = candidate;
      }
    }
    return best ? best.toISOString() : '';
  }
  const windows = Array.isArray(config.openWindows) ? config.openWindows : [];
  let best = null;
  for (const w of windows) {
    const start = parseHHMM(w.start);
    if (start === null) continue;
    const d = new Date(now);
    d.setHours(Math.floor(start / 60), start % 60, 0, 0);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    if (!best || d.getTime() < best.getTime()) best = d;
  }
  return best ? best.toISOString() : '';
}

module.exports = {
  ROOT,
  DATA_DIR,
  WEB_DIR,
  DB_PATH,
  VERSION,
  PAGE_KEY,
  SERVER,
  SECRETS,
  FLAGS,
  MUSIC_PLATFORMS,
  DEFAULT_CONFIG,
  SENSITIVE_CONFIG_KEYS,
  normalizeForHash,
  localDate,
  logicalDate,
  parseHHMM,
  deadlineMinutes,
  inOpenWindow,
  sessionDeadline,
  beforeDeadline,
  nextWindowStart,
  weekdayOf,
  normalizeDays,
  weeklyEnabled,
  weeklySlotsForServiceDate,
};

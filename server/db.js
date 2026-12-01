'use strict';

const { DatabaseSync } = require('node:sqlite');
const { DB_PATH, DEFAULT_CONFIG, localDate } = require('./config');

const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS users (
    uid TEXT PRIMARY KEY,
    credit INTEGER NOT NULL DEFAULT 80,
    source_credit REAL NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL,
    uid TEXT NOT NULL,
    song_name TEXT NOT NULL,
    singer TEXT NOT NULL,
    platform TEXT NOT NULL,
    source_song_id TEXT NOT NULL DEFAULT '',
    duration_sec INTEGER NOT NULL DEFAULT 180,
    target TEXT NOT NULL DEFAULT '',
    blessing TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'webview',
    credit INTEGER NOT NULL DEFAULT 80,
    src_credit REAL NOT NULL DEFAULT 1,
    submitted_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    admin_picked INTEGER NOT NULL DEFAULT 0,
    rank INTEGER,
    weight REAL,
    risk_note TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_submissions_date ON submissions(date);
  CREATE INDEX IF NOT EXISTS idx_submissions_uid_date ON submissions(uid, date);

  CREATE TABLE IF NOT EXISTS blacklist (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    singer TEXT NOT NULL,
    name TEXT NOT NULL,
    norm TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS selections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL,
    submission_id INTEGER NOT NULL,
    rank INTEGER NOT NULL,
    admin_picked INTEGER NOT NULL DEFAULT 0,
    weight REAL NOT NULL DEFAULT 0,
    selected_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_selections_date ON selections(date);

  CREATE TABLE IF NOT EXISTS publications (
    date TEXT PRIMARY KEY,
    published_at INTEGER NOT NULL,
    show_target INTEGER NOT NULL DEFAULT 1,
    show_blessing INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS cache (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pages (
    version TEXT PRIMARY KEY,
    html TEXT NOT NULL,
    hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 0
  );
`);

const allowKeys = new Set(Object.keys(DEFAULT_CONFIG));

function withTransaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* 已回滚或无事务 */ }
    throw err;
  }
}

function getConfig() {
  const rows = db.prepare('SELECT key, value FROM config').all();
  const cfg = { ...DEFAULT_CONFIG };
  for (const row of rows) {
    if (!allowKeys.has(row.key)) continue;
    try {
      cfg[row.key] = JSON.parse(row.value);
    } catch {
      // 忽略损坏的配置值，使用默认值
    }
  }
  return cfg;
}

function setConfig(patch) {
  const stmt = db.prepare('INSERT INTO config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const entries = Object.entries(patch).filter(([k]) => allowKeys.has(k));
  withTransaction(() => {
    for (const [key, value] of entries) stmt.run(key, JSON.stringify(value));
  });
  return getConfig();
}

function ensureUser(uid, credit = 80, sourceCredit = 1) {
  db.prepare('INSERT OR IGNORE INTO users(uid,credit,source_credit,created_at) VALUES(?,?,?,?)')
    .run(String(uid), credit, sourceCredit, Date.now());
  return db.prepare('SELECT * FROM users WHERE uid=?').get(String(uid));
}

function addLog(actor, action, detail = '', ip = '') {
  db.prepare('INSERT INTO logs(ts,actor,action,detail,ip) VALUES(?,?,?,?,?)')
    .run(Date.now(), String(actor), String(action), String(detail), String(ip));
  db.prepare('DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY id DESC LIMIT 5000)').run();
}

function getLogs(limit = 200) {
  const n = Math.max(1, Math.min(1000, Number(limit) || 200));
  return db.prepare('SELECT * FROM logs ORDER BY id DESC LIMIT ?').all(n);
}

function cacheGet(key) {
  const row = db.prepare('SELECT value, expires_at FROM cache WHERE key=?').get(String(key));
  if (!row) return undefined;
  if (row.expires_at <= Date.now()) {
    db.prepare('DELETE FROM cache WHERE key=?').run(String(key));
    return undefined;
  }
  try { return JSON.parse(row.value); } catch { return undefined; }
}

function cacheSet(key, value, ttlMs) {
  db.prepare('INSERT INTO cache(key,value,expires_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at')
    .run(String(key), JSON.stringify(value), Date.now() + ttlMs);
}

function countToday(uid, date = localDate()) {
  return db.prepare('SELECT COUNT(*) AS n FROM submissions WHERE uid=? AND date=?').get(String(uid), date).n;
}

function isBlacklisted(singer, name) {
  const norm = normalizeSongKey(singer, name);
  return Boolean(db.prepare('SELECT 1 FROM blacklist WHERE norm=?').get(norm));
}

function normalizeSongKey(singer, name) {
  return `${String(singer || '').trim().toLowerCase()}\u0000${String(name || '').trim().toLowerCase()}`;
}

function isPublished(date = localDate()) {
  return Boolean(db.prepare('SELECT 1 FROM publications WHERE date=?').get(String(date)));
}

function publish(date = localDate(), showTarget = true, showBlessing = true) {
  db.prepare('INSERT INTO publications(date,published_at,show_target,show_blessing) VALUES(?,?,?,?) ON CONFLICT(date) DO UPDATE SET published_at=excluded.published_at, show_target=excluded.show_target, show_blessing=excluded.show_blessing')
    .run(String(date), Date.now(), showTarget ? 1 : 0, showBlessing ? 1 : 0);
}

function activePage() {
  return db.prepare('SELECT * FROM pages WHERE active=1 ORDER BY created_at DESC LIMIT 1').get();
}

function savePage(version, html, hash) {
  withTransaction(() => {
    db.prepare('UPDATE pages SET active=0').run();
    db.prepare('INSERT INTO pages(version,html,hash,created_at,active) VALUES(?,?,?,?,1) ON CONFLICT(version) DO UPDATE SET html=excluded.html, hash=excluded.hash, created_at=excluded.created_at, active=1')
      .run(String(version), String(html), String(hash), Date.now());
  });
  return db.prepare('SELECT * FROM pages WHERE version=?').get(String(version));
}

module.exports = {
  db,
  withTransaction,
  getConfig,
  setConfig,
  ensureUser,
  addLog,
  getLogs,
  cacheGet,
  cacheSet,
  countToday,
  isBlacklisted,
  normalizeSongKey,
  isPublished,
  publish,
  activePage,
  savePage,
};

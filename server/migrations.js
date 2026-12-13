'use strict';

/**
 * 数据库结构与迁移。
 *
 * 设计原则：
 * - 迁移只做加法/重建，旧数据逐行加密后写入新表；
 * - 所有多步迁移放在一个事务里，失败整体回滚；
 * - schema_version 写入 meta，供更新程序判断是否需要迁移配置。
 */

const { encrypt, hashUid } = require('./secure');

const SCHEMA_VERSION = 6;

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function columns(db, name) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((r) => r.name));
  } catch {
    return new Set();
  }
}

function createFresh(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      uid_hash TEXT PRIMARY KEY,
      uid_enc TEXT NOT NULL,
      credit INTEGER NOT NULL DEFAULT 80,
      source_credit REAL NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_date TEXT NOT NULL,
      uid_hash TEXT NOT NULL,
      uid_enc TEXT NOT NULL,
      song_name TEXT NOT NULL,
      singer TEXT NOT NULL,
      platform TEXT NOT NULL,
      source_song_id TEXT NOT NULL DEFAULT '',
      duration_sec INTEGER NOT NULL DEFAULT 180,
      target_enc TEXT NOT NULL DEFAULT '',
      blessing_enc TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'webview',
      credit INTEGER NOT NULL DEFAULT 80,
      src_credit REAL NOT NULL DEFAULT 1,
      submitted_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      admin_picked INTEGER NOT NULL DEFAULT 0,
      download_ok INTEGER,
      download_error TEXT NOT NULL DEFAULT '',
      risk_note TEXT NOT NULL DEFAULT '',
      grade TEXT NOT NULL DEFAULT '',
      admin_removed INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_submissions_date ON submissions(session_date);
    CREATE INDEX IF NOT EXISTS idx_submissions_uid_date ON submissions(uid_hash, session_date);
    CREATE INDEX IF NOT EXISTS idx_submissions_song ON submissions(session_date, song_name);

    CREATE TABLE IF NOT EXISTS blacklist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      singer TEXT NOT NULL,
      name TEXT NOT NULL,
      norm TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      level TEXT NOT NULL DEFAULT 'info',
      enabled INTEGER NOT NULL DEFAULT 1,
      pinned INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notices_enabled ON notices(enabled, pinned, updated_at);

    CREATE TABLE IF NOT EXISTS user_preferences (
      uid_hash TEXT PRIMARY KEY,
      grade TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS notice_reads (
      uid_hash TEXT NOT NULL,
      notice_id INTEGER NOT NULL,
      notice_updated_at INTEGER NOT NULL,
      PRIMARY KEY (uid_hash, notice_id)
    );

    CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      ua TEXT NOT NULL DEFAULT '',
      prev_hash TEXT NOT NULL DEFAULT '',
      hash TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts);

    CREATE TABLE IF NOT EXISTS selections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_date TEXT NOT NULL,
      submission_id INTEGER NOT NULL,
      rank INTEGER NOT NULL,
      admin_picked INTEGER NOT NULL DEFAULT 0,
      weight REAL NOT NULL DEFAULT 0,
      selected_at INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT 'auto',
      seed TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_selections_date ON selections(session_date);

    CREATE TABLE IF NOT EXISTS publications (
      session_date TEXT PRIMARY KEY,
      published_at INTEGER NOT NULL,
      show_target INTEGER NOT NULL DEFAULT 1,
      show_blessing INTEGER NOT NULL DEFAULT 1,
      seed TEXT NOT NULL DEFAULT '',
      snapshot TEXT NOT NULL DEFAULT '[]'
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

    CREATE TABLE IF NOT EXISTS admin_auth (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      salt TEXT NOT NULL,
      verifier_enc TEXT NOT NULL,
      iterations INTEGER NOT NULL DEFAULT 210000,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS download_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_key TEXT NOT NULL,
      session_date TEXT NOT NULL,
      submission_id INTEGER,
      song_name TEXT NOT NULL,
      singer TEXT NOT NULL,
      platform TEXT NOT NULL,
      source_song_id TEXT NOT NULL,
      extra TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'waiting',
      attempts INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '',
      path TEXT NOT NULL DEFAULT '',
      bytes INTEGER NOT NULL DEFAULT 0,
      total_bytes INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER,
      requested_by TEXT NOT NULL DEFAULT 'admin',
      removed INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_download_tasks_active
      ON download_tasks(task_key) WHERE status IN ('waiting','downloading');
    CREATE INDEX IF NOT EXISTS idx_download_tasks_status ON download_tasks(status, id);

    CREATE TABLE IF NOT EXISTS download_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_date TEXT NOT NULL,
      song_name TEXT NOT NULL,
      singer TEXT NOT NULL,
      platform TEXT NOT NULL,
      source_song_id TEXT NOT NULL,
      path TEXT NOT NULL,
      bytes INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_download_records_date ON download_records(session_date);

    CREATE TABLE IF NOT EXISTS likes (
      session_date TEXT NOT NULL,
      submission_id INTEGER NOT NULL,
      uid_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_date, submission_id, uid_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_likes_date ON likes(session_date, submission_id);
  `);
}

function setVersion(db, version) {
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run('schema_version', String(version));
}

function readVersion(db) {
  if (!tableExists(db, 'meta')) return 0;
  const row = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
  return row ? Number(row.value) || 0 : 0;
}

function migrateUsers(db) {
  if (!tableExists(db, 'users')) return;
  const cols = columns(db, 'users');
  if (cols.has('uid_hash')) return; // 已是新结构
  if (!cols.has('uid')) return;
  const rows = db.prepare('SELECT * FROM users').all();
  db.exec(`
    CREATE TABLE users_v2 (
      uid_hash TEXT PRIMARY KEY,
      uid_enc TEXT NOT NULL,
      credit INTEGER NOT NULL DEFAULT 80,
      source_credit REAL NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  const insert = db.prepare('INSERT OR IGNORE INTO users_v2(uid_hash,uid_enc,credit,source_credit,created_at,last_seen_at) VALUES(?,?,?,?,?,?)');
  for (const row of rows) {
    const uid = String(row.uid);
    insert.run(hashUid(uid), encrypt(uid), row.credit ?? 80, row.source_credit ?? 1, row.created_at ?? Date.now(), 0);
  }
  db.exec('DROP TABLE users; ALTER TABLE users_v2 RENAME TO users;');
}

function migrateSubmissions(db) {
  if (!tableExists(db, 'submissions')) return;
  const cols = columns(db, 'submissions');
  if (cols.has('session_date')) return;
  if (!cols.has('date')) return;
  const rows = db.prepare('SELECT * FROM submissions').all();
  db.exec(`
    CREATE TABLE submissions_v2 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_date TEXT NOT NULL,
      uid_hash TEXT NOT NULL,
      uid_enc TEXT NOT NULL,
      song_name TEXT NOT NULL,
      singer TEXT NOT NULL,
      platform TEXT NOT NULL,
      source_song_id TEXT NOT NULL DEFAULT '',
      duration_sec INTEGER NOT NULL DEFAULT 180,
      target_enc TEXT NOT NULL DEFAULT '',
      blessing_enc TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'webview',
      credit INTEGER NOT NULL DEFAULT 80,
      src_credit REAL NOT NULL DEFAULT 1,
      submitted_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      admin_picked INTEGER NOT NULL DEFAULT 0,
      download_ok INTEGER,
      download_error TEXT NOT NULL DEFAULT '',
      risk_note TEXT NOT NULL DEFAULT '',
      admin_removed INTEGER NOT NULL DEFAULT 0
    );
  `);
  const insert = db.prepare(`INSERT INTO submissions_v2
    (id,session_date,uid_hash,uid_enc,song_name,singer,platform,source_song_id,duration_sec,target_enc,blessing_enc,source,credit,src_credit,submitted_at,status,admin_picked,download_ok,download_error,risk_note,admin_removed)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const row of rows) {
    const uid = String(row.uid || '');
    insert.run(
      row.id, row.date || '', hashUid(uid), encrypt(uid),
      row.song_name || '', row.singer || '', row.platform || 'netease',
      row.source_song_id || '', row.duration_sec ?? 180,
      encrypt(row.target || ''), encrypt(row.blessing || ''),
      row.source || 'webview', row.credit ?? 80, row.src_credit ?? 1,
      row.submitted_at ?? Date.now(), row.status || 'pending',
      row.admin_picked ? 1 : 0, null, '', row.risk_note || '', 0,
    );
  }
  db.exec('DROP TABLE submissions; ALTER TABLE submissions_v2 RENAME TO submissions;');
}

function addColumnIfMissing(db, table, name, definition) {
  if (!tableExists(db, table)) return;
  if (columns(db, table).has(name)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
}

function migrateMisc(db) {
  addColumnIfMissing(db, 'submissions', 'grade', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'logs', 'ua', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'logs', 'prev_hash', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'logs', 'hash', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'blacklist', 'created_by', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'selections', 'source', "TEXT NOT NULL DEFAULT 'auto'");
  addColumnIfMissing(db, 'selections', 'seed', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'publications', 'seed', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'publications', 'snapshot', "TEXT NOT NULL DEFAULT '[]'");

  // 旧版 selections/publications 用 date 列；新代码统一读 session_date。
  if (tableExists(db, 'selections') && columns(db, 'selections').has('date') && !columns(db, 'selections').has('session_date')) {
    db.exec('ALTER TABLE selections RENAME COLUMN date TO session_date;');
  }
  if (tableExists(db, 'publications') && columns(db, 'publications').has('date') && !columns(db, 'publications').has('session_date')) {
    db.exec('ALTER TABLE publications RENAME COLUMN date TO session_date;');
  }
}

function initSchema(db) {
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  const before = readVersion(db);
  if (before > SCHEMA_VERSION) throw new Error('数据库版本高于当前程序，拒绝降级');
  {
    // 先迁移已有表，再创建引用新列的索引；部分旧库也必须支持迁移。
    db.exec('BEGIN IMMEDIATE');
    try {
      migrateUsers(db);
      migrateSubmissions(db);
      migrateMisc(db);
      createFresh(db);
      setVersion(db, SCHEMA_VERSION);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return { from: before, to: SCHEMA_VERSION };
  }

}

module.exports = { initSchema, SCHEMA_VERSION };

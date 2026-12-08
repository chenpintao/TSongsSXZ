'use strict';

const { DatabaseSync } = require('node:sqlite');
const { DB_PATH, DEFAULT_CONFIG, SENSITIVE_CONFIG_KEYS } = require('./config');
const { encrypt, decrypt, encryptJSON, decryptJSON, hashUid, sha256 } = require('./secure');
const { initSchema } = require('./migrations');

const db = new DatabaseSync(DB_PATH);
initSchema(db);

db.exec(`
  PRAGMA cache_size = -16000;
  PRAGMA temp_store = MEMORY;
  PRAGMA mmap_size = 134217728;
  PRAGMA wal_autocheckpoint = 1000;
`);

const allowKeys = new Set(Object.keys(DEFAULT_CONFIG));

// 兼容旧版明文敏感配置，启动时一次性加密已有值。
withTransaction(() => {
  for (const key of SENSITIVE_CONFIG_KEYS) {
    const row = db.prepare('SELECT value FROM config WHERE key=?').get(key);
    if (row && !String(row.value).startsWith('v1:')) {
      const value = JSON.parse(row.value);
      db.prepare('UPDATE config SET value=? WHERE key=?').run(encryptJSON(value), key);
    }
  }
});

function withTransaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function getConfig() {
  const rows = db.prepare('SELECT key, value FROM config').all();
  const cfg = structuredClone(DEFAULT_CONFIG);
  for (const row of rows) {
    if (!allowKeys.has(row.key)) continue;
    try {
      if (SENSITIVE_CONFIG_KEYS.has(row.key)) {
        const value = decryptJSON(row.value, null);
        if (value !== null) {
          if (row.key === 'sources') {
            for (const platform of Object.keys(cfg.sources)) {
              cfg.sources[platform] = { ...cfg.sources[platform], ...(value[platform] || {}) };
            }
          } else {
            cfg[row.key] = value;
          }
        }
      } else {
        cfg[row.key] = JSON.parse(row.value);
      }
    } catch { /* 损坏值回退默认 */ }
  }
  return cfg;
}

function setConfig(patch) {
  const stmt = db.prepare('INSERT INTO config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const entries = Object.entries(patch).filter(([k]) => allowKeys.has(k));
  withTransaction(() => {
    for (const [key, value] of entries) {
      stmt.run(key, SENSITIVE_CONFIG_KEYS.has(key) ? encryptJSON(value) : JSON.stringify(value));
    }
  });
  return getConfig();
}

function getMeta(key, fallback = null) {
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(String(key));
  return row ? row.value : fallback;
}

function setMeta(key, value) {
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(String(key), String(value));
}

function ensureUser(uid, credit = 80, sourceCredit = 1) {
  const uidHash = hashUid(uid);
  const now = Date.now();
  db.prepare(`INSERT INTO users(uid_hash,uid_enc,credit,source_credit,created_at,last_seen_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(uid_hash) DO UPDATE SET last_seen_at=excluded.last_seen_at`)
    .run(uidHash, encrypt(String(uid)), credit, sourceCredit, now, now);
  return getUser(uidHash);
}

function getUser(uidHash) {
  return db.prepare('SELECT * FROM users WHERE uid_hash=?').get(String(uidHash)) || null;
}

function getUserGrade(uidHash) {
  return db.prepare('SELECT grade FROM user_preferences WHERE uid_hash=?').get(String(uidHash))?.grade || '';
}

function setUserGrade(uidHash, grade) {
  db.prepare('INSERT INTO user_preferences(uid_hash,grade) VALUES(?,?) ON CONFLICT(uid_hash) DO UPDATE SET grade=excluded.grade').run(String(uidHash), grade);
}

function getNoticeReads(uidHash) {
  return new Map(db.prepare('SELECT notice_id, notice_updated_at FROM notice_reads WHERE uid_hash=?').all(String(uidHash)).map(row => [Number(row.notice_id), Number(row.notice_updated_at)]));
}

function markNoticesRead(uidHash, items) {
  const stmt = db.prepare(`INSERT INTO notice_reads(uid_hash,notice_id,notice_updated_at)
    SELECT ?,id,updated_at FROM notices WHERE id=? AND updated_at=? AND enabled=1
    ON CONFLICT(uid_hash,notice_id) DO UPDATE SET notice_updated_at=excluded.notice_updated_at`);
  withTransaction(() => { for (const item of items) stmt.run(String(uidHash), item.id, item.updatedAt); });
}

function updateUserCredit(uidHash, credit, sourceCredit) {
  db.prepare('UPDATE users SET credit=?, source_credit=? WHERE uid_hash=?')
    .run(Math.round(credit), Number(sourceCredit) || 1, String(uidHash));
}

function countUserSubmissions(uidHash, sessionDate) {
  const row = db.prepare('SELECT COUNT(*) AS n FROM submissions WHERE uid_hash=? AND session_date=? AND admin_removed=0')
    .get(String(uidHash), String(sessionDate));
  return Number(row?.n || 0);
}

function insertSubmission(data) {
  const result = db.prepare(`INSERT INTO submissions
    (session_date,uid_hash,uid_enc,song_name,singer,platform,source_song_id,duration_sec,target_enc,blessing_enc,source,credit,src_credit,submitted_at,status,admin_picked,download_ok,download_error,risk_note,grade,admin_removed)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`).run(
    data.sessionDate, data.uidHash, encrypt(String(data.uid)), data.songName, data.singer,
    data.platform, data.sourceSongId || '', Number(data.durationSec) || 180,
    encrypt(data.target || ''), encrypt(data.blessing || ''), data.source || 'webview',
    Number(data.credit) || 80, Number(data.srcCredit) || 1, data.submittedAt || Date.now(),
    data.status || 'pending', data.adminPicked ? 1 : 0,
    data.downloadOk === undefined || data.downloadOk === null ? null : (data.downloadOk ? 1 : 0),
    data.downloadError || '', data.riskNote || '', data.grade || '',
  );
  return Number(result.lastInsertRowid);
}

function decryptSubmission(row) {
  if (!row) return null;
  const item = {
    id: Number(row.id),
    sessionDate: row.session_date,
    grade: row.grade || '',
    songName: row.song_name,
    singer: row.singer,
    platform: row.platform,
    sourceSongId: row.source_song_id,
    durationSec: Number(row.duration_sec),
    target: decrypt(row.target_enc || ''),
    blessing: decrypt(row.blessing_enc || ''),
    source: row.source,
    submittedAt: Number(row.submitted_at),
    status: row.status,
    adminPicked: Boolean(row.admin_picked),
    downloadOk: row.download_ok === null ? null : Boolean(row.download_ok),
    downloadError: row.download_error || '',
    riskNote: row.risk_note || '',
    adminRemoved: Boolean(row.admin_removed),
  };
  // 内部算法与冷却期判断需要 uid 哈希，但绝不能被 JSON 序列化到接口响应里。
  Object.defineProperty(item, 'uidHash', { value: row.uid_hash, enumerable: false });
  return item;
}

function getSubmission(id) {
  const row = db.prepare('SELECT * FROM submissions WHERE id=?').get(Number(id));
  return decryptSubmission(row);
}

function listSubmissions({ sessionDate, q = '', page = 1, pageSize = 50, includeRemoved = false }) {
  const limit = Math.min(200, Math.max(1, Number(pageSize) || 50));
  const offset = (Math.max(1, Number(page)) - 1) * limit;
  const where = ['session_date=?'];
  const params = [String(sessionDate)];
  if (!includeRemoved) where.push('admin_removed=0');
  if (q) { where.push('song_name LIKE ?'); params.push(`%${String(q).slice(0, 40)}%`); }
  const clause = where.join(' AND ');
  const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM submissions WHERE ${clause}`).get(...params)?.n || 0);
  const rows = db.prepare(`SELECT * FROM submissions WHERE ${clause} ORDER BY submitted_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  return { total, page: Math.max(1, Number(page)), pageSize: limit, items: rows.map(decryptSubmission) };
}

function listSessionCandidates(sessionDate) {
  return db.prepare('SELECT * FROM submissions WHERE session_date=? AND admin_removed=0 ORDER BY submitted_at DESC, id DESC')
    .all(String(sessionDate)).map(decryptSubmission);
}

function listAllocationHistory(sessionDate) {
  const submissions = db.prepare('SELECT * FROM submissions WHERE session_date<=? AND admin_removed=0 ORDER BY session_date ASC, id ASC')
    .all(String(sessionDate)).map(decryptSubmission);
  const publications = db.prepare('SELECT session_date,snapshot FROM publications WHERE session_date<? ORDER BY session_date ASC')
    .all(String(sessionDate)).map((row) => ({ date: row.session_date, items: decryptJSON(row.snapshot, []) }));
  return { submissions, publications };
}

function updateSubmission(id, patch) {
  const map = {
    status: 'status', adminPicked: 'admin_picked', downloadOk: 'download_ok',
    downloadError: 'download_error', adminRemoved: 'admin_removed', riskNote: 'risk_note',
  };
  const sets = [];
  const params = [];
  for (const [key, col] of Object.entries(map)) {
    if (!(key in patch)) continue;
    sets.push(`${col}=?`);
    let value = patch[key];
    if (key === 'adminPicked' || key === 'adminRemoved') value = value ? 1 : 0;
    if (key === 'downloadOk') value = value === null ? null : (value ? 1 : 0);
    params.push(value);
  }
  if (!sets.length) return getSubmission(id);
  params.push(Number(id));
  db.prepare(`UPDATE submissions SET ${sets.join(',')} WHERE id=?`).run(...params);
  return getSubmission(id);
}

function countSubmissionsByDate() {
  return db.prepare(`SELECT session_date AS date, COUNT(*) AS n,
    SUM(admin_picked) AS picked FROM submissions
    WHERE admin_removed=0 GROUP BY session_date ORDER BY session_date DESC`).all()
    .map((r) => ({ date: r.date, count: Number(r.n), picked: Number(r.picked || 0) }));
}

/* ---------------- 黑名单 ---------------- */

function normalizeSongKey(singer, name) {
  const { normalizeText } = require('./risk');
  return JSON.stringify([normalizeText(singer), normalizeText(name)]);
}

function listBlacklist({ q = '' } = {}) {
  const like = `%${String(q).slice(0, 40)}%`;
  return db.prepare(`SELECT * FROM blacklist WHERE name LIKE ? OR singer LIKE ? ORDER BY id DESC`)
    .all(like, like).map((r) => ({ id: Number(r.id), singer: r.singer, name: r.name, createdAt: Number(r.created_at) }));
}

function addBlacklist(singer, name, createdBy = 'admin') {
  const norm = normalizeSongKey(singer, name);
  const result = db.prepare('INSERT OR IGNORE INTO blacklist(singer,name,norm,created_at,created_by) VALUES(?,?,?,?,?)')
    .run(String(singer || ''), String(name || ''), norm, Date.now(), String(createdBy));
  if (result.changes === 0) {
    const row = db.prepare('SELECT * FROM blacklist WHERE norm=?').get(norm);
    return { id: Number(row.id), existed: true };
  }
  return { id: Number(result.lastInsertRowid), existed: false };
}

function removeBlacklist(id) {
  return db.prepare('DELETE FROM blacklist WHERE id=?').run(Number(id)).changes > 0;
}

function isBlacklisted(singer, name) {
  const norm = normalizeSongKey(singer, name);
  return Boolean(db.prepare('SELECT 1 FROM blacklist WHERE norm=?').get(norm));
}

/* ---------------- 通知公告 ---------------- */

function mapNotice(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    title: row.title,
    content: row.content,
    level: row.level,
    enabled: Boolean(row.enabled),
    pinned: Boolean(row.pinned),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function listNotices({ includeDisabled = false } = {}) {
  const sql = includeDisabled
    ? 'SELECT * FROM notices ORDER BY pinned DESC, updated_at DESC'
    : 'SELECT * FROM notices WHERE enabled=1 ORDER BY pinned DESC, updated_at DESC';
  return db.prepare(sql).all().map(mapNotice);
}

function getNotice(id) {
  return mapNotice(db.prepare('SELECT * FROM notices WHERE id=?').get(Number(id)));
}

function createNotice({ title = '', content = '', level = 'info', enabled = true, pinned = false } = {}) {
  const now = Date.now();
  const result = db.prepare(`INSERT INTO notices(title,content,level,enabled,pinned,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?)`).run(
    String(title || ''), String(content || ''), String(level || 'info'),
    enabled ? 1 : 0, pinned ? 1 : 0, now, now,
  );
  return getNotice(result.lastInsertRowid);
}

function updateNotice(id, patch = {}) {
  const existing = getNotice(id);
  if (!existing) return null;
  const next = {
    title: patch.title === undefined ? existing.title : String(patch.title || ''),
    content: patch.content === undefined ? existing.content : String(patch.content || ''),
    level: patch.level === undefined ? existing.level : String(patch.level || 'info'),
    enabled: patch.enabled === undefined ? existing.enabled : Boolean(patch.enabled),
    pinned: patch.pinned === undefined ? existing.pinned : Boolean(patch.pinned),
  };
  db.prepare('UPDATE notices SET title=?,content=?,level=?,enabled=?,pinned=?,updated_at=? WHERE id=?')
    .run(next.title, next.content, next.level, next.enabled ? 1 : 0, next.pinned ? 1 : 0, Math.max(Date.now(), existing.updatedAt + 1), Number(id));
  return getNotice(id);
}

function removeNotice(id) {
  return db.prepare('DELETE FROM notices WHERE id=?').run(Number(id)).changes > 0;
}

/* ---------------- 日志（异步 + 哈希链） ---------------- */

const logQueue = [];
let logDropped = 0;
let lastLogHash = '';
let flushTimer = null;
let flushing = false;

function initLogChain() {
  const row = db.prepare('SELECT hash FROM logs ORDER BY id DESC LIMIT 1').get();
  lastLogHash = row ? row.hash : '';
}
initLogChain();

function log(actor, action, detail = '', ip = '', ua = '') {
  if (logQueue.length >= 5000) {
    logQueue.shift();
    logDropped += 1;
  }
  logQueue.push({ ts: Date.now(), actor: String(actor || 'anon'), action: String(action || ''), detail: String(detail || '').slice(0, 2000), ip: String(ip || ''), ua: String(ua || '').slice(0, 300) });
  scheduleFlush();
}

function scheduleFlush() {
  if (flushTimer || flushing) return;
  flushTimer = setTimeout(() => { flushTimer = null; flushLogs(); }, 50);
  flushTimer.unref?.();
}

function flushLogs() {
  if (flushing || logQueue.length === 0) return;
  flushing = true;
  const batch = logQueue.splice(0, 500);
  try {
    const insert = db.prepare('INSERT INTO logs(ts,actor,action,detail,ip,ua,prev_hash,hash) VALUES(?,?,?,?,?,?,?,?)');
    withTransaction(() => {
      for (const item of batch) {
        const prev = lastLogHash;
        const hash = sha256(`${prev}|${item.ts}|${item.actor}|${item.action}|${item.detail}|${item.ip}|${item.ua}`).toString('hex');
        insert.run(item.ts, item.actor, item.action, item.detail, item.ip, item.ua, prev, hash);
        lastLogHash = hash;
      }
    });
  } catch (err) {
    // 落盘失败时放回队列，下一轮重试。
    logQueue.unshift(...batch);
    if (logQueue.length > 5000) logQueue.length = 5000;
    console.error('[log] flush failed:', err.message);
  } finally {
    flushing = false;
    if (logQueue.length) scheduleFlush();
  }
}

function getLogs({ page = 1, pageSize = 100, action = '' } = {}) {
  flushLogs();
  const limit = Math.min(500, Math.max(1, Number(pageSize) || 100));
  const offset = (Math.max(1, Number(page)) - 1) * limit;
  const where = action ? 'WHERE action LIKE ?' : '';
  const params = action ? [`%${action}%`] : [];
  const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM logs ${where}`).get(...params)?.n || 0);
  const items = db.prepare(`SELECT * FROM logs ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset)
    .map((r) => ({ id: Number(r.id), ts: Number(r.ts), actor: r.actor, action: r.action, detail: r.detail, ip: r.ip, ua: r.ua, hash: r.hash }));
  return { total, page: Number(page), pageSize: limit, dropped: logDropped, items };
}

function verifyLogChain() {
  flushLogs();
  const rows = db.prepare('SELECT * FROM logs ORDER BY id ASC').all();
  let prev = '';
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const expected = sha256(`${prev}|${row.ts}|${row.actor}|${row.action}|${row.detail}|${row.ip}|${row.ua}`).toString('hex');
    if (row.hash !== expected) return { ok: false, brokenAt: Number(row.id), checked: i };
    if (i > 0 && row.prev_hash !== prev) return { ok: false, brokenAt: Number(row.id), checked: i };
    prev = row.hash;
  }
  return { ok: true, checked: rows.length };
}

function cleanupLogs({ retentionDays = 30, maxRows = 20000 } = {}) {
  flushLogs();
  const cutoff = Date.now() - Math.max(1, Number(retentionDays) || 30) * 86400000;
  const deletedOld = db.prepare('DELETE FROM logs WHERE ts < ?').run(cutoff).changes;
  let deletedOverflow = 0;
  const total = Number(db.prepare('SELECT COUNT(*) AS n FROM logs').get()?.n || 0);
  if (total > maxRows) {
    deletedOverflow = db.prepare(`DELETE FROM logs WHERE id IN (SELECT id FROM logs ORDER BY id ASC LIMIT ?)`)
      .run(total - Number(maxRows)).changes;
  }
  if (deletedOld || deletedOverflow) {
    initLogChain();
    log('system', 'log.cleanup', `删除过期 ${deletedOld} 条，超限 ${deletedOverflow} 条`);
  }
  return { deletedOld, deletedOverflow };
}

/* ---------------- 抽歌 / 发布 ---------------- */

function addSelection({ sessionDate, submissionId, rank, adminPicked = false, weight = 0, source = 'auto', seed = '' }) {
  return Number(db.prepare(`INSERT INTO selections(session_date,submission_id,rank,admin_picked,weight,selected_at,source,seed)
    VALUES(?,?,?,?,?,?,?,?)`).run(sessionDate, Number(submissionId), Number(rank), adminPicked ? 1 : 0, Number(weight) || 0, Date.now(), source, seed).lastInsertRowid);
}

function clearSelections(sessionDate) {
  db.prepare('DELETE FROM selections WHERE session_date=?').run(String(sessionDate));
}

function listSelections(sessionDate) {
  const rows = db.prepare(`SELECT sub.*, s.rank AS sel_rank, s.admin_picked AS sel_admin_picked,
      s.weight AS sel_weight, s.selected_at AS sel_selected_at, s.source AS sel_source, s.seed AS sel_seed
    FROM selections s JOIN submissions sub ON sub.id=s.submission_id
    WHERE s.session_date=? AND sub.admin_removed=0 ORDER BY s.rank ASC, s.id ASC`).all(String(sessionDate));
  return rows.map((row) => {
    const item = decryptSubmission(row);
    return {
      ...item,
      rank: Number(row.sel_rank),
      adminPicked: Boolean(row.sel_admin_picked),
      weight: Number(row.sel_weight),
      source: row.sel_source,
      seed: row.sel_seed,
      selectedAt: Number(row.sel_selected_at),
    };
  });
}

function removeSelection(sessionDate, submissionId) {
  return db.prepare('DELETE FROM selections WHERE session_date=? AND submission_id=?')
    .run(String(sessionDate), Number(submissionId)).changes > 0;
}

function getPublication(sessionDate) {
  const row = db.prepare('SELECT * FROM publications WHERE session_date=?').get(String(sessionDate));
  if (!row) return null;
  return {
    sessionDate: row.session_date, publishedAt: Number(row.published_at),
    showTarget: Boolean(row.show_target), showBlessing: Boolean(row.show_blessing),
    seed: row.seed, snapshot: decryptJSON(row.snapshot, []),
  };
}

function publish(sessionDate, { showTarget, showBlessing, seed, snapshot }) {
  db.prepare(`INSERT INTO publications(session_date,published_at,show_target,show_blessing,seed,snapshot)
    VALUES(?,?,?,?,?,?) ON CONFLICT(session_date) DO UPDATE SET
    published_at=excluded.published_at, show_target=excluded.show_target,
    show_blessing=excluded.show_blessing, seed=excluded.seed, snapshot=excluded.snapshot`)
    .run(String(sessionDate), Date.now(), showTarget ? 1 : 0, showBlessing ? 1 : 0, String(seed || ''), encryptJSON(snapshot || []));
  return getPublication(sessionDate);
}

function latestPublicationBefore(sessionDate) {
  const row = db.prepare('SELECT * FROM publications WHERE session_date < ? ORDER BY session_date DESC LIMIT 1')
    .get(String(sessionDate));
  if (!row) return null;
  return {
    sessionDate: row.session_date,
    publishedAt: Number(row.published_at),
    showTarget: Boolean(row.show_target),
    showBlessing: Boolean(row.show_blessing),
    seed: row.seed,
    snapshot: decryptJSON(row.snapshot, []),
  };
}

function listUserSessionSubmissions(uidHash, sessionDate) {
  return db.prepare('SELECT * FROM submissions WHERE uid_hash=? AND session_date=? AND admin_removed=0')
    .all(String(uidHash), String(sessionDate)).map(decryptSubmission);
}

/* ---------------- 爱听（点赞） ---------------- */

function toggleLike({ sessionDate, submissionId, uidHash, now = Date.now() }) {
  return withTransaction(() => {
    const date = String(sessionDate);
    const id = Number(submissionId);
    const uid = String(uidHash);
    const existing = db.prepare('SELECT 1 FROM likes WHERE session_date=? AND submission_id=? AND uid_hash=?')
      .get(date, id, uid);
    let liked;
    if (existing) {
      db.prepare('DELETE FROM likes WHERE session_date=? AND submission_id=? AND uid_hash=?').run(date, id, uid);
      liked = false;
    } else {
      db.prepare('INSERT INTO likes(session_date,submission_id,uid_hash,created_at) VALUES(?,?,?,?)')
        .run(date, id, uid, Number(now));
      liked = true;
    }
    const count = Number(db.prepare('SELECT COUNT(*) AS n FROM likes WHERE session_date=? AND submission_id=?')
      .get(date, id)?.n || 0);
    return { liked, count };
  });
}

function likeCounts(sessionDate) {
  const rows = db.prepare('SELECT submission_id, COUNT(*) AS n FROM likes WHERE session_date=? GROUP BY submission_id')
    .all(String(sessionDate));
  const map = new Map();
  for (const row of rows) map.set(Number(row.submission_id), Number(row.n));
  return map;
}

function userLikes(sessionDate, uidHash) {
  const rows = db.prepare('SELECT submission_id FROM likes WHERE session_date=? AND uid_hash=?')
    .all(String(sessionDate), String(uidHash));
  return new Set(rows.map((row) => Number(row.submission_id)));
}

/* ---------------- 缓存 / 页面 ---------------- */

function cacheGet(key) {
  const row = db.prepare('SELECT value,expires_at FROM cache WHERE key=?').get(String(key));
  if (!row) return null;
  if (Number(row.expires_at) < Date.now()) {
    db.prepare('DELETE FROM cache WHERE key=?').run(String(key));
    return null;
  }
  try { return JSON.parse(row.value); } catch { return null; }
}

function cacheSet(key, value, ttlMs = 300000) {
  db.prepare('INSERT INTO cache(key,value,expires_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires_at=excluded.expires_at')
    .run(String(key), JSON.stringify(value), Date.now() + Math.max(1000, Number(ttlMs) || 300000));
}

function savePage(version, html, hash) {
  withTransaction(() => {
    db.prepare('UPDATE pages SET active=0').run();
    db.prepare('INSERT INTO pages(version,html,hash,created_at,active) VALUES(?,?,?,?,1) ON CONFLICT(version) DO UPDATE SET html=excluded.html,hash=excluded.hash,created_at=excluded.created_at,active=1')
      .run(String(version), String(html), String(hash), Date.now());
  });
  return { version, hash };
}

function activePage() {
  return db.prepare('SELECT * FROM pages WHERE active=1 ORDER BY created_at DESC LIMIT 1').get() || null;
}

/* ---------------- 管理端认证 ---------------- */

function getAdminAuth() {
  const row = db.prepare('SELECT * FROM admin_auth WHERE id=1').get();
  if (!row) return null;
  return { salt: row.salt, verifierEnc: row.verifier_enc, iterations: Number(row.iterations), version: Number(row.version), updatedAt: Number(row.updated_at) };
}

function setAdminAuth({ salt, verifierEnc, iterations }) {
  db.prepare(`INSERT INTO admin_auth(id,salt,verifier_enc,iterations,version,updated_at)
    VALUES(1,?,?,?,1,?) ON CONFLICT(id) DO UPDATE SET
    salt=excluded.salt, verifier_enc=excluded.verifier_enc, iterations=excluded.iterations,
    version=admin_auth.version+1, updated_at=excluded.updated_at`)
    .run(String(salt), String(verifierEnc), Number(iterations), Date.now());
  return getAdminAuth();
}

/* ---------------- 下载队列 ---------------- */

function enqueueDownload(task) {
  const key = sha256(`${task.platform}|${task.sourceSongId}|${task.sessionDate}|${task.submissionId || 0}`).toString('hex');
  // 同一首歌在同一天已经下载成功时不再重复入队，避免“取消拉黑/重新抽歌”后
  // 队列里残留一条 success 又插入一条 waiting，列表看起来像重复下载。
  const existing = db.prepare(`SELECT id FROM download_tasks
    WHERE task_key=? AND removed=0 AND status IN ('waiting','downloading','success')
    ORDER BY id DESC LIMIT 1`).get(key);
  if (existing) return { added: false, id: Number(existing.id) };
  const result = db.prepare(`INSERT OR IGNORE INTO download_tasks
    (task_key,session_date,submission_id,song_name,singer,platform,source_song_id,extra,status,created_at,updated_at,requested_by)
    VALUES(?,?,?,?,?,?,?,?,'waiting',?,?,?)`).run(
    key, task.sessionDate, task.submissionId || null, task.songName, task.singer,
    task.platform, task.sourceSongId, JSON.stringify(task.extra || {}), Date.now(), Date.now(), task.requestedBy || 'admin',
  );
  return { added: result.changes > 0, id: Number(result.lastInsertRowid) };
}

function claimDownload() {
  const row = db.prepare(`UPDATE download_tasks SET status='downloading', attempts=attempts+1, updated_at=?
    WHERE id=(SELECT id FROM download_tasks WHERE status='waiting' AND removed=0 ORDER BY id ASC LIMIT 1)
    RETURNING *`).get(Date.now());
  return row ? mapDownloadTask(row) : null;
}

function mapDownloadTask(row) {
  return {
    id: Number(row.id), sessionDate: row.session_date, submissionId: row.submission_id ? Number(row.submission_id) : null,
    songName: row.song_name, singer: row.singer, platform: row.platform, sourceSongId: row.source_song_id,
    extra: JSON.parse(row.extra || '{}'), status: row.status, attempts: Number(row.attempts),
    error: row.error, path: row.path, bytes: Number(row.bytes), totalBytes: Number(row.total_bytes),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), finishedAt: row.finished_at ? Number(row.finished_at) : null,
  };
}

function updateDownload(id, patch) {
  const map = { status: 'status', error: 'error', path: 'path', bytes: 'bytes', totalBytes: 'total_bytes', finishedAt: 'finished_at' };
  const sets = [];
  const params = [];
  for (const [key, col] of Object.entries(map)) {
    if (!(key in patch)) continue;
    sets.push(`${col}=?`);
    params.push(patch[key]);
  }
  sets.push('updated_at=?');
  params.push(Date.now(), Number(id));
  db.prepare(`UPDATE download_tasks SET ${sets.join(',')} WHERE id=?`).run(...params);
}

function updateDownloadSource(id, { platform, sourceSongId, extra }) {
  db.prepare('UPDATE download_tasks SET platform=?, source_song_id=?, extra=?, updated_at=? WHERE id=?')
    .run(String(platform), String(sourceSongId), JSON.stringify(extra || {}), Date.now(), Number(id));
}

function listDownloads({ page = 1, pageSize = 50, status = '' } = {}) {
  const limit = Math.min(200, Math.max(1, Number(pageSize) || 50));
  const offset = (Math.max(1, Number(page)) - 1) * limit;
  const where = ['removed=0'];
  const params = [];
  if (status === 'active') where.push("status IN ('waiting','downloading')");
  else if (status) { where.push('status=?'); params.push(status); }
  const clause = where.join(' AND ');
  const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM download_tasks WHERE ${clause}`).get(...params)?.n || 0);
  const counts = {};
  for (const row of db.prepare('SELECT status, COUNT(*) AS n FROM download_tasks WHERE removed=0 GROUP BY status').all()) {
    counts[row.status] = Number(row.n);
  }
  const items = db.prepare(`SELECT * FROM download_tasks WHERE ${clause}
    ORDER BY CASE status WHEN 'downloading' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END, id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset).map(mapDownloadTask);
  return { total, page: Number(page), pageSize: limit, counts, items };
}

function listSessionDownloads(sessionDate) {
  return db.prepare('SELECT * FROM download_tasks WHERE session_date=? AND removed=0').all(String(sessionDate)).map(mapDownloadTask);
}

function retryDownload(id) {
  return db.prepare("UPDATE download_tasks SET status='waiting', error='', updated_at=? WHERE id=? AND status IN ('failed','canceled')")
    .run(Date.now(), Number(id)).changes > 0;
}

function cancelDownload(id) {
  return db.prepare("UPDATE download_tasks SET status='canceled', updated_at=? WHERE id=? AND status='waiting'")
    .run(Date.now(), Number(id)).changes > 0;
}

function removeDownload(id) {
  return db.prepare('DELETE FROM download_tasks WHERE id=? AND status<>?').run(Number(id), 'downloading').changes > 0;
}

function clearDownloads() {
  return db.prepare("DELETE FROM download_tasks WHERE status<>'downloading'").run().changes;
}

function recoverDownloads() {
  return db.prepare("UPDATE download_tasks SET status='waiting', error='' WHERE status='downloading'").run().changes;
}

function addDownloadRecord(record) {
  db.prepare('INSERT INTO download_records(session_date,song_name,singer,platform,source_song_id,path,bytes,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(record.sessionDate, record.songName, record.singer, record.platform, record.sourceSongId, record.path, Number(record.bytes) || 0, Date.now());
}

function listDownloadRecords(sessionDate) {
  return db.prepare('SELECT * FROM download_records WHERE session_date=? ORDER BY id ASC').all(String(sessionDate))
    .map((r) => ({ id: Number(r.id), songName: r.song_name, singer: r.singer, platform: r.platform, path: r.path, bytes: Number(r.bytes), createdAt: Number(r.created_at) }));
}

module.exports = {
  db,
  withTransaction,
  getConfig, setConfig, getMeta, setMeta,
  ensureUser, getUser, getUserGrade, setUserGrade, getNoticeReads, markNoticesRead, updateUserCredit, countUserSubmissions,
  insertSubmission, getSubmission, listSubmissions, listSessionCandidates, listAllocationHistory, updateSubmission, countSubmissionsByDate,
  normalizeSongKey, listBlacklist, addBlacklist, removeBlacklist, isBlacklisted,
  listNotices, getNotice, createNotice, updateNotice, removeNotice,
  log, flushLogs, getLogs, verifyLogChain, cleanupLogs,
  addSelection, clearSelections, listSelections, removeSelection,
  getPublication, publish, latestPublicationBefore, listUserSessionSubmissions,
  toggleLike, likeCounts, userLikes,
  cacheGet, cacheSet, savePage, activePage,
  getAdminAuth, setAdminAuth,
  enqueueDownload, claimDownload, updateDownload, updateDownloadSource, listDownloads, listSessionDownloads,
  retryDownload, cancelDownload, removeDownload, clearDownloads, recoverDownloads,
  addDownloadRecord, listDownloadRecords,
};

'use strict';

const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  SERVER, SECRETS, FLAGS, WEB_DIR, normalizeForHash,
  localDate, deadlineMinutes, inOpenWindow, beforeDeadline,
} = require('./config');
const db = require('./db');
const {
  getConfig, setConfig, ensureUser, addLog, getLogs, countToday, isBlacklisted,
  normalizeSongKey, isPublished, publish, activePage, savePage, withTransaction,
} = db;
const { validateSubmission } = require('./risk');
const { selectPlaylist } = require('./algorithm');
const music = require('./music');
const { createZip } = require('./zip');

const app = express();
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, X-Admin-Token, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});
app.use(express.json({ limit: '1mb' }));

// ---------- 安全工具 ----------

function hmac(secret, data) {
  return crypto.createHmac('sha256', secret).update(String(data)).digest('base64url');
}

function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${hmac(SECRETS.session, body)}`;
}

function verifySignedToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  if (!safeEqual(parts[1], hmac(SECRETS.session, parts[0]))) return null;
  try {
    return JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function verifySession(token) {
  const payload = verifySignedToken(token);
  if (!payload || !payload.uid || !payload.exp || payload.exp < Date.now()) return null;
  return payload;
}

function verifyAdminToken(token) {
  const payload = verifySignedToken(token);
  if (!payload || payload.role !== 'admin' || !payload.exp || payload.exp < Date.now()) return null;
  return payload;
}

function hashPage(html) {
  return crypto.createHash('sha256').update(normalizeForHash(html)).digest('hex');
}

function fallbackPage() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>校园点歌 TSongsSXZ</title></head>
<body><h1>校园点歌 TSongsSXZ</h1><p>页面资源尚未构建，请联系管理员。</p></body></html>`;
}

function readActivePage() {
  let page = activePage();
  if (!page) {
    let html;
    try {
      html = fs.readFileSync(path.join(WEB_DIR, 'song.html'), 'utf8');
    } catch {
      html = fallbackPage();
    }
    page = savePage('v1', html, hashPage(html));
  }
  return page;
}

function authSession(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const payload = verifySession(token);
  if (!payload) return res.status(401).json({ error: '身份已失效，请重新打开页面' });
  req.identity = payload;
  return next();
}

function authAdmin(req, res, next) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    const payload = verifyAdminToken(header.slice(7));
    if (payload) {
      req.admin = payload;
      return next();
    }
  }
  // 兼容脚本/旧版页面使用的静态 token；页面登录使用密码签发的短期 token。
  const legacyToken = req.headers['x-admin-token'] || req.query.token;
  if (safeEqual(legacyToken, SECRETS.adminToken)) {
    req.admin = { role: 'admin', legacy: true };
    return next();
  }
  return res.status(401).json({ error: '管理登录已失效，请重新登录' });
}

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

// 只记录关键操作，排除高频状态轮询。
app.use('/api', (req, res, next) => {
  const skip = new Set(['/api/status', '/api/latest-page', '/api/health']);
  res.on('finish', () => {
    if (skip.has(req.path)) return;
    let actor = 'anon';
    const header = req.headers.authorization || '';
    if (header.startsWith('Bearer ')) {
      const p = verifySession(header.slice(7));
      if (p) actor = p.uid;
    }
    if (header.startsWith('Bearer ') && verifyAdminToken(header.slice(7))) actor = 'admin';
    if (safeEqual(req.headers['x-admin-token'], SECRETS.adminToken)) actor = 'admin';
    addLog(actor, `${req.method} ${req.path}`, JSON.stringify(req.query || {}), clientIp(req));
  });
  next();
});

// ---------- 状态与页面 ----------

function currentPhase(date = localDate(), cfg = getConfig(), now = new Date()) {
  if (isPublished(date)) return 'published';
  if (cfg.forcePaused || !inOpenWindow(now, cfg) || !beforeDeadline(now, cfg)) return 'paused';
  return 'open';
}

app.get('/api/health', (req, res) => res.json({ ok: true, now: Date.now(), version: '1.0.0' }));

app.get('/api/status', (req, res) => {
  const cfg = getConfig();
  const date = localDate();
  const blacklist = db.db.prepare('SELECT singer,name FROM blacklist ORDER BY id DESC LIMIT 200').all();
  res.json({
    phase: currentPhase(date, cfg),
    now: Date.now(),
    date,
    openWindows: cfg.openWindows,
    deadline: cfg.deadline,
    showTarget: Boolean(cfg.showTarget),
    showBlessing: Boolean(cfg.showBlessing),
    blacklist: blacklist.map((b) => ({ singer: b.singer, name: b.name })),
    devMode: Boolean(FLAGS.devMode || cfg.devMode),
    serverVersion: readActivePage().version,
  });
});

app.get('/api/latest-page', (req, res) => {
  const page = readActivePage();
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    version: page.version,
    hash: hashPage(page.html),
    html: page.html,
    upToDate: String(req.query.version || '') === String(page.version),
  });
});

app.get('/', (req, res) => res.redirect('/song.html'));

app.get('/song.html', (req, res) => {
  res.type('html').setHeader('Cache-Control', 'no-store').send(readActivePage().html);
});

app.get('/admin.html', (req, res) => {
  try {
    res.type('html').send(fs.readFileSync(path.join(WEB_DIR, 'admin.html'), 'utf8'));
  } catch {
    res.status(404).send('admin.html not found');
  }
});
app.get('/admin', (req, res) => res.redirect('/admin.html'));

// ---------- 身份 ----------

app.get('/api/dev/identity', (req, res) => {
  const cfg = getConfig();
  if (!FLAGS.devMode && !cfg.devMode) return res.status(403).json({ error: '开发模式未开启' });
  const uid = String(req.query.uid || 'DEV001');
  const ts = Date.now();
  const payload = `${uid}|开发测试|DEVDEVICE|${ts}`;
  return res.json({ uid, name: '开发测试', deviceId: 'DEVDEVICE', ts, sign: hmac(SECRETS.identity, payload) });
});

app.post('/api/session', (req, res) => {
  const { uid, name = '', deviceId = '', ts, sign } = req.body || {};
  if (!uid) return res.status(400).json({ error: '缺少身份信息' });
  if (FLAGS.verifyIdentity) {
    const expected = hmac(SECRETS.identity, `${uid}|${name}|${deviceId}|${ts}`);
    if (!safeEqual(sign, expected)) return res.status(403).json({ error: '身份签名校验失败' });
  }
  const user = ensureUser(uid, 80, 1);
  const token = signSession({ uid: String(uid), name: String(name), deviceId: String(deviceId), exp: Date.now() + 12 * 3600 * 1000 });
  addLog(uid, 'session', `device=${deviceId}`, clientIp(req));
  return res.json({
    token,
    uid: String(uid),
    credit: user.credit,
    remainingToday: Math.max(0, 2 - countToday(uid)),
    expiresAt: Date.now() + 12 * 3600 * 1000,
  });
});

// ---------- 管理端登录 ----------

app.post('/api/admin/login', (req, res) => {
  const password = String(req.body?.password || '');
  if (!safeEqual(password, SECRETS.adminPassword)) {
    addLog('anon', 'admin_login_fail', '', clientIp(req));
    return res.status(401).json({ error: '管理密码错误' });
  }
  const expiresAt = Date.now() + 8 * 3600 * 1000;
  const token = signSession({ role: 'admin', exp: expiresAt });
  addLog('admin', 'admin_login', '', clientIp(req));
  return res.json({ token, expiresAt });
});

// ---------- 点歌端业务 ----------

app.get('/api/music/search', authSession, async (req, res) => {
  const result = await music.search(req.query.q);
  if (!result.ok) return res.status(result.status || 400).json({ error: result.error });
  return res.json(result);
});

app.post('/api/songs', authSession, async (req, res) => {
  const cfg = getConfig();
  const now = new Date();
  if (currentPhase(localDate(now), cfg, now) !== 'open') {
    return res.status(403).json({ error: '当前不在点歌开放时间' });
  }

  const { song, target, blessing } = req.body || {};
  const checked = validateSubmission({ target, blessing, song });
  if (!checked.ok) return res.status(400).json({ error: checked.error });

  const uid = req.identity.uid;
  if (countToday(uid) >= 2) return res.status(429).json({ error: '今日点歌次数已用完（每日最多2次）' });

  if (isBlacklisted(song.singer, song.name)) {
    return res.status(400).json({ error: '该歌曲已被加入黑名单，请选择其他歌曲' });
  }

  const dl = await music.testDownload(song);
  if (!dl.ok) return res.status(400).json({ error: dl.error });
  if (countToday(uid) >= 2) return res.status(429).json({ error: '今日点歌次数已用完（每天最多2次）' });

  const user = ensureUser(uid, 80, 1);
  const srcCredit = Number((cfg.sourceCredit || {})[song.platform || cfg.musicPlatform]);
  const finalSrcCredit = Number.isFinite(srcCredit) && srcCredit > 0 ? srcCredit : 1;
  const date = localDate(now);

  const info = db.db.prepare(`
    INSERT INTO submissions(date,uid,song_name,singer,platform,source_song_id,duration_sec,target,blessing,source,credit,src_credit,submitted_at,status,risk_note)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?)
  `).run(
    date, uid, String(song.name).trim(), String(song.singer).trim(), String(song.platform || cfg.musicPlatform),
    String(song.id || ''), Number(song.durationSec) || 180, checked.target, checked.blessing,
    'webview', user.credit, finalSrcCredit, now.getTime(), checked.riskNote,
  );

  addLog(uid, 'submit_song', `id=${info.lastInsertRowid} song=${song.name}-${song.singer}`, clientIp(req));
  return res.json({ ok: true, id: Number(info.lastInsertRowid), remainingToday: Math.max(0, 2 - countToday(uid)) });
});

app.get('/api/results', (req, res) => {
  const cfg = getConfig();
  const date = String(req.query.date || localDate());
  const pub = db.db.prepare('SELECT * FROM publications WHERE date=?').get(date);
  if (!pub) return res.json({ date, published: false, items: [] });

  const showTarget = pub.show_target ? true : false;
  const showBlessing = pub.show_blessing ? true : false;
  const rows = db.db.prepare(`
    SELECT s.rank, s.weight, sub.song_name, sub.singer, sub.duration_sec, sub.target, sub.blessing, s.admin_picked
    FROM selections s JOIN submissions sub ON sub.id=s.submission_id
    WHERE s.date=? AND sub.date=? ORDER BY s.rank ASC
  `).all(date, date);

  return res.json({
    date,
    published: true,
    items: rows.map((r) => ({
      songName: r.song_name,
      singer: r.singer,
      durationSec: r.duration_sec,
      adminPicked: Boolean(r.admin_picked),
      target: showTarget ? r.target : undefined,
      blessing: showBlessing ? r.blessing : undefined,
    })),
  });
});

// ---------- 管理端业务 ----------

app.get('/api/admin/overview', authAdmin, (req, res) => {
  const date = localDate();
  const cfg = getConfig();
  const todayRequests = db.db.prepare('SELECT COUNT(*) AS n FROM submissions WHERE date=?').get(date).n;
  const totalRequests = db.db.prepare('SELECT COUNT(*) AS n FROM submissions').get().n;
  const playlistCount = db.db.prepare('SELECT COUNT(*) AS n FROM selections WHERE date=?').get(date).n;
  res.json({
    todayRequests,
    totalRequests,
    playlistCount,
    published: isPublished(date),
    phase: currentPhase(date, cfg),
    date,
  });
});

app.get('/api/admin/requests', authAdmin, (req, res) => {
  const date = String(req.query.date || '');
  const status = String(req.query.status || '');
  let sql = 'SELECT * FROM submissions WHERE 1=1';
  const args = [];
  if (date) { sql += ' AND date=?'; args.push(date); }
  if (status) { sql += ' AND status=?'; args.push(status); }
  sql += ' ORDER BY id DESC LIMIT 1000';
  const items = db.db.prepare(sql).all(...args).map((r) => ({
    id: r.id,
    date: r.date,
    uid: r.uid,
    songName: r.song_name,
    singer: r.singer,
    platform: r.platform,
    target: r.target,
    blessing: r.blessing,
    source: r.source,
    credit: r.credit,
    submittedAt: r.submitted_at,
    status: r.status,
    adminPicked: Boolean(r.admin_picked),
    rank: r.rank,
    weight: r.weight,
    riskNote: r.risk_note,
  }));
  res.json({ items });
});

app.get('/api/admin/blacklist', authAdmin, (req, res) => {
  const items = db.db.prepare('SELECT * FROM blacklist ORDER BY id DESC').all();
  res.json({ items });
});

app.post('/api/admin/blacklist', authAdmin, (req, res) => {
  const singer = String(req.body?.singer || '').trim();
  const name = String(req.body?.name || '').trim();
  if (!singer || !name) return res.status(400).json({ error: '歌手和歌名不能为空' });
  const norm = normalizeSongKey(singer, name);
  db.db.prepare('INSERT OR IGNORE INTO blacklist(singer,name,norm,created_at) VALUES(?,?,?,?)')
    .run(singer, name, norm, Date.now());
  addLog('admin', 'blacklist_add', `${singer} - ${name}`, clientIp(req));
  return res.json({ ok: true });
});

app.delete('/api/admin/blacklist', authAdmin, (req, res) => {
  const id = Number(req.query.id);
  if (!id) return res.status(400).json({ error: '缺少id' });
  db.db.prepare('DELETE FROM blacklist WHERE id=?').run(id);
  addLog('admin', 'blacklist_delete', `id=${id}`, clientIp(req));
  return res.json({ ok: true });
});

app.get('/api/admin/config', authAdmin, (req, res) => res.json(getConfig()));

app.put('/api/admin/config', authAdmin, (req, res) => {
  const patch = req.body || {};
  if (patch.openWindows && !Array.isArray(patch.openWindows)) {
    return res.status(400).json({ error: 'openWindows 必须是数组' });
  }
  if (patch.openWindows) {
    for (const w of patch.openWindows) {
      if (!/^\d{1,2}:\d{2}$/.test(String(w.start)) || !/^\d{1,2}:\d{2}$/.test(String(w.end))) {
        return res.status(400).json({ error: '时间段格式应为 HH:mm' });
      }
    }
  }
  const cfg = setConfig(patch);
  addLog('admin', 'config_update', Object.keys(patch).join(','), clientIp(req));
  return res.json({ ok: true, config: cfg });
});

function runSelection(date) {
  const cfg = getConfig();
  const submissions = db.db.prepare('SELECT * FROM submissions WHERE date=? ORDER BY id ASC').all(date);
  const result = selectPlaylist({
    submissions,
    config: cfg,
    now: new Date(),
    isBlacklisted: (singer, name) => isBlacklisted(singer, name),
  });
  withTransaction(() => {
    db.db.prepare('DELETE FROM selections WHERE date=?').run(date);
    const stmt = db.db.prepare('INSERT INTO selections(date,submission_id,rank,admin_picked,weight,selected_at) VALUES(?,?,?,?,?,?)');
    for (const item of result.items) {
      stmt.run(date, item.id, item.rank, item.adminPicked ? 1 : 0, item.weight || 0, Date.now());
    }
  });
  return result;
}

app.post('/api/admin/select', authAdmin, (req, res) => {
  const date = String(req.body?.date || localDate());
  const result = runSelection(date);
  addLog('admin', 'select', `date=${date} count=${result.items.length}`, clientIp(req));
  res.json({ date, items: result.items, totalDurationSec: result.totalDurationSec });
});

app.post('/api/admin/publish', authAdmin, (req, res) => {
  const date = String(req.body?.date || localDate());
  if (db.db.prepare('SELECT COUNT(*) AS n FROM selections WHERE date=?').get(date).n === 0) runSelection(date);
  const cfg = getConfig();
  publish(date, cfg.showTarget, cfg.showBlessing);
  addLog('admin', 'publish', `date=${date}`, clientIp(req));
  res.json({ ok: true, published: true, date });
});

app.post('/api/admin/playlist/manual', authAdmin, (req, res) => {
  const id = Number(req.body?.submissionId);
  if (!id) return res.status(400).json({ error: '缺少submissionId' });
  const row = db.db.prepare('SELECT * FROM submissions WHERE id=?').get(id);
  if (!row) return res.status(404).json({ error: '点歌记录不存在' });
  if (isBlacklisted(row.singer, row.song_name)) return res.status(400).json({ error: '黑名单歌曲不能加入播放列表' });
  db.db.prepare('UPDATE submissions SET admin_picked=1 WHERE id=?').run(id);
  addLog('admin', 'manual_pick', `id=${id}`, clientIp(req));
  return res.json({ ok: true });
});

app.get('/api/admin/playlist', authAdmin, (req, res) => {
  const date = String(req.query.date || localDate());
  const rows = db.db.prepare(`
    SELECT s.rank, s.weight, s.admin_picked, sub.id, sub.song_name, sub.singer, sub.duration_sec, sub.target, sub.blessing
    FROM selections s JOIN submissions sub ON sub.id=s.submission_id
    WHERE s.date=? ORDER BY s.rank ASC
  `).all(date);
  res.json({
    date,
    published: isPublished(date),
    items: rows.map((r) => ({
      id: r.id,
      rank: r.rank,
      songName: r.song_name,
      singer: r.singer,
      durationSec: r.duration_sec,
      adminPicked: Boolean(r.admin_picked),
      target: r.target,
      blessing: r.blessing,
      weight: r.weight,
    })),
  });
});

app.get('/api/admin/download', authAdmin, async (req, res) => {
  const date = String(req.query.date || localDate());
  const rows = db.db.prepare(`
    SELECT sub.song_name, sub.singer, sub.platform, sub.id, sub.source_song_id
    FROM selections s JOIN submissions sub ON sub.id=s.submission_id
    WHERE s.date=? ORDER BY s.rank ASC
  `).all(date);
  const files = [];
  const manifest = rows.map((r, i) => `${i + 1}. ${r.singer} - ${r.song_name} (${r.platform})`).join('\n');
  files.push({ name: 'playlist.txt', data: Buffer.from(`TSongsSXZ ${date}\n\n${manifest}\n`, 'utf8') });
  const failures = [];
  for (const row of rows) {
    const song = { id: row.source_song_id || row.id, name: row.song_name, singer: row.singer, platform: row.platform };
    const result = await music.downloadBuffer(song);
    if (result.ok) files.push({ name: result.filename, data: result.buffer });
    else failures.push(`${song.singer} - ${song.name}: ${result.error}`);
  }
  if (failures.length) files.push({ name: 'download-errors.txt', data: Buffer.from(failures.join('\n')) });
  const zip = createZip(files, new Date());
  addLog('admin', 'download', `date=${date} files=${files.length}`, clientIp(req));
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="TSongsSXZ-${date}.zip"`);
  res.send(zip);
});

app.get('/api/admin/logs', authAdmin, (req, res) => {
  res.json({ items: getLogs(req.query.limit) });
});

app.post('/api/admin/page', express.text({ type: '*/*', limit: '5mb' }), authAdmin, (req, res) => {
  const version = String(req.query.version || '').trim();
  const html = String(req.body || '');
  if (!version) return res.status(400).json({ error: '缺少version' });
  if (html.length < 50) return res.status(400).json({ error: '页面内容过短' });
  const hash = hashPage(html);
  savePage(version, html, hash);
  addLog('admin', 'page_update', `version=${version} hash=${hash.slice(0, 12)}`, clientIp(req));
  return res.json({ version, hash, note: '请将该hash写入点歌端 TRUSTED_HASHES 后客户端才会接受更新' });
});

app.use((req, res) => res.status(404).json({ error: 'not found' }));

app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  return res.status(500).json({ error: '服务器内部错误' });
});

// ---------- 定时自动抽歌与公示 ----------

function maybeAutoPublish() {
  try {
    const cfg = getConfig();
    const date = localDate();
    if (isPublished(date)) return;
    const now = new Date();
    if (beforeDeadline(now, cfg)) return;
    const n = db.db.prepare('SELECT COUNT(*) AS n FROM submissions WHERE date=?').get(date).n;
    if (n === 0) return;
    const result = runSelection(date);
    publish(date, cfg.showTarget, cfg.showBlessing);
    addLog('system', 'auto_publish', `date=${date} count=${result.items.length}`, '');
  } catch (e) {
    console.error('auto publish failed', e);
  }
}

const timer = setInterval(maybeAutoPublish, 30 * 1000);
timer.unref();

app.listen(SERVER.port, () => {
  console.log(`TSongsSXZ server listening on ${SERVER.origin} (port ${SERVER.port})`);
  console.log(`admin: ${SERVER.origin}/admin.html  password: ${SECRETS.adminPassword}`);
  console.log(`legacy API token: ${SECRETS.adminToken}`);
  maybeAutoPublish();
});

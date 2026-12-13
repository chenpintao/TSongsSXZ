'use strict';

const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const {
  ROOT, WEB_DIR, VERSION, PAGE_KEY, SERVER, SECRETS, FLAGS, MUSIC_PLATFORMS,
  normalizeForHash, logicalDate, inOpenWindow, sessionDeadline, beforeDeadline, nextWindowStart, parseHHMM,
  normalizeDays,
} = require('./config');
const db = require('./db');
const secure = require('./secure');
const auth = require('./auth');
const transport = require('./transport');
const { KeyedMutex, Mutex } = require('./lock');
const { loginLimiter, sessionLimiter, searchLimiter, submitLimiter, apiLimiter } = require('./limiter');
const { allocate } = require('./allocation');
const risk = require('./risk');
const music = require('./music');
const downloader = require('./downloader');
const updater = require('./updater');
const notice = require('./notice');
const managedMusic = require('./managed-music');
const autostart = require('./autostart');
const { qrImage } = require('./music-qr');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY === '1');

const submitLock = new KeyedMutex();
const dateLock = new KeyedMutex();
const configLock = new Mutex();
const likeLock = new KeyedMutex();

/* ---------------- 基础工具 ---------------- */

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (process.env.TRUST_PROXY === '1' && forwarded) return String(forwarded).split(',')[0].trim();
  return String(req.socket?.remoteAddress || req.ip || '').replace(/^::ffff:/, '');
}

function bindKey(req) {
  const ua = String(req.headers['user-agent'] || '');
  return crypto.createHash('sha256').update(`${clientIp(req)}|${ua}`).digest('hex').slice(0, 40);
}

function uaHash(req) {
  return crypto.createHash('sha256').update(String(req.headers['user-agent'] || '')).digest('hex').slice(0, 32);
}

function bearer(req) {
  const header = String(req.headers.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function actorOf(req) {
  if (req.admin) return 'admin';
  if (req.user) return `user:${String(req.user.uidHash || '').slice(0, 12)}`;
  return 'anon';
}

function fail(res, status, error) {
  return res.status(status).json({ ok: false, error });
}

function reply(req, res, status, payload) {
  const body = { ok: status < 400, ...payload };
  if (req.transport && req.transport.token) {
    try {
      return res.status(status).json(transport.seal(body, req.transport.token, req.transport.uid));
    } catch {
      return res.status(500).json({ ok: false, error: '响应加密失败' });
    }
  }
  return res.status(status).json(body);
}

function hashPage(html) {
  return crypto.createHash('sha256').update(normalizeForHash(html)).digest('hex');
}

/**
 * 给“网页版本号 + 页面哈希”签名。
 * 入口文件用同一个数字密钥和版本号自行计算，不依赖打包时写死的哈希。
 */
function pageSignature(version, hash) {
  return crypto.createHmac('sha256', String(PAGE_KEY))
    .update(`${String(version)}|${String(hash)}`)
    .digest('hex');
}

function readView(name) {
  return fs.readFileSync(path.join(WEB_DIR, name), 'utf8');
}

// `build-page` historically stored the source page as version `v2`. After an
// application upgrade that legacy row can otherwise replace the newer file on
// every browser load. Keep explicitly published hot-update pages, but use the
// current source when the legacy build no longer matches it.
function currentSongPage() {
  const html = readView('song.html');
  return {
    version: `file-${VERSION}`,
    hash: hashPage(html),
    html,
  };
}

function activeSongPage() {
  const page = db.activePage();
  if (!page) return null;
  if (String(page.version) === 'v2') {
    const current = currentSongPage();
    if (String(page.hash) !== current.hash) return null;
  }
  return page;
}

function activeManualMode(cfg, now) {
  return ['open', 'closed'].includes(cfg.manualMode) && Date.parse(cfg.manualUntil) > now.getTime() ? cfg.manualMode : '';
}

function nextScheduleBoundary(now, cfg) {
  const current = inOpenWindow(now, cfg) && beforeDeadline(now, cfg);
  const start = Math.floor(now.getTime() / 60000) * 60000;
  for (let i = 1; i <= 8 * 24 * 60; i += 1) {
    const candidate = new Date(start + i * 60000);
    if ((inOpenWindow(candidate, cfg) && beforeDeadline(candidate, cfg)) !== current || logicalDate(candidate, cfg) !== logicalDate(now, cfg)) return candidate.toISOString();
  }
  return new Date(start + 24 * 60 * 60000).toISOString();
}

function phaseOf(cfg, now = new Date()) {
  const date = logicalDate(now, cfg);
  if (db.getPublication(date)) return 'published';
  const manual = activeManualMode(cfg, now);
  if (manual) return manual === 'open' ? 'open' : 'paused';
  if (cfg.forcePaused) return 'paused';
  if (inOpenWindow(now, cfg) && beforeDeadline(now, cfg)) return 'open';
  if (beforeDeadline(now, cfg)) return 'closed';
  return 'cutoff';
}

/**
 * 冷却期：只有上一轮已发布歌单里仍有该用户的歌，才判定本轮进入冷却。
 * 管理员在抽歌后把歌曲移出歌单，就不会再阻止该用户。
 */
function userCooldown(uidHash, sessionDate) {
  const publication = db.latestPublicationBefore(sessionDate);
  if (!publication) return null;
  const age = Date.now() - Number(publication.publishedAt || 0);
  if (age > 7 * 24 * 3600 * 1000) return null;
  const snapshot = Array.isArray(publication.snapshot) ? publication.snapshot : [];
  if (!snapshot.length) return null;
  const snapIds = new Set(snapshot.map((item) => Number(item.submissionId || item.id)).filter(Boolean));
  const snapSongs = new Set(snapshot.map((item) => String(item.songName || '')));
  const mine = db.listUserSessionSubmissions(uidHash, publication.sessionDate);
  const hit = mine.some((item) => snapIds.has(Number(item.id)) || snapSongs.has(String(item.songName)));
  return hit ? { from: publication.sessionDate, publishedAt: publication.publishedAt } : null;
}

function effectiveNextOpen(now, cfg) {
  const manual = String(cfg.nextOpenAt || '').trim();
  const ts = Date.parse(manual);
  // 管理员手动指定的“下一次开放”只在未来有效；过期后自动回退到排期计算，
  // 避免前端一直显示已经过去的倒计时。
  if (manual && !Number.isNaN(ts) && ts > now.getTime()) return new Date(ts).toISOString();
  return nextWindowStart(now, cfg);
}

function publicStatus(req) {
  const cfg = db.getConfig();
  const now = new Date();
  const sessionDate = logicalDate(now, cfg);
  const token = bearer(req);
  const user = auth.verifyUser(token);
  let remainingToday = null;
  if (user) {
    const used = db.countUserSubmissions(user.uidHash, sessionDate);
    remainingToday = Math.max(0, Number(cfg.dailyLimit) - used);
  }
  const cooldown = user ? userCooldown(user.uidHash, sessionDate) : null;
  return {
    version: VERSION,
    serverTime: Date.now(),
    sessionDate,
    phase: phaseOf(cfg, now),
    openNow: phaseOf(cfg, now) === 'open',
    paused: phaseOf(cfg, now) === 'paused',
    deadline: sessionDeadline(now, cfg).toISOString(),
    nextOpenAt: effectiveNextOpen(now, cfg),
    musicPlatform: cfg.musicPlatform,
    showTarget: Boolean(cfg.showTarget),
    showBlessing: Boolean(cfg.showBlessing),
    dailyLimit: Number(cfg.dailyLimit),
    remainingToday,
    cooldown: Boolean(cooldown),
    cooldownFrom: cooldown ? cooldown.from : '',
    touchEffects: cfg.touchEffects !== false,
    devMode: Boolean(cfg.devMode || FLAGS.devMode),
  };
}

function maskSources(sources) {
  const result = {};
  for (const [platform, value] of Object.entries(sources || {})) {
    const cookie = String(value?.cookie || '');
    const token = String(value?.token || '');
    result[platform] = {
      cookie: secure.maskSecret(cookie),
      token: secure.maskSecret(token),
      hasCookie: Boolean(cookie),
      hasToken: Boolean(token),
    };
  }
  return result;
}

function adminConfigView(cfg) {
  return {
    ...cfg,
    sources: maskSources(cfg.sources),
    musicDlToken: secure.maskSecret(cfg.musicDlToken),
    masterKeyConfigured: Boolean(SECRETS.masterKey),
    version: VERSION,
  };
}

/* ---------------- 中间件 ---------------- */

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Requested-With, X-TSongs-Enc');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.status(204).end();
  return next();
});

app.use(express.json({ limit: '3mb' }));

// 解开会话级加密信封；没有 token 的登录/挑战请求保持明文。
app.use((req, res, next) => {
  const token = bearer(req);
  if (!transport.isEnvelope(req.body)) {
    // 无请求体（GET/DELETE）也允许标记加密响应。
    if (req.headers['x-tsongs-enc'] === '1' && token) {
      const user = auth.verifyUser(token);
      const admin = user ? null : auth.verifyAdmin(token);
      if (user) req.transport = { token, uid: user.uid };
      else if (admin) req.transport = { token, uid: 'admin' };
    }
    return next();
  }
  const user = auth.verifyUser(token);
  const admin = user ? null : auth.verifyAdmin(token);
  const uid = user ? user.uid : (admin ? 'admin' : '');
  if (!token || !uid) return fail(res, 401, '加密请求缺少有效会话');
  try {
    req.body = transport.open(req.body, token, uid);
    req.transport = { token, uid };
  } catch {
    return fail(res, 400, '请求解密失败');
  }
  return next();
});

// 全量审计：除健康检查/状态/热更新外，所有 API 都留痕。
app.use('/api', (req, res, next) => {
  if (['/health', '/status', '/latest-page'].includes(req.path)) return next();
  const started = Date.now();
  res.on('finish', () => {
    const query = { ...req.query };
    delete query.token;
    const detail = JSON.stringify({ q: query, status: res.statusCode, ms: Date.now() - started });
    db.log(actorOf(req), `${req.method} ${req.path}`, detail, clientIp(req), req.headers['user-agent'] || '');
  });
  return next();
});

app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  const result = apiLimiter.take(`${clientIp(req)}|${req.path}`);
  if (!result.ok) return fail(res, 429, `请求过于频繁，请 ${result.retryAfter} 秒后再试`);
  return next();
});

function authUser(req, res, next) {
  const token = bearer(req);
  const user = auth.verifyUser(token);
  if (!user) return fail(res, 401, '会话已失效，请重新打开点歌页');
  if (user.uaHash && user.uaHash !== uaHash(req)) return fail(res, 401, '设备环境变化，请重新打开点歌页');
  req.user = user;
  if (req.transport) req.transport.token = token;
  return next();
}

function authAdmin(req, res, next) {
  const token = bearer(req);
  const admin = auth.verifyAdmin(token);
  if (admin) {
    req.admin = admin;
    if (req.transport) req.transport.token = token;
    return next();
  }
  if (SECRETS.adminToken) {
    const legacy = req.headers['x-admin-token'] || req.query.token;
    if (legacy && secure.timingSafeEqual(legacy, SECRETS.adminToken)) {
      req.admin = { role: 'admin', legacy: true };
      return next();
    }
  }
  return fail(res, 401, '管理会话已失效，请重新登录');
}

function adminOnly(req, res, next) {
  if (req.admin) return next();
  return fail(res, 401, '需要管理员权限');
}

/* ---------------- 公共接口 ---------------- */

app.get('/api/health', (req, res) => {
  res.json({ ok: true, version: VERSION, uptime: Math.round(process.uptime()) });
});

app.get('/api/status', (req, res) => {
  res.json(publicStatus(req));
});

app.get('/api/blacklist/public', (req, res) => {
  res.json({ ok: true, items: db.listBlacklist().map(({ id, singer, name }) => ({ id, singer, name })) });
});

const noticeHtmlCache = new Map();

function noticePublicView(row) {
  const key = `${row.id}:${row.updatedAt}`;
  let html = noticeHtmlCache.get(key);
  if (!html) {
    html = notice.renderMarkdown(row.content);
    noticeHtmlCache.set(key, html);
    if (noticeHtmlCache.size > 40) noticeHtmlCache.delete(noticeHtmlCache.keys().next().value);
  }
  return {
    id: row.id,
    title: row.title,
    level: row.level,
    pinned: row.pinned,
    updatedAt: row.updatedAt,
    html,
  };
}

app.get('/api/notices', (req, res) => {
  res.json({ ok: true, items: db.listNotices().map(noticePublicView) });
});

app.get('/api/my/preferences', authUser, (req, res) => {
  return reply(req, res, 200, { grade: db.getUserGrade(req.user.uidHash) });
});

app.put('/api/my/preferences', authUser, (req, res) => {
  const grade = req.body?.grade;
  if (!['高一', '高二', '高三'].includes(grade)) return fail(res, 400, '请选择你的年级');
  db.setUserGrade(req.user.uidHash, grade);
  return reply(req, res, 200, { grade });
});

app.get('/api/my/notices', authUser, (req, res) => {
  const reads = db.getNoticeReads(req.user.uidHash);
  return reply(req, res, 200, { items: db.listNotices().map(row => ({ ...noticePublicView(row), read: reads.get(row.id) === row.updatedAt })) });
});

app.post('/api/my/notices/read', authUser, (req, res) => {
  const items = req.body?.items;
  if (!Array.isArray(items) || items.length > 1000 || items.some(item => !item || !Number.isSafeInteger(item.id) || !Number.isSafeInteger(item.updatedAt))) return fail(res, 400, '通知数据无效');
  db.markNoticesRead(req.user.uidHash, items);
  return reply(req, res, 200, {});
});

app.get('/api/results', (req, res) => {
  const cfg = db.getConfig();
  const date = String(req.query.date || logicalDate(new Date(), cfg));
  const publication = db.getPublication(date);
  if (!publication) return res.json({ ok: true, published: false, date, items: [] });
  const counts = db.likeCounts(date);
  const viewer = auth.verifyUser(bearer(req));
  const liked = viewer ? db.userLikes(date, viewer.uidHash) : new Set();
  const items = publication.snapshot.map((item) => {
    const submissionId = Number(item.submissionId || item.id) || null;
    return {
      submissionId,
      rank: item.rank,
      songName: item.songName,
      singer: item.singer,
      platform: item.platform,
      adminPicked: Boolean(item.adminPicked),
      target: publication.showTarget ? item.target : '',
      blessing: publication.showBlessing ? item.blessing : '',
      likeCount: submissionId ? (counts.get(submissionId) || 0) : 0,
      liked: Boolean(submissionId && liked.has(submissionId)),
    };
  });
  return res.json({ ok: true, published: true, date, publishedAt: publication.publishedAt, seed: publication.seed, items });
});

// 公示用于复算的候选快照；不包含投稿人身份或祝福语。
function saveAllocation(date, result) {
  const { candidates, listHash, encoded, finalSeed, version, seed, seedSource, waiting, k, expectedWaitDays, skipped } = result;
  const items = result.items.map(({ songId, grade, layer, d, cToday, randomHex, rank }) => ({ songId, grade, layer, d, cToday, randomHex, rank }));
  db.setMeta('allocation:' + date, JSON.stringify({ candidates, listHash, encoded, finalSeed, version, seed, seedSource, waiting, k, expectedWaitDays, skipped, items }));
}

app.get('/api/allocation', (req, res) => {
  const date = String(req.query.date || logicalDate(new Date(), db.getConfig()));
  const raw = db.getMeta('allocation:' + date);
  if (!raw) return res.json({ ok: true, date, available: false });
  const result = JSON.parse(raw);
  const { candidates, listHash, encoded, finalSeed, version, seed, seedSource, waiting, k, expectedWaitDays, skipped } = result;
  return res.json({ ok: true, available: true, date, description: '最近一次主抽选结果，最终发布歌单请查看 /api/results', candidates, listHash, encoded, finalSeed, version, seed, seedSource: seedSource || 'Node.js crypto.randomBytes（操作系统安全随机源）', waiting, k, expectedWaitDays, skipped, items: result.items });
});

app.post('/api/results/:submissionId/like', authUser, async (req, res) => {
  const cfg = db.getConfig();
  const date = logicalDate(new Date(), cfg);
  const publication = db.getPublication(date);
  if (!publication) return fail(res, 400, '今日歌单尚未发布');
  const submissionId = Number(req.params.submissionId);
  const exists = publication.snapshot.some((item) => Number(item.submissionId || item.id) === submissionId);
  if (!exists) return fail(res, 404, '歌曲不在今日歌单中');
  try {
    const result = await likeLock.run(`${date}:${submissionId}:${req.user.uidHash}`, () =>
      db.toggleLike({ sessionDate: date, submissionId, uidHash: req.user.uidHash }));
    db.log(actorOf(req), 'playlist.like', JSON.stringify({ date, submissionId, liked: result.liked, count: result.count }), clientIp(req), req.headers['user-agent'] || '');
    return reply(req, res, 200, result);
  } catch (err) {
    return fail(res, 500, `操作失败：${err.message}`);
  }
});

app.get('/api/latest-page', (req, res) => {
  const page = activeSongPage();
  if (page) {
    return res.json({
      ok: true, version: page.version, hash: page.hash,
      sig: pageSignature(page.version, page.hash), html: page.html,
    });
  }
  try {
    const current = currentSongPage();
    return res.json({ ok: true, ...current, sig: pageSignature(current.version, current.hash) });
  } catch {
    return fail(res, 500, '页面尚未构建');
  }
});

app.get('/api/dev/identity', (req, res) => {
  const cfg = db.getConfig();
  if (!FLAGS.devMode && !cfg.devMode) return fail(res, 403, '开发模式未开启');
  const uid = String(req.query.uid || 'DEV001');
  const ts = Date.now();
  const name = '开发测试';
  const deviceId = 'DEVDEVICE';
  const sign = secure.hmac(SECRETS.identity, `${uid}|${name}|${deviceId}|${ts}`).toString('base64url');
  return res.json({ ok: true, uid, name, deviceId, ts, sign });
});

app.post('/api/session', (req, res) => {
  const limit = sessionLimiter.take(clientIp(req));
  if (!limit.ok) return fail(res, 429, '会话请求过于频繁');
  const { uid, name = '', deviceId = '' } = req.body || {};
  if (!uid || !/^[A-Za-z0-9._:-]{8,120}$/.test(String(uid))) return fail(res, 400, '浏览器身份无效');
  const user = db.ensureUser(uid, 80, 1);
  const token = auth.signUser({ uid, name, deviceId, uaHash: uaHash(req) });
  const cfg = db.getConfig();
  const sessionDate = logicalDate(new Date(), cfg);
  const used = db.countUserSubmissions(user.uid_hash, sessionDate);
  db.log(`user:${String(user.uid_hash).slice(0, 12)}`, 'session.create', `device=${deviceId}`, clientIp(req), req.headers['user-agent'] || '');
  return res.json({
    ok: true, token, uid: String(uid), name: String(name), credit: user.credit,
    sessionDate, remainingToday: Math.max(0, Number(cfg.dailyLimit) - used), version: VERSION,
  });
});

/* ---------------- 点歌端业务 ---------------- */

app.get('/api/music/search', authUser, async (req, res) => {
  const limit = searchLimiter.take(`${req.user.uid}|${clientIp(req)}`);
  if (!limit.ok) return fail(res, 429, `搜索过于频繁，请 ${limit.retryAfter} 秒后再试`);
  const all = true;
  const result = await music.search(req.query.q, { all });
  if (!result.ok) return reply(req, res, result.status || 400, { error: result.error });
  return reply(req, res, 200, { items: result.items, errors: result.errors || [], cached: Boolean(result.cached) });
});

app.post('/api/songs/precheck', authUser, async (req, res) => {
  const song = req.body?.song;
  if (!song || !song.id) return fail(res, 400, '歌曲信息缺失');
  const result = await music.precheck(song);
  return reply(req, res, 200, result);
});

app.post('/api/songs', authUser, async (req, res) => {
  const limit = submitLimiter.take(`${req.user.uid}|${clientIp(req)}`);
  if (!limit.ok) return fail(res, 429, `提交过于频繁，请 ${limit.retryAfter} 秒后再试`);
  const cfg = db.getConfig();
  const now = new Date();
  const sessionDate = logicalDate(now, cfg);

  if (phaseOf(cfg, now) !== 'open') return fail(res, 403, '当前未开放点歌');

  const body = req.body || {};
  const song = body.song || {};
  const grade = db.getUserGrade(req.user.uidHash) || body.grade;
  if (!['高一', '高二', '高三'].includes(grade)) return fail(res, 400, '请选择你的年级');
  const checked = risk.validateSubmission({ target: body.target, blessing: body.blessing, song });
  if (!checked.ok) return fail(res, 400, checked.error);
  if (!MUSIC_PLATFORMS.includes(song.platform) || song.platform === 'all') return fail(res, 400, '音乐源无效');
  if (!/^[\w-]{1,180}$/.test(String(song.id))) return fail(res, 400, '歌曲编号无效');
  if (db.isBlacklisted(song.singer, song.name)) return fail(res, 400, '该歌曲已被拉黑，请选择其它歌曲');

  const uidHash = req.user.uidHash;
  const result = await submitLock.run(uidHash, async () => {
    const used = db.countUserSubmissions(uidHash, sessionDate);
    if (used >= Number(cfg.dailyLimit)) return { ok: false, status: 429, error: `今天已点满 ${cfg.dailyLimit} 首` };

    // 确认页要求先预取：这里再探测一次，失败也允许提交，但标记给管理端手动下载。
    const probe = await music.precheck(song).catch(() => ({ ok: false, error: '预取失败' }));
    const id = db.insertSubmission({
      sessionDate, uidHash, uid: req.user.uid, grade,
      songName: String(song.name).slice(0, 80), singer: String(song.singer || '未知歌手').slice(0, 80),
      platform: song.platform, sourceSongId: String(song.id),
      durationSec: Number(song.durationSec) || 180, target: body.target, blessing: body.blessing,
      source: body.source || 'webview', credit: 80,
      srcCredit: Number(cfg.sourceCredit?.[song.platform]) || 1,
      submittedAt: Date.now(), status: 'pending',
      downloadOk: probe.ok ? null : false, downloadError: probe.ok ? '' : (probe.error || ''),
      riskNote: checked.note || '',
    });
    db.log(`user:${String(uidHash).slice(0, 12)}`, 'song.submit', JSON.stringify({ id, song: song.name, platform: song.platform, precheck: probe.ok }), clientIp(req), req.headers['user-agent'] || '');
    return { ok: true, id, remainingToday: Math.max(0, Number(cfg.dailyLimit) - used - 1), precheck: probe };
  });

  if (!result.ok) return fail(res, result.status || 400, result.error);
  return reply(req, res, 200, result);
});

app.get('/api/my/submissions', authUser, (req, res) => {
  const cfg = db.getConfig();
  const sessionDate = logicalDate(new Date(), cfg);
  const used = db.countUserSubmissions(req.user.uidHash, sessionDate);
  return reply(req, res, 200, { sessionDate, used, remainingToday: Math.max(0, Number(cfg.dailyLimit) - used) });
});

/* ---------------- 管理端认证 ---------------- */

app.get('/api/admin/challenge', (req, res) => {
  const limit = loginLimiter.take(`challenge:${clientIp(req)}`);
  if (!limit.ok) return fail(res, 429, `尝试过于频繁，请 ${limit.retryAfter} 秒后再试`);
  try {
    return res.json({ ok: true, ...auth.createChallenge(bindKey(req)) });
  } catch {
    return fail(res, 500, '认证未初始化');
  }
});

app.post('/api/admin/login', (req, res) => {
  const limit = loginLimiter.take(`login:${clientIp(req)}`);
  if (!limit.ok) return fail(res, 429, `登录尝试过多，请 ${limit.retryAfter} 秒后再试`);
  const { challengeId, proof } = req.body || {};
  const result = auth.login({ challengeId, proof, bind: bindKey(req) });
  if (!result.ok) {
    db.log('anon', 'admin.login.fail', result.error, clientIp(req), req.headers['user-agent'] || '');
    return fail(res, 401, result.error);
  }
  db.log('admin', 'admin.login', '', clientIp(req), req.headers['user-agent'] || '');
  return res.json({ ok: true, token: result.token, expiresAt: result.expiresAt });
});

app.post('/api/admin/logout', authAdmin, (req, res) => {
  db.log('admin', 'admin.logout', '', clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, {});
});

app.post('/api/admin/password', (req, res) => {
  const limit = loginLimiter.take(`password:${clientIp(req)}`);
  if (!limit.ok) return fail(res, 429, '操作过于频繁');
  const { challengeId, proof, newSalt, newVerifier } = req.body || {};
  const result = auth.changePassword({ challengeId, proof, bind: bindKey(req), newSalt, newVerifier });
  if (!result.ok) {
    db.log('anon', 'admin.password.fail', result.error, clientIp(req), req.headers['user-agent'] || '');
    return fail(res, 400, result.error);
  }
  db.log('admin', 'admin.password.change', 'auth version bumped', clientIp(req), req.headers['user-agent'] || '');
  return res.json({ ok: true, token: result.token, expiresAt: result.expiresAt, version: result.version });
});

/* ---------------- 管理端：概览 / 点歌列表 ---------------- */

app.post('/api/admin/request-mode', authAdmin, (req, res) => {
  const mode = String(req.body?.mode || '');
  if (!['open', 'closed', 'auto'].includes(mode)) return fail(res, 400, '控制模式无效');
  const cfg = db.getConfig();
  const now = new Date();
  if (mode === 'open' && db.getPublication(logicalDate(now, cfg))) return fail(res, 400, '本服务日歌单已发布，不能直接开启新一轮');
  const manualUntil = mode === 'auto' ? '' : nextScheduleBoundary(now, cfg);
  db.setConfig({ manualMode: mode === 'auto' ? '' : mode, manualUntil, forcePaused: false });
  db.log('admin', 'request.mode', JSON.stringify({ mode, manualUntil }), clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, { phase: phaseOf(db.getConfig(), now), manualUntil });
});

app.get('/api/admin/overview', authAdmin, (req, res) => {
  const cfg = db.getConfig();
  const now = new Date();
  const sessionDate = String(req.query.date || logicalDate(now, cfg));
  const submissions = db.listSubmissions({ sessionDate, pageSize: 1 });
  const playlist = db.listSelections(sessionDate);
  const publication = db.getPublication(sessionDate);
  const downloads = db.listDownloads({ pageSize: 1 });
  return reply(req, res, 200, {
    version: VERSION,
    sessionDate,
    phase: phaseOf(cfg, now),
    manualMode: activeManualMode(cfg, now),
    manualUntil: activeManualMode(cfg, now) ? cfg.manualUntil : '',
    deadline: sessionDeadline(now, cfg).toISOString(),
    nextOpenAt: effectiveNextOpen(now, cfg),
    requestCount: submissions.total,
    playlistCount: playlist.length,
    blacklistCount: db.listBlacklist().length,
    published: Boolean(publication),
    downloadCounts: downloads.counts,
    update: updater.getState(),
  });
});

app.get('/api/admin/requests', authAdmin, (req, res) => {
  const cfg = db.getConfig();
  const sessionDate = String(req.query.date || logicalDate(new Date(), cfg));
  const result = db.listSubmissions({
    sessionDate, q: String(req.query.q || '').slice(0, 40),
    page: Number(req.query.page) || 1, pageSize: Number(req.query.pageSize) || 50,
  });
  // 强制隐藏点歌人：不返回 uid / uidHash。
  const items = result.items.map((item) => ({
    id: item.id, songName: item.songName, singer: item.singer, platform: item.platform,
    durationSec: item.durationSec, target: item.target, blessing: item.blessing,
    submittedAt: item.submittedAt, status: item.status, adminPicked: item.adminPicked,
    downloadOk: item.downloadOk, downloadError: item.downloadError, riskNote: item.riskNote,
  }));
  return reply(req, res, 200, { ...result, items, sessionDate });
});

// 已发布的歌单发生变更时，保留原有展示设置并重新分发最新快照。
function refreshPublication(sessionDate) {
  const publication = db.getPublication(sessionDate);
  if (!publication) return;
  const items = db.listSelections(sessionDate);
  const snapshot = items.map((item) => ({
    submissionId: item.id, rank: item.rank, songName: item.songName, singer: item.singer,
    platform: item.platform, adminPicked: item.adminPicked, target: item.target, blessing: item.blessing,
  }));
  db.publish(sessionDate, { ...publication, snapshot });
  downloader.syncSession(sessionDate);
  db.log('system', 'playlist.publication.refresh', JSON.stringify({ date: sessionDate, count: items.length }), 'server', '');
}

app.post('/api/admin/requests/:id/blacklist', authAdmin, (req, res) => {
  const item = db.getSubmission(Number(req.params.id));
  if (!item) return fail(res, 404, '记录不存在');
  const added = db.addBlacklist(item.singer, item.songName, 'admin');
  db.removeSelection(item.sessionDate, item.id);
  refreshPublication(item.sessionDate);
  db.log('admin', 'blacklist.add', JSON.stringify({ from: item.id, song: item.songName, singer: item.singer, existed: added.existed }), clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, { id: added.id, existed: added.existed });
});

app.post('/api/admin/requests/:id/remove', authAdmin, (req, res) => {
  const item = db.getSubmission(Number(req.params.id));
  if (!item) return fail(res, 404, '记录不存在');
  db.updateSubmission(item.id, { adminRemoved: true });
  db.removeSelection(item.sessionDate, item.id);
  refreshPublication(item.sessionDate);
  db.log('admin', 'request.remove', String(item.id), clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, {});
});

app.post('/api/admin/requests/:id/playlist', authAdmin, (req, res) => {
  const item = db.getSubmission(Number(req.params.id));
  if (!item) return fail(res, 404, '记录不存在');
  if (db.isBlacklisted(item.singer, item.songName)) return fail(res, 400, '该歌曲在黑名单中');
  const existing = db.listSelections(item.sessionDate);
  if (existing.some((x) => x.id === item.id)) return reply(req, res, 200, { already: true });
  if (existing.length >= 50) return fail(res, 400, '播放列表过长');
  db.updateSubmission(item.id, { adminPicked: true });
  db.addSelection({ sessionDate: item.sessionDate, submissionId: item.id, rank: existing.length + 1, adminPicked: true, weight: 0, source: 'admin' });
  refreshPublication(item.sessionDate);
  db.log('admin', 'playlist.add', JSON.stringify({ id: item.id, song: item.songName }), clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, {});
});

/* ---------------- 管理端：今日播放 ---------------- */

app.get('/api/admin/playlist', authAdmin, (req, res) => {
  const cfg = db.getConfig();
  const sessionDate = String(req.query.date || logicalDate(new Date(), cfg));
  return reply(req, res, 200, {
    sessionDate,
    items: db.listSelections(sessionDate),
    publication: db.getPublication(sessionDate),
    deadline: sessionDeadline(new Date(), cfg).toISOString(),
  });
});

app.post('/api/admin/playlist/add', authAdmin, (req, res) => {
  const submissionId = Number(req.body?.submissionId);
  const item = db.getSubmission(submissionId);
  if (!item) return fail(res, 404, '记录不存在');
  if (db.isBlacklisted(item.singer, item.songName)) return fail(res, 400, '该歌曲在黑名单中');
  const existing = db.listSelections(item.sessionDate);
  if (existing.some((x) => x.id === item.id)) return reply(req, res, 200, { already: true });
  db.updateSubmission(item.id, { adminPicked: true });
  db.addSelection({ sessionDate: item.sessionDate, submissionId: item.id, rank: existing.length + 1, adminPicked: true, weight: 0, source: 'admin' });
  refreshPublication(item.sessionDate);
  db.log('admin', 'playlist.add', String(item.id), clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, {});
});

app.delete('/api/admin/playlist/:id', authAdmin, (req, res) => {
  const item = db.getSubmission(Number(req.params.id));
  if (!item) return fail(res, 404, '记录不存在');
  const blacklist = req.body?.blacklist === true || String(req.query.blacklist || '') === '1';
  const added = blacklist ? db.addBlacklist(item.singer, item.songName, 'admin') : null;
  db.removeSelection(item.sessionDate, item.id);
  db.updateSubmission(item.id, { adminPicked: false });
  refreshPublication(item.sessionDate);
  db.log('admin', 'playlist.remove', String(item.id), clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, added ? { blacklistId: added.id, existed: added.existed } : {});
});

/** 按新规则补满池顺延，保留已有歌单的歌手、歌曲和年级约束。 */
function drawReplacement(sessionDate, existing) {
  const seed = crypto.randomBytes(32).toString('hex');
  const picked = allocate({ ...db.listAllocationHistory(sessionDate), date: sessionDate, seed, isBlacklisted: db.isBlacklisted, existing, replacement: true });
  const item = picked.items[0];
  db.log('system', 'playlist.replacement.draw', JSON.stringify({ date: sessionDate, seed, listHash: picked.listHash, finalSeed: picked.finalSeed, existing: existing.map(({ id, songName, singer, grade }) => ({ id, songName, singer, grade })), replacement: item?.id || null, skipped: picked.skipped }), 'server', '');
  if (!item) return null;
  db.addSelection({
    sessionDate, submissionId: item.id, rank: existing.length + 1,
    adminPicked: false, weight: item.weight, source: 'auto', seed,
  });
  return { ...item, rank: existing.length + 1, seed, source: 'auto' };
}

/** 取消歌单中的一首、加入黑名单，并手动随机补一首（无管理员标签）。 */
app.post('/api/admin/playlist/:id/blacklist', authAdmin, (req, res) => {
  const item = db.getSubmission(Number(req.params.id));
  if (!item) return fail(res, 404, '记录不存在');
  const added = db.addBlacklist(item.singer, item.songName, 'admin');
  db.updateSubmission(item.id, { adminPicked: false });
  db.removeSelection(item.sessionDate, item.id);
  const existing = db.listSelections(item.sessionDate);
  const replacement = drawReplacement(item.sessionDate, existing);
  refreshPublication(item.sessionDate);
  db.log('admin', 'playlist.blacklist.swap', JSON.stringify({
    removed: item.id, song: item.songName, singer: item.singer,
    blacklistId: added.id, replacement: replacement ? replacement.id : null,
  }), clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, {
    blacklistId: added.id,
    existed: added.existed,
    replacement,
    items: db.listSelections(item.sessionDate),
  });
});

/** 管理员手动添加歌曲：进入歌单并带管理员标签。 */
app.post('/api/admin/playlist/custom', authAdmin, (req, res) => {
  const cfg = db.getConfig();
  const singer = String(req.body?.singer || '未知歌手').trim().slice(0, 80) || '未知歌手';
  const name = String(req.body?.name || '').trim().slice(0, 80);
  if (!name) return fail(res, 400, '歌名不能为空');
  if (db.isBlacklisted(singer, name)) return fail(res, 400, '该歌曲在黑名单中');
  const sessionDate = String(req.body?.date || logicalDate(new Date(), cfg));
  const existing = db.listSelections(sessionDate);
  if (existing.length >= 50) return fail(res, 400, '播放列表过长');
  const requestedPlatform = String(req.body?.platform || 'netease');
  const platform = MUSIC_PLATFORMS.includes(requestedPlatform) && requestedPlatform !== 'all' ? requestedPlatform : 'netease';
  const adminUser = db.ensureUser('ADMIN');
  const submissionId = db.insertSubmission({
    sessionDate,
    uidHash: adminUser.uid_hash,
    uid: 'ADMIN',
    songName: name,
    singer,
    platform,
    sourceSongId: String(req.body?.sourceSongId || `admin-${Date.now()}`),
    durationSec: 180,
    target: '',
    blessing: '',
    source: 'admin',
    credit: 80,
    srcCredit: 1,
    submittedAt: Date.now(),
    status: 'pending',
    adminPicked: true,
  });
  db.addSelection({
    sessionDate, submissionId, rank: existing.length + 1,
    adminPicked: true, weight: 0, source: 'admin', seed: '',
  });
  refreshPublication(sessionDate);
  db.log('admin', 'playlist.custom', JSON.stringify({ submissionId, name, singer }), clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, { submissionId, items: db.listSelections(sessionDate) });
});

app.post('/api/admin/select', authAdmin, (req, res) => {
  const cfg = db.getConfig();
  const now = new Date();
  const sessionDate = String(req.body?.date || logicalDate(now, cfg));
  const requestedSeed = String(req.body?.seed || '').trim().slice(0, 128);
  const seed = requestedSeed || crypto.randomBytes(32).toString('hex');
  const seedSource = requestedSeed ? '管理员指定 seed（可复算）' : 'Node.js crypto.randomBytes（操作系统安全随机源）';
  const result = dateLock.run(sessionDate, () => {
    const history = db.listAllocationHistory(sessionDate);
    const picked = allocate({ ...history, date: sessionDate, seed, isBlacklisted: db.isBlacklisted, limit: cfg.dailySongs });
    picked.seedSource = seedSource;
    db.clearSelections(sessionDate);
    for (const item of picked.items) {
      db.addSelection({ sessionDate, submissionId: item.id, rank: item.rank, adminPicked: item.adminPicked, weight: item.weight, source: 'auto', seed });
    }
    db.log('admin', 'playlist.select', JSON.stringify({ date: sessionDate, seed, count: picked.items.length }), clientIp(req), req.headers['user-agent'] || '');
    saveAllocation(sessionDate, picked);
    refreshPublication(sessionDate);
    return { ok: true, ...picked };
  });
  return result.then((data) => (data.ok ? reply(req, res, 200, data) : fail(res, 400, data.error))).catch((err) => fail(res, 500, err.message));
});

app.post('/api/admin/publish', authAdmin, (req, res) => {
  const cfg = db.getConfig();
  const sessionDate = String(req.body?.date || logicalDate(new Date(), cfg));
  const items = db.listSelections(sessionDate);
  if (!items.length) return fail(res, 400, '播放列表为空，无法发布');
  const snapshot = items.map((item) => ({
    submissionId: item.id,
    rank: item.rank, songName: item.songName, singer: item.singer, platform: item.platform,
    adminPicked: item.adminPicked, target: item.target, blessing: item.blessing,
  }));
  const seed = String(items[0]?.seed || '');
  const publication = db.publish(sessionDate, {
    showTarget: req.body?.showTarget ?? cfg.showTarget,
    showBlessing: req.body?.showBlessing ?? cfg.showBlessing,
    seed, snapshot,
  });
  db.log('admin', 'playlist.publish', JSON.stringify({ date: sessionDate, count: items.length, seed }), clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, { publication });
});

/* ---------------- 管理端：历史 ---------------- */

app.get('/api/admin/history', authAdmin, (req, res) => {
  return reply(req, res, 200, { dates: db.countSubmissionsByDate() });
});

app.get('/api/admin/history/:date', authAdmin, (req, res) => {
  const date = String(req.params.date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail(res, 400, '日期格式错误');
  const requests = db.listSubmissions({ sessionDate: date, pageSize: 200, includeRemoved: true });
  return reply(req, res, 200, {
    date,
    requests: requests.items,
    playlist: db.listSelections(date),
    publication: db.getPublication(date),
  });
});

/* ---------------- 管理端：黑名单 ---------------- */

app.get('/api/admin/blacklist', authAdmin, (req, res) => {
  return reply(req, res, 200, { items: db.listBlacklist({ q: String(req.query.q || '') }) });
});

app.post('/api/admin/blacklist', authAdmin, (req, res) => {
  const singer = String(req.body?.singer || '').trim().slice(0, 80);
  const name = String(req.body?.name || '').trim().slice(0, 80);
  if (!name || !singer) return fail(res, 400, '歌手和歌名不能为空');
  const added = db.addBlacklist(singer, name, 'admin');
  const affected = [logicalDate(new Date(), db.getConfig())];
  for (const date of affected) {
    const matches = db.listSelections(date).filter((item) => db.isBlacklisted(item.singer, item.songName));
    if (!matches.length) continue;
    for (const item of matches) {
      db.removeSelection(date, item.id);
      db.updateSubmission(item.id, { adminPicked: false });
    }
    for (let i = 0; i < matches.length; i++) drawReplacement(date, db.listSelections(date));
    refreshPublication(date);
  }
  db.log('admin', 'blacklist.add', JSON.stringify({ singer, name, existed: added.existed }), clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, { id: added.id, existed: added.existed });
});

app.delete('/api/admin/blacklist/:id', authAdmin, (req, res) => {
  const removed = db.removeBlacklist(Number(req.params.id));
  db.log('admin', 'blacklist.remove', String(req.params.id), clientIp(req), req.headers['user-agent'] || '');
  if (!removed) return fail(res, 404, '记录不存在');
  return reply(req, res, 200, {});
});

/* ---------------- 管理端：通知公告 ---------------- */

const NOTICE_LEVELS = new Set(['info', 'success', 'warn', 'danger']);

function readNoticeInput(body, partial = false) {
  const source = body || {};
  const out = {};
  if (!partial || source.title !== undefined) out.title = String(source.title ?? '').trim().slice(0, 80);
  if (!partial || source.content !== undefined) out.content = String(source.content ?? '').slice(0, 20000);
  if (!partial || source.level !== undefined) {
    const level = String(source.level || 'info');
    out.level = NOTICE_LEVELS.has(level) ? level : 'info';
  }
  if (!partial || source.enabled !== undefined) out.enabled = Boolean(source.enabled);
  if (!partial || source.pinned !== undefined) out.pinned = Boolean(source.pinned);
  return out;
}

app.get('/api/admin/notices', authAdmin, (req, res) => {
  return reply(req, res, 200, { items: db.listNotices({ includeDisabled: true }) });
});

app.post('/api/admin/notices', authAdmin, (req, res) => {
  const input = readNoticeInput(req.body, false);
  if (!input.content.trim()) return fail(res, 400, '通知内容不能为空');
  if (!input.title) input.title = notice.plainText(input.content, 40) || '通知';
  const item = db.createNotice(input);
  db.log('admin', 'notice.create', JSON.stringify({ id: item.id, title: item.title, level: item.level }), clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, { item });
});

app.put('/api/admin/notices/:id', authAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!db.getNotice(id)) return fail(res, 404, '通知不存在');
  const input = readNoticeInput(req.body, true);
  if (input.content !== undefined && !input.content.trim()) return fail(res, 400, '通知内容不能为空');
  const item = db.updateNotice(id, input);
  db.log('admin', 'notice.update', JSON.stringify({ id, fields: Object.keys(input) }), clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, { item });
});

app.delete('/api/admin/notices/:id', authAdmin, (req, res) => {
  const id = Number(req.params.id);
  const removed = db.removeNotice(id);
  db.log('admin', 'notice.remove', String(id), clientIp(req), req.headers['user-agent'] || '');
  if (!removed) return fail(res, 404, '通知不存在');
  return reply(req, res, 200, {});
});

app.post('/api/admin/notices/preview', authAdmin, (req, res) => {
  const content = String(req.body?.content ?? '').slice(0, 20000);
  return reply(req, res, 200, { html: notice.renderMarkdown(content) });
});

/* ---------------- 管理端：设置 ---------------- */

const BOOL_KEYS = new Set(['forcePaused', 'showTarget', 'showBlessing', 'allowSameSong', 'updateEnabled', 'autoUpdate', 'preferLossless', 'devMode', 'touchEffects']);
const NUMBER_RULES = {
  dailySongs: [1, 50], minSongs: [1, 30], maxSongs: [1, 50], targetDurationSec: [60, 7200], dailyLimit: [0, 10],
  downloadConcurrency: [1, 8], downloadRetries: [0, 6], logRetentionDays: [1, 365], logMaxRows: [1000, 200000],
};
const STRING_KEYS = new Set(['sessionRollover', 'deadline', 'nextOpenAt', 'musicPlatform', 'updateRepo', 'updateChannel', 'downloadDir', 'downloadFilenameTemplate', 'audioQuality', 'musicDlBaseUrl', 'musicDlToken']);

function sanitizeConfigPatch(input, existing) {
  const patch = {};
  for (const [key, value] of Object.entries(input || {})) {
    if (!(key in existing)) continue;
    if (key === 'sources') {
      if (!value || typeof value !== 'object') continue;
      const merged = structuredClone(existing.sources);
      for (const [platform, secrets] of Object.entries(value)) {
        if (!merged[platform] || !secrets || typeof secrets !== 'object') continue;
        for (const field of ['cookie', 'token']) {
          const next = String(secrets[field] ?? '');
          if (next === '' ) merged[platform][field] = '';
          else if (!next.includes('•')) merged[platform][field] = next.slice(0, 4000);
        }
      }
      patch.sources = merged;
      continue;
    }
    if (key === 'openWindows') {
      if (!Array.isArray(value)) continue;
      patch.openWindows = value.slice(0, 24).map((w) => ({ start: String(w.start || ''), end: String(w.end || '') }))
        .filter((w) => parseHHMM(w.start) !== null && parseHHMM(w.end) !== null);
      continue;
    }
    if (key === 'weeklySchedule') {
      if (!Array.isArray(value)) continue;
      patch.weeklySchedule = value.slice(0, 21).map((slot) => {
        const start = String(slot?.start || '');
        const end = String(slot?.end || '');
        return { days: normalizeDays(slot?.days), start, end };
      }).filter((slot) => slot.days.length > 0
        && parseHHMM(slot.start) !== null && parseHHMM(slot.end) !== null
        && parseHHMM(slot.start) !== parseHHMM(slot.end));
      continue;
    }
    if (BOOL_KEYS.has(key)) { patch[key] = Boolean(value); continue; }
    if (NUMBER_RULES[key]) {
      const n = Number(value);
      if (!Number.isFinite(n)) continue;
      patch[key] = Math.max(NUMBER_RULES[key][0], Math.min(NUMBER_RULES[key][1], Math.round(n)));
      continue;
    }
    if (STRING_KEYS.has(key)) {
      const text = String(value ?? '').slice(0, 300);
      if (key === 'musicPlatform' && !MUSIC_PLATFORMS.includes(text)) continue;
      if (key === 'audioQuality' && !['auto', 'preview', 'low', 'standard', 'higher', 'high', 'lossless', 'hires', 'master'].includes(text)) continue;
      if ((key === 'sessionRollover' || key === 'deadline') && parseHHMM(text) === null) continue;
      if (key === 'updateRepo' && text && !/^[\w.-]+\/[\w.-]+$/.test(text)) continue;
      if (key === 'musicDlToken' && text.includes('•')) continue;
      patch[key] = text;
    }
  }
  return patch;
}

app.get('/api/admin/config', authAdmin, (req, res) => {
  const musicBackend = managedMusic.connection() ? 'managed' : (db.getConfig().managedMusicEnabled ? 'managed-offline' : (process.env.GO_MUSIC_API_BASE_URL ? 'go-music-api' : (process.env.MUSIC_API_BASE_URL ? 'music-api' : 'direct')));
  return reply(req, res, 200, { config: adminConfigView(db.getConfig()), platforms: MUSIC_PLATFORMS, musicBackend });
});

app.get('/api/admin/autostart', authAdmin, (req, res) => {
  try { return reply(req, res, 200, { status: autostart.status() }); }
  catch { return reply(req, res, 500, { error: '读取 Windows 自启动状态失败' }); }
});

app.put('/api/admin/autostart', authAdmin, (req, res) => {
  if (typeof req.body?.enabled !== 'boolean') return reply(req, res, 400, { error: '自启动状态必须是布尔值' });
  try { return reply(req, res, 200, { status: autostart.setEnabled(req.body.enabled) }); }
  catch (err) { return reply(req, res, 500, { error: `设置自启动失败：${err.message}` }); }
});

app.get('/api/admin/music/service', authAdmin, async (req, res) => {
  try {
    const status = managedMusic.status();
    const cookies = status.running ? await managedMusic.request('/api/v1/system/cookies') : {};
    return reply(req, res, 200, { status, cookies: Object.fromEntries(Object.entries(cookies).map(([key, value]) => [key, Boolean(value)])) });
  } catch { return reply(req, res, 502, { error: '读取音乐服务状态失败' }); }
});

app.post('/api/admin/music/service/start', authAdmin, async (req, res) => {
  try { const status = await managedMusic.start(); db.setConfig({ managedMusicEnabled: true }); return reply(req, res, 200, { status }); }
  catch (err) { return reply(req, res, 503, { error: err.message }); }
});

app.post('/api/admin/music/service/stop', authAdmin, (req, res) => {
  db.setConfig({ managedMusicEnabled: false });
  managedMusic.stop();
  return reply(req, res, 200, { status: managedMusic.status() });
});

app.post('/api/admin/music/service/cookie', authAdmin, async (req, res) => {
  const platform = String(req.body?.platform || '');
  const cookie = req.body?.cookie;
  if (!['netease', 'qq', 'kuwo', 'kugou', 'joox'].includes(platform) || typeof cookie !== 'string' || cookie.length > 16000) return fail(res, 400, '平台或 Cookie 无效');
  try {
    await managedMusic.request('/api/v1/system/cookies', { method: 'POST', body: { [platform]: cookie } });
    db.log('admin', 'music.cookie.update', JSON.stringify({ platform }), clientIp(req), req.headers['user-agent'] || '');
    return reply(req, res, 200, {});
  } catch { return reply(req, res, 502, { error: '保存 Cookie 失败，请检查音乐服务' }); }
});

app.get('/api/admin/music/service/qualities', authAdmin, async (req, res) => {
  const platform = String(req.query.platform || '');
  if (!['netease', 'qq', 'kuwo', 'kugou', 'joox'].includes(platform)) return fail(res, 400, '平台无效');
  try {
    const data = await managedMusic.request(`/api/v1/music/qualities?source=${encodeURIComponent(platform)}`);
    return reply(req, res, 200, { data: data.data });
  } catch { return reply(req, res, 502, { error: '获取音质列表失败，请检查音乐服务' }); }
});

const musicQrSessions = new Map();
const qrSources = new Set(['netease', 'qq', 'qq_wx', 'kugou']);
app.post('/api/admin/music/service/qr', authAdmin, async (req, res) => {
  const source = String(req.body?.source || '');
  if (!qrSources.has(source)) return fail(res, 400, '不支持的扫码平台');
  try {
    const result = await managedMusic.request(`/api/v1/system/qr_login/${source}`, { method: 'POST' });
    const data = result.data;
    if (result.code !== 200 || !data?.key) throw new Error('创建扫码会话失败');
    for (const [id, session] of musicQrSessions) if (session.expires < Date.now()) musicQrSessions.delete(id);
    if (musicQrSessions.size >= 20) musicQrSessions.delete(musicQrSessions.keys().next().value);
    const id = crypto.randomBytes(24).toString('hex');
    const image = String(data.image_url || '');
    const url = String(data.url || '');
    const rendered = await qrImage(image, url);
    const expires = Math.min(Date.now() + 300000, Number(data.expires_at) > 0 ? Number(data.expires_at) * 1000 : Infinity);
    musicQrSessions.set(id, { source, key: String(data.key), expires });
    return reply(req, res, 200, { id, image: rendered, url: /^https:\/\//.test(url) ? url : '' });
  } catch { return reply(req, res, 502, { error: '创建扫码登录失败，请检查服务和平台网络' }); }
});
app.post('/api/admin/music/service/qr/check', authAdmin, async (req, res) => {
  const id = String(req.body?.id || '');
  const session = musicQrSessions.get(id);
  if (!session || session.expires < Date.now()) { musicQrSessions.delete(id); return fail(res, 400, '扫码会话已过期'); }
  try {
    const result = await managedMusic.request(`/api/v1/system/qr_login/${session.source}?key=${encodeURIComponent(session.key)}`);
    const status = String(result.data?.status || 'failed');
    if (status === 'success' && result.data?.extra?.cookie_saved !== 'true') {
      musicQrSessions.delete(id);
      return reply(req, res, 502, { error: '平台已登录，但未能确认 Cookie 已保存，请手动配置或重试' });
    }
    if (['success', 'expired', 'failed'].includes(status)) musicQrSessions.delete(id);
    return reply(req, res, 200, { status });
  } catch { return reply(req, res, 502, { error: '查询扫码状态失败' }); }
});

app.get('/api/admin/music/service/update', authAdmin, async (req, res) => {
  try {
    const response = await fetch('https://api.github.com/repos/guohuiyuan/go-music-api/commits/HEAD', {
      headers: { 'User-Agent': `TSongsSXZ/${VERSION}`, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15000), redirect: 'error',
    });
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
    const data = await response.json();
    if (!/^[a-f0-9]{40}$/.test(data.sha || '')) throw new Error('无效的上游版本信息');
    let build = null;
    try { build = JSON.parse(fs.readFileSync(path.join(ROOT, 'bin', 'tsongs-managed-music.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { /* no build metadata */ }
    return reply(req, res, 200, { latest: data.sha, current: build?.commit || null, modified: build?.modified ?? null, checkedAt: Date.now() });
  } catch (err) { return reply(req, res, 502, { error: `上游检查失败：${err.message}` }); }
});

app.post('/api/admin/music/search', authAdmin, async (req, res) => {
  const platform = String(req.body?.platform || '');
  if (!MUSIC_PLATFORMS.includes(platform) || platform === 'all') return fail(res, 400, '请选择有效的单一音乐源');
  const result = await music.search(req.body?.q, { platforms: [platform] });
  if (!result.ok) return reply(req, res, result.status || 400, { error: result.error });
  return reply(req, res, 200, { items: result.items, cached: Boolean(result.cached) });
});

app.post('/api/admin/music/precheck', authAdmin, async (req, res) => {
  const song = req.body?.song;
  if (!song || !MUSIC_PLATFORMS.includes(song.platform) || song.platform === 'all' || !song.id) return fail(res, 400, '歌曲信息或音乐源无效');
  return reply(req, res, 200, await music.precheck({ id: String(song.id), platform: song.platform }));
});

app.put('/api/admin/config', authAdmin, (req, res) => {
  return configLock.run(() => {
    const existing = db.getConfig();
    const patch = sanitizeConfigPatch(req.body?.config || req.body || {}, existing);
    if (!Object.keys(patch).length) return fail(res, 400, '没有可保存的配置项');
    if (patch.minSongs && patch.maxSongs && patch.minSongs > patch.maxSongs) return fail(res, 400, '最少曲目不能大于最多曲目');
    const next = db.setConfig(patch);
    db.log('admin', 'config.update', JSON.stringify(Object.keys(patch)), clientIp(req), req.headers['user-agent'] || '');
    return reply(req, res, 200, { config: adminConfigView(next) });
  });
});

/* ---------------- 管理端：日志 / 更新 / 页面 ---------------- */

app.get('/api/admin/logs', authAdmin, (req, res) => {
  const result = db.getLogs({ page: Number(req.query.page) || 1, pageSize: Number(req.query.pageSize) || 100, action: String(req.query.action || '') });
  return reply(req, res, 200, result);
});

app.get('/api/admin/logs/verify', authAdmin, (req, res) => {
  return reply(req, res, 200, db.verifyLogChain());
});

app.get('/api/admin/update', authAdmin, (req, res) => {
  return reply(req, res, 200, { state: updater.getState(), current: VERSION });
});

app.post('/api/admin/update/check', authAdmin, async (req, res) => {
  const result = await updater.check({ force: true });
  db.log('admin', 'update.check', JSON.stringify({ ok: result.ok, latest: result.state?.latest }), clientIp(req), req.headers['user-agent'] || '');
  if (!result.ok) return fail(res, 400, result.error);
  return reply(req, res, 200, { state: result.state });
});

app.post('/api/admin/update/apply', authAdmin, async (req, res) => {
  const result = await updater.apply({ restart: Boolean(req.body?.restart) });
  db.log('admin', 'update.apply', JSON.stringify({ ok: result.ok, error: result.error, restarting: result.restarting }), clientIp(req), req.headers['user-agent'] || '');
  if (!result.ok) return fail(res, 400, result.error);
  return reply(req, res, 200, { state: result.state, restarting: result.restarting, backupDir: result.backupDir });
});

app.post('/api/admin/page', authAdmin, (req, res) => {
  const html = String(req.body?.html || '');
  if (html.length < 500 || html.length > 2 * 1024 * 1024) return fail(res, 400, '页面内容长度不合法');
  if (!/TRUSTED_HASHES/.test(html)) return fail(res, 400, '页面缺少 TRUSTED_HASHES 标记');
  const version = String(req.body?.version || `hot-${Date.now()}`).slice(0, 60);
  const hash = hashPage(html);
  db.savePage(version, html, hash);
  db.log('admin', 'page.hotupdate', JSON.stringify({ version, hash }), clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, { version, hash, sig: pageSignature(version, hash) });
});

/* ---------------- 管理端：下载 ---------------- */

app.get('/api/admin/downloads', authAdmin, (req, res) => {
  return reply(req, res, 200, db.listDownloads({
    page: Number(req.query.page) || 1, pageSize: Number(req.query.pageSize) || 50, status: String(req.query.status || ''),
  }));
});

app.post('/api/admin/downloads/enqueue', authAdmin, (req, res) => {
  const cfg = db.getConfig();
  const sessionDate = String(req.body?.date || logicalDate(new Date(), cfg));
  const result = downloader.enqueueSession(sessionDate, { requestedBy: 'admin' });
  db.log('admin', 'download.enqueue', JSON.stringify({ date: sessionDate, ...result }), clientIp(req), req.headers['user-agent'] || '');
  return reply(req, res, 200, result);
});

app.post('/api/admin/downloads/:id/retry', authAdmin, (req, res) => {
  const ok = downloader.retry(Number(req.params.id));
  if (!ok) return fail(res, 400, '该任务无法重试');
  return reply(req, res, 200, {});
});

app.post('/api/admin/downloads/:id/cancel', authAdmin, (req, res) => {
  const ok = downloader.cancel(Number(req.params.id));
  if (!ok) return fail(res, 400, '该任务无法取消');
  return reply(req, res, 200, {});
});

app.delete('/api/admin/downloads/:id', authAdmin, (req, res) => {
  const ok = db.removeDownload(Number(req.params.id));
  if (!ok) return fail(res, 400, '该任务无法删除');
  return reply(req, res, 200, {});
});

app.get('/api/admin/download/session/:date', authAdmin, async (req, res) => {
  const date = String(req.params.date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail(res, 400, '日期格式错误');
  try {
    const result = await downloader.buildSessionZip(date);
    db.log('admin', 'download.zip', JSON.stringify({ date, files: result.manifest.length, errors: result.errors.length }), clientIp(req), req.headers['user-agent'] || '');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="TSongsSXZ-${date}.zip"`);
    return res.end(result.buffer);
  } catch (err) {
    db.log('admin', 'download.zip.fail', err.message, clientIp(req), req.headers['user-agent'] || '');
    return fail(res, 500, `打包失败：${err.message}`);
  }
});

app.get('/api/admin/download/song/:id', authAdmin, async (req, res) => {
  const item = db.getSubmission(Number(req.params.id));
  if (!item) return fail(res, 404, '记录不存在');
  try {
    await downloader.streamSong({ ...item, sourceSongId: item.sourceSongId, id: item.sourceSongId }, res);
    db.log('admin', 'download.song', JSON.stringify({ id: item.id, song: item.songName }), clientIp(req), req.headers['user-agent'] || '');
  } catch (err) {
    if (!res.headersSent) fail(res, 502, `下载失败：${err.message}`);
  }
});

/* ---------------- 页面与静态资源 ---------------- */

app.get('/', (req, res) => res.redirect('/song.html'));

app.get('/song.html', (req, res) => {
  const page = activeSongPage();
  if (page) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(page.html);
  }
  return res.sendFile(path.join(WEB_DIR, 'song.html'));
});

app.get('/admin.html', (req, res) => res.sendFile(path.join(WEB_DIR, 'admin.html')));
app.use('/client-crypto.js', express.static(path.join(ROOT, 'views', 'client-crypto.js'), { maxAge: 0 }));
app.use('/vendor/katex', express.static(path.join(ROOT, 'node_modules', 'katex', 'dist'), { maxAge: '7d', immutable: true }));
app.use('/assets', express.static(path.join(WEB_DIR, 'assets'), { maxAge: '1h' }));

/* ---------------- 兜底 ---------------- */

app.use((req, res) => fail(res, 404, '接口不存在'));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.type === 'entity.too.large' ? 413 : 500;
  db.log(actorOf(req), 'error', String(err.message || err).slice(0, 300), clientIp(req), req.headers['user-agent'] || '');
  return fail(res, status, status === 413 ? '请求体过大' : '服务器内部错误');
});

/* ---------------- 后台任务 ---------------- */

const autoPublishLock = new Mutex();

function autoPublishTick() {
  autoPublishLock.run(async () => {
    const cfg = db.getConfig();
    const now = new Date();
    const sessionDate = logicalDate(now, cfg);
    if (beforeDeadline(now, cfg) || activeManualMode(cfg, now) === 'open') return;
    if (db.getPublication(sessionDate)) {
      if (!db.getMeta('autoDownload:' + sessionDate)) {
        downloader.enqueueSession(sessionDate, { requestedBy: 'system' });
        db.setMeta('autoDownload:' + sessionDate, String(Date.now()));
      }
      return;
    }
    let items = db.listSelections(sessionDate);
    let seed = items[0]?.seed || '';
    if (!items.length) {
      seed = crypto.randomBytes(32).toString('hex');
      const picked = allocate({ ...db.listAllocationHistory(sessionDate), date: sessionDate, seed, isBlacklisted: db.isBlacklisted, limit: cfg.dailySongs });
      picked.seedSource = 'Node.js crypto.randomBytes（操作系统安全随机源）';
      saveAllocation(sessionDate, picked);
      for (const item of picked.items) {
        db.addSelection({ sessionDate, submissionId: item.id, rank: item.rank, adminPicked: item.adminPicked, weight: item.weight, source: 'auto', seed });
      }
      items = db.listSelections(sessionDate);
    }
    if (!items.length) return;
    db.publish(sessionDate, {
      showTarget: cfg.showTarget, showBlessing: cfg.showBlessing, seed,
      snapshot: items.map((item) => ({
        submissionId: item.id,
        rank: item.rank, songName: item.songName, singer: item.singer, platform: item.platform,
        adminPicked: item.adminPicked, target: item.target, blessing: item.blessing,
      })),
    });
    downloader.enqueueSession(sessionDate, { requestedBy: 'system' });
    db.setMeta('autoDownload:' + sessionDate, String(Date.now()));
    db.log('system', 'playlist.autopublish', JSON.stringify({ date: sessionDate, count: items.length, seed }), 'server', '');
  }).catch((err) => db.log('system', 'playlist.autopublish.fail', err.message, 'server', ''));
}

function cleanupTick() {
  const cfg = db.getConfig();
  try { db.cleanupLogs({ retentionDays: cfg.logRetentionDays, maxRows: cfg.logMaxRows }); } catch { /* ignore */ }
}

/* ---------------- 启动 ---------------- */

auth.initAdminAuth();
if (db.getConfig().managedMusicEnabled) managedMusic.start().catch((err) => console.error('托管音乐服务启动失败:', err.message));
downloader.start();
updater.startScheduler();
setInterval(autoPublishTick, 30_000).unref?.();
setInterval(cleanupTick, 6 * 3600_000).unref?.();
setTimeout(cleanupTick, 15_000).unref?.();

const server = app.listen(SERVER.port, SERVER.host, () => {
  db.log('system', 'server.start', JSON.stringify({ version: VERSION, port: SERVER.port, host: SERVER.host }), 'server', '');
  console.log(`TSongsSXZ ${VERSION} listening on http://${SERVER.host}:${server.address().port}`);
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 120_000;

function shutdown(signal) {
  managedMusic.stop();
  db.log('system', 'server.stop', signal, 'server', '');
  db.flushLogs();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref?.();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = app;

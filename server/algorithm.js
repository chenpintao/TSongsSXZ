'use strict';

const { computeK, normalizeText } = require('./risk');

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function songKey(name) {
  return normalizeText(name);
}

function creditWeight(credit, srcCredit) {
  if (Number(credit) < 60) return 0;
  const s = Number(srcCredit);
  if (!Number.isFinite(s) || s <= 0) return 0;
  return clamp(1 + (Number(credit) - 80) / 50, 0.2, 2) * s;
}

function freshnessWeight(submittedAt, now) {
  const hours = (now.getTime() - Number(submittedAt)) / 3600000;
  return Math.max(0.2, Math.exp(-Math.max(0, hours) / 72));
}

/** 确定性 PRNG：同一种子必然抽出同一份歌单，便于事后复现/打包。 */
function mulberry32(seed) {
  let a = typeof seed === 'number' ? seed >>> 0 : hashSeed(String(seed || ''));
  return function random() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function field(row, camel, snake, fallback = '') {
  const value = row[camel] !== undefined ? row[camel] : row[snake];
  return value === undefined || value === null ? fallback : value;
}

function computeCandidate(row, now, mByName) {
  const kw = computeK(field(row, 'target', 'target'), field(row, 'blessing', 'blessing'));
  const C = creditWeight(field(row, 'credit', 'credit', 80), field(row, 'srcCredit', 'src_credit', 1));
  const F = freshnessWeight(field(row, 'submittedAt', 'submitted_at', Date.now()), now);
  const name = field(row, 'songName', 'song_name');
  const m = mByName.get(songKey(name)) || 0;
  const D = 1 / (1 + 0.5 * m);
  const W = kw.K * C * F * D;
  return {
    ...row,
    K: kw.K,
    C,
    F,
    D,
    m,
    W: Number.isFinite(W) ? W : 0,
    keywordHits: kw.hits,
    exclusion: kw.excluded,
  };
}

/**
 * 按 sort.txt 规则进行加权随机抽歌。
 * @param {object} options
 * @param {Array} options.submissions 当日候选记录（db.listSubmissions 的 camelCase 行）
 * @param {object} options.config 管理端配置
 * @param {Date} [options.now]
 * @param {string|number} [options.seed] 随机种子；提供后结果可复现
 * @param {Function} [options.random] 返回 [0,1)，便于测试注入
 * @param {Function} [options.isBlacklisted] (singer,name)=>boolean
 */
function selectPlaylist({
  submissions = [],
  config = {},
  now = new Date(),
  seed = '',
  random = null,
  isBlacklisted = () => false,
} = {}) {
  // 每天固定抽取 N 首（管理端设置）。不足 N 首时输出全部有效条目。
  const dailySongs = Math.max(1, Math.min(50, Number(config.dailySongs) || Number(config.maxSongs) || 8));
  const allowSameSong = Boolean(config.allowSameSong);
  const rng = random || (seed ? mulberry32(seed) : Math.random);

  const candidateRows = submissions.filter((row) => !isBlacklisted(row.singer, field(row, 'songName', 'song_name')));

  const counts = new Map();
  for (const row of candidateRows) {
    const k = songKey(field(row, 'songName', 'song_name'));
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const mByName = new Map();
  for (const [k, total] of counts) mByName.set(k, total - 1);

  const candidates = candidateRows.map((row) => computeCandidate(row, now, mByName));
  const eligible = candidates.filter((c) => c.W > 0);
  const byId = new Map(candidates.map((c) => [Number(c.id), c]));

  const picked = [];
  let totalDuration = 0;

  // 管理员手工选择的歌曲强制入列并标记为管理员选择。
  const adminPicks = eligible
    .filter((c) => Boolean(field(c, 'adminPicked', 'admin_picked', 0)))
    .sort((a, b) => Number(a.id) - Number(b.id));
  for (const item of adminPicks) {
    if (picked.length >= dailySongs) break;
    picked.push({ ...item, adminPicked: true, rank: picked.length + 1 });
    totalDuration += Number(field(item, 'durationSec', 'duration_sec', 180)) || 180;
  }

  let remaining = eligible.filter((c) => !field(c, 'adminPicked', 'admin_picked', 0) && !picked.some((p) => p.id === c.id));

  while (picked.length < dailySongs && remaining.length > 0) {
    const pool = remaining.filter((c) => c.W > 0);
    if (pool.length === 0) break;
    const Z = pool.reduce((sum, c) => sum + c.W, 0);
    if (!(Z > 0)) break;

    let r = (Number(rng()) || 0) * Z;
    if (r < 0) r = 0;
    if (r >= Z) r = Z - Number.EPSILON;

    let chosen = pool[pool.length - 1];
    for (const c of pool) {
      r -= c.W;
      if (r <= 0) { chosen = c; break; }
    }

    picked.push({ ...chosen, adminPicked: false, rank: picked.length + 1 });
    totalDuration += Number(field(chosen, 'durationSec', 'duration_sec', 180)) || 180;

    const pickedSong = songKey(field(chosen, 'songName', 'song_name'));
    if (allowSameSong) {
      remaining = remaining
        .filter((c) => c.id !== chosen.id)
        .map((c) => (songKey(field(c, 'songName', 'song_name')) === pickedSong ? { ...c, W: c.W * 0.25 } : c));
    } else {
      remaining = remaining.filter((c) => c.id !== chosen.id && songKey(field(c, 'songName', 'song_name')) !== pickedSong);
    }
  }

  const items = picked.map((p) => ({
    id: Number(p.id),
    rank: p.rank,
    songName: field(p, 'songName', 'song_name'),
    singer: p.singer,
    platform: p.platform,
    sourceSongId: field(p, 'sourceSongId', 'source_song_id'),
    durationSec: Number(field(p, 'durationSec', 'duration_sec', 180)) || 180,
    target: p.target,
    blessing: p.blessing,
    adminPicked: Boolean(p.adminPicked),
    weight: Number(p.W.toFixed(6)),
    K: p.K,
    C: p.C,
    F: p.F,
    D: p.D,
    keywordHits: p.keywordHits,
  }));

  return {
    items,
    totalDurationSec: totalDuration,
    eligibleCount: eligible.length,
    candidateCount: candidates.length,
    byId,
  };
}

module.exports = {
  selectPlaylist,
  creditWeight,
  freshnessWeight,
  computeCandidate,
  mulberry32,
  clamp,
};

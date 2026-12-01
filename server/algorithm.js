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

function computeCandidate(row, now, mByName) {
  const kw = computeK(row.target, row.blessing);
  const C = creditWeight(row.credit, row.src_credit);
  const F = freshnessWeight(row.submitted_at, now);
  const m = mByName.get(songKey(row.song_name)) || 0;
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
 * @param {Array} options.submissions 当日候选记录（数据库行）
 * @param {object} options.config 管理端配置
 * @param {Date} [options.now]
 * @param {Function} [options.random] 返回 [0,1)，便于测试注入
 * @param {Function} [options.isBlacklisted] (singer,name)=>boolean
 */
function selectPlaylist({
  submissions = [],
  config = {},
  now = new Date(),
  random = Math.random,
  isBlacklisted = () => false,
} = {}) {
  const minSongs = Math.max(1, Number(config.minSongs) || 8);
  const maxSongs = Math.max(minSongs, Number(config.maxSongs) || 9);
  const targetDurationSec = Math.max(1, Number(config.targetDurationSec) || 1200);
  const allowSameSong = Boolean(config.allowSameSong);

  const candidateRows = submissions.filter((row) => !isBlacklisted(row.singer, row.song_name));

  const counts = new Map();
  for (const row of candidateRows) {
    const k = songKey(row.song_name);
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
    .filter((c) => Number(c.admin_picked) === 1)
    .sort((a, b) => Number(a.id) - Number(b.id));
  for (const item of adminPicks) {
    if (picked.length >= maxSongs) break;
    picked.push({ ...item, adminPicked: true, rank: picked.length + 1 });
    totalDuration += Number(item.duration_sec) || 180;
  }

  let remaining = eligible.filter((c) => Number(c.admin_picked) !== 1 && !picked.some((p) => p.id === c.id));

  while (picked.length < maxSongs && remaining.length > 0) {
    if (picked.length >= minSongs && totalDuration >= targetDurationSec * 0.9) break;

    const pool = remaining.filter((c) => c.W > 0);
    if (pool.length === 0) break;
    const Z = pool.reduce((sum, c) => sum + c.W, 0);
    if (!(Z > 0)) break;

    let r = (Number(random()) || 0) * Z;
    if (r < 0) r = 0;
    if (r >= Z) r = Z - Number.EPSILON;

    let chosen = pool[pool.length - 1];
    for (const c of pool) {
      r -= c.W;
      if (r <= 0) { chosen = c; break; }
    }

    picked.push({ ...chosen, adminPicked: false, rank: picked.length + 1 });
    totalDuration += Number(chosen.duration_sec) || 180;

    const pickedSong = songKey(chosen.song_name);
    if (allowSameSong) {
      remaining = remaining
        .filter((c) => c.id !== chosen.id)
        .map((c) => (songKey(c.song_name) === pickedSong ? { ...c, W: c.W * 0.25 } : c));
    } else {
      remaining = remaining.filter((c) => c.id !== chosen.id && songKey(c.song_name) !== pickedSong);
    }
  }

  const items = picked.map((p) => ({
    id: Number(p.id),
    rank: p.rank,
    songName: p.song_name,
    singer: p.singer,
    platform: p.platform,
    durationSec: Number(p.duration_sec) || 180,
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
  clamp,
};

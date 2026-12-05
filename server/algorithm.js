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

/**
 * 旧版权重仍保留导出，供管理端历史展示；随机公平项已替代新鲜度。
 */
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

function userKeyOf(row, fallback) {
  return String(
    row.uidHash || row.uid_hash || row.uid || row.uidEnc || fallback,
  );
}

/** 用户多样性：同一 uid 已中条目越多，后续条目权重越低。 */
function diversityWeight(pickedCount) {
  return 1 / (1 + 0.5 * Math.max(0, Number(pickedCount) || 0));
}

/**
 * 按 sort1204 规则计算候选权重：
 *   W = K × C × U × R
 * K 关键词，C 信用度，U 用户多样性（动态），R 随机公平项（每条固定）。
 */
function computeCandidate(row, now, options = {}) {
  const kw = computeK(field(row, 'target', 'target'), field(row, 'blessing', 'blessing'));
  const C = creditWeight(field(row, 'credit', 'credit', 80), field(row, 'srcCredit', 'src_credit', 1));
  const R = Number.isFinite(Number(options.fairness)) ? Number(options.fairness) : 1;
  const U = 1;
  const W = kw.K * C * U * R;
  return {
    ...row,
    K: kw.K,
    C,
    U,
    R,
    W: Number.isFinite(W) ? W : 0,
    keywordHits: kw.hits,
    exclusion: kw.excluded,
  };
}

/**
 * 加权随机抽歌（sort1204）。
 * @param {object} options
 * @param {Array} options.submissions 当日候选记录（db.listSessionCandidates 的 camelCase 行）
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
  const dailySongs = Math.max(1, Math.min(50,
    Number(config.dailySongs) || Number(config.maxSongs) || Number(config.minSongs) || 8));
  const maxRounds = Math.min(8, dailySongs);
  const allowSameSong = Boolean(config.allowSameSong);
  const rng = random || (seed ? mulberry32(seed) : Math.random);

  const candidateRows = submissions
    .filter((row) => !isBlacklisted(row.singer, field(row, 'songName', 'song_name')));

  const counts = new Map();
  for (const row of candidateRows) {
    const k = songKey(field(row, 'songName', 'song_name'));
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const mByName = new Map();
  for (const [k, total] of counts) mByName.set(k, total - 1);

  // 每条候选在初始化时生成一次随机公平项 R，固定不变。
  const candidates = candidateRows.map((row, index) => {
    const fairness = 0.8 + 0.4 * Number(rng());
    return {
      ...computeCandidate(row, now, { fairness, mByName }),
      _fairness: fairness,
      _userKey: userKeyOf(row, `row-${index}`),
      _songKey: songKey(field(row, 'songName', 'song_name')),
    };
  });
  const eligible = candidates.filter((c) => c.W > 0);
  const byId = new Map(candidates.map((c) => [Number(c.id), c]));

  const picked = [];
  let totalDuration = 0;
  const userPicks = new Map();
  let remaining = eligible.map((c) => ({ ...c }));

  function useUser(item) {
    const key = item._userKey;
    userPicks.set(key, (userPicks.get(key) || 0) + 1);
    for (const other of remaining) {
      if (other._userKey === key) other.W *= 0.25;
    }
  }

  function take(item, adminPicked) {
    picked.push({ ...item, adminPicked, rank: picked.length + 1, U: diversityWeight((userPicks.get(item._userKey) || 0)) });
    totalDuration += Number(field(item, 'durationSec', 'duration_sec', 180)) || 180;
    useUser(item);
    const sameSong = item._songKey;
    if (allowSameSong) {
      // 允许同歌重复时，后续同歌名条目继续降权 0.25。
      for (const other of remaining) {
        if (other.id !== item.id && other._songKey === sameSong) other.W *= 0.25;
      }
      remaining = remaining.filter((c) => c.id !== item.id);
    } else {
      remaining = remaining.filter((c) => c.id !== item.id && c._songKey !== sameSong);
    }
  }

  // 管理员手工选择的歌曲强制入列并标记为管理员选择。
  const adminPicks = eligible
    .filter((c) => Boolean(field(c, 'adminPicked', 'admin_picked', 0)))
    .sort((a, b) => Number(a.id) - Number(b.id));
  for (const item of adminPicks) {
    if (picked.length >= maxRounds) break;
    const live = remaining.find((c) => c.id === item.id);
    if (!live) continue;
    take(live, true);
  }

  while (picked.length < maxRounds && remaining.length > 0) {
    // 用户多样性实时计入：U = 1 / (1 + 0.5h)。
    const pool = remaining.filter((c) => c.W > 0);
    if (pool.length === 0) break;
    for (const c of pool) c.U = diversityWeight(userPicks.get(c._userKey) || 0);

    const Z = pool.reduce((sum, c) => sum + c.W * c.U, 0);
    if (!(Z > 0)) break;

    let r = (Number(rng()) || 0) * Z;
    if (r < 0) r = 0;
    if (r >= Z) r = Z - Number.EPSILON;

    let chosen = pool[pool.length - 1];
    for (const c of pool) {
      r -= c.W * c.U;
      if (r <= 0) { chosen = c; break; }
    }
    take(chosen, false);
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
    weight: Number((p.W * p.U).toFixed(6)),
    K: p.K,
    C: p.C,
    U: p.U,
    R: p._fairness,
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
  diversityWeight,
  mulberry32,
  clamp,
};

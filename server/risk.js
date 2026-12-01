'use strict';

const POSITIVE_WEIGHTS = {
  生日: 0.5, 毕业: 0.5, 上岸: 0.5, 谢谢: 0.4, 抱歉: 0.4, 加油: 0.4,
  告别: 0.4, 老师: 0.4, 比赛: 0.4, 平安: 0.4, 想念: 0.4, 祝福: 0.3,
  快乐: 0.3, 成功: 0.3, 纪念: 0.3, 青春: 0.3, 朋友: 0.3, 同学: 0.3,
  辛苦: 0.3, 新年: 0.3, 开学: 0.3, 坚持: 0.3, 梦想: 0.3,
};

const NEGATIVE_WEIGHTS = {
  无聊: 0.3, 随便: 0.3, 玩梗: 0.3, 凑热闹: 0.3, 哈哈: 0.1, 呵呵: 0.2,
};

const EXCLUSION_PATTERNS = [
  ['辱骂', /去死|傻逼|沙比|垃圾|滚蛋|妈的|脑残|废物|fuck|sb/i],
  ['广告', /加群|代刷|兼职|刷单|优惠券|扫码|公众号|广告|推广|返利|红包群/i],
  ['链接', /https?:\/\/|www\.|t\.cn|bit\.ly|二维码|短链/i],
  ['联系方式', /微信|weixin|wechat|\bqq\b|qq群|手机号|联系电话|邮箱|@[a-z0-9.-]+\.[a-z]{2,}/i],
  ['手机号', /1[3-9]\d{9}/],
  ['整蛊', /整蛊|恶搞|吓人|恐怖/i],
];

const OCCASION_RE = /生日|毕业|比赛|上岸|老师|告别|节日|新年|开学|活动|周年|纪念日|考试|中考|高考/;
const SPECIAL_LOWEST = '天天开心';

function cpLen(s) {
  return [...String(s || '')].length;
}

function normalizeText(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

function findExclusion(raw) {
  const text = String(raw || '');
  for (const [label, re] of EXCLUSION_PATTERNS) {
    if (re.test(text)) return label;
  }
  return null;
}

function matchKeywords(text) {
  const norm = normalizeText(text);
  let A = 0;
  let B = 0;
  const hits = [];
  for (const [word, w] of Object.entries(POSITIVE_WEIGHTS)) {
    if (norm.includes(normalizeText(word))) { A += w; hits.push(`+${word}`); }
  }
  for (const [word, w] of Object.entries(NEGATIVE_WEIGHTS)) {
    if (norm.includes(normalizeText(word))) { B += w; hits.push(`-${word}`); }
  }
  return { A, B, hits, excluded: findExclusion(text) };
}

function computeK(target, blessing) {
  const raw = `${String(target || '')} ${String(blessing || '')}`;
  const { A, B, hits, excluded } = matchKeywords(raw);
  if (excluded || B >= 1.5) return { K: 0, A, B, L: 0, hits, excluded: excluded || (B >= 1.5 ? '负向过高' : null) };

  const t = String(target || '').trim();
  const b = String(blessing || '').trim();
  const bNorm = normalizeText(b);
  const tNorm = normalizeText(t);
  const hasOccasion = OCCASION_RE.test(bNorm) || (tNorm.length > 0 && bNorm.includes(tNorm));
  const L = t.length > 0 && cpLen(b) >= 5 && hasOccasion ? 1 : 0;

  let K = 1 + A + 0.2 * L - B;
  K = Math.max(0, Math.min(3, K));

  // 产品要求：“天天开心”优先级最低，但保留极低正权重，避免完全抽不到。
  if (normalizeText(blessing) === normalizeText(SPECIAL_LOWEST)) {
    K = Math.min(K, 0.05);
  }

  return { K, A, B, L, hits, excluded: null };
}

function validateSubmission({ target, blessing, song }) {
  const t = String(target == null ? '' : target).trim();
  const b = String(blessing == null ? '' : blessing).trim();

  if (cpLen(t) > 30) return { ok: false, error: '点歌对象最多30字' };
  if (cpLen(b) > 20) return { ok: false, error: '祝福语最多20字' };
  if (/[\r\n\t]/.test(b)) return { ok: false, error: '祝福语不能包含换行' };

  const exclusion = findExclusion(`${t} ${b}`);
  if (exclusion) return { ok: false, error: `内容包含禁止词汇（${exclusion}），请修改后再提交` };

  if (!song || typeof song !== 'object') return { ok: false, error: '请选择歌曲' };
  if (!String(song.name || '').trim() || !String(song.singer || '').trim()) {
    return { ok: false, error: '歌曲信息不完整' };
  }

  const kw = computeK(t, b);
  return {
    ok: kw.K > 0,
    error: kw.K > 0 ? '' : '祝福语负向词过多，请修改后再提交',
    riskNote: kw.hits.join(','),
    keyword: kw,
    target: t,
    blessing: b,
  };
}

module.exports = {
  POSITIVE_WEIGHTS,
  NEGATIVE_WEIGHTS,
  SPECIAL_LOWEST,
  cpLen,
  normalizeText,
  findExclusion,
  matchKeywords,
  computeK,
  validateSubmission,
};

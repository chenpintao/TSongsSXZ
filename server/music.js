'use strict';

const { cacheGet, cacheSet, getConfig } = require('./db');
const { cpLen, normalizeText } = require('./risk');
const remote = require('./music-source');

function validateQuery(query) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: '请输入歌名或歌手' };
  if (cpLen(q) > 30) return { ok: false, error: '搜索词过长，请按歌名或歌手搜索（禁止歌词搜索）' };
  if (/歌词|lyrics|下一句|副歌|完整歌词/i.test(q)) return { ok: false, error: '禁止歌词搜索，请使用歌名或歌手' };
  return { ok: true, q };
}

async function search(query, { platforms = null, all = false } = {}) {
  const v = validateQuery(query);
  if (!v.ok) return { ok: false, error: v.error };
  const cfg = getConfig();
  const target = all ? 'all' : (Array.isArray(platforms) && platforms.length ? platforms.join(',') : cfg.musicPlatform);
  const backend = require('./managed-music').connection() ? 'managed' : (cfg.managedMusicEnabled ? 'managed-offline' : (process.env.GO_MUSIC_API_BASE_URL || process.env.MUSIC_API_BASE_URL || 'direct'));
  const key = `music:search:v4:${backend}:${target}:${normalizeText(v.q)}`;
  const cached = cacheGet(key);
  if (cached) return { ok: true, items: cached, cached: true };

  let items = [];
  let errors = [];
  try {
    if (all || target === 'all') {
      const result = await remote.searchAll(v.q, { limit: 40 });
      items = result.items;
      errors = result.errors;
    } else {
      items = await remote.search(target, v.q);
    }
  } catch {
    return { ok: false, status: 502, error: '音乐源暂不可用，请稍后再试' };
  }
  if (!errors.length) cacheSet(key, items, 3 * 60 * 1000);
  return { ok: true, items, errors, cached: false };
}

async function precheck(song) {
  if (!song || !song.id) return { ok: false, error: '歌曲信息缺失' };
  const platform = song.platform || getConfig().musicPlatform;
  if (!remote.sources.includes(platform) || !remote.safeId(song.id)) return { ok: false, error: '音乐源或歌曲编号无效' };
  const result = await remote.inspect(platform, song.id);
  if (!result.ok) return { ok: false, error: '该歌曲暂时无法取流，可先提交，管理员会手动处理' };
  return { ok: true, ext: result.ext, previewOnly: result.previewOnly };
}

async function testDownload(song) { return precheck(song); }

async function downloadBuffer(song) {
  if (!song || !song.id) return { ok: false, error: '歌曲信息缺失' };
  const name = `${song.singer} - ${song.name}`.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
  if (!remote.sources.includes(song.platform) || !remote.safeId(song.id)) return { ok: false, error: '音乐源或歌曲编号无效' };
  try {
    const { buffer, ext } = await remote.audio(song.platform, song.id);
    return { ok: true, filename: `${name}.${ext}`, buffer };
  } catch {
    return { ok: false, error: '该歌曲无法下载，请更换歌曲或稍后重试' };
  }
}

module.exports = { validateQuery, search, precheck, testDownload, downloadBuffer };

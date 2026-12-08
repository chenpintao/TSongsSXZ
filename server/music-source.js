'use strict';

/**
 * 音乐源适配层。
 *
 * 搜索：单源 / 多源并发聚合（借鉴 go-music-dl 的聚合搜索）。
 * 取流：只返回流式响应，交给下载器边下边写盘；支持 Range 断点续传。
 * 换源：按歌名/歌手相似度 + 时长差 + 可播放探测，在其它平台找替代版本。
 */

const direct = require('./music-direct');
const managed = require('./managed-music');
const { getConfig } = require('./db');
const { normalizeText } = require('./risk');

const sources = ['netease', 'qq', 'kuwo', 'kugou', 'joox'];
const searchSources = ['netease', 'qq', 'kuwo', 'kugou'];
const MAX_AUDIO_BYTES = 40 * 1024 * 1024;

const EXT_BY_TYPE = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
};

function timeoutSignal(signal, ms = 15000) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function request(endpoint, params, fetcher, headers = {}, signal) {
  const base = process.env.MUSIC_API_BASE_URL;
  if (!base) throw new Error('MUSIC_API_BASE_URL is missing');
  const url = new URL(`${base.replace(/\/+$/, '')}/${endpoint}`);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Invalid music API protocol');
  url.search = new URLSearchParams(params);
  return fetcher(url, { headers, signal: timeoutSignal(signal), redirect: 'error' });
}

function safeId(id) {
  return /^[\w+\/=\-]{1,180}$/.test(String(id || ''));
}

async function search(src, kw, fetcher = fetch) {
  let rows;
  const local = managed.connection();
  if (getConfig().managedMusicEnabled && !local) throw new Error('托管音乐服务未运行');
  if (local || process.env.GO_MUSIC_API_BASE_URL) {
    const url = new URL(`${(local?.base || process.env.GO_MUSIC_API_BASE_URL).replace(/\/+$/, '')}/api/v1/music/search`);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid music API protocol');
    url.search = new URLSearchParams({ q: kw, type: 'song', sources: src });
    const response = await fetcher(url, { headers: local ? { Authorization: `Bearer ${local.token}` } : {}, signal: timeoutSignal(undefined, 30000), redirect: 'error' });
    if (!response.ok) throw new Error('Search request failed');
    const data = await response.json();
    if (data.code !== 200 || !data.data || (data.data.songs != null && !Array.isArray(data.data.songs))) throw new Error('Invalid search response');
    rows = (data.data.songs || []).map((song) => ({ id: song.id, title: song.name, artist: song.artist, album: song.album, duration: song.duration }));
  } else if (process.env.MUSIC_API_BASE_URL) {
    const response = await request('search', { src, kw, limit: 20 }, fetcher);
    if (!response.ok) throw new Error('Search request failed');
    const data = await response.json();
    if (!data.ok || !Array.isArray(data.list)) throw new Error('Invalid search response');
    rows = data.list;
  } else rows = await direct.search(src, kw, fetcher);
  return rows.filter((row) => row?.id && row.title).slice(0, 20).map((row) => ({
    id: String(row.id), name: String(row.title), singer: String(row.artist || '未知歌手'),
    album: String(row.album || ''), durationSec: Number(row.duration) || 0, platform: src,
  }));
}

/**
 * 多源并发搜索：单源失败不影响整体，结果按“歌名+歌手”去重。
 */
function searchScore(kw, item) {
  const query = normalizeText(kw);
  const fields = [normalizeText(item.name), normalizeText(item.singer)];
  const words = String(kw).trim().split(/\s+/).map(normalizeText).filter(Boolean);
  if (!query) return 0;
  const combined = fields.join('');
  const exact = fields.some((field) => field === query) ? 100 : 0;
  const contains = fields.some((field) => field.includes(query)) ? 60 : (combined.includes(query) ? 50 : 0);
  const coverage = words.length ? words.filter((word) => combined.includes(word)).length / words.length : 0;
  const chars = Array.from(query);
  return exact + contains + coverage * 40 + chars.filter((char) => combined.includes(char)).length / chars.length * 20;
}

async function searchAll(kw, { platforms = searchSources, limit = 20, fetcher = fetch } = {}) {
  const list = platforms.filter((p) => sources.includes(p));
  const settled = await Promise.allSettled(list.map((src) => search(src, kw, fetcher)));
  const items = [];
  const errors = [];
  const seen = new Map();
  settled.forEach((result, index) => {
    const src = list[index];
    if (result.status === 'rejected') {
      errors.push({ platform: src, error: result.reason?.message || 'search failed' });
      return;
    }
    for (const item of result.value) {
      const key = `${normalizeText(item.singer)}|${normalizeText(item.name)}`;
      const existing = seen.get(key);
      if (existing) {
        existing.platforms.push(item.platform);
        existing.alternatives.push({ platform: item.platform, id: item.id });
        continue;
      }
      const merged = { ...item, platforms: [item.platform], alternatives: [] };
      seen.set(key, merged);
      items.push(merged);
    }
  });
  items.sort((a, b) => searchScore(kw, b) - searchScore(kw, a));
  return { items: items.slice(0, limit), errors };
}

function extFromResponse(response) {
  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (EXT_BY_TYPE[type]) return EXT_BY_TYPE[type];
  const disposition = response.headers.get('content-disposition') || '';
  const filenameExt = /\.(mp3|flac|m4a|aac|ogg|wav)(?:["';\s]|$)/i.exec(disposition);
  if (filenameExt) return filenameExt[1].toLowerCase();
  // 部分源返回 application/octet-stream，按 URL 后缀兜底。
  const url = String(response.url || '');
  const m = /\.(mp3|flac|m4a|aac|ogg|wav)(?:$|\?)/i.exec(url);
  return m ? m[1].toLowerCase() : '';
}

function validateAudioResponse(response) {
  const ext = extFromResponse(response);
  const length = Number(response.headers.get('content-length')) || 0;
  if (!response.ok || !ext || !response.body || (length && length > MAX_AUDIO_BYTES)) {
    throw new Error('Invalid audio response');
  }
  return { ext, contentLength: length };
}

async function openFromMeting(src, id, { range = '', fetcher = fetch, signal } = {}) {
  for await (const response of direct.audio(src, String(id), fetcher, range, signal)) {
    try {
      const meta = validateAudioResponse(response);
      return { response, ...meta };
    } catch {
      try { await response.body?.cancel(); } catch { /* ignore */ }
    }
  }
  throw new Error('No downloadable audio');
}

async function openFromProxy(src, id, { range = '', fetcher = fetch, signal } = {}) {
  const headers = range ? { Range: range } : {};
  const response = await request('url', { src, id, dl: 1 }, fetcher, headers, signal);
  const meta = validateAudioResponse(response);
  return { response, ...meta };
}

/** go-music-dl 兼容流：作为可选上游，配置 GO_MUSIC_DL_BASE_URL 后启用。 */
async function openFromMusicDl(src, id, { range = '', fetcher = fetch, signal } = {}) {
  const cfg = getConfig();
  const base = String(cfg.musicDlBaseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('go-music-dl not configured');
  const url = new URL(`${base}/download`);
  url.search = new URLSearchParams({ id: String(id), source: src, stream: '1' });
  const headers = { 'User-Agent': 'TSongsSXZ/2', Accept: 'audio/*' };
  if (range) headers.Range = range;
  if (cfg.musicDlToken) headers.Authorization = `Bearer ${cfg.musicDlToken}`;
  const response = await fetcher(url, { headers, redirect: 'follow', signal: timeoutSignal(signal, 30000) });
  const meta = validateAudioResponse(response);
  return { response, ...meta };
}

async function openFromGoMusicApi(src, id, { range = '', fetcher = fetch, signal } = {}) {
  const local = managed.connection();
  const url = new URL(`${(local?.base || process.env.GO_MUSIC_API_BASE_URL).replace(/\/+$/, '')}/api/v1/music/stream`);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid music API protocol');
  const quality = getConfig().audioQuality;
  url.search = new URLSearchParams({ source: src, id: String(id), ...(quality && quality !== 'auto' ? { quality } : {}) });
  const headers = { ...(range ? { Range: range } : {}), ...(local ? { Authorization: `Bearer ${local.token}` } : {}) };
  const response = await fetcher(url, { headers, redirect: 'error', signal: timeoutSignal(signal, 30000) });
  try {
    return { response, ...validateAudioResponse(response) };
  } catch (err) {
    try { await response.body?.cancel(); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * 打开音频流。返回的 response 由调用方负责消费/取消。
 */
async function openAudio(src, id, opts = {}) {
  if (!sources.includes(src)) throw new Error('未知音乐源');
  if (!safeId(id)) throw new Error('歌曲编号无效');
  const fetcher = opts.fetcher || fetch;
  const errors = [];
  const providers = [];
  if (getConfig().managedMusicEnabled && !managed.connection()) throw new Error('托管音乐服务未运行');
  if (managed.connection() || process.env.GO_MUSIC_API_BASE_URL) providers.push(() => openFromGoMusicApi(src, id, { ...opts, fetcher }));
  else if (process.env.MUSIC_API_BASE_URL) providers.push(() => openFromProxy(src, id, { ...opts, fetcher }));
  else providers.push(() => openFromMeting(src, id, { ...opts, fetcher }));
  if (getConfig().musicDlBaseUrl) providers.push(() => openFromMusicDl(src, id, { ...opts, fetcher }));
  for (const provider of providers) {
    try {
      return await provider();
    } catch (err) {
      errors.push(err.message);
    }
  }
  throw new Error(errors[0] || 'No downloadable audio');
}

async function audio(src, id, fetcher = fetch) {
  const { response, ext } = await openAudio(src, id, { fetcher });
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_AUDIO_BYTES) throw new Error('Audio too large');
    chunks.push(chunk);
  }
  if (!size) throw new Error('Empty audio');
  return { buffer: Buffer.concat(chunks, size), ext };
}

/** 探测能否取流；只读 1 字节，不落盘。 */
async function inspect(src, id, { fetcher = fetch } = {}) {
  try {
    const { response, ext, contentLength } = await openAudio(src, id, { fetcher, range: 'bytes=0-0' });
    const rangeTotal = /\/(\d+)$/.exec(response.headers.get('content-range') || '');
    const total = rangeTotal ? Number(rangeTotal[1]) : (response.status === 206 ? 0 : contentLength);
    try { await response.body?.cancel(); } catch { /* ignore */ }
    return { ok: true, ext, contentLength: total, previewOnly: total > 0 && total < 120 * 1024 };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function similarity(name, singer, item) {
  const n1 = normalizeText(name);
  const n2 = normalizeText(item.name);
  const s1 = normalizeText(singer);
  const s2 = normalizeText(item.singer);
  let score = 0;
  if (n1 && n1 === n2) score += 100;
  else if (n1 && (n1.includes(n2) || n2.includes(n1))) score += 60;
  if (s1 && s1 === s2) score += 40;
  else if (s1 && (s1.includes(s2) || s2.includes(s1))) score += 20;
  return score;
}

/**
 * 换源：在目标平台搜索同名歌曲，按时长差排序后探测可播放性。
 */
async function switchSource({ name, singer, durationSec = 0, target, fetcher = fetch }) {
  if (!sources.includes(target)) return { ok: false, error: '目标音乐源无效' };
  let items = [];
  try {
    items = await search(target, `${name} ${singer}`.trim(), fetcher);
  } catch {
    return { ok: false, error: '目标音乐源搜索失败' };
  }
  const ranked = items.map((item) => ({
    item,
    score: similarity(name, singer, item) - (durationSec && item.durationSec ? Math.min(30, Math.abs(durationSec - item.durationSec) / 10) : 0),
  })).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 3);
  for (const { item } of ranked) {
    const probe = await inspect(target, item.id, { fetcher });
    if (probe.ok) return { ok: true, item };
  }
  return { ok: false, error: '目标平台没有可播放的替代版本' };
}

module.exports = {
  sources,
  searchSources,
  MAX_AUDIO_BYTES,
  search,
  searchAll,
  openAudio,
  audio,
  inspect,
  switchSource,
  safeId,
};

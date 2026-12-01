'use strict';

const sources = ['netease', 'qq', 'kuwo', 'kugou', 'joox'];
const direct = require('./music-direct');

function request(endpoint, params, fetcher) {
  const base = process.env.MUSIC_API_BASE_URL;
  if (!base) throw new Error('MUSIC_API_BASE_URL is missing');
  const url = new URL(`${base.replace(/\/+$/, '')}/${endpoint}`);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Invalid music API protocol');
  url.search = new URLSearchParams(params);
  return fetcher(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
}

async function search(src, kw, fetcher = fetch) {
  let rows;
  if (process.env.MUSIC_API_BASE_URL) {
    const response = await request('search', { src, kw, limit: 12 }, fetcher);
    if (!response.ok) throw new Error('Search request failed');
    const data = await response.json();
    if (!data.ok || !Array.isArray(data.list)) throw new Error('Invalid search response');
    rows = data.list;
  } else rows = await direct.search(src, kw, fetcher);
  return rows.filter(row => row?.id && row.title).slice(0, 12).map(row => ({
    id: String(row.id), name: String(row.title), singer: String(row.artist || '未知歌手'),
    album: String(row.album || ''), durationSec: Number(row.duration) || 0, platform: src,
  }));
}

async function audio(src, id, fetcher = fetch) {
  if (process.env.MUSIC_API_BASE_URL) return readAudio(await request('url', { src, id, dl: 1 }, fetcher));
  for await (const response of direct.audio(src, String(id), fetcher)) {
    try { return await readAudio(response); } catch { /* try next provider */ }
  }
  throw new Error('No downloadable audio');
}

async function readAudio(response) {
  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const ext = { 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/flac': 'flac',
    'audio/x-flac': 'flac', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg' }[type];
  const maxBytes = 25 * 1024 * 1024;
  if (!response.ok || !ext || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Invalid audio response');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Audio too large');
    chunks.push(chunk);
  }
  if (!size) throw new Error('Empty audio');
  return { buffer: Buffer.concat(chunks, size), ext };
}

module.exports = { sources, search, audio };

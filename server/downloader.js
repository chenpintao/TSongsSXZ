'use strict';

/**
 * 下载引擎（借鉴 go-music-dl）：
 * - SQLite 持久队列：waiting/downloading/success/failed/canceled，重启自动恢复；
 * - 元数据入队，不保存会过期的取流 URL；
 * - 流式写盘 + .part 断点续传，完成后原子 rename；
 * - 失败自动换源、指数退避重试；
 * - 文件名模板 {name}/{artist}/{album}/{platform}/{id}/{ext}；
 * - 按“服务日 + 随机种子”打包 ZIP（含 manifest / m3u / csv）。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');

const { DATA_DIR } = require('./config');
const {
  getConfig, claimDownload, updateDownload, updateDownloadSource, enqueueDownload,
  listSelections, addDownloadRecord, updateSubmission, retryDownload, cancelDownload,
  listDownloadRecords, listSessionDownloads,
} = require('./db');
const remote = require('./music-source');
const { createZip } = require('./zip');

const running = new Map();
const resyncAfterCancel = new Map();
let active = 0;
let kickTimer = null;

function downloadDir() {
  const cfg = getConfig();
  return cfg.downloadDir ? path.resolve(cfg.downloadDir) : path.join(DATA_DIR, 'downloads');
}

async function ensureDir() {
  await fsp.mkdir(downloadDir(), { recursive: true });
}

function sanitizeSegment(value, fallback = '') {
  let text = String(value ?? '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim();
  text = text.replace(/^[. ]+|[. ]+$/g, '');
  if (!text) text = fallback;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(text)) text = `_${text}`;
  return text.slice(0, 120);
}

function renderFilename(song, ext) {
  const cfg = getConfig();
  const template = String(cfg.downloadFilenameTemplate || '{name} - {artist}');
  const values = {
    name: sanitizeSegment(song.name || song.songName, '未命名'),
    artist: sanitizeSegment(song.singer, '未知歌手'),
    singer: sanitizeSegment(song.singer, '未知歌手'),
    album: sanitizeSegment(song.album, ''),
    platform: sanitizeSegment(song.platform, ''),
    id: sanitizeSegment(song.sourceSongId || song.id, ''),
    ext: sanitizeSegment(ext, 'mp3'),
  };
  let base = template.replace(/\{(\w+)\}/g, (_, key) => (key in values ? values[key] : '')).trim();
  base = sanitizeSegment(base, `${values.name} - ${values.artist}`);
  const lower = base.toLowerCase();
  if (!lower.endsWith(`.${ext.toLowerCase()}`)) base = `${base}.${ext}`;
  return base;
}

async function uniquePath(filename) {
  const dir = downloadDir();
  let candidate = path.join(dir, filename);
  if (!fs.existsSync(candidate)) return candidate;
  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  for (let i = 2; i < 1000; i += 1) {
    candidate = path.join(dir, `${base} (${i})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

function mockBuffer(song) {
  if (String(song.sourceSongId || song.id).includes('BAD')) throw new Error('模拟下载失败');
  const header = Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00TSongsSXZ mock audio', 'binary');
  const frame = Buffer.alloc(4096, 0x00);
  return Buffer.concat([header, frame]);
}

async function writeBuffer(filePath, buffer) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, buffer);
}

async function streamToFile(response, tempPath, existingBytes, onProgress) {
  let flags = 'w';
  let received = 0;
  if (response.status === 206 && existingBytes > 0) {
    flags = 'a';
    received = existingBytes;
  }
  const stream = fs.createWriteStream(tempPath, { flags });
  try {
    for await (const chunk of response.body) {
      if (!stream.write(chunk)) await once(stream, 'drain');
      received += chunk.length;
      onProgress?.(received);
    }
    stream.end();
    await once(stream, 'finish');
  } catch (err) {
    stream.destroy();
    throw err;
  }
  return received;
}

/**
 * 下载单曲到磁盘，支持 .part 续传。返回 { path, bytes, ext }。
 */
async function saveSong(song, { signal, onProgress, tempPath } = {}) {
  await ensureDir();
  const platform = song.platform || getConfig().musicPlatform;
  const sourceSongId = String(song.sourceSongId || song.id || '');
  if (!sourceSongId) throw new Error('歌曲编号缺失');
  const temp = tempPath || path.join(downloadDir(), `.part-${crypto.randomBytes(8).toString('hex')}`);

  if (platform === 'mock') {
    const buffer = mockBuffer(song);
    await writeBuffer(temp, buffer);
    const finalPath = await uniquePath(renderFilename({ ...song, platform, sourceSongId }, 'mp3'));
    await fsp.rename(temp, finalPath);
    onProgress?.(buffer.length, buffer.length);
    return { path: finalPath, bytes: buffer.length, ext: 'mp3' };
  }

  let existing = 0;
  try { existing = (await fsp.stat(temp)).size; } catch { /* no partial */ }
  const { response, ext, contentLength } = await remote.openAudio(platform, sourceSongId, {
    signal,
    range: existing > 0 ? `bytes=${existing}-` : '',
  });
  if (signal?.aborted) {
    try { await response.body?.cancel(); } catch { /* ignore */ }
    throw new Error('已取消');
  }
  const total = response.status === 206 ? existing + contentLength : contentLength;
  let lastReport = 0;
  const bytes = await streamToFile(response, temp, existing, (received) => {
    const now = Date.now();
    if (now - lastReport > 500) {
      lastReport = now;
      onProgress?.(received, total);
    }
  });
  const finalPath = await uniquePath(renderFilename({ ...song, platform, sourceSongId }, ext));
  await fsp.rename(temp, finalPath);
  onProgress?.(bytes, total || bytes);
  return { path: finalPath, bytes, ext };
}

async function switchPlatform(task, tried = new Set()) {
  const candidates = remote.searchSources.filter((p) => p !== task.platform && !tried.has(p));
  for (const target of candidates) {
    tried.add(target);
    const result = await remote.switchSource({
      name: task.songName, singer: task.singer, durationSec: task.extra?.durationSec || 0, target,
    }).catch(() => ({ ok: false }));
    if (result.ok) {
      const extra = { ...task.extra, switchedFrom: task.platform, durationSec: result.item.durationSec || task.extra?.durationSec || 0 };
      updateDownloadSource(task.id, { platform: target, sourceSongId: result.item.id, extra });
      return { ...task, platform: target, sourceSongId: result.item.id, extra };
    }
  }
  return null;
}

async function processTask(task) {
  const cfg = getConfig();
  const controller = new AbortController();
  running.set(task.id, controller);
  const tempPath = path.join(downloadDir(), `.part-${task.id}`);
  let current = task;
  const tried = new Set([task.platform]);
  const retries = Math.max(0, Math.min(6, Number(cfg.downloadRetries ?? 3)));
  let lastError = null;

  try {
    for (let attempt = 0; attempt <= retries + (task.platform === 'mock' ? 0 : remote.searchSources.length - 1); attempt += 1) {
      if (controller.signal.aborted) throw new Error('已取消');
      try {
        const result = await saveSong(
          { name: current.songName, singer: current.singer, platform: current.platform, sourceSongId: current.sourceSongId, album: current.extra?.album || '', id: current.sourceSongId },
          {
            signal: controller.signal,
            tempPath,
            onProgress: (bytes, total) => updateDownload(current.id, { bytes, totalBytes: total || 0 }),
          },
        );
        if (controller.signal.aborted) throw new Error('已取消');
        updateDownload(current.id, { status: 'success', path: result.path, bytes: result.bytes, totalBytes: result.bytes, finishedAt: Date.now(), error: '' });
        if (current.submissionId) {
          updateSubmission(current.submissionId, { downloadOk: true, downloadError: '' });
        }
        addDownloadRecord({
          sessionDate: current.sessionDate, songName: current.songName, singer: current.singer,
          platform: current.platform, sourceSongId: current.sourceSongId, path: result.path, bytes: result.bytes,
        });
        return;
      } catch (err) {
        if (controller.signal.aborted) throw new Error('已取消');
        lastError = err;
        if (current.platform !== 'mock') {
          const switched = await switchPlatform(current, tried).catch(() => null);
          if (switched) current = switched;
          else if (attempt >= retries) break;
        }
        if (attempt < retries + remote.searchSources.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
        }
      }
    }
    throw lastError || new Error('下载失败');
  } catch (err) {
    const canceled = controller.signal.aborted || /取消/.test(err.message);
    updateDownload(current.id, {
      status: canceled ? 'canceled' : 'failed',
      error: String(err.message || err).slice(0, 300),
      finishedAt: Date.now(),
    });
    if (current.submissionId) {
      updateSubmission(current.submissionId, { downloadOk: false, downloadError: String(err.message || err).slice(0, 300) });
    }
  } finally {
    running.delete(task.id);
    if (resyncAfterCancel.has(task.id)) {
      const date = resyncAfterCancel.get(task.id);
      resyncAfterCancel.delete(task.id);
      syncSession(date);
    }
  }
}

function pump() {
  const cfg = getConfig();
  const limit = Math.max(1, Math.min(8, Number(cfg.downloadConcurrency) || 4));
  while (active < limit) {
    const task = claimDownload();
    if (!task) break;
    active += 1;
    processTask(task).finally(() => {
      active -= 1;
      pump();
    });
  }
}

function kick() {
  if (kickTimer) return;
  kickTimer = setTimeout(() => { kickTimer = null; pump(); }, 20);
  kickTimer.unref?.();
}

function enqueueSongs(songs, { sessionDate, submissionId = null, requestedBy = 'admin' } = {}) {
  let added = 0;
  for (const song of songs) {
    if (!song || !(song.sourceSongId || song.id)) continue;
    const result = enqueueDownload({
      sessionDate, submissionId: song.submissionId || submissionId, songName: song.name || song.songName || '未命名',
      singer: song.singer || '', platform: song.platform || getConfig().musicPlatform,
      sourceSongId: String(song.sourceSongId || song.id),
      extra: { album: song.album || '', durationSec: song.durationSec || 0 }, requestedBy,
    });
    if (result.added) added += 1;
  }
  kick();
  return added;
}

function enqueueSession(sessionDate, { requestedBy = 'admin' } = {}) {
  const selections = listSelections(sessionDate);
  const added = enqueueSongs(selections.map((item) => ({ ...item, submissionId: item.id, id: item.sourceSongId })), { sessionDate, requestedBy });
  return { added, total: selections.length };
}

function syncSession(sessionDate) {
  const selections = listSelections(sessionDate);
  const ids = new Set(selections.map((item) => item.id));
  const tasks = listSessionDownloads(sessionDate);
  for (const task of tasks) {
    const selected = task.submissionId ? ids.has(task.submissionId) : selections.some((item) => item.platform === task.platform && String(item.sourceSongId) === task.sourceSongId);
    if (!selected && ['waiting', 'downloading'].includes(task.status)) cancel(task.id);
    if (selected && task.status === 'canceled' && !running.has(task.id)) retryDownload(task.id);
    if (selected && running.get(task.id)?.signal.aborted) resyncAfterCancel.set(task.id, sessionDate);
  }
  return enqueueSession(sessionDate, { requestedBy: 'system' });
}

function cancel(id) {
  const controller = running.get(Number(id));
  if (controller) {
    controller.abort();
    return true;
  }
  return cancelDownload(id);
}

function retry(id) {
  const ok = retryDownload(id);
  if (ok) kick();
  return ok;
}

/** 按服务日 + 种子打包 ZIP。缺失文件会即时下载；失败项写入 errors.json。 */
async function buildSessionZip(sessionDate) {
  const selections = listSelections(sessionDate);
  const records = listDownloadRecords(sessionDate);
  const files = [];
  const manifest = [];
  const errors = [];
  const used = new Set();
  let cursor = 0;
  const workers = Array.from({ length: Math.min(4, Math.max(1, selections.length)) }, async () => {
    while (cursor < selections.length) {
      const item = selections[cursor];
      cursor += 1;
      try {
        let filePath = records.find((r) => r.songName === item.songName && r.singer === item.singer)?.path;
        if (!filePath || !fs.existsSync(filePath)) {
          const saved = await saveSong({ ...item, name: item.songName, sourceSongId: item.sourceSongId, id: item.sourceSongId }, {});
          filePath = saved.path;
        }
        let name = path.basename(filePath);
        if (used.has(name)) name = `${item.rank}-${name}`;
        used.add(name);
        const data = await fsp.readFile(filePath);
        files.push({ name, data });
        manifest.push({ rank: item.rank, name: item.songName, singer: item.singer, platform: item.platform, target: item.target, blessing: item.blessing, file: name, bytes: data.length });
      } catch (err) {
        errors.push({ rank: item.rank, name: item.songName, singer: item.singer, error: err.message });
        manifest.push({ rank: item.rank, name: item.songName, singer: item.singer, platform: item.platform, error: err.message });
      }
    }
  });
  await Promise.all(workers);
  manifest.sort((a, b) => a.rank - b.rank);
  const m3u = ['#EXTM3U', ...manifest.filter((m) => m.file).map((m) => `#EXTINF:-1,${m.singer} - ${m.name}\n${m.file}`)].join('\n');
  const csv = ['排名,歌名,歌手,平台,文件', ...manifest.map((m) => [m.rank, m.name, m.singer, m.platform, m.file || ''].map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))].join('\n');
  files.push({ name: 'manifest.json', data: Buffer.from(JSON.stringify({ sessionDate, generatedAt: new Date().toISOString(), items: manifest, errors }, null, 2)) });
  files.push({ name: 'playlist.m3u', data: Buffer.from(m3u, 'utf8') });
  files.push({ name: 'songs.csv', data: Buffer.from('\ufeff' + csv, 'utf8') });
  if (errors.length) files.push({ name: 'errors.json', data: Buffer.from(JSON.stringify(errors, null, 2)) });
  return { buffer: createZip(files), manifest, errors };
}

/** 管理端手动下载单曲：直接流式转发，不落盘。 */
async function streamSong(song, res) {
  const platform = song.platform || getConfig().musicPlatform;
  const sourceSongId = String(song.sourceSongId || song.id || '');
  if (platform === 'mock') {
    const buffer = mockBuffer(song);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(renderFilename(song, 'mp3'))}`);
    res.end(buffer);
    return;
  }
  const { response, ext } = await remote.openAudio(platform, sourceSongId, {});
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(renderFilename(song, ext))}`);
  if (response.headers.get('content-length')) res.setHeader('Content-Length', response.headers.get('content-length'));
  for await (const chunk of response.body) res.write(chunk);
  res.end();
}

function start() {
  ensureDir().catch(() => {});
  // 上次进程中断时停留在 downloading 的任务重新排队。
  const { recoverDownloads } = require('./db');
  recoverDownloads();
  kick();
}

module.exports = {
  downloadDir,
  renderFilename,
  sanitizeSegment,
  saveSong,
  enqueueSongs,
  enqueueSession,
  syncSession,
  cancel,
  retry,
  buildSessionZip,
  streamSong,
  start,
  kick,
};

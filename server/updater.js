'use strict';

/**
 * GitHub Release 更新器（参考成熟桌面应用的静默更新流程）：
 *   check -> 下载资产 -> 校验 -> 解压到 staging -> 备份 -> 覆盖代码 -> 重启
 * 只覆盖代码目录，data/、node_modules/、.git/ 永远不动；数据库结构由 migrations 自动迁移。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const { ROOT, DATA_DIR, VERSION, FLAGS } = require('./config');
const { getConfig, getMeta, setMeta } = require('./db');
const { extractTarGz } = require('./tar');
const { extractZip } = require('./unzip');

const MAX_ASSET_BYTES = 200 * 1024 * 1024;
const CODE_ENTRIES = ['server', 'views', 'web', 'scripts', 'package.json', 'package-lock.json', 'README.md'];

let applying = false;
let timer = null;

function parseVersion(value) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(value || '').trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || '' };
}

function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre > right.pre ? 1 : -1;
}

function getState() {
  try {
    return JSON.parse(getMeta('update_state', '{}')) || {};
  } catch {
    return {};
  }
}

function setState(patch) {
  const next = { ...getState(), ...patch, current: VERSION };
  setMeta('update_state', JSON.stringify(next));
  return next;
}

async function fetchWithTimeout(url, options = {}, ms = 20000) {
  const timeout = AbortSignal.timeout(ms);
  return fetch(url, { ...options, signal: timeout });
}

function selectAsset(assets) {
  const archives = (assets || []).filter((a) => /\.(zip|tar\.gz)$/i.test(a.name || ''));
  const score = (name) => {
    const n = name.toLowerCase();
    if (n.includes('tsongs')) return 0;
    if (n.includes('server')) return 1;
    if (n.includes('windows')) return 2;
    return 3;
  };
  return archives.sort((a, b) => score(a.name) - score(b.name))[0] || null;
}

async function check({ force = false } = {}) {
  const cfg = getConfig();
  if (!cfg.updateEnabled) return { ok: false, error: '自动更新未启用' };
  const repo = String(cfg.updateRepo || '').trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { ok: false, error: '更新仓库格式应为 owner/repo' };

  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `TSongsSXZ/${VERSION}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const etag = getMeta('update_etag', '');
  if (etag && !force) headers['If-None-Match'] = etag;

  let response;
  try {
    response = await fetchWithTimeout(`https://api.github.com/repos/${repo}/releases/latest`, { headers });
  } catch (err) {
    const state = setState({ error: `检查更新失败：${err.message}`, checkedAt: Date.now() });
    return { ok: false, error: state.error, state };
  }
  if (response.status === 304) return { ok: true, state: getState(), notModified: true };
  if (!response.ok) {
    const state = setState({ error: `GitHub API HTTP ${response.status}`, checkedAt: Date.now() });
    return { ok: false, error: state.error, state };
  }
  const release = await response.json();
  const nextEtag = response.headers.get('etag');
  if (nextEtag) setMeta('update_etag', nextEtag);
  const latest = String(release.tag_name || '').replace(/^v/, '');
  const asset = selectAsset(release.assets);
  const state = setState({
    checkedAt: Date.now(),
    error: '',
    latest,
    updateAvailable: Boolean(latest) && compareVersions(latest, VERSION) > 0,
    release: {
      tag: release.tag_name, name: release.name, body: String(release.body || '').slice(0, 8000),
      publishedAt: release.published_at, htmlUrl: release.html_url,
      asset: asset ? { name: asset.name, size: asset.size, url: asset.browser_download_url } : null,
      assets: (release.assets || []).filter(a => a.name === asset?.name + '.sha256')
        .map(a => ({ name: a.name, browser_download_url: a.browser_download_url })),
    },
  });
  return { ok: true, state };
}

async function downloadAsset(asset) {
  const url = new URL(asset.url);
  if (url.protocol !== 'https:') throw new Error('更新资产必须使用 HTTPS');
  if (!/(^|\.)github\.com$|(^|\.)githubusercontent\.com$/i.test(url.hostname)) throw new Error('更新资产域名不受信任');
  const response = await fetchWithTimeout(url, { headers: { 'User-Agent': `TSongsSXZ/${VERSION}` } }, 120000);
  if (!response.ok) throw new Error(`下载更新失败 HTTP ${response.status}`);
  const length = Number(response.headers.get('content-length')) || 0;
  if (length > MAX_ASSET_BYTES) throw new Error('更新包超过大小限制');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_ASSET_BYTES) throw new Error('更新包超过大小限制');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function downloadChecksum(release) {
  const shaAsset = (release.assets || []).find((a) => /\.sha256$/i.test(a.name || ''));
  if (!shaAsset) return '';
  try {
    const response = await fetchWithTimeout(shaAsset.browser_download_url, {}, 30000);
    if (!response.ok) return '';
    const text = await response.text();
    const m = /\b([0-9a-f]{64})\b/i.exec(text);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

function findPackageRoot(dir) {
  if (fs.existsSync(path.join(dir, 'server', 'index.js')) && fs.existsSync(path.join(dir, 'package.json'))) return dir;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  if (entries.length === 1) {
    const nested = path.join(dir, entries[0].name);
    if (fs.existsSync(path.join(nested, 'server', 'index.js'))) return nested;
  }
  return null;
}

async function backup() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(DATA_DIR, 'backups', stamp);
  await fsp.mkdir(dir, { recursive: true });
  for (const entry of CODE_ENTRIES) {
    const source = path.join(ROOT, entry);
    if (!fs.existsSync(source)) continue;
    await fsp.cp(source, path.join(dir, entry), { recursive: true, force: true });
  }
  return dir;
}

async function copyStaged(stagedRoot) {
  for (const entry of CODE_ENTRIES) {
    const source = path.join(stagedRoot, entry);
    if (!fs.existsSync(source)) continue;
    const target = path.join(ROOT, entry);
    await fsp.cp(source, target, { recursive: true, force: true });
  }
}

function scheduleRestart() {
  setTimeout(() => {
    const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
      cwd: ROOT, detached: true, stdio: 'ignore', env: { ...process.env, TSONGS_UPDATED: '1' },
    });
    child.unref();
    process.exit(0);
  }, 800);
}

async function apply({ restart = null } = {}) {
  if (applying) return { ok: false, error: '已有更新任务在执行' };
  applying = true;
  try {
    const cfg = getConfig();
    if (!cfg.updateEnabled) return { ok: false, error: '自动更新未启用' };
    const checked = await check({ force: true });
    if (!checked.ok) return checked;
    const state = checked.state;
    if (!state.updateAvailable || !state.release?.asset) {
      return { ok: false, error: '当前已是最新版本，或 Release 没有可用的 zip/tar.gz 资产', state };
    }
    const release = state.release;
    setState({ status: 'downloading', progress: 0 });
    const buffer = await downloadAsset(release.asset);
    const expected = await downloadChecksum(state.release);
    if (expected) {
      const actual = crypto.createHash('sha256').update(buffer).digest('hex');
      if (actual !== expected) throw new Error('更新包 SHA-256 校验失败');
    }
    setState({ status: 'extracting' });
    const workDir = path.join(DATA_DIR, 'updates', String(release.tag || 'latest').replace(/[^\w.-]/g, '_'));
    await fsp.rm(workDir, { recursive: true, force: true });
    await fsp.mkdir(workDir, { recursive: true });
    const assetName = String(release.asset.name || 'update.zip');
    const assetPath = path.join(workDir, assetName);
    await fsp.writeFile(assetPath, buffer);
    if (/\.tar\.gz$/i.test(assetName)) extractTarGz(buffer, workDir);
    else if (/\.zip$/i.test(assetName)) extractZip(buffer, workDir);
    else throw new Error('不支持的更新包格式');
    const staged = findPackageRoot(workDir);
    if (!staged) throw new Error('更新包结构不正确（缺少 server/index.js）');

    setState({ status: 'backing_up' });
    const backupDir = await backup();
    setState({ status: 'applying', backupDir });
    await copyStaged(staged);
    setState({ status: 'applied', appliedAt: Date.now(), latest: release.tag, restartRequired: true });

    const shouldRestart = restart === null ? Boolean(cfg.autoUpdate || FLAGS.autoRestart) : Boolean(restart);
    if (shouldRestart) {
      setState({ status: 'restarting' });
      scheduleRestart();
    }
    return { ok: true, state: getState(), restarting: shouldRestart, backupDir };
  } catch (err) {
    const state = setState({ status: 'failed', error: String(err.message || err), failedAt: Date.now() });
    return { ok: false, error: state.error, state };
  } finally {
    applying = false;
  }
}

async function autoTick() {
  const cfg = getConfig();
  if (!cfg.updateEnabled || !cfg.autoUpdate) return;
  const result = await check().catch(() => null);
  if (result?.ok && result.state?.updateAvailable) {
    await apply({ restart: true }).catch(() => {});
  }
}

function startScheduler() {
  if (timer) return;
  timer = setInterval(() => { autoTick().catch(() => {}); }, 6 * 3600_000);
  timer.unref?.();
  setTimeout(() => { autoTick().catch(() => {}); }, 60_000).unref?.();
}

module.exports = { compareVersions, getState, check, apply, startScheduler, autoTick };

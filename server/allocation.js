'use strict';

const crypto = require('node:crypto');
const { normalizeText, findExclusion } = require('./risk');

const VERSION = 'sort-2026-12-v2';
const GRADES = ['高一', '高二', '高三'];
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const songId = (name, singer) => hash(JSON.stringify([normalizeText(singer), normalizeText(name)]));
const day = (s) => Math.floor(Date.parse(`${s}T00:00:00Z`) / 86400000);
const artists = (s) => String(s || '').split(/\s*(?:\/|、|&|feat\.?|ft\.?|与|和)\s*/i).map(normalizeText).filter(Boolean);
const esc = (v) => String(v === '' || v == null ? '-' : v).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');

function allocate({ submissions = [], publications = [], date, seed, isBlacklisted = () => false, existing = [], replacement = false, limit = 6 }) {
  if (!date || !Number.isFinite(day(date))) throw new Error('排播日期无效');
  if (!seed) throw new Error('公开种子不能为空');
  const groups = new Map();
  for (const row of submissions) {
    const d = row.sessionDate || row.session_date;
    if (!d || d > date || !normalizeText(row.songName || row.song_name)) continue;
    const id = songId(row.songName || row.song_name, row.singer);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  const played = new Map();
  for (const publication of publications) {
    if (publication.date >= date) continue;
    for (const item of publication.items || []) {
      const id = songId(item.songName || item.song_name, item.singer);
      if (!played.has(id) || played.get(id) < publication.date) played.set(id, publication.date);
    }
  }
  const candidates = [];
  for (const [id, rows] of groups) {
    rows.sort((a, b) => String(a.sessionDate || a.session_date).localeCompare(String(b.sessionDate || b.session_date)) || Number(a.id) - Number(b.id));
    const recent = rows.filter((r) => day(date) - day(r.sessionDate || r.session_date) < 30);
    if (!recent.length) continue;
    // 活跃间隔达到 30 天后重新计起。
    let start = 0;
    for (let i = 1; i < rows.length; i++) if (day(rows[i].sessionDate || rows[i].session_date) - day(rows[i - 1].sessionDate || rows[i - 1].session_date) >= 30) start = i;
    const active = rows.slice(start);
    const firstDate = active[0].sessionDate || active[0].session_date;
    const lastPlayed = played.get(id) || '';
    if (lastPlayed && day(date) - day(lastPlayed) <= 7) continue;
    const valid = active.filter((r) => !isBlacklisted(r.singer, r.songName || r.song_name) && !findExclusion(`${r.target || ''} ${r.blessing || ''}`));
    if (!valid.length) continue;
    const today = valid.filter((r) => (r.sessionDate || r.session_date) === date);
    const representative = today[0] || valid[valid.length - 1];
    const users = new Set(today.map((r) => r.uidHash || r.uid_hash || r.uid || `row-${r.id}`));
    const grade = active.find((r) => GRADES.includes(r.grade))?.grade || '未知';
    const base = lastPlayed > firstDate ? lastPlayed : firstDate;
    candidates.push({ songId: id, name: normalizeText(representative.songName || representative.song_name), singer: normalizeText(representative.singer), grade, lastPlayed, firstDate, cToday: users.size, d: day(date) - day(base), cooldown: '活跃', source: today.length ? '当天投稿' : '近30天活跃', row: representative, artistKeys: artists(representative.singer) });
  }
  candidates.sort((a, b) => a.songId < b.songId ? -1 : a.songId > b.songId ? 1 : 0);
  const list = candidates.map((c, i) => ({ id: i + 1, songId: c.songId, name: c.name, singer: c.singer, grade: c.grade, lastPlayed: c.lastPlayed, firstDate: c.firstDate, cToday: c.cToday, d: c.d, cooldown: c.cooldown, source: c.source }));
  const encoded = list.map((c) => [c.id, c.songId, c.name, c.singer, c.grade, c.lastPlayed, c.firstDate, c.cToday, c.d, c.cooldown, c.source].map(esc).join('|')).join('\n');
  const listHash = hash(encoded);
  const finalSeed = hash(`${seed}|${listHash}|${date}|${VERSION}`);
  const randomKey = (c, layer) => hash(`${finalSeed}|${layer}|${c.songId}`).slice(0, 16);
  const waiting = candidates.filter((c) => c.d >= 3).length;
  const k = waiting <= 7 ? 1 : waiting <= 14 ? 2 : 3;
  const usedArtists = new Set(existing.flatMap((item) => artists(item.singer)));
  const picked = [];
  const skipped = [];
  const usedSongs = new Set(existing.map((item) => songId(item.songName || item.song_name, item.singer)));
  const remaining = new Set(candidates.filter((c) => !usedSongs.has(c.songId)));
  function choose(layer, predicate, compare) {
    const ordered = [...remaining].filter(predicate).sort((a, b) => compare(a, b) || randomKey(a, layer).localeCompare(randomKey(b, layer)) || a.songId.localeCompare(b.songId));
    for (const c of ordered) {
      if (c.artistKeys.some((artist) => usedArtists.has(artist))) { skipped.push({ layer, songId: c.songId, reason: '歌手已使用' }); continue; }
      remaining.delete(c);
      c.artistKeys.forEach((artist) => usedArtists.add(artist));
      picked.push({ ...c.row, songId: c.songId, grade: c.grade, layer, d: c.d, cToday: c.cToday, randomHex: randomKey(c, layer), rank: picked.length + 1, adminPicked: false, weight: 0 });
      return true;
    }
    return false;
  }
  if (!replacement) {
    for (let i = 0; i < k; i++) choose('等待轮转', (c) => c.d >= 3, (a, b) => b.d - a.d);
    for (const grade of GRADES) if (!picked.some((p) => p.grade === grade)) choose('年级覆盖', (c) => c.grade === grade, () => 0);
    if (waiting <= 14) choose('热门直通', () => true, (a, b) => b.cToday - a.cToday);
    if (waiting <= 7) choose('全池随机', () => true, () => 0);
  }
  const gradeCount = (grade) => [...existing, ...picked].filter((p) => (p.grade || '未知') === grade).length;
  const targetLimit = replacement ? 1 : Math.max(1, Math.min(50, Math.floor(Number(limit) || 6)));
  while (picked.length < targetLimit && choose('补满池', () => true, (a, b) => gradeCount(a.grade) - gradeCount(b.grade))) {}
  return { items: picked, totalDurationSec: picked.reduce((sum, p) => sum + (Number(p.durationSec || p.duration_sec) || 180), 0), eligibleCount: candidates.length, candidates: list, listHash, encoded, finalSeed, version: VERSION, date, seed, waiting, k, expectedWaitDays: Math.ceil(waiting / k), skipped };
}

module.exports = { allocate, songId, VERSION };

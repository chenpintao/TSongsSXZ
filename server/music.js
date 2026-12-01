'use strict';

const { cacheGet, cacheSet, getConfig } = require('./db');
const { cpLen, normalizeText } = require('./risk');

const MOCK_SONGS = [
  { id: 'm001', name: '起风了', singer: '买辣椒也用券', platform: 'mock', durationSec: 325, album: '起风了' },
  { id: 'm002', name: '晴天', singer: '周杰伦', platform: 'mock', durationSec: 269, album: '叶惠美' },
  { id: 'm003', name: '夜空中最亮的星', singer: '逃跑计划', platform: 'mock', durationSec: 252, album: '世界' },
  { id: 'm004', name: '同桌的你', singer: '老狼', platform: 'mock', durationSec: 281, album: '校园民谣' },
  { id: 'm005', name: '凤凰花开的路口', singer: '林志炫', platform: 'mock', durationSec: 274, album: '毕业季' },
  { id: 'm006', name: '朋友', singer: '周华健', platform: 'mock', durationSec: 272, album: '朋友' },
  { id: 'm007', name: '光阴的故事', singer: '罗大佑', platform: 'mock', durationSec: 226, album: '光阴的故事' },
  { id: 'm008', name: '追梦赤子心', singer: 'GALA', platform: 'mock', durationSec: 304, album: '追梦赤子心' },
  { id: 'm009', name: '倔强', singer: '五月天', platform: 'mock', durationSec: 254, album: '神的孩子都在跳舞' },
  { id: 'm010', name: '隐形的翅膀', singer: '张韶涵', platform: 'mock', durationSec: 240, album: '潘朵拉' },
  { id: 'm011', name: 'best friend', singer: '未知歌手', platform: 'mock', durationSec: 210, album: '合集' },
  { id: 'm012', name: '明天会更好', singer: '群星', platform: 'mock', durationSec: 301, album: '明天会更好' },
  { id: 'm013', name: '稻香', singer: '周杰伦', platform: 'mock', durationSec: 223, album: '魔杰座' },
  { id: 'm014', name: '小幸运', singer: '田馥甄', platform: 'mock', durationSec: 275, album: '我的少女时代' },
  { id: 'm015', name: '成都', singer: '赵雷', platform: 'mock', durationSec: 329, album: '无法长大' },
  { id: 'm016', name: '匆匆那年', singer: '王菲', platform: 'mock', durationSec: 289, album: '匆匆那年' },
  { id: 'm017', name: 'say something', singer: 'A Great Big World', platform: 'mock', durationSec: 228, album: 'Is There Anybody Out There?' },
  { id: 'm018', name: 'BAD_DOWNLOAD_TEST', singer: '测试', platform: 'mock', durationSec: 180, album: '测试' },
];

function searchMock(query, limit = 12) {
  const q = normalizeText(query);
  const items = MOCK_SONGS.filter((s) => {
    if (!q) return true;
    return normalizeText(s.name).includes(q) || normalizeText(s.singer).includes(q);
  });
  return items.slice(0, limit).map((s) => ({ ...s }));
}

function validateQuery(query) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: '请输入歌名或歌手' };
  if (cpLen(q) > 30) return { ok: false, error: '搜索词过长，请按歌名或歌手搜索（禁止歌词搜索）' };
  if (/歌词|lyrics|下一句|副歌|完整歌词/i.test(q)) {
    return { ok: false, error: '禁止歌词搜索，请使用歌名或歌手' };
  }
  return { ok: true, q };
}

const remote = require('./music-source');

async function search(query) {
  const v = validateQuery(query);
  if (!v.ok) return { ok: false, error: v.error };
  const cfg = getConfig();
  const key = `music:search:${cfg.musicPlatform}:${normalizeText(v.q)}`;
  const cached = cacheGet(key);
  if (cached) return { ok: true, items: cached, cached: true };

  let items;
  try {
    if (cfg.musicPlatform === 'mock') items = searchMock(v.q);
    else if (!remote.sources.includes(cfg.musicPlatform)) {
      return { ok: false, status: 503, error: '音乐源未配置，请联系管理员' };
    } else items = await remote.search(cfg.musicPlatform, v.q);
  } catch {
    return { ok: false, status: 502, error: '音乐源暂不可用，请稍后再试' };
  }
  cacheSet(key, items, 5 * 60 * 1000);
  return { ok: true, items, cached: false };
}

async function testDownload(song) {
  if (song?.platform && song.platform !== getConfig().musicPlatform) {
    return { ok: false, error: '音乐源已切换，请重新搜索' };
  }
  return downloadBuffer({ ...song, platform: song?.platform || getConfig().musicPlatform });
}

async function downloadBuffer(song) {
  if (!song || !song.id) return { ok: false, error: '歌曲信息缺失' };
  const name = `${song.singer} - ${song.name}`.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
  if (song.platform !== 'mock') {
    if (!remote.sources.includes(song.platform) || !/^[\w-]{1,180}$/.test(String(song.id))) {
      return { ok: false, error: '音乐源或歌曲编号无效' };
    }
    try {
      const { buffer, ext } = await remote.audio(song.platform, song.id);
      return { ok: true, filename: `${name}.${ext}`, buffer };
    } catch {
      return { ok: false, error: '该歌曲无法下载，请更换歌曲或稍后重试' };
    }
  }
  if (String(song.id).includes('BAD')) return { ok: false, error: '下载测试失败，请更换歌曲' };
  // MVP 生成一段可下载的占位 MP3 帧数据；接入真实平台后替换为上游响应 buffer。
  const header = Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00TSongsSXZ mock audio', 'binary');
  const frame = Buffer.alloc(4096, 0x00);
  return { ok: true, filename: `${name}.mp3`, buffer: Buffer.concat([header, frame]) };
}

module.exports = {
  MOCK_SONGS,
  searchMock,
  validateQuery,
  search,
  testDownload,
  downloadBuffer,
};

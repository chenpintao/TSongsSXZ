'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { selectPlaylist } = require('../server/algorithm');
const { computeK } = require('../server/risk');

const now = new Date('2026-12-01T10:00:00+08:00');

function row(id, overrides = {}) {
  return {
    id,
    date: '2026-12-01',
    uid: `u${id}`,
    song_name: '晴天',
    singer: '周杰伦',
    platform: 'netease',
    duration_sec: 200,
    target: '同桌',
    blessing: '生日快乐，愿一切都好',
    credit: 80,
    src_credit: 1,
    submitted_at: now.getTime() - 3600 * 1000,
    admin_picked: 0,
    status: 'pending',
    ...overrides,
  };
}

test('单条有效记录可被抽中', () => {
  const result = selectPlaylist({
    submissions: [row(1)],
    config: { minSongs: 1, maxSongs: 1 },
    now,
    random: () => 0.1,
  });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, 1);
  assert.ok(result.items[0].weight > 0);
});

test('黑名单歌曲被排除', () => {
  const result = selectPlaylist({
    submissions: [row(1)],
    config: { minSongs: 1, maxSongs: 1 },
    now,
    random: () => 0.1,
    isBlacklisted: (singer, name) => singer === '周杰伦' && name === '晴天',
  });
  assert.equal(result.items.length, 0);
});

test('排除词使权重为0', () => {
  const result = selectPlaylist({
    submissions: [row(1, { blessing: '去死吧' })],
    config: { minSongs: 1, maxSongs: 1 },
    now,
    random: () => 0.1,
  });
  assert.equal(result.items.length, 0);
});

test('不允许同歌重复时同歌名只抽一首', () => {
  const result = selectPlaylist({
    submissions: [row(1), row(2, { uid: 'u2', blessing: '毕业快乐' })],
    config: { minSongs: 2, maxSongs: 2, allowSameSong: false },
    now,
    random: () => 0,
  });
  assert.equal(result.items.length, 1);
});

test('允许同歌重复时后续同歌权重乘以0.25', () => {
  const result = selectPlaylist({
    submissions: [row(1), row(2, { uid: 'u2', blessing: '毕业快乐' })],
    config: { minSongs: 2, maxSongs: 2, allowSameSong: true },
    now,
    random: () => 0,
  });
  assert.equal(result.items.length, 2);
  assert.ok(result.items[1].weight < result.items[0].weight);
});

test('管理员选择强制入列且排在最前', () => {
  const result = selectPlaylist({
    submissions: [row(1), row(2, { uid: 'u2' }), row(3, { uid: 'u3', admin_picked: 1 })],
    config: { minSongs: 3, maxSongs: 3, allowSameSong: true },
    now,
    random: () => 0,
  });
  assert.equal(result.items.length, 3);
  assert.equal(result.items[0].id, 3);
  assert.equal(result.items[0].adminPicked, true);
});

test('天天开心权重最低但仍可参与', () => {
  const low = computeK('', '天天开心').K;
  const normal = computeK('', '生日快乐').K;
  assert.ok(low > 0);
  assert.ok(low <= 0.05);
  assert.ok(normal > low);
});

test('信用分低于60直接剔除', () => {
  const result = selectPlaylist({
    submissions: [row(1, { credit: 59 })],
    config: { minSongs: 1, maxSongs: 1 },
    now,
    random: () => 0.1,
  });
  assert.equal(result.items.length, 0);
});

test('同 uid 后续条目按 U=1/(1+0.5h) 降权', () => {
  const result = selectPlaylist({
    submissions: [
      row(1, { uid: 'same', song_name: 'A' }),
      row(2, { uid: 'same', song_name: 'B' }),
      row(3, { uid: 'same', song_name: 'C' }),
    ],
    config: { dailySongs: 3, allowSameSong: true },
    now,
    random: () => 0,
  });
  assert.equal(result.items.length, 3);
  assert.equal(result.items[0].U, 1);
  assert.ok(Math.abs(result.items[1].U - 2 / 3) < 1e-9);
  assert.ok(Math.abs(result.items[2].U - 0.5) < 1e-9);
  assert.ok(result.items[2].weight < result.items[1].weight);
});

test('随机公平项 R 固定落在 [0.8, 1.2]', () => {
  const result = selectPlaylist({
    submissions: [row(1), row(2, { uid: 'u2', song_name: 'B' })],
    config: { dailySongs: 2 },
    now,
    random: () => 0.999,
  });
  for (const item of result.items) {
    assert.ok(item.R >= 0.8 && item.R <= 1.2);
  }
});

test('最多抽取 8 轮', () => {
  const rows = Array.from({ length: 12 }, (_, i) => row(i + 1, { uid: `u${i + 1}`, song_name: `S${i + 1}` }));
  const result = selectPlaylist({
    submissions: rows,
    config: { dailySongs: 20 },
    now,
    random: () => 0.3,
  });
  assert.equal(result.items.length, 8);
});

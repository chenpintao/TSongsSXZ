'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { allocate } = require('../server/allocation');

function row(id, name, singer, date, grade = '高一', uid = `u${id}`) {
  return { id, songName: name, singer, sessionDate: date, grade, uid };
}
const run = (submissions, extra = {}) => allocate({ submissions, date: '2026-12-10', seed: 'public', ...extra });

test('同歌手同名合并，不同歌手同名区分，人数去重且固定种子复算', () => {
  const rows = [row(1, '晴天', '甲', '2026-12-10', '高一', 'u1'), row(2, '晴天', '乙', '2026-12-10', '高二', 'u1'), row(3, '晴天', '乙', '2026-12-10', '高二', 'u2'), row(4, '雨天', '甲', '2026-12-10', '高三')];
  const a = run(rows);
  assert.equal(a.candidates.length, 3);
  assert.equal(a.candidates.find(c => c.name === '晴天' && c.singer === '乙').cToday, 2);
  assert.equal(a.items.length, 2);
  assert.deepEqual(a, run(rows));
});

test('等待轮转、活跃池、播放冷却及活跃中断', () => {
  const rows = [row(1, '等待', '甲', '2026-12-01'), row(2, '冷却', '乙', '2026-12-09'), row(3, '过期', '丙', '2026-10-01'), row(4, '重返', '丁', '2026-10-01'), row(5, '重返', '丁', '2026-12-10')];
  const result = run(rows, { publications: [{ date: '2026-12-05', items: [{ songName: '冷却', singer: '乙' }] }] });
  assert.equal(result.items[0].songName, '等待');
  assert.equal(result.items[0].layer, '等待轮转');
  assert.equal(result.candidates.find(c => c.name === '重返').d, 0);
  assert.equal(result.candidates.length, 2);
});

test('合作歌手重复时跳过且补满不突破六首', () => {
  const rows = Array.from({ length: 9 }, (_, i) => row(i + 1, `歌曲${i}`, i === 1 ? '甲 & 乙' : i === 0 ? '甲' : `歌手${i}`, '2026-12-10', ['高一', '高二', '高三'][i % 3]));
  const result = run(rows);
  assert.equal(result.items.length, 6);
  assert.ok(!(result.items.some(i => i.singer === '甲') && result.items.some(i => i.singer === '甲 & 乙')));
});

test('limit follows the configured daily song count', () => {
  const rows = Array.from({ length: 9 }, (_, i) => row(i + 1, `限量${i}`, `限量歌手${i}`, '2026-12-10'));
  const result = run(rows, { limit: 8 });
  assert.equal(result.items.length, 8);
});

test('补抽沿用现有歌单，按年级补满且排除同歌和合作歌手', () => {
  const existing = [row(20, '已选', '甲 / 乙', '2026-12-10', '高一')];
  const rows = [row(1, '已选', '甲 / 乙', '2026-12-10', '高二'), row(2, '冲突', '乙', '2026-12-10', '高二'), row(3, '高一曲', '丙', '2026-12-10', '高一'), row(4, '高二曲', '丁', '2026-12-10', '高二')];
  const result = run(rows, { existing, replacement: true });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].songName, '高二曲');
  assert.equal(result.items[0].layer, '补满池');
  assert.deepEqual(result, run(rows, { existing, replacement: true }));
});

test('黑名单与冷却只影响对应歌手的同名歌曲', () => {
  const rows = [row(1, '同名', '甲', '2026-12-10'), row(2, '同名', '乙', '2026-12-10'), row(3, '同名', '丙', '2026-12-10')];
  const result = run(rows, { isBlacklisted: (singer, name) => singer === '甲' && name === '同名', publications: [{ date: '2026-12-05', items: [{ songName: '同名', singer: '乙' }] }] });
  assert.deepEqual(result.candidates.map(c => c.singer), ['丙']);
});

test('补抽候选均与已有歌手冲突时不补', () => {
  const result = run([row(1, '候选', '甲', '2026-12-10')], { existing: [row(2, '已选', '甲', '2026-12-10')], replacement: true });
  assert.equal(result.items.length, 0);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.TSONGS_DB = ':memory:';
process.env.TSONGS_MASTER_KEY = 'cd'.repeat(32);
const db = require('../server/db');
test('pending download stays null and selection sees candidates beyond page 200', () => {
  for (let i = 0; i < 205; i++) {
    db.insertSubmission({ sessionDate: '2026-12-02', uidHash: 'hash-' + i, uid: 'student-' + i,
      songName: 'Song ' + i, singer: 'Artist', platform: 'netease', downloadOk: null });
  }
  assert.equal(db.listSubmissions({ sessionDate: '2026-12-02', pageSize: 200 }).items.length, 200);
  const all = db.listSessionCandidates('2026-12-02');
  assert.equal(all.length, 205);
  assert.equal(all[0].downloadOk, null);
  db.updateSubmission(all[0].id, { adminRemoved: true });
  assert.equal(db.listSessionCandidates('2026-12-02').length, 204);
});
test('sensitive scalar and per-source configuration round trip', () => {
  const cfg = db.setConfig({ musicDlToken: 'local-test-token', sources: { qq: { cookie: 'local-test-cookie', token: '' } } });
  assert.equal(cfg.musicDlToken, 'local-test-token');
  assert.equal(cfg.sources.qq.cookie, 'local-test-cookie');
});
test('blacklist matches normalized singer and title together', () => {
  db.addBlacklist('甲', '同名！');
  assert.equal(db.isBlacklisted('甲', '同名'), true);
  assert.equal(db.isBlacklisted('乙', '同名！'), false);
});

test('grade preferences and notice reads persist per user and notice version', () => {
  db.setUserGrade('user-a', '高一');
  assert.equal(db.getUserGrade('user-a'), '高一');
  assert.equal(db.getUserGrade('user-b'), '');
  db.setUserGrade('user-a', '高二');
  assert.equal(db.getUserGrade('user-a'), '高二');
  const notice = db.createNotice({ title: '通知', content: '内容' });
  db.markNoticesRead('user-a', [{ id: notice.id, updatedAt: notice.updatedAt }]);
  assert.equal(db.getNoticeReads('user-a').get(notice.id), notice.updatedAt);
  assert.equal(db.getNoticeReads('user-b').has(notice.id), false);
  const updated = db.updateNotice(notice.id, { content: '新内容' });
  assert.notEqual(db.getNoticeReads('user-a').get(notice.id), updated.updatedAt);
  db.markNoticesRead('user-a', [{ id: notice.id, updatedAt: notice.updatedAt }]);
  assert.notEqual(db.getNoticeReads('user-a').get(notice.id), updated.updatedAt);
  db.markNoticesRead('user-a', [{ id: notice.id, updatedAt: updated.updatedAt }]);
  assert.equal(db.getNoticeReads('user-a').get(notice.id), updated.updatedAt);
});

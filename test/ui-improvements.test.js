'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function page(name) {
  return fs.readFileSync(path.join(__dirname, '..', 'views', name), 'utf8');
}

test('页面内联脚本语法正确', () => {
  for (const name of ['song.html', 'admin.html']) {
    const html = page(name);
    for (const match of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)) {
      if (match[1].trim()) new vm.Script(match[1], { filename: name });
    }
  }
});

test('搜索过期结果保护和状态轮询保护存在', () => {
  const html = page('song.html');
  assert.match(html, /function scheduleSearch\(\)\s*\{[\s\S]*?searchSeq\+\+/);
  assert.match(html, /if \(seq !== searchSeq\) return/);
  assert.match(html, /if \(statusLoading\) return/);
  assert.match(html, /visibilitychange/);
  assert.match(html, /id="searchRetry"/);
});

test('爱听和管理摘要保留可访问操作', () => {
  const song = page('song.html');
  const admin = page('admin.html');
  assert.match(song, /aria-pressed/);
  assert.match(song, /prefers-reduced-motion/);
  assert.match(admin, /id="overviewPublication"/);
  assert.match(admin, /id="overviewDownloads"/);
});

test('设置页提供已接入的托管音质和平台凭据', () => {
  const admin = page('admin.html');
  assert.doesNotMatch(admin, /id="(?:cfgQuality|cfgLossless|sourceRows)"/);
  assert.doesNotMatch(admin, /preferLossless:|sources: sources/);
  for (const id of ['cfgAudioQuality', 'managedCookie', 'managedMusicStart', 'cfgPlatform', 'cfgDlConcurrency', 'cfgDlRetries', 'cfgFilename', 'cfgDownloadDir', 'cfgMusicDlBase', 'cfgMusicDlToken', 'musicTestResults']) {
    assert.match(admin, new RegExp('id="' + id + '"'));
  }
  assert.match(admin, /\.music-test-form\{grid-template-columns:1fr\}/);
});

test('下载队列和设置页提供操作保护', () => {
  const admin = page('admin.html');
  for (const id of ['dlFilter', 'dlRetryFailed', 'dlPrev', 'dlNext']) assert.match(admin, new RegExp('id="' + id + '"'));
  assert.match(admin, /Promise\.allSettled/);
  assert.match(admin, /beforeunload/);
  assert.match(admin, /function validTime\(/);
  assert.match(admin, /function validNumber\(/);
  assert.match(admin, /settingsSaving/);
});

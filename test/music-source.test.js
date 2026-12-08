'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const music = require('../server/music-source');
const direct = require('../server/music-direct');

process.env.MUSIC_API_BASE_URL = 'http://127.0.0.1:8000/__nova__/api/music';

test('aggregate searches four sources, ranks and merges same singer and title', async () => {
  const called = [];
  const result = await music.searchAll('周杰伦', { fetcher: async (url) => {
    const src = url.searchParams.get('src');
    called.push(src);
    return Response.json({ ok: true, list: src === 'netease'
      ? [{ id: '1', title: '别的歌', artist: '别的歌手' }, { id: '2', title: '晴天', artist: '周杰伦' }]
      : [{ id: src, title: '晴天', artist: '周杰伦' }] });
  } });
  assert.deepEqual(called.sort(), ['kugou', 'kuwo', 'netease', 'qq']);
  assert.equal(result.items[0].name, '晴天');
  assert.equal(result.items[0].platforms.length, 4);
  assert.equal(result.items.length, 2);
});

test('KuGou direct search uses the working HTTPS endpoint and maps results', async () => {
  const items = await direct.search('kugou', '晴天', async url => {
    assert.equal(url.hostname, 'mobiles.kugou.com');
    assert.equal(url.searchParams.get('keyword'), '晴天');
    return Response.json({ data: { info: [{ hash: 'abc', songname: '晴天', singername: '歌手', album_name: '专辑', duration: 269 }] } });
  });
  assert.deepEqual(items, [{ id: 'abc', title: '晴天', artist: '歌手', album: '专辑', duration: 269 }]);
});

test('maps NovaCore search results and encodes the keyword', async () => {
  const items = await music.search('qq', '歌 & 曲', async url => {
    assert.equal(url.pathname, '/__nova__/api/music/search');
    assert.equal(url.searchParams.get('kw'), '歌 & 曲');
    return Response.json({ ok: true, list: [{ id: 123, title: '歌', artist: '歌手', duration: 99 }] });
  });
  assert.deepEqual(items, [{ id: '123', name: '歌', singer: '歌手', album: '', durationSec: 99, platform: 'qq' }]);
});

test('requests downloadable audio and rejects a non-audio response', async () => {
  const audio = await music.audio('kuwo', 'MUSIC_123', async url => {
    assert.equal(url.searchParams.get('dl'), '1');
    return new Response('ID3', { headers: { 'content-type': 'audio/mpeg' } });
  });
  assert.equal(audio.ext, 'mp3');
  assert.equal(audio.buffer.toString(), 'ID3');
  await assert.rejects(music.audio('qq', '123', async () => Response.json({ error: 'unavailable' })));
});

test('go-music-api search and streaming use the upstream REST protocol', async () => {
  process.env.GO_MUSIC_API_BASE_URL = 'http://127.0.0.1:8080';
  try {
    const items = await music.search('qq', '歌 & 曲', async url => {
      assert.equal(url.pathname, '/api/v1/music/search');
      assert.equal(url.searchParams.get('q'), '歌 & 曲');
      assert.equal(url.searchParams.get('sources'), 'qq');
      return Response.json({ code: 200, data: { type: 'song', songs: [{ id: '123', name: '歌', artist: '歌手', duration: 99 }] } });
    });
    assert.deepEqual(items, [{ id: '123', name: '歌', singer: '歌手', album: '', durationSec: 99, platform: 'qq' }]);
    const { response, ext } = await music.openAudio('qq', '123', { range: 'bytes=2-', fetcher: async (url, options) => {
      assert.equal(url.pathname, '/api/v1/music/stream');
      assert.equal(url.searchParams.get('source'), 'qq');
      assert.equal(options.headers.Range, 'bytes=2-');
      return new Response('audio', { status: 206, headers: { 'content-type': 'audio/flac' } });
    } });
    assert.equal(ext, 'flac');
    assert.equal(await response.text(), 'audio');
    const probe = await music.inspect('joox', 'abc+def/==', { fetcher: async (url) => {
      assert.equal(url.searchParams.get('id'), 'abc+def/==');
      return new Response('x', { status: 206, headers: { 'content-type': 'audio/mpeg', 'content-range': 'bytes 0-0/1234567', 'content-length': '1' } });
    } });
    assert.equal(probe.contentLength, 1234567);
    assert.equal(probe.previewOnly, false);
    await assert.rejects(music.search('qq', 'x', async () => Response.json({ code: 500 })));
    await assert.rejects(music.openAudio('qq', '123', { fetcher: async () => Response.json({ error: 'failed' }) }));
  } finally {
    delete process.env.GO_MUSIC_API_BASE_URL;
  }
});

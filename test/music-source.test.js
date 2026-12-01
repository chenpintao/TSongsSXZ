'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const music = require('../server/music-source');

process.env.MUSIC_API_BASE_URL = 'http://127.0.0.1:8000/__nova__/api/music';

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

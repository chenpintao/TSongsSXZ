'use strict';

const meting = ['https://api.qijieya.cn/meting/', 'https://api.injahow.cn/meting/'];

function get(base, params, fetcher, headers, redirect = 'follow', signal) {
  const url = new URL(base);
  url.search = new URLSearchParams(params);
  const timeout = AbortSignal.timeout(12000);
  return fetcher(url, { headers, redirect, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
}

async function json(base, params, fetcher, headers) {
  const res = await get(base, params, fetcher, headers);
  if (!res.ok) throw new Error(`Music provider HTTP ${res.status}`);
  return res.json();
}

const artists = list => (list || []).map(item => item.name).filter(Boolean).join('/');
const joox = 'https://apicx.asia/api/joox_music';

async function jooxRequest(params, fetcher) {
  const token = process.env.JOOX_TOKEN;
  if (!token) throw new Error('JOOX_TOKEN is missing');
  const result = await json(joox, { ...params, token, br: 4 }, fetcher);
  if (result.code !== 200) throw new Error('JOOX request failed');
  return result.data;
}

async function search(src, kw, fetcher) {
  const limit = 12;
  if (src === 'netease') {
    const data = await json('https://music.163.com/api/search/get', { s: kw, type: 1, limit, offset: 0 }, fetcher, { Referer: 'https://music.163.com/' });
    if (data.code !== 200) throw new Error('NetEase search failed');
    return (data.result?.songs || []).map(s => ({ id: s.id, title: s.name, artist: artists(s.artists || s.ar), album: (s.album || s.al)?.name, duration: Math.floor((s.duration || s.dt || 0) / 1000) }));
  }
  if (src === 'qq') {
    const data = await json('https://c.y.qq.com/soso/fcgi-bin/client_search_cp', { format: 'json', p: 1, n: limit, w: kw, aggr: 1, cr: 1, new_json: 1 }, fetcher, { Referer: 'https://y.qq.com/' });
    if (!data.data?.song) throw new Error('QQ search failed');
    return (data.data.song.list || []).map(s => ({ id: s.mid, title: s.name || s.title, artist: artists(s.singer), album: s.album?.name || s.album?.title, duration: s.interval }));
  }
  if (src === 'kugou') {
    const data = await json('https://mobilecdn.kugou.com/api/v3/search/song', { keyword: kw, page: 1, pagesize: limit, api_ver: 1, area_code: 1, plat: 2, version: 8990 }, fetcher, { 'User-Agent': 'IPhone-8990-searchSong' });
    if (!data.data) throw new Error('KuGou search failed');
    return (data.data.info || []).map(s => ({ id: s.hash, title: s.songname || s.filename, artist: s.singername, album: s.album_name, duration: s.duration }));
  }
  if (src === 'kuwo') {
    const home = await fetcher('https://www.kuwo.cn/', { signal: AbortSignal.timeout(10000) });
    const cookie = home.headers.getSetCookie().map(value => value.split(';')[0]).find(value => value.startsWith('kw_token='));
    await home.body?.cancel();
    if (!cookie) throw new Error('Kuwo token unavailable');
    const data = await json('https://www.kuwo.cn/api/www/search/searchMusicBykeyWord', { key: kw, pn: 1, rn: limit, httpsStatus: 1 }, fetcher, { Cookie: cookie, csrf: cookie.slice(9), Referer: 'https://www.kuwo.cn/' });
    if (!Array.isArray(data.data?.list)) throw new Error('Kuwo search failed');
    return data.data.list.filter(s => s.rid != null).map(s => ({ id: `MUSIC_${s.rid}`, title: s.name, artist: s.artist, album: s.album, duration: s.duration }));
  }
  if (src === 'joox') {
    const data = await jooxRequest({ msg: kw }, fetcher);
    return (data?.songs || []).slice(0, limit).map((s, i) => ({ id: `${i + 1}-${Buffer.from(kw).toString('base64url')}`, title: s['歌曲名称'], artist: s['歌手'], album: s['专辑'] }));
  }
  throw new Error('Unknown music provider');
}

async function* audio(src, id, fetcher, range = '', signal) {
  const headers = range ? { Range: range } : {};
  if (src === 'joox') {
    const match = /^([1-9]|1[0-2])-([\w-]+)$/.exec(id);
    if (!match) throw new Error('Invalid JOOX id');
    const kw = Buffer.from(match[2], 'base64url').toString('utf8');
    const data = await jooxRequest({ msg: kw, n: match[1] }, fetcher);
    for (const value of new Set(Object.values(data?.['播放链接'] || {}))) {
      if (typeof value !== 'string') continue;
      let url;
      try { url = new URL(value); } catch { continue; }
      if (url.protocol !== 'https:' || !/(^|\.)joox\.com$/i.test(url.hostname) || url.username || url.password || url.port) continue;
      const timeout = AbortSignal.timeout(15000);
      try { yield await fetcher(url, { headers, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout }); } catch { /* try next link */ }
    }
    return;
  }
  for (const base of meting) {
    try {
      yield await get(base, { server: src === 'qq' ? 'tencent' : src, type: 'url', id: src === 'kuwo' ? id.replace(/^MUSIC_/, '') : id }, fetcher, headers, 'follow', signal);
    } catch { /* try backup provider */ }
  }
}

module.exports = { search, audio };

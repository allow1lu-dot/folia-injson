// The host network API exposes redirects here; the client text API does not.
const HOSTS = new Set(['y.qq.com', 'i.y.qq.com', 'c.y.qq.com', 'u.y.qq.com', 'c6.y.qq.com', 'url.cn']);
function checked(value) {
  const u = new URL(value);
  if (!['https:', 'http:'].includes(u.protocol) || !HOSTS.has(u.hostname.toLowerCase()) || u.username || u.password || u.port) throw Error('仅支持 QQ 音乐官方分享链接');
  return u;
}
function playlistId(u) {
  const values = ['disstid', 'dissid', 'tid', 'playlistid', 'playlistId'].map(k => u.searchParams.get(k));
  values.push(u.pathname.match(/\/(?:playlist|taoge)\/(\d+)/i)?.[1]);
  if (/playlist|taoge|diss/i.test(u.pathname)) values.push(u.searchParams.get('id'));
  return values.find(v => /^\d{1,16}$/.test(v || '') && Number.isSafeInteger(Number(v)) && Number(v) > 0);
}
module.exports = function activate(api) {
  api.rpc.handle('resolve-qq-share', async value => {
    let url = checked(value);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 20000);
    try {
      for (let hop = 0; hop < 6; hop++) {
        const id = playlistId(url);
        if (id) return {id};
        const response = await api.net.fetch(url.href, {redirect: 'manual', signal: deadline.signal, headers: {Referer: 'https://y.qq.com/'}});
        const location = response.headers.get('location');
        if (response.status >= 300 && response.status < 400 && location) {await response.body?.cancel(); url = checked(new URL(location, url).href); continue;}
        if (!response.ok) throw Error(`QQ 分享链接请求失败：HTTP ${response.status}`);
        const chunks = [], reader = response.body.getReader(); let length = 0;
        try {
          for (;;) {const r = await reader.read(); if (r.done) break; length += r.value.byteLength; if (length > 1024 * 1024) throw Error('QQ 分享页面超过 1MB'); chunks.push(r.value);}
        } finally {await reader.cancel().catch(() => {});}
        const buffer = Buffer.concat(chunks), text = buffer.toString('utf8').replaceAll('&amp;', '&');
        const found = text.match(/["']?(?:disstid|dissid|playlistid|playlistId)["']?\s*[:=]\s*["']?(\d{1,16})(?!\d)/i);
        if (found && Number.isSafeInteger(Number(found[1])) && Number(found[1]) > 0) return {id: found[1]};
        const target = text.match(/(?:location\.(?:href|replace)|location)\s*(?:=|\()\s*["']([^"']+)["']/i)?.[1] || text.match(/url\s*=\s*([^"'\s<>]+)/i)?.[1];
        if (target) {url = checked(new URL(target, url).href); continue;}
        throw Error('该分享链接不是可识别的 QQ 音乐歌单，请使用完整歌单链接');
      }
      throw Error('QQ 分享链接跳转次数过多');
    } finally {clearTimeout(timer);}
  });
};

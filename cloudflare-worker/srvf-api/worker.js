/* SRVF 活动版块 · Cloudflare Worker 转码代理 + Cron 预热缓存
 * 只做受限白名单的 GBK -> UTF-8 + CORS + Cache API 短缓存；解析逻辑仍在前端 live.js
 * 白名单：http://www.srvf.cn 的 forumdisplay&fid=45 与 viewthread&tid=数字
 * 缓存：Cron 每 5 分钟预热列表 + 最新 3 帖详情，TTL 300s 与周期对齐
 * 实时：请求带 fresh=1 时绕过缓存直抓官网并刷新缓存
 */

const ORIGIN = 'http://www.srvf.cn';
const LIST_URL = ORIGIN + '/forum.php?mod=forumdisplay&fid=45';
const TTL = 300;            // 秒，与 Cron 间隔一致
const PREWARM_DETAILS = 3;  // 预热时附带抓取的最新详情帖数
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const HEADERS = {
  'User-Agent': UA,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'Accept-Encoding': 'identity',
  'Referer': ORIGIN + '/',
  'Cache-Control': 'no-cache',
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function textResp(text, extra = {}) {
  return new Response(text, {
    status: 200,
    headers: {
      ...CORS,
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Decoded': 'utf-8',
      'Cache-Control': 'no-store',
      ...extra,
    },
  });
}

function nowISO() {
  // 北京时间 ISO，去掉毫秒与前端现有格式保持一致
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, '+08:00');
}

function cacheKey(t) {
  return new Request('https://srvf-api.cache/' + t.pathname + t.search, { method: 'GET' });
}

async function fetchAndCache(t) {
  const upstream = await fetch(t.toString(), { redirect: 'follow', headers: HEADERS });
  if (!upstream.ok) throw new Error('origin ' + upstream.status);
  const text = new TextDecoder('gbk').decode(await upstream.arrayBuffer());
  if (!text) throw new Error('origin empty body');
  const fetchedAt = nowISO();
  const resp = new Response(text, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=' + TTL,
      'X-Decoded': 'utf-8',
      'X-Fetched-At': fetchedAt,
    },
  });
  await caches.default.put(cacheKey(t), resp);
  return { text, fetchedAt };
}

async function probe() {
  const trials = [
    { name: 'browser-headers', url: LIST_URL, redirect: 'follow', headers: HEADERS },
    { name: 'manual-redirect', url: LIST_URL, redirect: 'manual', headers: { 'User-Agent': UA } },
    { name: 'https', url: LIST_URL.replace('http://', 'https://'), redirect: 'follow', headers: HEADERS },
  ];
  const results = [];
  for (const t of trials) {
    try {
      const r = await fetch(t.url, { redirect: t.redirect, headers: t.headers });
      const buf = await r.arrayBuffer();
      const text = new TextDecoder('gbk').decode(buf);
      results.push({
        name: t.name, status: r.status, bytes: buf.byteLength,
        hasThread: text.includes('normalthread'),
        ctype: r.headers.get('content-type'),
        sample: text.slice(0, 60),
      });
    } catch (e) {
      results.push({ name: t.name, error: String(e) });
    }
  }
  return json({ ok: results.some(x => x.hasThread), results });
}

export default {
  // Cron 预热：每 5 分钟抓列表页 + 最新 3 帖详情并写入 Cache API
  async scheduled(controller, env, ctx) {
    try {
      const list = await fetchAndCache(new URL(LIST_URL));
      const ids = [];
      const re = /<tbody id="normalthread_(\d+)">/g;
      let m;
      while ((m = re.exec(list.text)) !== null && ids.length < PREWARM_DETAILS) ids.push(m[1]);
      await Promise.all(ids.map(tid =>
        fetchAndCache(new URL(ORIGIN + '/forum.php?mod=viewthread&tid=' + tid)).catch(() => null)
      ));
      console.log('预热完成：列表 + ' + ids.length + ' 条详情');
    } catch (e) {
      console.error('预热失败：' + e);
    }
  },

  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    const u = new URL(request.url);
    const raw = u.searchParams.get('url');

    // 探针：访问 /probe，或直接打开首页且不带 url 参数
    if (u.pathname === '/probe' || (u.pathname === '/' && !raw)) {
      return await probe();
    }
    if (u.pathname !== '/') return json({ error: 'not found' }, 404);
    if (!raw) return json({ error: 'missing url' }, 400);

    // 白名单：只允许活动列表页与帖子详情页
    let t;
    try { t = new URL(raw, ORIGIN); } catch { return json({ error: 'bad url' }, 400); }
    const mod = t.searchParams.get('mod');
    const fid = t.searchParams.get('fid');
    const tid = t.searchParams.get('tid');
    const okList = t.origin === ORIGIN && mod === 'forumdisplay' && fid === '45';
    const okDetail = t.origin === ORIGIN && mod === 'viewthread' && /^\d+$/.test(tid || '');
    if (!okList && !okDetail) return json({ error: 'forbidden' }, 403);

    const fresh = u.searchParams.get('fresh') === '1';
    let text = null, fetchedAt = null, cached = false;
    if (!fresh) {
      const hit = await caches.default.match(cacheKey(t));
      if (hit) {
        cached = true;
        text = await hit.text();
        fetchedAt = hit.headers.get('X-Fetched-At');
      }
    }
    if (text === null) {
      const res = await fetchAndCache(t);
      text = res.text;
      fetchedAt = res.fetchedAt;
    }
    return textResp(text, { 'X-Cache': cached ? 'HIT' : 'MISS', 'X-Fetched-At': fetchedAt });
  },
};

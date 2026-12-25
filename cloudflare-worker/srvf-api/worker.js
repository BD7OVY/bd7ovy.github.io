/* SRVF 活动版块 · Cloudflare Worker 转码代理 + Cron 预热缓存 + 新帖 WxPusher 推送
 * 代理：受限白名单的 GBK -> UTF-8 + CORS + Cache API 短缓存；解析逻辑仍在前端 live.js
 * 白名单：http://www.srvf.cn 的 forumdisplay&fid=45 与 viewthread&tid=数字
 * 缓存：Cron 每 5 分钟预热列表 + 最新 3 帖详情，TTL 300s 与周期对齐
 * 实时：请求带 fresh=1 时绕过缓存直抓官网并刷新缓存
 * 推送：同一次 Cron 检测列表新帖，抓详情后只推未开始/进行中的活动（与页面默认「待参加」视图一致），
 *       经 POST WxPusher 极简推送 SPT 送达 App；已处理 tid 存 KV（SRVF_STATE / pushed_tids），
 *       凭证只从 env.WXPUSHER_SPT 读取
 * 容错：源站为慢速纯 HTTP 老站，详情串行抓取 + 20s 超时 + 2 轮重试，失败不写 KV 下轮自动重试
 */

const ORIGIN = 'http://www.srvf.cn';
const LIST_URL = ORIGIN + '/forum.php?mod=forumdisplay&fid=45';
const LIST_PAGE = 'https://bd7ovy.github.io/srvf-activities/';
const PUSH_URL = 'https://wxpusher.zjiecode.com/api/send/message/simple-push';
const TTL = 300;                 // 秒，与 Cron 间隔一致
const PREWARM_DETAILS = 3;       // 预热时附带抓取的最新详情帖数
const MAX_PUSH_PER_CRON = 3;     // 单次 Cron 最多推送条数，避免限流与超时
const BASELINE_MAX_TID = 19770;  // 2026-12-25 启用 Worker 推送时的历史基线（<= 此 tid 不推）
const KV_KEY = 'pushed_tids';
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

async function fetchOriginText(t, tries = 1) {
  // srvf.cn 为纯 HTTP 老站，响应常在 15~30s 且偶发断连：带超时与重试
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const upstream = await fetch(t.toString(), {
        redirect: 'follow',
        headers: HEADERS,
        signal: AbortSignal.timeout(20000),
      });
      if (!upstream.ok) throw new Error('origin ' + upstream.status);
      const text = new TextDecoder('gbk').decode(await upstream.arrayBuffer());
      if (!text) throw new Error('origin empty body');
      return text;
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) await new Promise(r => setTimeout(r, 600));
    }
  }
  throw lastErr;
}

async function fetchAndCache(t, tries = 1) {
  const text = await fetchOriginText(t, tries);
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

/* ---------------- 新帖解析与 WxPusher 推送 ---------------- */

function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function stripTags(s) {
  return String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<i class="pstatus">[\s\S]*?<\/i>/gi, ' ')
    .replace(/<\/?(?:br|div|p|tr|td|li|ul|ol|table|h[1-6]|blockquote)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n').replace(/\n{2,}/g, '\n')
    .trim();
}

function extractTdBody(html, start) {
  // 与 Python 版一致：按 <td> 嵌套深度配对，兼容活动正文嵌套表格
  let depth = 1, i = start;
  while (i < html.length) {
    const ot = html.indexOf('<td', i), ct = html.indexOf('</td>', i);
    if (ct < 0) return '';
    if (ot >= 0 && ot < ct) { depth++; i = ot + 3; }
    else { depth--; i = ct + 5; if (depth === 0) return html.slice(start, ct); }
  }
  return '';
}

function parseDetail(html, tid) {
  const titleM = html.match(/<span id="thread_subject">([\s\S]*?)<\/span>/);
  const title = titleM ? stripTags(titleM[1]) : '（无标题）';
  const authorM = html.match(/<a[^>]*class="xw1"[^>]*>([\s\S]*?)<\/a>/);
  const author = authorM ? stripTags(authorM[1]) : '';
  const timeM = html.match(/<em id="authorposton\d+">[\s\S]*?<span title="([\d-]+ [\d:]+)"/);
  const postTime = timeM ? timeM[1].slice(0, 16) : '';

  const item = {
    tid, title, author, post_time: postTime,
    activity_start: '', activity_end: '', location: '', activity_type: '', brief: '',
    post_url: ORIGIN + '/forum.php?mod=viewthread&tid=' + tid,
  };
  const actStart = html.indexOf('<div class="act pbm cl">');
  const act = actStart < 0 ? '' : html.slice(actStart, actStart + 6000);
  const dtRe = /<dt>([\s\S]*?)<\/dt>\s*<dd>([\s\S]*?)<\/dd>/g;
  let m;
  while ((m = dtRe.exec(act)) !== null) {
    const k = stripTags(m[1]).replace(/[:：]$/, '');
    const raw = m[2];
    const v = stripTags(raw).replace(/\s+/g, ' ').trim();
    if (k === '开始时间' || k === '活动时间') {
      // 绝对时间可能藏在 <span title="..."> 里（近期时间会渲染成相对时间）
      const parts = raw.split('至');
      const pick = seg => {
        const tm = seg.match(/(\d{4}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2})/);
        return tm ? tm[1].replace(/-(\d)(?=\s|-|$)/g, '-0$1') : '';
      };
      item.activity_start = pick(parts[0] || '');
      item.activity_end = parts.length > 1 ? pick(parts[1]) : '';
    } else if (k === '活动地点' || k === '集合地点') {
      if (!item.location) item.location = v;
    } else if (k === '活动类型') item.activity_type = v;
  }
  const tfRe = /<td class="t_f" id="postmessage_\d+"[^>]*>/;
  const bodyM = html.match(tfRe);
  if (bodyM) {
    let frag = extractTdBody(html, bodyM.index + bodyM[0].length);
    // 活动插件会把真实正文再嵌一层同名 t_f（外层混有插件界面），取里层
    const inner = frag.match(tfRe);
    if (inner) frag = extractTdBody(frag, inner.index + inner[0].length);
    const brief = stripTags(frag).replace(/\s+/g, ' ').trim();
    item.brief = brief.length > 120 ? brief.slice(0, 120).replace(/\s+$/, '') + '…' : brief;
  }
  return item;
}

function buildMessage(item) {
  const parts = ['<b>🆕 SRVF 新活动：' + esc(item.title) + '</b>'];
  if (item.activity_start) {
    const t = item.activity_start + (item.activity_end ? ' 至 ' + item.activity_end : '');
    parts.push('活动时间：' + esc(t));
  }
  if (item.location) parts.push('活动地点：' + esc(item.location));
  if (item.activity_type) parts.push('活动类型：' + esc(item.activity_type));
  if (item.author) parts.push('发帖人：' + esc(item.author));
  if (item.brief) parts.push('简要：' + esc(item.brief));
  parts.push('<a href="' + esc(item.post_url) + '">查看活动原帖</a> · <a href="' + LIST_PAGE + '">打开活动汇总页</a>');
  return {
    content: parts.join('<br/>'),
    summary: ('SRVF新活动：' + item.title).slice(0, 100),
  };
}

async function loadPushed(env) {
  try {
    const raw = await env.SRVF_STATE.get(KV_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr.map(String) : []);
  } catch (e) {
    console.error('读取 KV 失败：' + e);
    return null;
  }
}

async function sendPush(env, item) {
  const spt = String(env.WXPUSHER_SPT || '').trim();
  const msg = buildMessage(item);
  const r = await fetch(PUSH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'SRVF-Worker-Notifier/1.0' },
    body: JSON.stringify({ spt, ...msg, contentType: 2, url: item.post_url }),
  });
  const data = await r.json().catch(() => ({}));
  const ok = data && data.code === 1000 &&
    (!Array.isArray(data.data) || data.data.length === 0 || data.data.every(d => d && d.code === 1000));
  return { ok, code: data && data.code, msg: data && data.msg };
}

async function pickFreshIds(env, listText) {
  const spt = String(env.WXPUSHER_SPT || '').trim();
  if (!spt) { console.log('未配置 WXPUSHER_SPT，跳过新帖推送'); return null; }
  if (!env.SRVF_STATE) { console.log('未绑定 SRVF_STATE KV，跳过新帖推送'); return null; }
  const pushed = await loadPushed(env);
  if (pushed === null) return null;
  const allIds = [...new Set([...listText.matchAll(/<tbody id="normalthread_(\d+)">/g)].map(m => m[1]))];
  const freshIds = allIds
    .filter(tid => Number(tid) > BASELINE_MAX_TID && !pushed.has(tid))
    .slice(0, MAX_PUSH_PER_CRON);
  return { freshIds, pushed };
}

function parseActivityTime(s) {
  // 时间为北京时间 "YYYY-MM-DD HH:MM"，转成时间戳（+08:00）
  if (!s) return null;
  const m = String(s).match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const iso = m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0') +
    'T' + m[4].padStart(2, '0') + ':' + m[5] + ':00+08:00';
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

function isPushable(item) {
  // 与前端 index.html 的 process()/filtered() 一致：仅未开始或未结束的活动推送
  const start = parseActivityTime(item.activity_start);
  const end = parseActivityTime(item.activity_end);
  if (start === null) return false; // 时间待定，默认「待参加」视图不展示
  const now = Date.now();
  if (now < start) return true;                          // 未开始
  if (!end && now < start + 2 * 3600 * 1000) return true; // 无结束时间，2 小时内视为进行中
  if (end !== null && now <= end) return true;            // 进行中
  return false;                                          // 已结束
}

async function pushNewPosts(freshIds, pushed, detailTexts, env) {
  let okCount = 0, failCount = 0, skipCount = 0;
  for (const tid of freshIds) {
    const html = detailTexts.get(tid);
    if (!html) { console.error('详情抓取失败 tid=' + tid); failCount++; continue; }
    const item = parseDetail(html, tid);
    if (!isPushable(item)) {
      // 已结束或时间待定的补发帖：按规则不推，但记入 KV 避免每轮重复判断
      pushed.add(tid);
      skipCount++;
      console.log('跳过已结束/时间待定 tid=' + tid + '：' + item.title +
        '（活动时间 ' + (item.activity_start || '未知') + '）');
      continue;
    }
    try {
      const r = await sendPush(env, item);
      if (r.ok) {
        pushed.add(tid);
        okCount++;
        console.log('已推送 tid=' + tid + '：' + item.title);
      } else {
        failCount++;
        console.error('推送失败 tid=' + tid + ' code=' + r.code + ' msg=' + r.msg);
      }
    } catch (e) {
      failCount++;
      console.error('推送异常 tid=' + tid + '：' + e);
    }
  }
  if (okCount || skipCount) {
    await env.SRVF_STATE.put(KV_KEY, JSON.stringify([...pushed]));
  }
  console.log('推送完成：成功 ' + okCount + ' 条，跳过 ' + skipCount + ' 条，失败 ' + failCount + ' 条');
}

export default {
  // Cron 每 5 分钟：预热列表 + 最新 3 帖详情，并检测/推送新帖
  async scheduled(controller, env, ctx) {
    try {
      const list = await fetchAndCache(new URL(LIST_URL), 2);
      const ids = [...new Set([...list.text.matchAll(/<tbody id="normalthread_(\d+)">/g)].map(m => m[1]))];
      const prewarmIds = ids.slice(0, PREWARM_DETAILS);
      const state = await pickFreshIds(env, list.text);
      const freshIds = state ? state.freshIds : [];
      if (state && !freshIds.length) console.log('无待推送新帖');

      // 老站并发容易断连：详情串行抓取，每次最多重试 2 轮，失败打印真实原因
      const detailTexts = new Map();
      const need = [...new Set([...prewarmIds, ...freshIds])];
      for (const tid of need) {
        try {
          const r = await fetchAndCache(new URL(ORIGIN + '/forum.php?mod=viewthread&tid=' + tid), 2);
          detailTexts.set(tid, r.text);
        } catch (e) {
          console.error('详情抓取失败 tid=' + tid + '：' + e);
        }
      }
      console.log('预热完成：列表 + ' + detailTexts.size + '/' + need.length + ' 条详情');
      if (state && freshIds.length) {
        await pushNewPosts(freshIds, state.pushed, detailTexts, env);
      }
    } catch (e) {
      console.error('预热/推送失败：' + e);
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

/* SRVF 活动版块 · Cloudflare Worker 转码代理 + Cron 检测 + 多人 WxPusher 推送
 * 代理：受限白名单的 GBK -> UTF-8 + CORS + Cache API 短缓存；解析逻辑仍在前端 live.js
 * 白名单：http://www.srvf.cn 的 forumdisplay&fid=45 与 viewthread&tid=数字
 * 缓存：TTL 300s；普通请求与 Cron 均缓存优先，fresh=1 绕过缓存直抓并刷新缓存
 * 节能：无新 tid 时跳过详情抓取（日请求从 ~1152 降到 ~288）；源站连续失败自动退避降级
 * 推送：所有新增 tid（含事后补发的已结束活动）一律推送，KV 去重；支持多人：
 *       ① WXPUSHER_SPT 可填多个 SPT（逗号/换行分隔，最多 10 个，走官方 sptList 批量接口）
 *       ② WXPUSHER_APP_TOKEN + WXPUSHER_UIDS / WXPUSHER_TOPIC_IDS 走标准多人/群发接口
 *       凭证只从 env 读取，日志脱敏、公开接口不含任何凭证
 * 容错：详情串行 + 15s 超时 + 1.5s 退避重试；失败不写 KV，下轮自动重试
 */

const ORIGIN = 'http://www.srvf.cn';
const LIST_URL = ORIGIN + '/forum.php?mod=forumdisplay&fid=45';
const LIST_PAGE = 'https://bd7ovy.github.io/srvf-activities/';
const PUSH_URL = 'https://wxpusher.zjiecode.com/api/send/message/simple-push';
const STANDARD_PUSH_URL = 'https://wxpusher.zjiecode.com/api/send/message';
const TTL = 300;                 // 秒，与 Cron 间隔一致
const PREWARM_DETAILS = 0;       // 无新帖时不预热详情；详情由前端按需读缓存，节省约 75% 源站请求
const MAX_PUSH_PER_CRON = 3;     // 单次 Cron 最多推送条数，避免限流与超时
const BASELINE_MAX_TID = 19770;  // 2026-12-25 启用 Worker 推送时的历史基线（<= 此 tid 不推）
const KV_KEY = 'pushed_tids';
const BACKOFF_KEY = 'fail_state';
const FETCH_TIMEOUT = 15000;     // 单次源站请求超时（毫秒）
const FETCH_RETRY_DELAY = 1500;  // 重试间隔（毫秒）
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

async function fetchOriginText(t, tries = 1, timeoutMs = FETCH_TIMEOUT) {
  // srvf.cn 为纯 HTTP 老站，响应常在 3~30s 且偶发断连：带超时与退避重试
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const upstream = await fetch(t.toString(), {
        redirect: 'follow',
        headers: HEADERS,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!upstream.ok) throw new Error('origin ' + upstream.status);
      const text = new TextDecoder('gbk').decode(await upstream.arrayBuffer());
      if (!text) throw new Error('origin empty body');
      return text;
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) await new Promise(r => setTimeout(r, FETCH_RETRY_DELAY));
    }
  }
  throw lastErr;
}

async function fetchAndCache(t, tries = 1, timeoutMs = FETCH_TIMEOUT, useCache = true) {
  if (useCache) {
    const hit = await caches.default.match(cacheKey(t));
    if (hit) {
      const fetchedAt = hit.headers.get('X-Fetched-At');
      if (fetchedAt && Date.now() - Date.parse(fetchedAt) < TTL * 1000) {
        return { text: await hit.text(), fetchedAt, cached: true };
      }
    }
  }
  const text = await fetchOriginText(t, tries, timeoutMs);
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
  return { text, fetchedAt, cached: false };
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
      const r = await fetch(t.url, { redirect: t.redirect, headers: t.headers, signal: AbortSignal.timeout(FETCH_TIMEOUT) });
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

/* ---------------- 凭证解析与多人 WxPusher 推送 ---------------- */

function splitList(s) {
  return String(s || '').split(/[\s,;，；、\n]+/).map(x => x.trim()).filter(Boolean);
}

function pushTargets(env) {
  // SPT 极简推送：官方 sptList 单次最多 10 个不同令牌；逗号/换行/分号分隔均可
  const spts = [...new Set(splitList(env.WXPUSHER_SPT))].slice(0, 10);
  // 标准推送：一个 appToken 可对多个 UID 或 Topic 群发
  const appToken = String(env.WXPUSHER_APP_TOKEN || '').trim();
  const uids = [...new Set(splitList(env.WXPUSHER_UIDS || env.WXPUSHER_UID))];
  const topicIds = [...new Set(splitList(env.WXPUSHER_TOPIC_IDS).map(Number).filter(Number.isInteger))];
  return { spts, appToken, uids, topicIds };
}

function hasTargets(env) {
  const t = pushTargets(env);
  return t.spts.length > 0 || !!(t.appToken && (t.uids.length || t.topicIds.length));
}

async function postWxPusher(url, payload) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'SRVF-Worker-Notifier/1.1' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  const data = await r.json().catch(() => ({}));
  const ok = data && data.code === 1000 &&
    (!Array.isArray(data.data) || data.data.length === 0 || data.data.every(d => d && d.code === 1000));
  return { ok, code: data && data.code, msg: data && data.msg };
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
  const t = pushTargets(env);
  if (!hasTargets(env)) return { ok: false, code: 0, msg: '未配置收件人' };
  const msg = buildMessage(item);
  let ok = true, code = 1000, err = '';

  // ① 极简推送：1 个 SPT 用 spt，多个用官方 sptList（最多 10 个）
  if (t.spts.length) {
    const payload = t.spts.length === 1
      ? { spt: t.spts[0], ...msg, contentType: 2, url: item.post_url }
      : { sptList: t.spts, ...msg, contentType: 2, url: item.post_url };
    const r = await postWxPusher(PUSH_URL, payload);
    if (!r.ok) {
      ok = false; code = r.code;
      err = 'SPT×' + t.spts.length + ' code=' + r.code + ' msg=' + r.msg;
    }
  }

  // ② 标准推送：一个 appToken 群发给多个 UID 和/或多个 Topic
  if (t.appToken && (t.uids.length || t.topicIds.length)) {
    const payload = { appToken: t.appToken, ...msg, contentType: 2, url: item.post_url, verifyPayType: 0 };
    if (t.uids.length) payload.uids = t.uids;
    if (t.topicIds.length) payload.topicIds = t.topicIds;
    const r = await postWxPusher(STANDARD_PUSH_URL, payload);
    if (!r.ok) {
      ok = false; code = r.code;
      err += (err ? '; ' : '') + '标准推送(UID×' + t.uids.length + ',Topic×' + t.topicIds.length +
        ') code=' + r.code + ' msg=' + r.msg;
    }
  }
  return { ok, code, msg: err };
}

async function pickFreshIds(env, listText) {
  if (!hasTargets(env)) { console.log('未配置 WxPusher 收件人（SPT 或 appToken+UID），跳过新帖推送'); return null; }
  if (!env.SRVF_STATE) { console.log('未绑定 SRVF_STATE KV，跳过新帖推送'); return null; }
  const pushed = await loadPushed(env);
  if (pushed === null) return null;
  const allIds = [...new Set([...listText.matchAll(/<tbody id="normalthread_(\d+)">/g)].map(m => m[1]))];
  const freshIds = allIds
    .filter(tid => Number(tid) > BASELINE_MAX_TID && !pushed.has(tid))
    .slice(0, MAX_PUSH_PER_CRON);
  const t = pushTargets(env);
  console.log('推送目标：SPT×' + t.spts.length + '，UID×' + t.uids.length + '，Topic×' + t.topicIds.length);
  return { freshIds, pushed };
}

async function pushNewPosts(freshIds, pushed, detailTexts, env) {
  let okCount = 0, failCount = 0;
  for (const tid of freshIds) {
    const html = detailTexts.get(tid);
    if (!html) { console.error('详情抓取失败 tid=' + tid); failCount++; continue; }
    const item = parseDetail(html, tid);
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
  if (okCount) {
    await env.SRVF_STATE.put(KV_KEY, JSON.stringify([...pushed]));
  }
  console.log('推送完成：成功 ' + okCount + ' 条，失败 ' + failCount + ' 条');
}

/* ---------------- 源站失败退避 ---------------- */

async function loadBackoff(env) {
  try {
    const raw = await env.SRVF_STATE.get(BACKOFF_KEY);
    if (!raw) return { consecutive: 0, until: 0 };
    const d = JSON.parse(raw);
    return { consecutive: Number(d.consecutive) || 0, until: Number(d.until) || 0 };
  } catch { return { consecutive: 0, until: 0 }; }
}

async function saveBackoff(env, state) {
  try { await env.SRVF_STATE.put(BACKOFF_KEY, JSON.stringify(state)); } catch {}
}

export default {
  // Cron 每 5 分钟：缓存优先抓列表；仅当有新 tid 时抓详情并推送；连续失败自动降级退避
  async scheduled(controller, env, ctx) {
    try {
      const backoff = await loadBackoff(env);
      const degraded = Date.now() < backoff.until;
      const tries = degraded ? 1 : 2;
      const timeoutMs = degraded ? 12000 : FETCH_TIMEOUT;
      let originFail = 0;

      let list;
      try {
        list = await fetchAndCache(new URL(LIST_URL), tries, timeoutMs, true);
      } catch (e) {
        originFail++;
        throw e;
      }

      const ids = [...new Set([...list.text.matchAll(/<tbody id="normalthread_(\d+)">/g)].map(m => m[1]))];
      const state = await pickFreshIds(env, list.text);
      const freshIds = state ? state.freshIds : [];
      if (state && !freshIds.length) console.log('无待推送新帖');

      // 无新 tid 时跳过详情抓取（约省 75% 源站请求）；有新 tid 才串行抓对应详情
      const detailTexts = new Map();
      const need = [...new Set([...freshIds, ...ids.slice(0, PREWARM_DETAILS)])];
      if (need.length) {
        for (const tid of need) {
          try {
            const r = await fetchAndCache(new URL(ORIGIN + '/forum.php?mod=viewthread&tid=' + tid), tries, timeoutMs, true);
            detailTexts.set(tid, r.text);
          } catch (e) {
            originFail++;
            console.error('详情抓取失败 tid=' + tid + '：' + e);
          }
        }
      }
      console.log('预热完成：列表 + ' + detailTexts.size + '/' + need.length + ' 条详情' +
        (degraded ? '（退避模式）' : (need.length ? '' : '，无新帖')));
      if (state && freshIds.length) {
        await pushNewPosts(freshIds, state.pushed, detailTexts, env);
      }

      // 连续失败时退避：5 / 10 / 20 / 30 分钟内降为 1 轮 12s 超时，成功后清零
      if (originFail === 0) {
        if (backoff.consecutive) await saveBackoff(env, { consecutive: 0, until: 0 });
      } else {
        const n = Math.min(backoff.consecutive + 1, 4);
        const wait = Math.min(300000 * Math.pow(2, n - 1), 1800000);
        await saveBackoff(env, { consecutive: n, until: Date.now() + wait });
        console.log('源站失败 ' + originFail + ' 次，退避 ' + Math.round(wait / 60000) + ' 分钟（降低重试）');
      }
    } catch (e) {
      console.error('预热/推送失败：' + e);
      try {
        const b = await loadBackoff(env);
        const n = Math.min(b.consecutive + 1, 4);
        const wait = Math.min(300000 * Math.pow(2, n - 1), 1800000);
        await saveBackoff(env, { consecutive: n, until: Date.now() + wait });
      } catch {}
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
    const res = await fetchAndCache(t, 2, FETCH_TIMEOUT, !fresh);
    return textResp(res.text, {
      'X-Cache': res.cached ? 'HIT' : 'MISS',
      'X-Fetched-At': res.fetchedAt,
    });
  },
};

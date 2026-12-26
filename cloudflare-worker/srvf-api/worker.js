/* SRVF 活动版块 · Cloudflare Worker 转码代理 + Cron 检测 + 分时段 WxPusher App 推送
 * 代理：受限白名单的 GBK -> UTF-8 + CORS + Cache API 缓存；解析逻辑仍在前端 live.js
 * 白名单：http://www.srvf.cn 的 forumdisplay&fid=45 与 viewthread&tid=数字
 * 缓存：页面请求缓存优先（TTL 3600s），Cron 每轮主动抓源站并覆盖缓存，fresh=1 绕过缓存直抓
 * 时段（北京时间）：23:00–07:00 静默——照常刷新网站缓存、记录新帖，不发 WxPusher App 推送；
 *                  07:00 档把夜间积压未推送新帖汇总成一条消息集中推送；
 *                  其余时段逐条即时推送新帖。
 * 状态（KV SRVF_STATE）：
 *   processed_tids  已处理 tid（网站缓存已包含，避免重复计入新帖）
 *   pushed_tids     已成功推送 tid（唯一防重复推送依据，兼容旧键）
 *   nightly_pending 夜间待汇总 tid（静默时段入队，汇总成功后清空）
 *   last_digest_date 上次夜间汇总成功的北京日期 YYYY-MM-DD（保证每天只汇总一次）
 *   fail_state      源站连续失败退避状态
 * 凭证只从 env 读取，日志脱敏、公开接口不含任何凭证
 */

const ORIGIN = 'http://www.srvf.cn';
const LIST_URL = ORIGIN + '/forum.php?mod=forumdisplay&fid=45';
const LIST_PAGE = 'https://bd7ovy.github.io/srvf-activities/';
const PUSH_URL = 'https://wxpusher.zjiecode.com/api/send/message/simple-push';
const STANDARD_PUSH_URL = 'https://wxpusher.zjiecode.com/api/send/message';
const TTL = 3600;                // 页面缓存有效期（秒）；Cron 每轮主动刷新并覆盖缓存
const MAX_PUSH_PER_CRON = 3;     // 白天单次 Cron 最多逐条推送条数，避免限流与超时
const MAX_DIGEST_ITEMS = 20;     // 07:00 汇总消息最多列出的条目数
const BASELINE_MAX_TID = 19770;  // 2026-12-25 启用 Worker 推送时的历史基线（<= 此 tid 不推）
const PROCESSED_KEY = 'processed_tids';
const KV_KEY = 'pushed_tids';
const PENDING_KEY = 'nightly_pending';
const DIGEST_KEY = 'last_digest_date';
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

function pad2(n) { return n < 10 ? '0' + n : '' + n; }

function nowISO() {
  // 北京时间 ISO，去掉毫秒与前端现有格式保持一致
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, '+08:00');
}

function beijingParts() {
  // Cloudflare Cron 用 UTC，时段判断一律按北京时间（UTC+8）
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return {
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    date: d.toISOString().slice(0, 10),
  };
}

function isQuietHours(bj) {
  // 每日 23:00 至次日 07:00 前静默
  return bj.hour >= 23 || bj.hour < 7;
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
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'SRVF-Worker-Notifier/1.2' },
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

function parseListStubs(html) {
  // 从列表页一次性提取 tid、标题、作者、发帖日期与原帖链接（供日志与 07:00 汇总使用）
  const out = [];
  const re = /<tbody id="normalthread_(\d+)">([\s\S]*?)<\/tbody>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const tid = m[1], block = m[2];
    const tm = block.match(/class="s xst">([\s\S]*?)<\/a>/);
    const am = block.match(/<td class="by">\s*<cite>([\s\S]*?)<\/cite>/);
    const dm = block.match(/<em>(?:<a[^>]*>)?<span[^>]*>([\s\S]*?)<\/span>/);
    const dtm = dm && dm[1].match(/title="(\d{4}-\d{1,2}-\d{1,2})/);
    out.push({
      tid,
      title: tm ? stripTags(tm[1]).replace(/\s+/g, ' ').trim() : '（无标题）',
      author: am ? stripTags(am[1]).trim() : '',
      post_date: dtm ? dtm[1] : (dm ? stripTags(dm[1]).trim() : ''),
      post_url: ORIGIN + '/forum.php?mod=viewthread&tid=' + tid,
    });
  }
  return out;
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

function buildDigestMessage(items) {
  // 07:00 夜间积压汇总：只列标题、日期与原帖链接，不抓详情，避免额外请求源站
  const shown = items.slice(0, MAX_DIGEST_ITEMS);
  const lines = ['<b>🌅 SRVF 夜间新活动汇总（' + items.length + ' 条）</b>'];
  shown.forEach((s, i) => {
    const date = s.post_date ? '（' + esc(s.post_date) + '）' : '';
    lines.push((i + 1) + '. <a href="' + esc(s.post_url) + '">' + esc(s.title) + '</a>' + date);
  });
  if (items.length > shown.length) {
    lines.push('…另有 ' + (items.length - shown.length) + ' 条，请到活动汇总页查看');
  }
  lines.push('<a href="' + LIST_PAGE + '">打开活动汇总页</a>');
  return {
    content: lines.join('<br/>'),
    summary: ('SRVF 夜间新活动汇总：' + items.length + ' 条').slice(0, 100),
  };
}

async function loadSet(env, key) {
  try {
    const raw = await env.SRVF_STATE.get(key);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr.map(String) : []);
  } catch (e) {
    console.error('读取 KV 失败 key=' + key + '：' + e);
    return null;
  }
}

async function saveSet(env, key, set) {
  await env.SRVF_STATE.put(key, JSON.stringify([...set]));
}

async function sendPush(env, msg, targetUrl) {
  const t = pushTargets(env);
  if (!hasTargets(env)) return { ok: false, code: 0, msg: '未配置收件人' };
  const url = targetUrl || LIST_PAGE;
  let ok = true, code = 1000, err = '';

  // ① 极简推送：1 个 SPT 用 spt，多个用官方 sptList（最多 10 个）
  if (t.spts.length) {
    const payload = t.spts.length === 1
      ? { spt: t.spts[0], ...msg, contentType: 2, url }
      : { sptList: t.spts, ...msg, contentType: 2, url };
    const r = await postWxPusher(PUSH_URL, payload);
    if (!r.ok) {
      ok = false; code = r.code;
      err = 'SPT×' + t.spts.length + ' code=' + r.code + ' msg=' + r.msg;
    }
  }

  // ② 标准推送：一个 appToken 群发给多个 UID 和/或多个 Topic
  if (t.appToken && (t.uids.length || t.topicIds.length)) {
    const payload = { appToken: t.appToken, ...msg, contentType: 2, url, verifyPayType: 0 };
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

async function pushNewPosts(toPush, pushed, detailTexts, env) {
  let okCount = 0, failCount = 0;
  for (const s of toPush) {
    const html = detailTexts.get(s.tid);
    if (!html) { console.error('详情抓取失败 tid=' + s.tid); failCount++; continue; }
    const item = parseDetail(html, s.tid);
    if (!item.title || item.title === '（无标题）') item.title = s.title;
    const msg = buildMessage(item);
    try {
      const r = await sendPush(env, msg, s.post_url);
      if (r.ok) {
        pushed.add(s.tid);
        okCount++;
        console.log('已推送 tid=' + s.tid + '：' + item.title);
      } else {
        failCount++;
        console.error('推送失败 tid=' + s.tid + ' code=' + r.code + ' msg=' + r.msg);
      }
    } catch (e) {
      failCount++;
      console.error('推送异常 tid=' + s.tid + '：' + e);
    }
  }
  if (okCount) {
    await saveSet(env, KV_KEY, pushed);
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

async function updateBackoff(env, backoff, originFail, degraded) {
  if (originFail === 0) {
    if (backoff.consecutive) await saveBackoff(env, { consecutive: 0, until: 0 });
  } else {
    const n = Math.min(backoff.consecutive + 1, 3);
    const wait = Math.min(30 * 60000 * Math.pow(2, n - 1), 120 * 60000);
    await saveBackoff(env, { consecutive: n, until: Date.now() + wait });
    console.log('源站失败 ' + originFail + ' 次，退避 ' + Math.round(wait / 60000) +
      ' 分钟（降低重试，' + (degraded ? '已处于退避模式' : '进入退避模式') + '）');
  }
}

export default {
  // Cron：白天每 15 分钟、夜间每 60 分钟（UTC 表达式见 wrangler.jsonc）
  // 每轮主动抓列表刷新缓存；静默时段不推送，07:00 汇总夜间积压，其余时段逐条推送
  async scheduled(controller, env, ctx) {
    const bj = beijingParts();
    const quiet = isQuietHours(bj);
    console.log('Cron 触发：北京时间 ' + bj.date + ' ' + pad2(bj.hour) + ':' + pad2(bj.minute) +
      (quiet ? '（静默时段，仅更新网站不推送）' : '（非静默时段）'));
    try {
      const backoff = await loadBackoff(env);
      const degraded = Date.now() < backoff.until;
      const tries = degraded ? 1 : 2;
      const timeoutMs = degraded ? 12000 : FETCH_TIMEOUT;
      let originFail = 0;

      // 1. 主动抓列表并覆盖缓存 → 网站打开即见最新，静默时段也一样
      let list;
      try {
        list = await fetchAndCache(new URL(LIST_URL), tries, timeoutMs, false);
      } catch (e) {
        originFail++;
        throw e;
      }
      const stubs = parseListStubs(list.text);
      if (!stubs.length) throw new Error('列表页无有效帖子');
      const stubByTid = new Map(stubs.map(s => [s.tid, s]));
      console.log('列表刷新完成：' + stubs.length + ' 帖（源站直抓，已覆盖缓存）');

      if (!hasTargets(env)) {
        console.log('未配置 WxPusher 收件人（SPT 或 appToken+UID），仅更新网站缓存');
        await updateBackoff(env, backoff, originFail, degraded);
        return;
      }

      // 2. 读取三类状态；任一读取失败则只更新网站，不推送，避免重复
      const processed = await loadSet(env, PROCESSED_KEY);
      const pushed = await loadSet(env, KV_KEY);
      const pending = await loadSet(env, PENDING_KEY);
      if (processed === null || pushed === null || pending === null) {
        console.error('KV 状态读取失败，跳过推送避免重复');
        await updateBackoff(env, backoff, originFail, degraded);
        return;
      }

      const fresh = stubs.filter(s => Number(s.tid) > BASELINE_MAX_TID && !processed.has(s.tid));
      if (fresh.length) {
        fresh.forEach(s => processed.add(s.tid));
        await saveSet(env, PROCESSED_KEY, processed);
        console.log('发现新帖 ' + fresh.length + ' 条：' + fresh.map(s => s.tid).join(','));
      }

      // 3. 静默时段：新帖入夜间汇总队列，不发任何 WxPusher 推送
      if (quiet) {
        if (fresh.length) {
          fresh.forEach(s => pending.add(s.tid));
          await saveSet(env, PENDING_KEY, pending);
          console.log('静默时段：' + fresh.length + ' 条已记入夜间汇总队列（网站可见，不推送）');
        }
        console.log('预热完成：列表 + 0 条详情（静默，仅更新网站）');
        await updateBackoff(env, backoff, originFail, degraded);
        return;
      }

      // 4. 07:00 档（或当天汇总失败后的补发）：把 07:00 当轮新帖也并入队列并汇总成一条
      const lastDigest = await env.SRVF_STATE.get(DIGEST_KEY);
      if (bj.hour === 7 && lastDigest !== bj.date && fresh.length) {
        fresh.forEach(s => pending.add(s.tid));
        await saveSet(env, PENDING_KEY, pending);
      }
      if (lastDigest !== bj.date && pending.size) {
        const digestIds = [...pending].filter(tid => !pushed.has(tid));
        if (digestIds.length) {
          const digestItems = digestIds.map(tid => stubByTid.get(tid) || {
            tid, title: '（活动帖 ' + tid + '）', post_date: '',
            post_url: ORIGIN + '/forum.php?mod=viewthread&tid=' + tid,
          });
          const msg = buildDigestMessage(digestItems);
          try {
            const r = await sendPush(env, msg, LIST_PAGE);
            if (r.ok) {
              digestIds.forEach(tid => { pushed.add(tid); pending.delete(tid); });
              await saveSet(env, KV_KEY, pushed);
              await saveSet(env, PENDING_KEY, pending);
              await env.SRVF_STATE.put(DIGEST_KEY, bj.date);
              console.log('夜间汇总推送完成：' + digestIds.length + ' 条（1 条汇总消息）');
            } else {
              console.error('夜间汇总推送失败 code=' + r.code + ' msg=' + r.msg + '，保留队列下轮重试');
            }
          } catch (e) {
            console.error('夜间汇总推送异常：' + e + '，保留队列下轮重试');
          }
        } else {
          await env.SRVF_STATE.put(DIGEST_KEY, bj.date);
          console.log('夜间汇总：积压帖均已推送，无需重复汇总');
        }
      }

      // 5. 白天逐条即时推送：排除已推送与夜间汇总队列，失败不写 pushed 下轮再试
      const toPush = stubs
        .filter(s => Number(s.tid) > BASELINE_MAX_TID && !pushed.has(s.tid) && !pending.has(s.tid))
        .slice(0, MAX_PUSH_PER_CRON);
      if (!toPush.length) {
        console.log('无待推送新帖');
      } else {
        const detailTexts = new Map();
        for (const s of toPush) {
          try {
            const r = await fetchAndCache(new URL(s.post_url), tries, timeoutMs, true);
            detailTexts.set(s.tid, r.text);
          } catch (e) {
            originFail++;
            console.error('详情抓取失败 tid=' + s.tid + '：' + e);
          }
        }
        console.log('预热完成：列表 + ' + detailTexts.size + '/' + toPush.length + ' 条详情');
        await pushNewPosts(toPush, pushed, detailTexts, env);
      }
      await updateBackoff(env, backoff, originFail, degraded);
    } catch (e) {
      console.error('预热/推送失败：' + e);
      try {
        const b = await loadBackoff(env);
        const n = Math.min(b.consecutive + 1, 3);
        const wait = Math.min(30 * 60000 * Math.pow(2, n - 1), 120 * 60000);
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

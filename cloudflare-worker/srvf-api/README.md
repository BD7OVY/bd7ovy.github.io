# srvf-api · Cloudflare Worker 转码代理 + 分时段 WxPusher App 推送

为 `https://bd7ovy.github.io/srvf-activities/` 提供实时抓取能力：将纯 HTTP、GBK 编码、无 CORS 头的 SRVF 论坛活动版块页面，转成带 CORS 的 UTF-8 文本，配合 Cache API + Cron 实现网站实时更新；同一次 Cron 负责新帖检测、静默时段控制与 WxPusher App 推送。Actions 定时抓取已停用，本 Worker 是唯一访问源站的自动化链路。

## 文件说明

| 文件 | 用途 |
| --- | --- |
| `worker.js` | Worker 完整代码（白名单代理、探针、缓存刷新、分时段检测、夜间汇总、多人推送、失败退避） |
| `wrangler.jsonc` | Wrangler 配置（两段 UTC Cron Trigger 与 `SRVF_STATE` KV 绑定） |
| `README.md` | 本说明 |

## 时段规则（北京时间）

| 时段 | 网站更新 | WxPusher App 推送 |
| --- | --- | --- |
| 07:00–22:59 | 每 15 分钟主动抓列表并覆盖缓存 | 新帖逐条即时推送，最多 3 条/轮 |
| 23:00–06:59（静默） | 每小时主动抓列表并覆盖缓存，页面照常可看新帖 | **不推送**；新帖记入 `nightly_pending` |
| 每日 07:00 档 | 同上 | 夜间积压未推送新帖**汇总成一条消息**集中推送；失败自动补发，当天只汇总一次 |

Cloudflare Cron 使用 UTC，对应 `wrangler.jsonc`：
- `*/15 0-14,23 * * *` → 北京时间 07:00–22:45 每 15 分钟（64 次/天，含 07:00 汇总档）
- `0 15-22 * * *` → 北京时间 23:00–06:00 每小时（8 次/天，静默仅更新网站）
- 合计 **72 次列表请求/天**；Actions 定时已停用，较旧的「Worker 288 + Actions 72~216」降约 80~86%。

## KV 状态（`SRVF_STATE`）

| 键 | 含义 |
| --- | --- |
| `processed_tids` | 已处理 tid（网站缓存已包含，避免重复计入新帖） |
| `pushed_tids` | 已成功推送 tid（**唯一防重复推送依据**，兼容旧键） |
| `nightly_pending` | 静默时段入队的待汇总 tid，汇总成功后清空 |
| `last_digest_date` | 上次夜间汇总成功的北京日期 `YYYY-MM-DD`，保证每天只汇总一次 |
| `fail_state` | 源站连续失败退避状态 |

任一状态读取失败时只刷新网站缓存、跳过推送，避免重复。推送失败不写 `pushed_tids`，下一轮自动重试，不丢帖。

## 多人推送配置（凭证只放 Secret，不进代码与日志）

Worker 同时提供 WxPusher 两种官方接口，可任选其一或同时启用，按逗号 / 空格 / 换行分隔多个值：

1. **极简推送 SPT（多人）**：`WXPUSHER_SPT` 填 1 个或多个 SPT（最多 10 个）。1 个用 `spt` 字段，多个自动转 `sptList` 一次批量 POST `/api/send/message/simple-push`。
2. **标准推送（多人 / 群发）**：`WXPUSHER_APP_TOKEN` + `WXPUSHER_UIDS`（多个 UID）和/或 `WXPUSHER_TOPIC_IDS`（多个主题 ID），POST `/api/send/message`，`contentType: 2`、`verifyPayType: 0`。

Dashboard 操作：设置 → 变量和机密 → 添加变量，变量名填上述名称，**「值」右侧勾「密钥」复选框**，环境选「生产」→ 添加变量并部署。KV 命名空间 `SRVF_STATE` 仍需绑定。

推送范围：所有 `tid > BASELINE_MAX_TID`（当前 19770，启用推送时的历史基线）的新帖，**包含事后补发的已结束活动**；白天即时推送需串行抓详情并带 15s 超时 + 1.5s 退避重试，07:00 汇总只用列表页标题与链接、不额外抓详情。公开接口不含任何凭证，也不提供触发推送的 HTTP 入口。

## 源站保护与节能

- **Cron 主动刷新 + 页面缓存优先**：Cron 每轮直抓列表并覆盖缓存（TTL 3600s）；页面请求命中缓存直接返回，`fresh=1` 才绕缓存直抓。
- **夜间静默不抓详情**：静默时段只抓列表、不抓详情、不推送；白天仅对要推送的新帖抓详情。
- **失败退避**：源站连续失败时 KV `fail_state` 记录连续次数，随后 30 / 60 / 120 分钟内降为 1 轮重试、12s 超时，成功后清零；退避不影响新帖检测与时段判断。
- **前端节流**：`index.html` 手动刷新 60 秒冷却，`live.js` 单次最多抓 6 条详情（并发 3）。

## 部署方式

### 方式一：Dashboard 在线编辑
1. Cloudflare Dashboard → **Workers & Pages** → **创建 Worker**，命名 `srvf-api`。
2. 将 `worker.js` 全文粘贴到「编辑代码」，点「保存并部署」。
3. **设置 → 域和路由 → 添加 → 自定义域**，绑定 `srvf-api.bd7ovy.qzz.io`（DNS 已在 Cloudflare 托管，自动签证书）。
4. **Triggers → Cron Triggers**，设为两条：`*/15 0-14,23 * * *` 与 `0 15-22 * * *`（注意填 UTC，不是北京时间）。

### 方式二：Wrangler CLI
```bash
npm install -g wrangler
wrangler login
wrangler deploy
```
`wrangler.jsonc` 已包含上述两段 Cron Trigger；自定义域可在 Dashboard 添加或取消注释 `routes`。

## 接口约定

| 请求 | 说明 |
| --- | --- |
| `/probe` 或 `/`（不带 `url`） | 连通性探针，返回三组请求头测试结果 |
| `/?url=<论坛地址>` | 白名单代理，缓存优先，返回 `X-Decoded: utf-8`、`X-Cache: HIT/MISS`、`X-Fetched-At` |
| `/?url=<论坛地址>&fresh=1` | 绕过缓存直抓官网并刷新缓存 |

白名单仅允许 `http://www.srvf.cn` 的 `forumdisplay&fid=45` 与 `viewthread&tid=数字`，防止被当作开放代理滥用。

## 前端接入

`srvf-activities/scripts/live.js` 已将 `PROXIES[0]` 指向 `https://srvf-api.bd7ovy.qzz.io/?url=`，识别 `X-Decoded: utf-8` 与 `X-Fetched-At`；打开页面读预热缓存，点「↻ 刷新」带 `fresh=1` 强制实时（60 秒冷却），Worker 异常时依次回退公共代理、原 JSONP 代理与仓库静态 JSON（静态快照仅在手动触发 Actions 时更新）。

## 免费版限额参考

100,000 请求/日、10 ms CPU/请求、50 子请求/请求、6 并发出站连接、5 个 Cron Trigger/账号。当前 2 段 Cron、72 次列表请求/天，有新帖时白天最多 3 次详情串行（各最多 2 轮重试）+ 每帖最多 2 次 WxPusher POST；远低于限额。

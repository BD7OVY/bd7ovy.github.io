# srvf-api · Cloudflare Worker 转码代理 + 多人 WxPusher 推送

为 `https://bd7ovy.github.io/srvf-activities/` 提供实时抓取能力：将纯 HTTP、GBK 编码、无 CORS 头的 SRVF 论坛活动版块页面，转成带 CORS 的 UTF-8 文本，配合 Cache API + Cron 检测实现秒开与实时刷新；同一次 Cron 负责检测新帖并推送到 WxPusher App，绕过 GitHub Actions 定时调度的高峰延迟。

## 文件说明

| 文件 | 用途 |
| --- | --- |
| `worker.js` | Worker 完整代码（白名单代理、探针、缓存优先、节能检测、多人推送、失败退避） |
| `wrangler.jsonc` | Wrangler 配置（含 `*/5 * * * *` Cron Trigger 与 `SRVF_STATE` KV 绑定） |
| `README.md` | 本说明 |

## 多人推送配置（凭证只放 Secret，不进代码与日志）

Worker 同时提供 WxPusher 两种官方接口，可任选其一或同时启用，按逗号 / 空格 / 换行分隔多个值：

1. **极简推送 SPT（多人）**：`WXPUSHER_SPT` 填 1 个或多个 SPT（最多 10 个）。1 个用 `spt` 字段，多个自动转 `sptList` 一次批量 POST `/api/send/message/simple-push`。
2. **标准推送（多人 / 群发）**：`WXPUSHER_APP_TOKEN` + `WXPUSHER_UIDS`（多个 UID）和/或 `WXPUSHER_TOPIC_IDS`（多个主题 ID），POST `/api/send/message`，`contentType: 2`、`verifyPayType: 0`。

Dashboard 操作：设置 → 变量和机密 → 添加变量，变量名填上述名称，**「值」右侧勾「密钥」复选框**，环境选「生产」→ 添加变量并部署。KV 命名空间 `SRVF_STATE` 仍需绑定（存 `pushed_tids` 与 `fail_state`）。

推送规则：每 5 分钟 Cron 扫活动版第一页，仅推 `tid > BASELINE_MAX_TID`（当前 19770，即启用推送时的历史基线）且不在 KV `pushed_tids` 中的新帖，**包含事后补发的已结束活动**，单次最多 3 条；详情串行抓取并带 15s 超时 + 1.5s 退避重试；所有配置的推送目标均受理成功才写入 KV，失败下轮自动重试。公开接口不含任何凭证，也不提供触发推送的 HTTP 入口。

## 源站保护与节能

- **缓存优先**：普通代理请求与 Cron 都先读 `caches.default`，命中且未过期（TTL 300s）则不打源站；`fresh=1` 才强制直抓并刷新缓存。
- **无新帖跳过详情**：`PREWARM_DETAILS = 0`，列表无新 tid 时一轮只发 1 次列表请求，日请求从约 1,152 降到约 288 次（约降 75%）；详情由前端按需读缓存。
- **失败退避**：源站连续失败时 KV `fail_state` 记录连续次数，随后 5 / 10 / 20 / 30 分钟内降为 1 轮重试、12s 超时，成功一轮后清零；退避不影响新帖检测与推送。
- **前端节流**：`index.html` 手动刷新 60 秒冷却，`live.js` 单次最多抓 6 条详情（并发 3）。

## 部署方式

### 方式一：Dashboard 在线编辑
1. Cloudflare Dashboard → **Workers & Pages** → **创建 Worker**，命名 `srvf-api`。
2. 将 `worker.js` 全文粘贴到「编辑代码」，点「保存并部署」。
3. **设置 → 域和路由 → 添加 → 自定义域**，绑定 `srvf-api.bd7ovy.qzz.io`（DNS 已在 Cloudflare 托管，自动签证书）。
4. **Triggers → Cron Triggers → 添加 Cron Trigger**，填 `*/5 * * * *`。

### 方式二：Wrangler CLI
```bash
npm install -g wrangler
wrangler login
wrangler deploy
```
`wrangler.jsonc` 已包含 Cron Trigger；自定义域可在 Dashboard 添加或取消注释 `routes`。

## 接口约定

| 请求 | 说明 |
| --- | --- |
| `/probe` 或 `/`（不带 `url`） | 连通性探针，返回三组请求头测试结果 |
| `/?url=<论坛地址>` | 白名单代理，缓存优先，返回 `X-Decoded: utf-8`、`X-Cache: HIT/MISS`、`X-Fetched-At` |
| `/?url=<论坛地址>&fresh=1` | 绕过缓存直抓官网并刷新缓存 |

白名单仅允许 `http://www.srvf.cn` 的 `forumdisplay&fid=45` 与 `viewthread&tid=数字`，防止被当作开放代理滥用。

## 前端接入

`srvf-activities/scripts/live.js` 已将 `PROXIES[0]` 指向 `https://srvf-api.bd7ovy.qzz.io/?url=`，识别 `X-Decoded: utf-8` 与 `X-Fetched-At`；打开页面读预热缓存，点「↻ 刷新」带 `fresh=1` 强制实时（60 秒冷却），Worker 异常时依次回退公共代理、原 JSONP 代理与仓库静态 JSON。

## 免费版限额参考

100,000 请求/日、10 ms CPU/请求、50 子请求/请求、6 并发出站连接、5 个 Cron Trigger/账号。当前每轮 Cron 正常 1 次列表（无新帖时 0 次详情），有新帖时最多 3 次详情串行（各最多 2 轮重试）+ 每帖最多 2 次 WxPusher POST；远低于限额。

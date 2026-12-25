# srvf-api · Cloudflare Worker 转码代理 + 新帖推送

为 `https://bd7ovy.github.io/srvf-activities/` 提供实时抓取能力：将纯 HTTP、GBK 编码、无 CORS 头的 SRVF 论坛活动版块页面，转成带 CORS 的 UTF-8 文本，并配合 Cache API + Cron 预热实现秒开与实时刷新；同一次 Cron 还负责检测新帖并调用 WxPusher 极简推送 SPT，绕过 GitHub Actions 定时调度的高峰延迟。

## 文件说明

| 文件 | 用途 |
| --- | --- |
| `worker.js` | Worker 完整代码（白名单代理、探针、Cron 预热、`fresh=1` 强制实时、新帖检测与 WxPusher 推送） |
| `wrangler.jsonc` | Wrangler 配置（含 `*/5 * * * *` Cron Trigger 与 `SRVF_STATE` KV 绑定） |
| `README.md` | 本说明 |

## 新帖推送配置（两条命令）

1. 创建 KV namespace，把输出里的 `id` 填进 `wrangler.jsonc` 的 `SRVF_STATE.id`：
   ```bash
   npx wrangler kv namespace create SRVF_STATE
   ```
2. 设置 WxPusher 极简推送 SPT 为 Worker Secret（不进代码、不进日志）：
   ```bash
   npx wrangler secret put WXPUSHER_SPT
   ```
3. 部署：`npx wrangler deploy`

推送规则：每 5 分钟 Cron 扫活动版第一页，仅推 `tid > BASELINE_MAX_TID`（当前 19770，即启用推送时的历史基线）且不在 KV `pushed_tids` 中的新帖，单次最多 3 条；再按活动开始/结束时间过滤，**只推未开始或进行中的活动**，与网页端默认「待参加」视图一致，已结束或时间待定的补发帖记录日志并跳过；详情抓取复用已验证的浏览器请求头 + GBK 解码；推送成功或按规则跳过的 tid 写入 KV，抓取/推送失败不写 KV、下次 Cron 自动重试。源站响应常 15~30s 且偶发断连，故详情串行抓取并带 20s 超时 + 2 轮重试。前端公开接口不含任何凭证，也不提供触发推送的 HTTP 入口。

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
| `/?url=<论坛地址>` | 白名单代理，返回 `X-Decoded: utf-8`、`X-Cache: HIT/MISS`、`X-Fetched-At` |
| `/?url=<论坛地址>&fresh=1` | 绕过缓存直抓官网并刷新缓存 |

白名单仅允许 `http://www.srvf.cn` 的 `forumdisplay&fid=45` 与 `viewthread&tid=数字`，防止被当作开放代理滥用。

## 前端接入

`srvf-activities/scripts/live.js` 已将 `PROXIES[0]` 指向 `https://srvf-api.bd7ovy.qzz.io/?url=`，识别 `X-Decoded: utf-8` 与 `X-Fetched-At`；打开页面读预热缓存，点「↻ 刷新」带 `fresh=1` 强制实时，Worker 异常时依次回退公共代理、原 JSONP 代理与仓库静态 JSON。

## 免费版限额参考

100,000 请求/日、10 ms CPU/请求、50 子请求/请求、6 并发出站连接、5 个 Cron Trigger/账号。当前每次 Cron 最多 1 次列表 + 3 次详情 fetch（失败各重试 1 次）+ 3 次 WxPusher POST；详情串行抓取以适配源站慢速老站。

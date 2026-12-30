#!/usr/bin/env python3
"""把 BD7OVY/Horizon 每日中文简报同步到 BD7OVY/bd7ovy.github.io 的 blog/ 下。

用法：在 bd7ovy.github.io 仓库根目录运行，Horizon 的 gh-pages 已 checkout 到 horizon-site/。
- 读取 horizon-site/_posts/*-summary-zh.md（最近 30 天）
- 为每份简报生成 blog/horizon-YYYY-MM-DD.html（沿用博客现有样式）
- 重建 blog/index.html 的 .post-list，按日期倒序排列
"""
import glob
import html
import os
import re

SITE_BLOG = "blog"
HORIZON_POSTS = os.environ.get("HORIZON_POSTS_DIR", "horizon-site/_posts")
MAX_IMPORT = 30


inline_re = re.compile(r"(\[([^\]]+)\]\(([^)]+)\)|`([^`]+)`|\*\*([^*]+)\*\*)")


def inline(text):
    def repl(m):
        if m.group(1).startswith("["):
            url = html.escape(m.group(3), quote=True)
            attrs = "" if m.group(3).startswith("#") else ' target="_blank" rel="noopener"'
            return f'<a href="{url}"{attrs}>{html.escape(m.group(2))}</a>'
        if m.group(4) is not None:
            return f"<code>{html.escape(m.group(4))}</code>"
        return f"<strong>{html.escape(m.group(5))}</strong>"
    s = html.escape(text).replace("\\_", "_")
    s = re.sub(r"&lt;a id=&quot;([^&]+)&quot;&gt;&lt;/a&gt;", r'<a id="\1"></a>', s)
    return inline_re.sub(repl, s)


def md_to_html(md):
    md = re.sub(r"^---\n.*?\n---\n", "", md, flags=re.S).strip()
    md = md.replace("{% raw %}", "").replace("{% endraw %}", "")
    out, para, items, in_ol = [], [], [], False

    def flush_para():
        nonlocal para
        if para:
            out.append("<p>" + "<br>".join(inline(x) for x in para) + "</p>")
            para = []

    def flush_ol():
        nonlocal in_ol, items
        if in_ol:
            out.append("<ol>" + "".join("<li>" + inline(x) + "</li>" for x in items) + "</ol>")
            items, in_ol = [], False

    for raw in md.splitlines():
        line = raw.strip()
        if not line:
            flush_para(); flush_ol(); continue
        if line == "---":
            flush_para(); flush_ol(); out.append("<hr>"); continue
        if re.fullmatch(r'<a id="[^"]+"></a>', line):
            flush_para(); flush_ol(); out.append(line); continue
        m_ol = re.match(r"^\d+\.\s+(.+)$", line)
        if m_ol:
            flush_para(); in_ol = True; items.append(m_ol.group(1)); continue
        flush_ol()
        if line.startswith("### "):
            flush_para(); out.append("<h4>" + inline(line[4:]) + "</h4>")
        elif line.startswith("## "):
            flush_para(); out.append("<h3>" + inline(line[3:]) + "</h3>")
        elif line.startswith("# "):
            flush_para(); out.append("<h3>" + inline(line[2:]) + "</h3>")
        elif line.startswith("> "):
            flush_para(); out.append("<blockquote><p>" + inline(line[2:]) + "</p></blockquote>")
        else:
            para.append(line)
    flush_para(); flush_ol()
    return "\n".join(out)


NAV = """  <!-- 顶部导航栏 -->
  <header class="top-bar">
    <div class="shell-prompt">
      <span class="prompt-symbol">&gt; $</span>
      <span class="command">cd /home/BD7OVY/blog</span>
      <span class="cursor"></span>
    </div>
    <nav class="nav-menu">
      <a href="../index.html">个人主页</a>
      <div class="nav-dropdown">
        <span class="nav-label">产品文档</span>
        <div class="nav-submenu">
          <a href="../docs/car-rental-analysis.html">短租平台经营分析工具</a>
          <a href="../docs/sales-analysis-platform.html">销售经营分析平台</a>
          <a href="../docs/srvf-activities.html">公益救援活动</a>
        </div>
      </div>
      <div class="nav-dropdown">
        <span class="nav-label">博客</span>
        <div class="nav-submenu">
          <a href="index.html">博客首页</a>
          <a href="cloudflare-worker-srvf-realtime.html">SRVF 抓取与 WxPusher App 推送开发文档</a>
        </div>
      </div>
      <div class="nav-dropdown">
        <span class="nav-label">数据分析工具集</span>
        <div class="nav-submenu">
          <a href="https://bd7ovy.github.io/car-rental-analysis/">短租平台经营分析工具</a>
          <a href="https://bd7ovy.github.io/sales-analysis-platform/">销售经营分析平台</a>
          <a href="https://bd7ovy.github.io/srvf-activities/">公益救援活动汇总</a>
        </div>
      </div>
    </nav>
  </header>
"""

FOOT = """  <footer class="site-footer">
    <p> BD7OVY all rights reserved. @2026</p>
  </footer>
</body>
</html>
"""


def read_stat(body):
    count = re.search(r"从\s*(\d+)\s*条内容中筛选出\s*(\d+)\s*条", body)
    return f"从 {count.group(1)} 条内容中筛选出 {count.group(2)} 条重要资讯" if count else "每日海外信息差雷达"


def make_post(date, md):
    body = md_to_html(md)
    title = f"Horizon 海外信息差雷达 · {date}"
    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>{title} - 博客 | 某的自留地</title>
  <link rel="stylesheet" href="../style.css?v=4">
  <link rel="stylesheet" href="blog.css?v=1">
</head>
<body>
{NAV}
  <!-- 正文 -->
  <main class="blog-section">
    <div class="blog-eyebrow">&gt; $ cat ./blog/horizon-{date}.md</div>
    <div class="blog-head">
      <h2>{title}</h2>
      <a href="index.html">← 返回博客</a>
    </div>
    <div class="blog-meta">
      <span>{date} · {read_stat(body)}</span>
      <span><a href="https://bd7ovy.github.io/Horizon/">Horizon 项目页</a></span>
    </div>
    <div class="blog-body">
{body}
    </div>
    <div class="blog-foot">
      <a href="index.html">← 返回博客列表</a>
      <a href="https://bd7ovy.github.io/Horizon/">查看 Horizon 完整归档 ↗</a>
    </div>
  </main>

{FOOT}"""


def summary_meta(date, md):
    body = md_to_html(md)
    heads = re.findall(r"<h4>(.*?)</h4>", body)
    titles = [re.sub(r"\s*⭐️?\s*\d+\.\d+/10", "", re.sub(r"<[^>]+>", "", h)).strip() for h in heads[:3]]
    desc = read_stat(body) + ("：" + "、".join(titles) if titles else "")
    return {
        "date": date,
        "href": f"horizon-{date}.html",
        "tag": "Horizon / 海外信息差雷达",
        "title": f"Horizon 海外信息差雷达 · {date}",
        "desc": html.escape(desc, quote=False),
    }


def item_html(entry, idx):
    return f"""      <a class="post-item" href="{entry['href']}">
        <span class="pi-code">{idx:02d}</span>
        <span class="pi-date">{entry['date']} · {entry['tag']}</span>
        <span class="pi-title">{entry['title']}</span>
        <span class="pi-desc">{entry['desc']}</span>
        <span class="pi-more">阅读全文 →</span>
      </a>"""


def update_index(index_text, horizon_entries):
    m = re.search(r'(<div class="post-list">)(.*?)(\n    </div>\n  </main>)', index_text, flags=re.S)
    if not m:
        raise SystemExit("Cannot locate .post-list in blog/index.html")
    existing = re.findall(r'<a class="post-item".*?</a>', m.group(2), flags=re.S)
    others = []
    for blk in existing:
        href = re.search(r'href="([^"]+)"', blk)
        dm = re.search(r'pi-date">(\d{4}-\d{2}-\d{2})', blk)
        # horizon-* 是本脚本生成的，每次重建时全部丢弃，只保留博客原有文章
        if href and not os.path.basename(href.group(1)).startswith("horizon-"):
            others.append((dm.group(1) if dm else "0000-00-00", blk.strip()))
    others.sort(reverse=True)

    all_html = [item_html(e, i + 1) for i, e in enumerate(horizon_entries)]
    offset = len(all_html)
    all_html += [re.sub(r'<span class="pi-code">\d+</span>', f'<span class="pi-code">{offset + i + 1:02d}</span>', blk)
                 for i, (_, blk) in enumerate(others)]
    new_list = m.group(1) + "\n" + "\n".join(all_html) + m.group(3)
    return index_text[:m.start()] + new_list + index_text[m.end():]


def main():
    blog_dir = os.path.join(os.getcwd(), SITE_BLOG)
    index_path = os.path.join(blog_dir, "index.html")
    if not os.path.isfile(index_path):
        raise SystemExit("Run this script from the bd7ovy.github.io repo root.")
    if not os.path.isdir(HORIZON_POSTS):
        raise SystemExit(f"Horizon posts dir not found: {HORIZON_POSTS}")
    index_text = open(index_path, encoding="utf-8").read()

    found = []
    for path in glob.glob(os.path.join(HORIZON_POSTS, "*-summary-zh.md")):
        m = re.search(r"(\d{4}-\d{2}-\d{2})-summary-zh\.md$", path)
        if m:
            found.append((m.group(1), path))
    found.sort(reverse=True)

    horizon_entries = []
    for date, path in found[:MAX_IMPORT]:
        md = open(path, encoding="utf-8").read()
        post_path = os.path.join(blog_dir, f"horizon-{date}.html")
        content = make_post(date, md)
        try:
            old = open(post_path, encoding="utf-8").read()
        except FileNotFoundError:
            old = None
        # 内容变了就覆盖（简报可能被同日重跑覆盖），内容不变则不写，保持幂等
        if old != content:
            with open(post_path, "w", encoding="utf-8") as f:
                f.write(content)
            print("updated" if old is not None else "created", os.path.basename(post_path))
        horizon_entries.append(summary_meta(date, md))

    new_index = update_index(index_text, horizon_entries)
    if new_index != index_text:
        with open(index_path, "w", encoding="utf-8") as f:
            f.write(new_index)
        print("updated blog/index.html, horizon posts:", len(horizon_entries))
    else:
        print("blog/index.html unchanged")


if __name__ == "__main__":
    main()

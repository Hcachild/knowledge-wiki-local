# knowledge-wiki-local

把 Anthropic [`managed-agents/knowledge-wiki`](https://github.com/anthropics/claude-quickstarts/tree/main/managed-agents/knowledge-wiki) 的**方法**在本地复现：同一个 `_schema.md`、同一套四阶段流程、同样的四份 system prompt，但不依赖 Anthropic 托管平台（memory store / agents / sessions / workflow）。

模型走任意 Anthropic 兼容的 Messages 端点（默认火山方舟 `ark-code-latest`），`read / write / edit / glob / grep` 五个工具、agent 循环和四阶段编排都由本项目自己实现，另带一个可浏览、可搜索、可问答、可看链接图谱的本地 Web 界面。

## 为什么需要这个

上游 quickstart 的 `utilities.py` 里有 40 处 `.beta.*` 调用、**0 个工具实现**——agent 循环、沙箱、持久存储、编排全部外包给了平台。兼容网关只提供 `/v1/messages`，那六个平台接口一律 404。所以不是换个 base_url 能解决的，得把运行时补上。

## 快速开始

```bash
pip install -r requirements.txt
cp .env.example .env        # 填 ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL / KW_MODEL

python run_build.py          # 用 corpus/ 建库到 wiki/（默认参数即可）
python run_ui.py             # 打开 http://127.0.0.1:8765
```

仓库里已经附带一份建好的 `wiki/`（Squarespace / Permira 私有化，64 个页面）和对应的 `corpus/`（8 份 SEC EDGAR 文件），**不配置 key 也能直接 `run_ui.py` 浏览**；只有点击 Ask 或重新构建时才需要模型凭据。

## 结构

```
kw_local/
  config.py     凭据与路径（环境变量或 .env）
  llm.py        Messages 调用 + 重试 + token 计账
  tools.py      5 个文件工具，虚拟根 /wiki（可写）和 /corpus（只读）
  agent.py      单 agent 循环：model → tool_use → 执行 → tool_result
  prompts.py    上游 schema 与四份 system prompt（只改挂载路径）
  upstream_prompts/  analyzer / organizer 原始 prompt
  build.py      extract → resolve → analyze → organize
  ask.py        只读查询
  translate_wiki.py  把建好的 wiki 逐页翻译成中文（校验 wikilink / 出处 / frontmatter）
  server.py     FastAPI 后端
run_build.py    构建 CLI
run_ask.py      单次问答 CLI
run_ui.py       Web 界面入口
web/            index.html / style.css / app.js（无构建步骤）
corpus/         源文档（每份首行 [SOURCE: ...]）
wiki/           产出的知识库（可直接浏览）
runs/           每次构建的 report.json（gitignored）
```

## Web 界面

```bash
python run_ui.py                                  # 默认 http://127.0.0.1:8765
python -m uvicorn kw_local.server:app --port 8765 # 等价写法
```

「尽调档案 / 研究桌」风格的三栏界面，全中文：

- **左栏**：按 `Front matter / Entities / Metrics / Relations / Open questions` 分组的全部页面
- **中间**：Markdown 渲染；`[[wikilink]]` 可点击、缺失目标显示为红链；`[source | as-of]` 渲染为出处 chip；`CONFLICT` 高亮
- **右栏**：Ask the wiki（只读分析员，显示耗时、工具调用轨迹和 token）+ 当前页的反链 / 出链
- **搜索**：页头搜索框（`/` 聚焦），跨全文按行匹配，点击跳转并高亮命中行
- **Atlas**：把全库页面与 wikilink 画成力导向图，点击节点跳页，`#/map` 可直达
- **`?ask=...`**：打开页面自动提问，便于分享问题链接

后端接口：`/api/tree` `/api/page/{slug}` `/api/search` `/api/graph` `/api/ask` `/api/meta`。

## 用法

```bash
# 构建（全量）
python run_build.py --corpus corpus --wiki wiki --batch-chars 30000 --concurrency 2

# 只跑某一阶段（调试用）
python run_build.py --only extract

# 命令行查询
python run_ask.py "What was the per-share cash consideration in the take-private?"

# 把 wiki 翻译成中文（已附带的中文 wiki 即由此脚本产出）
python -m kw_local.translate_wiki --concurrency 3 --skip-translated
```

### 环境变量

| 变量 | 作用 | 默认 |
|---|---|---|
| `ANTHROPIC_API_KEY` | 模型凭据（也可写在 `.env`） | 必填 |
| `ANTHROPIC_BASE_URL` | Anthropic 兼容端点 | Ark `https://ark.cn-beijing.volces.com/api/plan` |
| `KW_MODEL` | 模型 id | `ark-code-latest` |
| `KW_LOCAL_ENV` | 读哪个 .env | 仓库根 `.env` |
| `KW_MAX_TOKENS` | 单次输出上限 | 32000 |
| `KW_CONCURRENCY` | 并行 agent 数 | 2 |
| `KW_THINKING` | 设为 1 打开 thinking | 关 |

> 用官方 Claude API 时把 `ANTHROPIC_BASE_URL` 设为 `https://api.anthropic.com`、`KW_MODEL` 换成 Claude 模型 id。
> 注意上游 quickstart 本身还依赖 Managed Agents 平台（memory store / sessions），这里的本地版**不需要**平台权限。

## 四阶段

| 阶段 | agent | 输入 | 产出 |
|---|---|---|---|
| extract | 每批一个，并行 | `/corpus` 下该批文档 | `entities/` `relations/` `metrics/` `open_questions/` |
| resolve | 1 个 | `open_questions/` 前 10 条 | 标 RESOLVED / CONFIRMED UNRESOLVABLE |
| analyze | 每批一个，并行 | 该批文档 + 已建页面 | 回查事实、补漏、写 `escalations.md` |
| organize | 1 个 | 整个 wiki | 合并重复、修链接、`_index.md`、`SKILL.md` |

切批按字符数贪心打包，单篇超限则在段落/行边界切开（上游 PR #576 指出过任意切片会把数字切断）。

## 实测

8 份文档 / 89,702 字符 → 11.7 分钟、309 次调用、64 个文件 / 135,497 字符。验收问答（对价、Tock 出售、语料中不存在的 FY2023 EBITDA 拒答）全部正确，详见 [RESULTS.md](RESULTS.md)。

## 和上游的差异

**保留的**：`_schema.md` 全文、四份 system prompt 全文、单写者规则、别名/去重规则、`[source | as-of]` 出处、superseded 值的 `valid_to`、冲突不合并、只读查询、`Not in the wiki` 拒答。

**替换的**：

| 上游 | 本地 |
|---|---|
| memory store（带版本、30 天回滚） | 普通文件夹，无版本快照 |
| 平台 `agent_toolset_20260401` | `tools.py` 里的 5 个函数 |
| session / thread / event stream | 同步函数调用 + 控制台日志 |
| dynamic workflow（lead agent 自己写编排） | `build.py` 里硬编码的四阶段 |
| `permission_policy` / 预算硬中断 | 无（只有 token 计账） |

**没做的**：版本快照与回滚、事件流审计、`dreaming` 增量维护、成本美元换算（不同端点计价不同，只统计 token）。

**比上游好的地方**：本地文件写冲突可控（上游承认共享页并发写约 5% 行丢失）。

## 已知问题

- `ark-code-latest` 有时把 `metrics/<doc_slug>.md` 的 slug 写成下划线，与 schema 的连字符规则冲突；organizer 阶段会修一部分，不保证全修。
- 并发写同一实体页没有锁，靠 prompt 里的「写完读回再合并」兜底。
- 输出质量依赖模型对长 schema 的服从度，换模型需要重测。

## 致谢与许可

方法与 prompt 来自 Anthropic 的 [claude-quickstarts](https://github.com/anthropics/claude-quickstarts)（MIT），详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。本仓库代码以 MIT 许可发布，见 [LICENSE](LICENSE)。

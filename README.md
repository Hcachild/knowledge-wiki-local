# knowledge-wiki-local

把 Anthropic [`managed-agents/knowledge-wiki`](https://github.com/anthropics/claude-quickstarts/tree/main/managed-agents/knowledge-wiki) 的**方法**在本地复现，并扩展成一套**多场景、全生命周期的 LLM Wiki**：

- **场景隔离**：每个实验场景（如“私有化交易 Wiki”“货物运输 Wiki”）拥有独立的语料、Wiki、快照、提问记录，互不干扰，随时切换。
- **完整全链路**：创建（建库）→ 读取/检索问答（带出处与查阅页面）→ 更新（新增文档增量合并）→ 版本快照与回滚。
- **Web 界面**：档案风格三栏界面，全中文；场景切换、语料管理、更新进度、快照恢复都可在界面完成。

模型走任意 Anthropic 兼容的 Messages 端点（默认火山方舟 `ark-code-latest`），`read / write / edit / glob / grep` 五个工具、agent 循环和四阶段编排都由本项目自己实现，不依赖 Anthropic 托管平台（memory store / agents / sessions / workflow）。

## 快速开始

```bash
pip install -r requirements.txt
cp .env.example .env        # 填 ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL / KW_MODEL

python run_ui.py            # 打开 http://127.0.0.1:8765
```

仓库已附带两个建好的示例场景（`scenes/`）：

| 场景 ID | 名称 | 内容 |
|---|---|---|
| `squarespace-permira` | 私有化交易 Wiki | Squarespace × Permira 私有化，8 份 SEC EDGAR 文件，64 页 |
| `freight-wiki` | 货物运输 Wiki | 云帆国际物流的运价、操作手册、投诉记录（含一次增量更新） |

**不配置 key 也能直接 `run_ui.py` 浏览**；只有点击“提问”或“更新/构建 Wiki”时才需要模型凭据。

## 场景隔离

每个场景是 `scenes/<id>/` 下的一个自包含目录：

```
scenes/<id>/
  scene.json      名称、描述、创建/更新时间、模型
  manifest.json   已入库文档（sha256）与构建/更新历史
  corpus/         源文档（每份首行 [SOURCE: ...]）
  wiki/           产出的知识库（markdown + YAML frontmatter + [[wikilink]]）
  snapshots/      更新/重建/恢复前的自动快照（gitignored）
  runs/           每次运行的 report.json（gitignored）
  jobs/           最近任务的状态与日志（gitignored）
  sessions.json   对话会话、问答记录与工具调用步骤（gitignored）
  queries.jsonl   提问历史日志（gitignored）
```

- 在界面右上角**“场景 ▾”**里切换、新建、删除场景；路由形如 `#/s/<id>/page/<slug>`，每个场景的书签互不影响。
- 搜索、图谱、引用关系、提问历史、语料面板全部只作用于当前场景。
- CLI 同样支持场景：`python run_build.py --scene freight-wiki`、`python run_ask.py --scene freight-wiki "..."`。

## 全生命周期

| 阶段 | 做什么 | 入口 |
|---|---|---|
| **创建** | 新建场景 → 添加语料 → 构建 Wiki（四阶段：extract → resolve → analyze → organize） | 界面“新建场景”→ 粘贴/上传文档 → “构建 Wiki”；或 `POST /api/scenes/{id}/update {"kind":"build"}` |
| **读取** | 浏览页面（wikilink / 出处 chip / 冲突高亮）、全文搜索、链接图谱 | 左栏、搜索框、图谱 |
| **检索问答** | 只读分析员读 wiki 作答，返回答案 + 出处 + **查阅页面** + 工具轨迹 + token 统计；记录最近提问 | 右栏“问问知识库” / `POST /api/scenes/{id}/ask` |
| **更新** | 向场景追加新文档（或修改已有文档），**只处理新增/变更的文档**（按 sha256 判断），抽取后合并进已有实体页；resolve 与 organize 仍作用于整个 wiki；更新前自动快照 | 右栏“语料与更新”→ 添加文档 → “更新 Wiki”；或 `{"kind":"update"}` |
| **版本** | 更新/重建/恢复前自动创建快照；可查看快照列表并恢复（恢复前也会自动另存当前版本）；`manifest.json` 记录每次变更 | “版本快照”→ 恢复；或 `POST /api/scenes/{id}/snapshots/{snap}/restore` |
| **重建** | 清空旧 wiki，用全部语料重来（重建前自动快照） | “全量重建”；或 `{"kind":"rebuild"}` |
| **删除语料** | 语料列表每行有“删除”按钮：未入库的文档直接移除；已入库的文档只删语料并清 manifest，已生成的 wiki 页面要“全量重建”才会清除（界面会提示） | “语料文件”列表 → 删除；或 `DELETE /api/scenes/{id}/docs/{name}` |

任务在后台线程运行，界面每 1.5 秒轮询 `GET /api/scenes/{id}/job`，展示当前阶段（抽取/补缺/核对/整理）、进度条和日志；完成后自动刷新目录与页面。

## 支持的文档格式

添加语料时可上传：

| 格式 | 扩展名 | 转换方式 |
|---|---|---|
| Word | `.docx` | 段落与表格按原顺序提取，表格转 `| 单元格 | … |` 行 |
| Excel | `.xlsx` / `.xlsm` | 每个工作表一节，行转管道分隔文本；超过 4000 行截断，超过 80 列截断 |
| PowerPoint | `.pptx` | 每页幻灯片一节，文本框与表格 |
| PDF | `.pdf` | 按页提取文本（`## 第 N 页`）；**扫描件无文本层会拒绝并提示先 OCR** |
| CSV / TSV | `.csv` / `.tsv` | 行转管道分隔文本 |
| HTML | `.html` / `.htm` | 去标签取正文，忽略 script/style |
| 纯文本 | `.txt` / `.md` / `.markdown` | 直接入库；已有 `[SOURCE: ...]` 则保留 |

每个转换后的 `.txt` 首行自动带上 `[SOURCE: 原文件名 | format: 原格式 | converted: 日期]`，原文件名（去扩展名）作为文档 slug 来源。上传入口：界面“选择文件”，或 `POST /api/scenes/{id}/docs/upload`（multipart 字段 `files`，可多个）。旧 `.doc` / `.xls` 不支持，需先另存为 `.docx` / `.xlsx`；单文件上限 40 MB。

## Web 界面

```bash
python run_ui.py                                  # 默认 http://127.0.0.1:8765
python -m uvicorn kw_local.server:app --port 8765 # 等价写法
```

Vibe Coding 风格三栏布局，全中文：

- **左栏（深色）**：场景切换器（场景名 ▾ / 场景管理弹窗）、`＋ 新会话`、**会话列表**（标题、时间、消息数，可切换/删除；点击会话会切回问答模式）；底部入口：`解析 / 更新 Wiki`（切换到解析更新模式）、链接图谱、场景管理
- **中间（双模式）**：
  - **问答模式**（默认）：当前会话的消息流 —— 用户气泡 → **工具调用流程**（`TOOL 01 read /wiki/...` 竖排卡片**实时流式到达**，成功/失败徽标，点击展开参数与结果预览，wiki 页面步骤可一键在右侧打开）→ **最终回答**卡片（Markdown 渲染、出处 chip、可点击的 `[[wikilink]]`、查阅页面按钮、token/耗时统计）；底部输入框（Enter 发送，Shift+Enter 换行）；空会话显示场景欢迎页与动态示例问题
  - **解析更新模式**：顶部「问答模式 / 解析更新」切换，或点左侧「解析 / 更新 Wiki」进入。与问答模式共用同一个对话线程和底部输入框 —— 输入框上方多一排工具：`＋ 添加文档`、`粘贴文本`、`语料与快照`；可把文档**拖到对话区任意位置**或点添加（先以附件 chip 排队，可移除），按「解析更新」发送。随后中间出现一条**入库会话**：用户气泡（说明 + 文件 chips）→ **知识库构建员**的 **STEP 时间线**实时推进（文档转换 → 抽取 → 补缺 → 核对 → 整理，可点开看日志，失败标红）→ **FINAL OUTPUT 最终输出卡片**（页面 before → after、新增页面按钮可点击在右侧打开、耗时/模型调用/token/快照）。历史入库会话和问答会话一起显示在左侧列表（徽标区分「入库 / 问答」），可随时回看
- **右栏（文档查看器）**：顶部 `文档` 下拉选择（按 前置页/实体/指标/关系/开放问题 分组）+ 全文搜索（`/` 聚焦，命中行高亮）；正文渲染 wiki 页面（出处 chip、wikilink 跳转、反向链接/出链按钮），点击对话里的“查阅页面/在右侧查看该页面/引用链接”都会在右栏打开对应页面
- **弹层**：场景管理（切换/新建/删除）；链接图谱（力导向图）；语料与快照（查看/删除语料文档、恢复快照，手动触发更新或全量重建，结果同样生成入库会话）；粘贴文本（把文本添加为语料）
- **URL 参数**：`?mode=update` 直接进入解析更新模式；`?ask=...` 打开页面自动发起提问，便于分享问题链接

## 后端 API

| 方法 | 路径 | 作用 |
|---|---|---|
| GET/POST | `/api/scenes` | 列出 / 新建场景 |
| GET/DELETE | `/api/scenes/{id}` | 场景信息 / 删除场景 |
| GET | `/api/scenes/{id}/tree` · `page/{slug}` · `search?q=` · `graph` | 读取与检索 |
| POST | `/api/scenes/{id}/ask` | 检索问答：`{"question":"…","session_id":"可选"}`，返回 `record`（含 `steps` 工具步骤、`consulted` 查阅页面）与更新后的 `session`；不传 `session_id` 自动新建会话 |
| POST | `/api/scenes/{id}/ask/stream` | **流式问答**（NDJSON）：每执行完一个工具立刻推送 `{"type":"step","step":{…}}`，最后推送 `{"type":"final"}` 与 `{"type":"done","payload":{record, session}}`；前端边收边渲染时间线 |
| GET | `/api/scenes/{id}/sessions` · `sessions/{sid}` · DELETE `sessions/{sid}` | 会话列表 / 会话详情 / 删除会话（`kind`: `chat` 问答 · `ingest` 入库） |
| POST | `/api/scenes/{id}/sessions/ingest` | 创建入库会话并启动任务：`{"docs":[...已上传文档],"doc_errors":[...],"note":"说明","action":"auto"\|"update"\|"rebuild"}` → 返回 `session` 与 `job`；任务结束后结果自动回写该会话（STEP 日志、新增页面、before/after 页数、快照） |
| GET/POST | `/api/scenes/{id}/docs` | 列出文档状态 / 添加粘贴文本（自动补 `[SOURCE: ...]` 头） |
| POST | `/api/scenes/{id}/docs/upload` | 上传 Word/Excel/PPT/PDF/CSV/HTML/文本（multipart `files`），服务端转纯文本入库 |
| DELETE | `/api/scenes/{id}/docs/{name}` | 删除一份语料文档（未入库直接移除；已入库同时清 manifest，Wiki 需“全量重建”才会清除） |
| POST | `/api/scenes/{id}/update` | 启动任务：`{"kind":"auto"\|"build"\|"update"\|"rebuild"}` |
| GET | `/api/scenes/{id}/job` | 当前/最近任务的状态、阶段、日志 |
| GET | `/api/scenes/{id}/snapshots` · POST `.../{snap}/restore` | 快照列表 / 恢复快照 |

## 结构

```
kw_local/
  config.py     凭据与路径（环境变量或 .env）
  llm.py        Messages 调用 + 重试 + token 计账
  tools.py      5 个文件工具，虚拟根 /wiki（可写）和 /corpus（只读）
  agent.py      单 agent 循环：model → tool_use → 执行 → tool_result
  prompts.py    上游 schema 与四份 system prompt（只改挂载路径）
  upstream_prompts/  analyzer / organizer 原始 prompt
  build.py      extract → resolve → analyze → organize（支持增量 files 与进度事件）
  ask.py        只读查询
  scenes.py     场景、manifest、快照、后台任务、提问记录
  convert.py    Word/Excel/PPT/PDF/CSV/HTML → 带出处头的纯文本
  translate_wiki.py  把 wiki 逐页翻译成中文（校验 wikilink / 出处 / frontmatter）
  server.py     FastAPI 后端（场景化接口）
run_build.py    构建/更新 CLI（--scene）
run_ask.py      单次问答 CLI（--scene）
run_ui.py       Web 界面入口
web/            index.html / style.css / app.js（无构建步骤）
scenes/         各场景目录（见上）
```

## 用法

```bash
# 构建 / 更新（单场景；缺省处理该场景待入库文档）
python run_build.py --scene freight-wiki

# 只翻译
python -m kw_local.translate_wiki --concurrency 3

# 命令行问答
python run_ask.py --scene squarespace-permira "What was the per-share cash consideration?"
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
> 上游 quickstart 本身还依赖 Managed Agents 平台（memory store / sessions），本地版**不需要**平台权限。

## 四阶段

| 阶段 | agent | 输入 | 产出 |
|---|---|---|---|
| extract | 每批一个，并行 | 该批文档（更新时仅新增/变更的） | `entities/` `relations/` `metrics/` `open_questions/` |
| resolve | 1 个 | `open_questions/` 前 10 条 | 标 RESOLVED / CONFIRMED UNRESOLVABLE |
| analyze | 每批一个，并行 | 该批文档 + 已建页面 | 回查事实、补漏、写 `escalations.md` |
| organize | 1 个 | 整个 wiki | 合并重复、修链接、`_index.md`、`SKILL.md` |

切批按字符数贪心打包，单篇超限则在段落/行边界切开（上游 PR #576 指出过任意切片会把数字切断）。生成的 `*.partN.txt` 不会再被当作新文档入库。

## 实测

- 私有化交易场景：8 份文档 / 89,702 字符 → 11.7 分钟、309 次调用、64 页 / 135,497 字符（英文原始，中文版约 68k 字符）。验收问答（对价、Tock 出售、不存在的 EBITDA 拒答）全部正确，详见 [RESULTS.md](RESULTS.md)。
- 两个场景的语料、页面、搜索、图谱、提问记录完全隔离。

## 和上游的差异

**保留的**：`_schema.md` 全文、四份 system prompt 全文、单写者规则、别名/去重规则、`[source | as-of]` 出处、superseded 值的 `valid_to`、冲突不合并、只读查询、`Not in the wiki` 拒答。

**替换/新增的**：

| 上游 | 本地 |
|---|---|
| memory store（带版本、30 天回滚） | 场景内文件夹 + 本地快照/恢复 |
| 平台 `agent_toolset_20260401` | `tools.py` 里的 5 个函数 |
| session / thread / event stream | 后台任务 + 进度轮询 + 控制台/任务日志 |
| dynamic workflow（lead agent 自己写编排） | `build.py` 里硬编码的四阶段 |
| `permission_policy` / 预算硬中断 | 无（只有 token 计账） |
| 单语料库 | **多场景隔离**（`scenes/<id>/`） |
| 新文档需整库重建（dreaming 另算） | **增量更新**：只抽取新增/变更文档并合并进现有页面 |

## 已知问题

- 模型偶尔会把 `metrics/<doc_slug>.md` 的 slug 写成下划线，与 schema 的连字符规则冲突；organizer 阶段会修一部分，不保证全修。
- 并发写同一实体页没有锁，靠 prompt 里的「写完读回再合并」兜底。
- 增量更新依赖文档 sha：修改已有文档会整篇重新抽取，可能产生重复事实，靠 organizer 合并。
- 扫描版 PDF 没有文本层，导入会报错，需要先做 OCR；旧版 `.doc` / `.xls` 需另存为 `.docx` / `.xlsx`；Word/PPT 中的图片、图表文字不提取。
- 大表格（Excel/CSV）超过 4000 行或 80 列会截断；超大文件建议拆分后导入。
- 复用自上游的 prompt 仍带并购语境（角色设定里的 Squarespace/Permira、`escalations.md` 称“红旗清单”）；用于非并购语料时可能出现“与本 deal 的关系”这类句子，可自行改写 `prompts.py` 中的角色描述。
- 输出质量依赖模型对长 schema 的服从度，换模型需要重测。

## 致谢与许可

方法与 prompt 来自 Anthropic 的 [claude-quickstarts](https://github.com/anthropics/claude-quickstarts)（MIT），详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。本仓库代码以 MIT 许可发布，见 [LICENSE](LICENSE)。

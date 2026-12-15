# 首次全量运行结果

日期：2026-12-14
模型：`ark-code-latest`（火山方舟 Anthropic 兼容入口 `/api/plan`）
语料：Squarespace / Permira 私有化，8 份 SEC 文件，89,702 字符
命令：`python run_build.py --corpus corpus --wiki wiki --batch-chars 30000 --concurrency 2`

## 规模

| 阶段 | agent 数 | 耗时 |
|---|---|---|
| extract | 6（并行 2） | 190.2s |
| resolve | 1 | 140.2s |
| analyze | 6（并行 2） | 229.1s |
| organize | 1 | 140.7s |
| **合计** | 14 | **700.4s（11.7 分钟）** |

调用 309 次，输入 625,541 token，输出 162,247 token，缓存读 11,077,888 token，错误 0。

## 产出

135,497 字符，64 个文件：

- `entities/` 30
- `metrics/` 10
- `relations/` 10
- `open_questions/` 10
- 根目录 4（`_index.md`、`_schema.md`、`SKILL.md`、`escalations.md`）

## 验收问答

**Q1 每股对价与生效时间**
> The per-share cash consideration was **$46.50 per share** in cash, and the take-private became effective on **October 17, 2024**, when the merger completed.
> [source: 8-k-20241017, 4-20241016-2586, 4-20241017-2596 | as-of: 2024-10-17]

正确。语料里确实没有 $44.00 的旧价（quickstart 档不含原始协议），wiki 没有编造。

**Q2 Tock 出售**
> Squarespace agreed to sell Tock LLC for **$400 million in cash**, subject to customary adjustments, to **American Express Travel Related Services Company, Inc.**, via a Securities Purchase Agreement entered into on **June 21, 2024**.
> [Sources: 8-k-20240621 | as-of 2024-06-21; ...]

正确，并主动指出这笔交易发生在私有化待决期间。

**Q3 FY2023 adjusted EBITDA（语料中不存在）**
> **Not in the wiki.** The wiki does not contain any FY2023 adjusted EBITDA figure... To answer the question you'd need the FY2023 Annual Report / Q4 earnings release, which is not in this data room.

正确拒答，并指出了缺哪份文件。

## 红旗清单（`escalations.md`）

organizer 自动排出的前几条，均为语料中的真实问题：

1. Anton Levy 既是 Squarespace 董事，又是 General Atlantic 关联公司雇员，其持股为 GASC 利益持有
2. $400M 的 Tock 出售发生在私有化签署后（2024-05-13 签约，2024-06-21 出售）
3. General Atlantic 套现约 $310M 同时把 8.9M 股滚入 TopCo，与公开要约股东待遇不同
4. "TopCo" 法定名称在 Form 4 中未披露
5. Form 4 备注里 "GAP III" 与 "GAPCO III" 命名不一致

## 与上游的差距

- 单篇 `8-k_20240909`（34.8K 字符）被切成 3 段，产生 `8-k-20240909-part1/2/3` 三个文档节点，实体页略有割裂
- 部分 `metrics/<doc>.md` 的 slug 一度写成下划线，organizer 修了一部分
- 没有版本快照、事件流、预算硬中断
- 没有跑上游的 21 题基准（题目不在仓库里），所以无法与"91.9 分"对比

## 多场景与全生命周期实测（2026-12-15）

新场景 `freight-wiki`（货物运输 Wiki，云帆国际物流）通过 HTTP API 走完整链路：

| 步骤 | 结果 |
|---|---|
| 新建场景 + 3 篇语料 → 构建 | 19 页（6 实体 / 3 指标 / 3 关系 / 3 开放问题），264 秒，75 次调用 |
| 追加《美西线运价调整通知》→ 增量更新 | 仅抽取新文档并合并进旧页；23 页，197 秒；新价 USD 2,750 生效、旧价 USD 2,350 保留为“旧价/已被取代”，并推算净涨幅 USD 220 |
| 问答「现在上海→洛杉矶 40HQ 多少钱？之前是多少？」 | 正确回答 2,750（2026-03-01 起）、2,350（原 Q1）、PSS 180 并入；引用 3 个查阅页面 |
| 追加《美东线开通通知》→ 更新 | 27 页；自动快照（含 manifest，23 页） |
| 恢复该快照 | 回到 23 页，manifest 同步回滚，新文档自动变为“待处理 1” |
| 再次更新 | 27 页，待处理归零；快照链 4 条 |

场景隔离：`squarespace-permira` 全程保持 64 页 / 8 篇文档 / 0 待处理，未受任何影响。

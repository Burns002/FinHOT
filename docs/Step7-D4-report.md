# Step 7-D4 交付报告：AI 评分与双层评分系统

> 在 D2（成本控制）、D3（内容理解）之上，新增 **AI 双层评分**：AI 只对各维度打分，**代码校验范围并计算总分**，最终排序可解释、可复现。
> 不扩大 AI 职责；不重构事件聚类 / 热度 / 日报排序；不引入预测。

---

## 1. 修改了哪些文件？

| 文件 | 动作 |
|---|---|
| `lib/editorial.js` | **修改**（新增 D4 双层评分常量/函数；`summarize` 组合评分块） |
| `tests/ai-editorial.test.mjs` | **修改**（因 `summarize` 新增第 2 次调用而同步计数，见 §18） |

## 2. 新增了哪些文件？

| 文件 | 说明 |
|---|---|
| `tests/ai-score.test.mjs` | **新增**（34 场景 / 79 断言） |

> 未新增 `lib/score.js`：现有 `editorial.js` 已承载评分逻辑（`scoreArticle`），按 §十三"不为了架构漂亮而拆"之约定**继续复用 editorial.js**。

---

## 3. 当前 AI Score Schema

```json
{
  "contentScore": { "relevance": 22, "credibility": 23, "specificity": 17, "timeliness": 14, "completeness": 12 },
  "impactScore":  { "marketRelevance": 24, "scope": 18, "magnitude": 17, "transmission": 18, "uncertainty": 11 },
  "confidence": 0.86
}
```

AI **只返回各维度分数**（+ confidence），**不返回总分**。

## 4. Content Score 怎么计算？

维度上限（代码常量 `CONTENT_DIMS`）：`relevance≤25 + credibility≤25 + specificity≤20 + timeliness≤15 + completeness≤15` → 求和 = **contentScore（0–100）**。

## 5. Impact Score 怎么计算？

维度上限（`IMPACT_DIMS`）：`marketRelevance≤25 + scope≤20 + magnitude≤20 + transmission≤20 + uncertainty≤15` → 求和 = **impactScore（0–100）**。
Impact Score **不是预测涨跌概率**，只衡量潜在金融影响范围与重要程度。

## 6. Final Score 怎么计算？

```
finalScore = round2(contentScore × 0.45 + impactScore × 0.55)   // 0–100
```
权重常量 `FINAL_WEIGHTS = { content: 0.45, impact: 0.55 }`（§三推荐值）。
**校验与计算全部由代码完成**（`parseScore`）：任一分值非"有限数字且 0≤v≤max" → **整组判非法 → 整体回退**。

## 7. heuristic fallback 怎么工作？

`buildScoreBlock(article, ctx, llm)`：AI 未启用 / budget 超限 / timeout / retry 失败 / 空响应 / JSON 无法解析 / 字段非法 → 返回 `heuristicScoreBlock(article)`：

```json
{ "score": <article._score 启发式主分数>, "contentScore": null, "impactScore": null,
  "scoreConfidence": null, "scoreSource": "heuristic", "scoreVersion": null }
```
`summarize` 永不抛异常；内容（D3）与评分（D4）相互独立，评分失败不影响内容结果。

## 8. scoreSource / scoreVersion 是否保存？

**是**。写入 `_summary`（加法式）：
- AI 成功：`scoreSource='ai'`、`scoreVersion='editorial-score-v1'`、`score`/`contentScore`/`impactScore`/`scoreConfidence` 均有值。
- 回退：`scoreSource='heuristic'`、`scoreVersion=null`、`score=article._score`。

> 注：`_score`（下游 events/reports 排序用）**未改动** —— D4 明确不重构排序逻辑（§一）。

## 9. receiptKey 是否复用 D2？

**完全复用**。`receiptKey = sha256(articleId|operation|model|promptVersion)`，D4 的 `operation='score'`、`promptVersion='editorial-score-v1'`，与 D3 的 `summarize`/`editorial-structured-v1` **互不污染**。同 receipt 命中 → 不重复调用、不重复计费。

## 10. promptVersion 是什么？

`export const SCORE_PROMPT_VERSION = 'editorial-score-v1'`（版本化常量）。

## 11. 是否存在直接 fetch？

**没有**。`editorial.js` 无任何 `fetch`；评分经 `scoreArticleAI → callLLM`（D2 唯一出口），继承 receipt/budget/timeout/retry/usage。

## 12. 是否存在第二套预算系统？

**没有**。评分与摘要共用 D2 的 `providers.callLLM` 预算层（`ai_budget.json` / `ai_receipts.jsonl`）。

---

## 13. 测试多少场景 / 断言？

**`tests/ai-score.test.mjs`：34 场景 / 79 断言 / 0 失败 / 0 跳过**（超过 §十二"≥30 场景"要求）。

| 组 | 覆盖 |
|---|---|
| A 正常评分 | 双层求和、加权公式（content100×0.45=45）、confidence 保存、scoreSource/scoreVersion、端到端写入 `_summary` |
| B 数值校验 | 小数合法 / 负数 / 超上限 / 字符串数字 / NaN·Infinity / 缺字段 / 多余字段 / 结构非法 / confidence 非法 |
| C JSON 解析 | 普通 / 前后文字 / ```json / 完全非法 |
| D Fallback | disabled / budget / timeout / retry 失败 / empty / parse 失败 / 字段非法 → 全部 heuristic |
| E D2 集成 | receipt 幂等（含 operation=score）/ model 变更 / usage·budget 记录 / 并发不破预算 |
| F 内容约束 | prompt 硬约束关键词 / AI 自报总分被忽略 / 内容与评分独立 / 永不抛 |
| G 污染检查 | 生产零污染 |

## 14. 失败多少？

**0**（全部套件）。

## 15. 全量回归多少？

| 套件 | 结果 |
|---|---|
| **ai-score（新增）** | **79 / 0 / 0** |
| ai-editorial | 77 / 0 / 0 |
| ai-budget | 69 / 0 / 0 |
| adaptive-scheduling | 45 / 0 / 0 |
| adaptive-intervals | 39 / 0 / 0 |
| source-scheduler | 86 / 0 / 1 |
| source-management | 110 / 0 / 1 |
| pipeline-ingestion | 99 / 0 / 1 |
| json-sources | 141 / 0 / 4 |
| rss-sources | 154 / 0 / 1 |
| tasks | 27 / 0 / 0 |
| server-automation | 31 / 0 / 0 |
| persist | **EBUSY（环境阻塞）** |
| scheduler | **EBUSY（环境阻塞）** |

**可运行套件合计：957 断言 / 0 失败 / 8 跳过**

## 16. EBUSY 是否仍只有 persist/scheduler？

**是**。仅 `persist.test.mjs`、`scheduler.test.mjs` 报 `spawnSync node EBUSY`（errno -4082，跨时区子进程探测，本机环境限制）。D4 新增/修改的测试无跨进程调用，不触发 EBUSY。

## 17. 生产 data 是否污染？

**零污染**。`data/sources.json` 与 `data/state/{daily_history,run_log,task_state}.json` mtime 仍 **2026-09-29 21:24**；生产 `data/state/` 无 `ai_*` 文件；测试均写 `FINHOT_STATE_DIR` 临时目录。

## 18. 是否扩大生产代码范围？

**未扩大生产文件范围**：唯一生产改动 `lib/editorial.js`（预计允许）。
**测试夹具同步**：`tests/ai-editorial.test.mjs` 因 `summarize` 自 D4 起**每次会发起 2 次调用**（content + score），同步更新了 8 处**计数断言**（1→2 / 2→4 / 200→400 等），**未删减、未弱化任何断言**；另将 C3 的超时 mock 由"等待真实 30s AbortController"改为"立即以 AbortError 拒绝"（超时结果等价，真实计时由 `ai-budget[9]` 的 `timeoutMs:50` 覆盖），以避免 4×30s 的测试耗时。

## 19. 是否增加了新的依赖？

**没有**。仅使用 Node 内置模块与现有 `callLLM`。

## 20. 是否仍停在 D4？

**是**。停在 Step 7-D4，不进入 D5。

---

## 关键设计决定（供验收）

1. **集成点**：`pipeline.js` / `tasks.js` 在禁改清单内，且二者均在 `scoreArticle` 之后调用 `summarize`（`pipeline.js:47/62`、`tasks.js:118/140`），故 D4 评分在 `summarize` 内组合，**不改任何禁改文件**。
2. **不改 `_score` / `_selected`**：D4 §一/§八 明确不重构排序；双层评分以**加法式字段写入 `_summary`**，`events.js`/`reports.js` 零影响（其只读 `_score`/`_summary.facts`/`_summary.whatHappened`）。
3. **每篇 2 次 LLM 调用**（content + score）：这是 §五"独立 operation"设计的直接结果，成本由 D2 预算层统一约束。
4. **confidence 只保存、不参与总分**（§四）。
5. **整体回退而非部分混合**（§七）：任一分值非法 → 整组 heuristic。

## 已知边界（D4 未做，符合 §十一）

实时行情 / 涨跌预测 / 买卖建议 / 事实核查 / Web 搜索 / 新数据源 / 事件聚类重构 / 热度重构 / 日报重构 / PostgreSQL / Redis / 多实例 AI 锁 / Token 截断系统 —— 均未涉及。

**停在 Step 7-D4，等待验收，不自动进入 D5。**

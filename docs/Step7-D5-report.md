# Step 7-D5 交付报告：AI 全链路验收与稳定性测试

> **定位：Step 7-D 收口验收。只加测试，不改任何生产逻辑。**
> 验证 D2 + D3 + D4 在**真实 Pipeline**（`runPipeline()` / `runTask()`）中组合后：正确、幂等、可恢复、可控成本、不污染生产数据、AI 失败不拖垮流水线。

---

## 1. 新增 / 修改了哪些文件

| 文件 | 动作 |
|---|---|
| `tests/ai-e2e.test.mjs` | **新增**（唯一改动） |

## 2. 是否修改生产代码

**没有。** `lib/editorial.js` / `lib/providers.js` / `lib/pipeline.js` / `lib/tasks.js` / `lib/events.js` / `lib/reports.js` / `lib/dedup.js` / `lib/store.js` 全部零改动（mtime 均为早期步骤）。
D5 未发现任何生产 bug，故无需"停止并报告"。

## 3–6. E2E 测试规模

| 项 | 值 |
|---|---|
| 场景 | **42**（要求 ≥40） |
| 总断言 | **121** |
| 失败 | **0** |
| 跳过 | **0** |

> 真实入口：`lib/pipeline.js::runPipeline()`（无锁全链路，含 dedup/prefilter/score/summarize/events/report）+ `lib/tasks.js::runTask('pipeline')`（带单进程锁 + 日报持久化）。受控输入经 `STATE_DIR/collected.json` 注入，**未改生产**。

## 7–16. 逐项验收（全部 PASS）

| # | 验收点 | 结果 |
|---|---|---|
| 7 | **D3+D4 正常链路** | ✅ A1/A2/A3/A4：全链路成功，`_summary` 全字段（title/whatHappened/domains/facts/score/contentScore/impactScore/scoreSource/scoreVersion）存在；原始 title/content/url 未被覆盖；events 读到 facts/whatHappened；daily 正常生成 |
| 8 | **AI 全失败仍 Pipeline SUCCESS** | ✅ B4（D3+D4 双失败）、G2（500 持续）、H1（timeout）、I（6 种坏输出）均 pipeline 成功 |
| 9 | **receipt 幂等** | ✅ C1 首次 2N 次 → C2 二次 **0** 次；C3 结果逐字段一致；C4 budget 不增长 |
| 10 | **重复 Pipeline 0 次重复 LLM** | ✅ D1：2N → 0 → 0，成本 = 第一次 |
| 11 | **并发** | ✅ E1 三并发 runPipeline 均成功、JSONL 无损坏、预算不超限；E2 三并发 runTask 仅 1 执行/2 跳过（单进程锁）、daily 唯一 |
| 12 | **budget hard stop** | ✅ F1：低预算 → 部分 AI 部分 heuristic → pipeline SUCCESS，hardCapHit=true |
| 13 | **retry** | ✅ G1（500→200 成功，2N+1）；G2（500 持续 → 4N → 全 fallback）；G3（401 不重试，2N） |
| 14 | **timeout** | ✅ H1：AbortError → D3/D4 双 fallback、pipeline SUCCESS、**无 unhandled rejection** |
| 15 | **malformed JSON** | ✅ I：`{}` / `null` / `[]` / `"hello"` / `{contentScore:999}` / `{impactScore:{scope:"abc"}}` 全部 fallback + pipeline SUCCESS |
| 16 | **promptVersion 隔离** | ✅ J1（structured v1→v2 重新调用）/ J2（score v1→v2 重新调用）/ J3（summarize 与 score receipt 互不污染） |

**其余组**：K 污染检查 ✅ / L 数据模型兼容（旧字段 `_score`/`_selected`/`whatHappened`/`facts` + 新字段并存，`_score` 未被改写）✅ / M dedup（相同 contentHash 不同 URL 被既有 dedup 合并，AI 层不绕开，调用数 = 2×去重后）✅ / N 多文章预算（10 篇 + 低预算 → 剩余 fallback，pipeline SUCCESS；无重试时调用数 = 2N）✅。

**8 条不变量**全部显式断言通过：

| 不变量 | 结果 |
|---|---|
| 1 AI 失败 ≠ Pipeline 失败 | ✅ |
| 2 相同 article+model+promptVersion → 相同 receipt | ✅ |
| 3 receipt 命中 → 不调用 LLM | ✅ |
| 4 budget 超限 → 不调用 LLM | ✅ |
| 5 AI 不允许改变原始 article 核心字段 | ✅ |
| 6 D4 总分永远由代码计算 | ✅ |
| 7 D3 与 D4 失败可独立 fallback | ✅ |
| 8 测试不污染生产 state | ✅ |

## 17. 生产数据是否污染

**零污染**（K1 在测试内断言 + 运行后复核）：
- `data/sources.json`、`data/state/{task_state,run_log,daily_history}.json` mtime 仍 **2026-09-29 21:24**。
- 生产 `data/state/` 无 `ai_budget.json` / `ai_receipts.jsonl` / `collected.json`。
- 全部测试状态写入 `FINHOT_STATE_DIR` 临时目录（`finhot-d5-*`），结束清理。

## 18. 全量回归

| 套件 | 结果 |
|---|---|
| **ai-e2e（D5 新增）** | **121 / 0 / 0** |
| ai-score | 79 / 0 / 0 |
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

**可运行套件合计：1078 断言 / 0 失败 / 8 跳过**（除已知 persist/scheduler EBUSY 外，**无新增失败**）。

## 19. EBUSY 是否仍只有 persist/scheduler

**是。** 仅 `persist.test.mjs`、`scheduler.test.mjs` 报 `spawnSync node EBUSY`（errno -4082，跨时区子进程探测，本机环境限制）。D5 新增测试无跨进程调用，不触发 EBUSY。

## 20. 是否严格停在 D5

**是。** 未进入 Step 8，未新增任何 AI 功能。

---

## D5 通过标准核对

| 标准 | 结果 |
|---|---|
| E2E ≥40 场景、0 失败 | ✅ 42 场景 / 0 失败 |
| D3+D4 正常链路 PASS | ✅ |
| D3 fallback PASS | ✅ |
| D4 fallback PASS | ✅ |
| D3+D4 双失败 PASS | ✅ |
| receipt 幂等 PASS | ✅ |
| 重复 Pipeline PASS | ✅ |
| budget hard stop PASS | ✅ |
| retry PASS | ✅ |
| timeout PASS | ✅ |
| malformed output PASS | ✅ |
| 并发 PASS | ✅ |
| 生产零污染 PASS | ✅ |
| 原有测试无新增失败（除 persist/scheduler EBUSY） | ✅ |

## Step 7-D 封版状态

```
Step 7-D AI 系统
├── D1 架构审计              PASS
├── D2 成本 / Receipt        PASS
├── D3 内容结构化            PASS
├── D4 双层评分              PASS
└── D5 全链路验收             PASS ← 本次
```

**遗留（非 D5 范围，已知）**：`persist.test.mjs` / `scheduler.test.mjs` 的 `spawnSync node EBUSY` 环境问题（跨时区子进程探测），待 `spawnSync` 可用环境复跑确认 54/0 + 39/0。

**停在 Step 7-D5，等待最终验收；验收通过前不进入 Step 8。**

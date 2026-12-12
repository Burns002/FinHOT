# Step 7-D2 交付报告：AI 调用预算 / 幂等 / 缓存 / 超时 / 有限重试

> 目标：解决当前 LLM 的重复调用、无限消耗、无计量、无超时、无有限重试问题。
> 唯一真实 LLM 出口为 `lib/providers.js::callLLM()`；`aiScreen` 维持关键词 prefilter，**未新增 LLM Screen**。

---

## 1. 实际修改 / 新增文件

| 文件 | 动作 | 是否在授权范围内 |
|---|---|---|
| `lib/providers.js` | **重写** `callLLM` 及新增预算/回执/计量/超时/重试辅助 | ✅ 授权 |
| `tests/ai-budget.test.mjs` | **新增**（21 场景 / 69 断言） | ✅ 授权 |
| `lib/editorial.js` | **修改 2 处**（import + `summarize` 调用注入 `articleId/operation/promptVersion`） | ⚠️ **必要的范围扩大，见 §11** |
| `lib/source-scheduler.js` / `lib/adaptive-intervals.js` / `lib/persist.js` / `lib/sources/registry.js` / `lib/tasks.js` / `lib/pipeline.js` / `lib/score.js` / `lib/events.js` / `lib/reports.js` / `server.js` / `data/sources.json` / `package.json` | 未动 | — |

> `data/state/ai_budget.json`、`data/state/ai_receipts.jsonl` **不在仓库预置**，而是由运行时首次调用时创建；测试中写入隔离临时目录，生产零污染（见 §8）。

---

## 2. receiptKey 算法

```
receiptKey = sha256(`${articleId}|${operation}|${model}|${promptVersion}`)
```

- 使用 Node 内置 `crypto`（未新增依赖）。
- 同一 `article + operation + model + promptVersion`：命中已有 `status==='success'` 回执 → **直接复用 result，不再次调用 LLM、不再消耗预算**。
- 更换 `model` 或 `promptVersion` → 派生新 key → 允许重新调用。
- 回执倒序扫描 `ai_receipts.jsonl`，命中最近一条成功记录。

---

## 3. budget 默认值（保守，按当前项目规模：单用户金融聚合、LLM 仅用于摘要）

| 项 | 默认值 | 说明 |
|---|---|---|
| `maxTokensPerDay` | **200,000** token/日 | 约 400 次摘要上限 |
| `maxCostPerDay` | **$0.50**/日 | 仅在用户显式配置价格（`LLM_PRICE_IN_1M`/`LLM_PRICE_OUT_1M`）时才会累计 |
| 结算日 | **Asia/Shanghai 自然日** | 跨日自动归零，保留上限设置 |

- 命中任意上限 → **硬熔断**：`callLLM` 返回 `null` → 调用方回退启发式，pipeline 继续。
- 熔断时写 `budget.hardCapHit = true`。

---

## 4. timeout

- `callLLM()` 使用 `AbortController`；默认 **30,000 ms**。
- 超时 → 触发 `AbortError` → 按 retry 规则处理 → 最终失败回退 `null`。
- 可通过 `opts.timeoutMs` 覆盖（测试用 50ms 验证）。

---

## 5. retry 条件

- **最多重试 1 次**（`maxAttempts = 1 + 1`）。
- 允许重试：网络错误、超时（AbortError）、HTTP **429 / 500 / 502 / 503 / 504**。
- 不重试：**400 / 401 / 403 / 404** 及其他明确客户端错误。
- 无无限重试。

---

## 6. token / cost 计量方式

- **优先**读取 LLM 响应 `usage`（`prompt_tokens` / `completion_tokens` / `total_tokens`）→ `estimated=false`。
- **无 usage 时**：使用明确估算（输入按 `⌈字符数/3⌉ + 64`，输出固定 512）→ **`estimated=true`**，绝不伪装成精确 usage。
- 预算 committed 用 `min(precise, est)` 累加（est 为保守高估，保证 `precise ≤ est`，硬上限不被突破）；receipt 记录真实 precise 台账。
- **cost**：仅在用户显式配置价格时计算；**无价格配置时返回 `null`/0，绝不编造价格**。

---

## 7. 并发预算实现方式（单进程）

`check + reserve → request → finalize`：

```
budgetAllows(est)  // 同步：committed(已落盘) + inFlight(在途预留) + est <= 上限
reserve(est)       // 同步：在途预留（发生在任何 await 之前，事件循环内天然原子）
await fetch(...)
commitBudget(...)  // 落盘实际用量
unreserve(est)     // 释放在途预留
```

- 并发 Promise 下，全部 `reserve` 在任何 `await` 之前同步完成 → 不会同时通过闸门。
- 保证 `committed + inFlight ≤ 上限`（严格不突破）。
- **不引入 Redis / PostgreSQL / 多实例分布式锁**；仅保证单进程语义。

---

## 8. fallback 行为

`callLLM` 在以下任一情形均**返回 `null` 且不抛异常**：未配置 / kill-switch / 预算熔断 / 回执异常 / 超时 / 重试后失败。

- `summarize` 收到 `null` → 回退启发式，`_byLLM=false`。
- **不影响** `score` / `events` / `report` / `pipeline` 执行。

---

## 9. 每个测试组结果（tests/ai-budget.test.mjs = 21 场景 / 69 断言 / 0 失败 / 0 跳过）

| 组 | 覆盖用户验收项 | 结果 |
|---|---|---|
| [1] receipt 幂等 | 1 首次产生 receipt / 2 相同 key 不触发 LLM / 3 换 model 新 receipt / 4 换 promptVersion 新 receipt | ✅ |
| [2] 每日预算硬上限 | 5 token 上限 hard stop / 5b 预算内正常 / 6 cost 上限 hard stop | ✅ |
| [3] token 计量 | 7 usage 正常解析 / 8 usage 缺失 estimated=true | ✅ |
| [4] 超时与重试 | 9 timeout / 10 429 重试一次 / 11 500 重试一次 / 12 401 不重试 / 13 重试后仍失败 → fallback | ✅ |
| [5] 跨进程/重启 | 14 receipt 重启复用 / 15 budget 重启继续累计 | ✅ |
| [6] 并发预算 | 16 并发 30 次不破上限 | ✅ |
| [7] fallback 与 editorial 集成 | 17 callLLM 失败不抛 / 17b summarize 注入 articleId + _byLLM=true / 17c 预算耗尽回退 _byLLM=false 不抛 | ✅ |
| [8] 生产数据污染检查 | 18 data/sources.json 与 data/state/* 未改 / ai_* 仅落隔离目录 / 生产 state 无 ai_* | ✅ |

---

## 10. 全量回归

| 套件 | 结果 |
|---|---|
| **ai-budget（新增）** | **69 / 0 / 0** |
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

- **可运行套件合计：801 断言 / 0 失败 / 8 跳过**
- persist（目标 54/0）与 scheduler（目标 39/0）在本机 `spawnSync node EBUSY`（errno **-4082**）处中断，发生在跨时区子进程探测，**与 D2 无关**（D2 未碰这两个文件，也未碰任何 spawnSync 调用）。按既定约定保留为**独立环境问题**，待 spawnSync 可用环境复跑。

---

## 11. 生产修改范围是否扩大

**是，有 1 处必要的范围扩大：`lib/editorial.js`（2 行级改动）。**

原因：`receiptKey` 必须包含 `article.id`。而 `article.id` 只在 `summarize(article, ctx)` 的调用现场存在；`callLLM` 的唯一上游就是 `summarize`。因此若不动 `editorial.js`，回执键无法包含 `article.id`，幂等目标无法达成。

- 改动内容：`import { callLLM } from './providers.js';`；`summarize` 中 LLM 调用由 `ctx.llm(prompt, sys)` 改为 `callLLM(prompt, sys, { articleId: article.id, operation: 'summarize', promptVersion: 'v1', json: true })`。
- `lib/editorial.js` **不在 D2 禁止修改清单内**（禁改清单为 source-scheduler / adaptive-intervals / persist / registry / sources.json / tasks.js / pipeline.js / score.js / events.js / reports.js / package.json）。
- `ctx.llm` 的构造仍在 `tasks.js:64` / `pipeline.js:33`（未改），现仅作为**启用闸门**（`isLLMEnabled()`），实际调用统一走 `callLLM`。
- 影响面已通过 `pipeline-ingestion.test.mjs`（99/0）与 `tasks.test.mjs`（27/0）回归验证：未启用 LLM 时 `_byLLM=false` 不变。

---

## 12. 是否有 EBUSY

**有**，仅 `persist.test.mjs` 与 `scheduler.test.mjs`：`Error: spawnSync node EBUSY`（errno -4082，`pid:0`，`stdout/stderr:undefined`），为本机环境限制，非代码缺陷。新增的 `ai-budget.test.mjs` **无任何跨进程调用，不触发 EBUSY**。

---

## 13. 是否有数据污染

**零污染。**
- 生产 `data/sources.json` 与 `data/state/{daily_history,run_log,task_state}.json` mtime 仍为 **2026-09-29 21:24**。
- 生产 `data/state/` 下**不存在** `ai_budget.json` / `ai_receipts.jsonl`。
- 测试全部写入 `FINHOT_STATE_DIR` 隔离临时目录（`finhot-d2-*`），结束后清理。

---

## 14. 未实现（按 D2 边界，未越界）

LLM AI Screen / 新 AI 筛选阶段 / PostgreSQL / Redis / pg-boss / 多实例分布式预算 / 新模型路由 / UI —— 均未实现。

---

**停在 D2，等待验收。不自动进入 D3。**

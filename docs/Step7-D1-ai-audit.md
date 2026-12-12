# Step 7-D.1 审计：FinHOT AI 筛选与成本控制（只读）

> 范围：仅读取 `lib/providers.js`、`lib/tasks.js`、`lib/pipeline.js`、`lib/dedup.js`、`lib/events.js`、`lib/reports.js`、`lib/editorial.js`、`lib/store.js`、`data/`、`tests/` 及项目设计文档 `docs/phase1-analysis.md`。
> **本阶段未修改任何源码、测试、数据或配置。** 结论全部基于当前真实代码。

---

## 0. 一个必须先澄清的关键事实

**当前 `aiScreen` 阶段并不调用 LLM。**

- `tasks.js:102-111` 的 `stageAiScreen` 仅调用 `editorial.js:28` 的 `prefilter(art, ctx)`；
- `prefilter` 是**纯关键词命中**的启发式（命中金融信号词 / 命中金融实体 → 通过），没有任何 LLM 调用；
- 全链路**唯一的 LLM 入口在 `editorial` 阶段的 `summarize`**（`editorial.js:184`，且只在 `ctx.llm` 非空时调用）。

因此你问题里「当前 aiScreen 到底有没有真正调用 LLM」的答案是：**没有。** 名字里的 "ai" 是阶段命名（对齐 `tasks.js:9` 的 `ingest→process→aiScreen→score→editorial→events→report` 链路），但实现上是启发式预筛。真正的 AI 成本发生在 `summarize`（每篇过筛文章一次 LLM 摘要）。

> 推论：若 D.3 的 "AI Screen" 目标是指「用 LLM 做筛选/相关性判断」，那是**新增**能力，不是改造现有 `prefilter`；若只关心「AI 成本与重复调用」，则焦点应在 `summarize`。这点需在 D.2 拍板。

---

## 1. 当前 AI 调用链路（callLLM 完整调用链）

```
isLLMEnabled()                      // providers.js:14  —— 仅由 env 决定，无副作用
   ↓ (base && key 都存在时为 true)
ctx.llm = isLLMEnabled()
   ? (sys,user)=>callLLM(sys,user,{json:true})   // tasks.js:64 / pipeline.js:33
   : null

callLLM(systemPrompt, userPrompt, opts)          // providers.js:20  —— 唯一真实网络出口
   ├─ 缺 LLM_BASE_URL / LLM_API_KEY  → return null
   ├─ MODEL_CALLS_ENABLED==='false'  → return null
   ├─ fetch(`${base}/chat/completions`, POST)     // 无 AbortController / 无超时
   │     ├─ 成功 → 返回 data.choices[0].message.content.trim()
   │     └─ 任何异常 catch → return null          // 无重试
   └─ 不解析 usage / 不记 token / 不记 cost / 不记 latency

summarize(article, ctx)                 // editorial.js:172  —— 唯一调用 callLLM 处
   ├─ ctx.llm 为空 → 直接走启发式 `_byLLM:false`
   └─ ctx.llm 非空 → 调 llm() →
         ├─ 返回 null/解析失败 → 启发式 fallback `_byLLM:false`
         └─ 解析成功 → 合并 JSON `_byLLM:true`
```

**当前 AI 调用入口数量：1 个**（`summarize` → `callLLM`）。`prefilter`/`classify`/`extractEntities`/`scoreArticle`/`groupEvents`/`buildDailyReport` 全部纯函数，零 LLM。

---

## 2. 逐条回答审计问题

### Q1. 当前 aiScreen 到底有没有真正调用 LLM？
**没有。** `stageAiScreen` = `prefilter`（关键词启发式）。唯一 LLM 在 `summarize`。

### Q2. callLLM() 的完整调用链？
见 §1。`providers.js:20` 是唯一真实 HTTP 出口，仅被 `editorial.js:summarize` 经 `ctx.llm` 包装调用。

### Q3. 当前有哪些 AI 调用入口？
仅 1 个：`editorial.js:summarize`（对**每篇通过 prefilter 的文章**各发 1 次 `chat/completions`）。`tasks.js` 与 `pipeline.js` 两个入口各自独立构建 `ctx.llm`，故同一篇文章可能被不同入口各算一次。

### Q4. 是否存在重复调用？
**存在，且无防护。** `_summary` 是纯内存计算，不持久化（`data/articles.json` 与 collected store 均不存 `_summary`/`_prefilter`）。因此：
- 每次 `runPipeline()` / `runTask('pipeline'|'report')` 都会对每篇过筛文章重新 `await summarize` → 重新发 LLM；
- `pipeline.js` 与 `tasks.js` 是两条独立入口，可分别触发，互不共享缓存；
- 没有任何 memoization / 磁盘缓存 / receipt。

### Q5. 是否有 AI 结果缓存？
**无。** `summarize` 每次都直接 `callLLM`。无内存缓存、无文件缓存、无 receipt。

### Q6. 是否有 token / cost / latency 记录？
**无。** `callLLM` 只读 `choices[0].message.content`，**不解析 `usage`**；不写 token/cost/latency。任务级 `run_log.jsonl` 有 `duration` 但无 token/cost。`daily_history` 有 `model:null` 占位（见 §4）但无 cost 字段。

### Q7. 是否有失败重试？
**LLM 层无重试。** `callLLM` 遇异常直接 `return null` → 调用方回退启发式。任务级 `retryCount`（`persist.js:163`）仅计数，不自动重发 AI 请求。

### Q8. 是否有超时控制？
**`callLLM` 无超时。** 没有 `AbortController`，没有 `timeoutMs`。对比：采集层 `rss.js:119`/`json-list.js:132` 有 25s 超时，但 LLM 调用没有。挂死的 LLM endpoint 会拖住整条 pipeline。

### Q9. 是否有幂等键？
**AI 调用无幂等键。** 系统现有幂等只在：文章级 `identityKey`（采集去重）、任务级 `RUNNING` 锁、`daily_history` 按 date upsert。AI 调用本身没有任何去重/复用键。

### Q10. 同一文章重复跑 pipeline 会不会重复消耗 AI？
**会。** 因 `_summary` 不落盘 + `summarize` 无缓存/幂等，重复运行 pipeline / 经不同入口运行 → 对同一篇文章重复发 LLM。

### Q11. MODEL_CALLS_ENABLED / LLM_* 当前实际行为？
- `LLM_BASE_URL` / `LLM_API_KEY`：`providers.js:7-9` 读取；两者都存在 → `isLLMEnabled()===true` → `ctx.llm` 被设置 → `summarize` 发 LLM。`LLM_MODEL` 缺省 `gpt-4o-mini`。
- `MODEL_CALLS_ENABLED`：仅 `providers.js:23` 一处——`==='false'` 时 `callLLM` 立即 `return null`（全局 kill-switch，优先级高于 env 配置）。项目中无 `.env` 文件（glob 未找到），README 说明可通过 env 或 `.env` 设置。
- 默认（未配置 env）：`isLLMEnabled()===false` → `ctx.llm=null` → 全程启发式，**零 LLM 调用、零成本**。

### Q12. 当前 heuristic fallback 会不会影响正式结果？
**不影响筛选/评分/事件，只影响摘要文本。** 理由：
- `prefilter`（即 aiScreen）永远启发式，与 LLM 无关；
- `scoreArticle`（评分/入选）纯启发式，不读 `_summary`；
- `events.js` 只用到 `_summary.facts`（最多 2 句原文切片）与 `_score`，facts 来自原文切分而非 AI 生成，影响极小；
- 当 LLM 启用但返回 null/解析失败，`summarize` 用规则回填 `_byLLM:false`，产出仍是完整 summary，仅「AI 解读」部分为模板文案。
- 结论：**正式结果（入选、评分、事件、日报）不依赖 LLM 是否成功**；fallback 只替换 AI 撰写的摘要措辞。

### Q13. aiScreen 与后续 score / editorial / events 的边界？
```
ingest → process(去重) → aiScreen(prefilter: 通过/不通过+原因)
                       → score(scoreArticle: 5维双评分+门槛，决定 _selected)
                       → editorial(summarize: 仅此处有 LLM，产出 _summary)
                       → events(groupEvents: 依赖 _score + _summary.facts)
                       → report(buildDailyReport)
```
- `aiScreen` 是**前置闸门**：未通过的文章在 `pipeline.js:44` 直接 `continue`，不进入 score。
- `score` 决定入选；`editorial` 仅补充 AI 文本；`events` 聚合。
- **LLM 调用被隔离在 `editorial`（summarize），与 `aiScreen`/`score` 解耦**——这与后续「加预算/缓存」的最小改动面直接相关（只要改 `callLLM`，score 不受影响）。

### Q14. 当前数据结构能不能承载 AI receipt / 调用记录？
**不能直接承载，需新增存储。** 见 §4。

---

## 3. 当前 AI 调用链路图

```
[每篇过筛文章]
      │
      ▼
summarize(article, ctx)                 editorial.js:172
      │ ctx.llm ?
      ├─ null ─────────────► 启发式 _byLLM:false（零成本）
      │
      ▼ callLLM(prompt, '…', {json:true})   providers.js:20
      │
      ├─ 缺 env / MODEL_CALLS_ENABLED=false ─► return null ─► 启发式
      │
      ├─ fetch /chat/completions（无超时、无重试）
      │     ├─ 异常 ─► return null ─► 启发式
      │     └─ 成功 ─► 返回 content（不读 usage）→ 记 _byLLM:true
      ▼
[无缓存 / 无 token 计量 / 无幂等键 / 无预算闸门]
```

---

## 4. 当前数据落盘形态（能否承载 receipt / budget）

| 存储 | 位置 | 关键字段 | 是否含 AI 计量 |
|---|---|---|---|
| `task_state.json` | `data/state/` | 8 个任务状态（含 `aiScreen` 占位） | 否 |
| `run_log.jsonl` | `data/state/` | taskId/startedAt/finishedAt/duration/status/processedCount/success/failure/error | **否**（无 token/cost/latency） |
| `daily_history.json` | `data/state/` | date/sections/**model:null**/createdAt/updatedAt/status/duration | 有 `model` 占位但**无 cost** |
| `data/articles.json` | `data/` | id/sourceId/title/url/author/publishedAt/content | 否（无 `_summary`/`_prefilter` 持久化） |
| collected store | `data/state/` | 采集文章（identityKey 幂等 upsert） | 否 |

**结论**：当前没有 `ai_budget` 存储、没有 `receipts` 存储、`daily_history.model` 是预留但空的占位。这与项目既有设计文档 `docs/phase1-analysis.md:148-149` 一致——该文档**早已规划**新增 `ai_budget`（day/month/calls/tokens/cost/dailyLimit/monthlyLimit/hardCapHit）与 `receipts`（key(sha)/service/payload/createdAt）两张表，作为「路径 A」新增 JSON/SQLite 存储的一部分。因此：要加预算控制，需要新增存储（如 `data/state/ai_budget.json` + `data/state/ai_receipts.jsonl`），与既有 JSON 持久化风格一致，无需引入数据库。

---

## 5. 如果要加入预算控制，最小生产修改范围（供 D.2 决策）

**真正的改动收敛点只有 1 个：`lib/providers.js` 的 `callLLM`。**

理由：`callLLM` 是全部 AI 请求的**唯一网络出口**（§1）。只要在此处插入：
1. 调用前读 `ai_budget` → 判断是否命中日/月硬上限 → 命中则 `return null`（自动降级启发式，复用现有 fallback，无需改 `summarize`）；
2. 调用后（成功）累加 `calls`、写入/累加 `tokens`（需解析 `usage`，当前没解析）、估算 `cost`；
3. 以 `sha256(article.id + promptHash)` 作为 receipt key，写入 `ai_receipts.jsonl` —— 下次同文章同 prompt 直接复用，消除 Q4/Q10 的重复消耗。

**受影响面（最小版）**：
| 文件 | 是否必改 | 说明 |
|---|---|---|
| `lib/providers.js` | **必改** | 唯一改动点：预算闸门 + 计量 + receipt 查询 |
| `lib/persist.js` | 可选 | 若走「JSON 文件」路径，新增 `loadBudget/saveBudget/appendReceipt` 小助手（与 `run_log`/`daily_history` 同风格） |
| 新增 `data/state/ai_budget.json` + `ai_receipts.jsonl` | 新增 | 轻量存储，对齐 phase1 规划 |
| `lib/editorial.js` / `lib/tasks.js` / `lib/pipeline.js` / `lib/events.js` / `lib/reports.js` / `data/sources.json` / `server.js` | **不改** | `callLLM` 返回 null 时 `summarize` 已自动回退，语义不变 |

> 关键：因 `summarize` 对 `null` 已有成熟 fallback，**预算熔断不会破坏任何现有行为**，也不需要改 score/events/report。这就是「最小改动面」。

**D.2 还需额外决定的设计点**：
- 预算粒度：按「日上限」还是「日+月双上限」；硬上限（直接熔断）还是软上限（先降频再熔断）；
- token/cost 估算：是否需要解析 `usage`（更准，但依赖返回结构），还是按字符估算；
- receipt 键：用 `article.id` 还是 `sha(url+title)`（后者更抗内容小改、更贴近 AIHOT `receipts.key(sha)`）；
- 超时/重试：是否顺带在 `callLLM` 加 `AbortController` 超时与有限重试（D.2 若纳入，改动仍在 `providers.js` 内）。

---

## 6. 潜在问题（非缺陷，供决策）

1. **`aiScreen` 命名与实际行为不符**：阶段叫 "aiScreen" 但实为关键词预筛。若 D.3 要「AI 筛选」，需明确是「新增 LLM 筛选步」还是「认识到筛选已是启发式、把 AI 焦点放 summary」。
2. **重复消耗 AI（Q4/Q10）**：`_summary` 不落盘 + 无缓存 → 每次 pipeline 重跑都重发 LLM。这是 D.2 receipt/缓存要解决的头号成本问题。
3. **`callLLM` 无超时（Q8）**：挂死 endpoint 会拖垮 pipeline；采集层有 25s 超时但 LLM 没有。
4. **`callLLM` 无重试（Q7）**：LLM 偶发 5xx 直接降级，没有有限重试——可结合 receipt 在 D.2 一并补。
5. **零计量（Q6）**：即便启用 LLM，也无法知道花了多少 token/cost，无法做预算。
6. **双入口独立**（tasks.js / pipeline.js 各自建 `ctx.llm`）：建议 D.2 把 receipt/预算做成进程内单例 + 文件持久化，两个入口天然共享。
7. **多实例锁 NOT IMPLEMENTED**：当前 `acquireLock` 是单进程内存锁；预算/计数若多实例会重复计数。迁移 Postgres 前需注意（已有已知限制）。

---

## 7. 已覆盖 vs 必须新增测试

**已有测试（无需重复）**：
- `tests/pipeline-ingestion.test.mjs:170-171`：已断言 `aiScreen` 走 `prefilter`、未启用 LLM 时 `_byLLM===false`（fallback 行为）。
- `tests/tasks.test.mjs`：已覆盖「重跑 score 不重采集」「日报 date 幂等」「单进程锁」「失败降级不写空日报」「失败后恢复」。
- 各测试在头部 `delete process.env.LLM_BASE_URL/LLM_API_KEY`，确保默认零 LLM（说明现有回归默认走启发式，零成本）。

**必须新增测试（D.2/D.3 落地时）**：
- 预算：日上限命中 → `callLLM` 返回 null、计数正确、不超发。
- 计量：`usage` 解析后 `ai_budget.calls/tokens/cost` 累加正确。
- 幂等 receipt：同文章同 prompt 二次调用**不**发第二次网络请求（计数不增）；内容变更后键变化。
- 超时：注入挂死 endpoint → `callLLM` 在阈值内返回 null（不永久挂起）。
- 重试：注入 1 次失败后第 2 次成功 → 最终得到结果且只计 1 次成功。
- fallback 不变性：预算熔断 / env 关闭时，`summarize` 仍产出 `_byLLM:false` 且不影响 score/events。
- 双入口共享：tasks.js 与 pipeline.js 入口走同一预算/计数（避免重复计数）。

---

## 8. 与 AIHOT 的差异 / 对齐 phase1 规划

- AIHOT 真实有 **`providers/receipts.ts`（付费回执幂等）** 与 **预算熔断（每服务每分钟/小时/天上限）**（`phase1-analysis.md:27-28`）。FinHOT 当前两者皆无。
- FinHOT 的 `phase1-analysis.md` 已把 `ai_budget` 与 `receipts` 列为**待新增存储**（路径 A：`lib/store-persist.js` + SQLite/JSON）。D.2 的预算控制可**直接复用该规划**，无需重新设计存储结构。
- 差异：AIHOT 用 pg-boss/Postgres；FinHOT 当前无 DB，D.2 最小实现应先用 JSON 文件（`ai_budget.json` + `ai_receipts.jsonl`），与现有 `run_log.jsonl`/`daily_history.json` 风格一致，不动架构红线。

---

## 9. 待你在 D.2 拍板的设计节点

1. **「AI Screen」语义**：是「新增 LLM 筛选步」（改 `stageAiScreen` 加 LLM）还是「维持 prefilter 启发式、把 AI 焦点放 summary」？——这是 D.3 的范围前提。
2. **预算粒度**：日上限 / 日+月双上限；硬上限熔断 vs 软上限降频。
3. **token/cost 计量精度**：解析 `usage`（准）vs 字符估算（粗）。
4. **receipt 键**：`article.id` vs `sha(url+title+promptHash)`。
5. **是否顺带补 `callLLM` 超时 + 有限重试**（D.2 一并做，改动仍在 `providers.js`）。
6. **存储路径**：JSON 文件（最小，推荐）vs SQLite（phase1 规划但本环境 Node 22 `node:sqlite` 可用）。

---

## 10. 结论

- 当前 FinHOT **没有 AI 筛选（aiScreen=关键词启发式）、没有预算、没有缓存、没有幂等、没有超时/重试、没有计量**；唯一的 LLM 调用在 `summarize`，且默认 env 下完全不触发（零成本）。
- 加入预算控制/幂等/缓存的**最小生产改动面收敛于 `lib/providers.js` 的 `callLLM` + 新增 2 个 JSON 状态文件**，不波及 score/events/report/pipeline/tasks。
- 重复消耗 AI 是头号成本问题，靠 receipt 主键复用解决。
- 现有测试已覆盖 fallback/幂等（date upsert）/单进程锁，但**完全没有**预算/计量/receipt/超时/重试的测试，需在 D.2/D.3 补齐。
- 本阶段**未修改任何文件**，仅产出此审计报告。

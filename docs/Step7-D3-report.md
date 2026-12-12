# Step 7-D3 交付报告：AI 内容结构化与摘要增强

> 在 D1（审计）、D2（预算/幂等/超时/重试）基础上，完善 FinHOT 唯一 AI 能力：对通过 heuristic prefilter / score 的文章做 AI 内容摘要与结构化。
> **不新增 LLM AI Screen**；`callLLM()` 仍是唯一真实 LLM 出口；D2 的 receipt / budget / timeout / retry / fallback 完整复用，**未新增第二套 LLM 调用、预算或缓存系统**。

---

## 1. 修改文件 / 新增文件

| 文件 | 动作 | 是否在授权范围内 |
|---|---|---|
| `lib/editorial.js` | **修改**（`summarize` 结构化改造 + 新增常量/解析函数） | ✅ D3 预计允许 |
| `tests/ai-editorial.test.mjs` | **新增**（27 场景 / 77 断言） | ✅ D3 指定新增 |
| `tests/ai-budget.test.mjs` | **修改 1 处**（17b 的 mock 响应同步为 D3 schema） | ⚠️ 见 §11 |
| `lib/providers.js` | **未改**（D2 已具备 `json` / `promptVersion` / receipt 能力，无需改动） | — |
| `lib/source-scheduler.js` / `lib/adaptive-intervals.js` / `lib/persist.js` / `lib/sources/registry.js` / `lib/tasks.js` / `lib/pipeline.js` / `lib/events.js` / `lib/reports.js` / `server.js` / `data/sources.json` / `package.json` | 未动 | — |

> 注：D3 禁改清单中的 `lib/score.js` **在项目中不存在**（评分逻辑位于 `editorial.js` 的 `scoreArticle`），无可改。

---

## 2. 是否新增生产代码范围

**未新增生产文件。** 唯一生产改动是 `lib/editorial.js`（D3 预计允许清单内）。
`lib/providers.js` 虽在允许清单内，但经审计**无需改动**（D2 的 `callLLM` 已支持 `json:true` 与 `promptVersion`）。

---

## 3. 实际 JSON schema

LLM 必须严格返回（禁止 Markdown / 自由文本）：

```json
{ "title": "...", "summary": "...", "tags": ["...", "..."], "keyFacts": ["...", "..."] }
```

| 字段 | 类型 | 约束 |
|---|---|---|
| `title` | string | 中文标题；简洁、保留核心事实、不夸张、不加原文没有的信息 |
| `summary` | string | 中文摘要；只基于输入文章，保留核心事实/主体/事件/时间/数字；禁止推测 |
| `tags` | string[] | 实体/主题标签，2~6 个；无可靠依据可为 `[]` |
| `keyFacts` | string[] | 关键事实陈述，1~5 条；不含观点/投资建议/预测 |

---

## 4. promptVersion

```js
export const EDITORIAL_PROMPT_VERSION = 'editorial-structured-v1';
```

- 版本化**常量**（非散落字符串），修改 prompt 时递增 → `editorial-structured-v2`，**旧 receipt 不会错误复用**（receiptKey 含 promptVersion）。
- 本版本取代 D2 的 `'v1'`。

---

## 5. title/summary/tags/keyFacts 的具体处理方式

`summarize` 将 AI 结构化结果**映射进既有 `_summary` 数据模型**（`events.js` 只消费 `_summary.facts` 与 `_summary.whatHappened`；`reports.js` 不读 `_summary`；`pipeline.js` 透传），**未做数据模型重构**：

| AI 字段 | 落点（`_summary`） | 说明 |
|---|---|---|
| `title` | **新增 `_summary.title`** | 加法式新增字段；下游不依赖；`article.title` 不受影响 |
| `summary` | `whatHappened` | 复用既有字段（server 搜索 / 前端渲染 / events overview 消费） |
| `tags` | `domains` | 复用既有字段（**当前无任何下游消费**，安全） |
| `keyFacts` | `facts` | 复用既有字段（`events.js` 事件事实聚合消费） |

其余既有字段 `whyImportant` / `relatedAssets` / `aiInterpretation` 保持启发式不变。

**字段级 fallback（不丢弃整条结果）**：

| 情况 | 行为 |
|---|---|
| `title` 缺失/空/非字符串 | `_summary.title = null`，其余字段照常采用 |
| `summary` 缺失/空/非字符串 | `whatHappened` 回退启发式，`title/tags/keyFacts` 保留 |
| `tags` 缺失/非数组 | `domains` 回退启发式 topic tags |
| `keyFacts` 缺失/非数组 | `facts` 回退启发式原文切片 |
| `tags: []` / `keyFacts: []`（显式空） | **保留空数组**（合法） |
| 四字段全缺失 / 无法解析 JSON | **整体回退**，`_byLLM=false` |

**健壮解析**（`parseStructured`）：正常 JSON / ` ```json ` 代码块 / 前后少量无关文本（截取首个 `{` 到末个 `}`）均可解析。

---

## 6. fallback 行为

任一情形 `summarize` 均**不抛异常**，返回完整启发式 `_summary`（`_byLLM=false`）：LLM 未启用 / 预算超限 / 超时 / 重试后失败 / 返回空 / JSON 无法解析。**不影响 score / events / report / pipeline**。

---

## 7. D2 能力复用情况

| D2 能力 | 是否完整复用 | 证据 |
|---|---|---|
| **receipt（幂等）** | ✅ | 同 `article+operation+model+promptVersion` 第二次调用不触发 fetch；receipt 正确写入 `ai_receipts.jsonl`（含 `promptVersion=editorial-structured-v1`） |
| **budget（每日预算）** | ✅ | budget.calls/tokens 正确累计；超限硬熔断 `hardCapHit=true` 且不发请求 |
| **timeout** | ✅ | AbortError 场景 → 重试 1 次后回退（真实 AbortController 计时由 `ai-budget[9]` 覆盖） |
| **retry** | ✅ | 500 重试 1 次；429/超时/网络可重试；401 不重试 |
| **usage 计量** | ✅ | receipt/budget 的 input/output/total 来自 API usage；estimated=false |

> D3 未绕过 `callLLM`：`editorial.js` 无任何直接 `fetch`；全部经 `editorial → callLLM → D2 控制层`。

---

## 8. 测试场景与断言数量

**`tests/ai-editorial.test.mjs`：27 场景 / 77 断言 / 0 失败 / 0 跳过**

| 组 | 覆盖 | 结果 |
|---|---|---|
| A 正常结构化输出 | 正常 JSON / ```json 包裹 / 前后无关文本 / 端到端映射 / promptVersion | ✅ |
| B 字段校验 | title 缺失 / summary 缺失 / tags 类型错误 / keyFacts 类型错误 / 空数组合法 / 全缺→整体回退 | ✅ |
| C Fallback | 未启用 / 返回 null / timeout / 500 重试后失败 / budget 超限 / JSON 无法解析 | ✅ |
| D D2 集成 | 经 callLLM / receipt 幂等 / model 变更 / promptVersion 变更 / budget 累计 / usage 传递 / receipt 写入 | ✅ |
| E 内容约束 | 字段来自模型 / AI 失败不抛 / 启发式 fallback 保持完整 | ✅ |
| F 污染检查 | 生产零污染 + ai_* 仅落隔离目录 | ✅ |

测试全部使用 `FINHOT_STATE_DIR` 临时目录 + **mock 全局 fetch**，不访问真实 API、不写真实 key、不依赖网络。

---

## 9. D2 回归结果

**`tests/ai-budget.test.mjs`：21 场景 / 69 断言 / 0 失败**（恢复 D2 基线）。

---

## 10. 全量回归结果

| 套件 | 结果 |
|---|---|
| **ai-editorial（D3 新增）** | **77 / 0 / 0** |
| ai-budget（D2） | 69 / 0 / 0 |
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

- **可运行套件合计：878 断言 / 0 失败 / 8 跳过**

---

## 11. 是否出现生产修改范围扩大

**生产代码无范围扩大**：唯一生产改动是 `lib/editorial.js`（预计允许）。

**测试夹具 1 处必要更新**：`tests/ai-budget.test.mjs` 的 `17b` 使用 D2 旧 schema 的 mock 响应（`whatHappened/domains/facts`）。D3 更换结构化 schema 后该响应不可解析 → 该用例失败。已将该 **mock 响应同步为 D3 schema**（`{"title","summary","tags","keyFacts"}`），**断言与强度不变**（仍断言 `_byLLM=true` 与 AI 内容）。其余 20 个场景未动。
> 这不是绕过失败，而是 D2 测试夹具随 schema 版本升级的同步维护；已在 D2 回归中确认恢复 69/0。

---

## 12. EBUSY 情况

**有**，仅 `persist.test.mjs` 与 `scheduler.test.mjs`：`spawnSync node EBUSY`（errno -4082），发生在跨时区子进程探测，为本机环境限制，**与 D3 无关**（D3 未碰这两个文件或任何 spawnSync 调用）。D3 新增的 `ai-editorial.test.mjs` 无跨进程调用，不触发 EBUSY。

---

## 13. 数据污染情况

**零污染。**
- 生产 `data/sources.json` 与 `data/state/{daily_history,run_log,task_state}.json` mtime 仍为 **2026-09-29 21:24**。
- 生产 `data/state/` 下**不存在** `ai_budget.json` / `ai_receipts.jsonl`。
- 所有测试写入 `FINHOT_STATE_DIR` 隔离临时目录（`finhot-d3-*` / `finhot-d2-*`），结束后清理。

---

## 14. 已知风险（未在 D3 处理，按边界留待后续）

1. **正文长度无限制**：项目当前无 prompt 正文长度上限，D3 按既有内容范围（`article.content` 全量）传入，未自行设计截断算法。超长正文可能推高 token 成本 —— 建议后续单独引入长度上限（§13）。
2. **prompt 输入范围**：prompt 仅含 `title` + `content` + `信源名`，未塞入系统/任务状态/历史文章，符合 §13。
3. **不做事实验核**：D3 仅做"新闻 → 结构化摘要"，未新增搜索引擎 / 浏览器 / 第二数据源；不做投资判断（§14/§15）。

---

**停在 Step 7-D3，不自动进入 D4。**

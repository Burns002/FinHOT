# Step 8.1 — Market Data Architecture Audit（只读审计）

> 阶段：**Step 8.1 市场数据架构审计**
> 性质：**只读**。本文件是唯一产物；**未修改任何生产代码 / 数据 / 配置 / 测试 / 依赖**。
> 目的：厘清 FinHOT「新闻 → 事件」与「市场数据」的现状，为 8.2（Market Data Provider）确定**最小**改动面。

---

## 0. 审计范围（已实际读取的文件）

| 文件 | 用途 |
|---|---|
| `data/market.json` | 当前唯一市场数据 |
| `data/articles.json` | 文章（seed）字段结构 |
| `data/companies.json` | 公司/票代码映射 |
| `data/industries.json` | 行业 ↔ 公司 |
| `data/financials.json` | 财报 |
| `data/calendar.json` | 财经日历 |
| `data/sources.json` | 信源 |
| `data/state/{task_state.json, run_log.jsonl, daily_history.json}` | 运行状态与日报 |
| `lib/store.js` | `loadData()` / `loadIndustry()` |
| `lib/providers.js` | `callLLM()`（D2-D4）+ `fetchMarketSnapshot()` |
| `lib/pipeline.js` | 全链路编排 |
| `lib/tasks.js` | 阶段任务 + report 持久化 |
| `lib/events.js` | 事件归组 + 热度 |
| `lib/reports.js` | 日报 |
| `lib/editorial.js` | 预筛/评分/实体抽取/摘要 |
| `lib/dedup.js` | 去重 |
| `industry/finhot/{taxonomy,selection}.json` | 行业包分类与评分配置 |
| `server.js` / `public/app.js` | API 与前端消费 |

---

## 1. 当前市场数据结构

`data/market.json`（唯一市场数据文件）：

```jsonc
{
  "updatedAt": "2026-09-29T15:30:00+08:00",     // 单一快照时间戳（顶层，带 +08:00 偏移）
  "groups": [
    { "market": "A股",       "quotes": [ { "name": "上证指数", "value": 3421.56, "change": 18.32,  "changePct": 0.54 }, ... ] },
    { "market": "港股",       "quotes": [ { "name": "恒生指数", "value": 19876.54, "change": 124.30, "changePct": 0.63 }, ... ] },
    { "market": "美股",       "quotes": [ { "name": "道琼斯",   "value": 42110.23, "change": -88.45, "changePct": -0.21 }, ... ] },
    { "market": "大宗商品",   "quotes": [ { "name": "黄金",     "value": 2789.40,  "change": 14.20,  "changePct": 0.51 }, ... ] },
    { "market": "外汇",       "quotes": [ { "name": "USD/CNY",  "value": 7.0821,   "change": -0.0123,"changePct": -0.17 }, ... ] }
  ]
}
```

**实测规模**：5 个分组、共 **20** 条 quote（A股 6 / 港股 3 / 美股 4 / 大宗商品 4 / 外汇 3）。

**quote 字段**：仅 `name` / `value` / `change` / `changePct` **四个**。

**关键事实（逐条回答子问）**：

| 子问题 | 结论 |
|---|---|
| 有哪些字段 | 顶层 `updatedAt` + `groups[].market` + `quotes[]{name,value,change,changePct}` |
| 是否存在 symbol / ticker | **没有**。市场数据只有中文 `name`（如「上证指数」「黄金」「USD/CNY」），无任何 symbol/ticker/交易所代码 |
| 是否有时间戳 | **有，但仅顶层一个** `updatedAt`；**无逐 quote 时间戳** |
| 是否区分交易日 | **否**。无 tradingDay / session / marketStatus 字段 |
| 是否区分资产类型 | **弱区分**：仅靠 `groups[].market`（A股/港股/美股/大宗商品/外汇）隐含；**无显式 `assetType`** |
| 是否已有公司/行业映射 | 市场数据内**无映射**；映射散落在 `data/companies.json` / `data/industries.json`，且**与 market.json 的中文 name 没有连接** |
| 是否含 OHLC/成交量 | **否**。只有现价与涨跌，无 open/high/low/close/volume |
| 市场数据被谁使用 | `reports.js`（日报展示）、`server.js`（`/api/market` 透传）、`public/app.js`（前端渲染）；pipeline/tasks 仅**透传** |

---

## 2. 当前 market 数据调用链

```
data/market.json
   │  readJSON
   ▼
lib/store.js :: loadData() ──► { ..., market }
   │
   ├──► lib/pipeline.js:77    state.market = data.market
   └──► lib/tasks.js:82,156   state.market = data.market
              │
              ├──► lib/reports.js:12-14  buildDailyReport()
              │        state.market.groups → daily.sections.markets
              │        （只取 name / value / changePct）
              │
              ├──► server.js:295  GET /api/home  → 内含 market
              ├──► server.js:310  GET /api/market → 原样返回 state.market
              │
              └──► public/app.js:35-39 (ticker) / 122-126 (市场页)
                       g.market + q.name/value/changePct 渲染

lib/providers.js :: fetchMarketSnapshot()          ← 定义存在，但【无任何调用方】
   └─ return loadData().market   （即同一份 seed，未联网、未落库）
```

**`fetchMarketSnapshot()` 现状**：`providers.js:331-336`，实现为「读 `data/market.json` 的 seed 并返回」，**全仓库无 import / 调用**（grep 仅命中定义处）。属**预留钩子 / 死代码**。

---

## 3. 当前哪些模块依赖 market 数据

| 模块 | 是否依赖 market | 依赖方式 | 影响面 |
|---|---|---|---|
| `lib/reports.js` | **是（唯一实质依赖）** | `state.market.groups` → `daily.markets` | 日报「全球市场」区块 |
| `server.js` | 是（透传） | `/api/home`、`/api/market` | 对外 API |
| `public/app.js` | 是（展示） | ticker + 市场页 | 前端 |
| `lib/pipeline.js` / `lib/tasks.js` | 仅透传 | `state.market = data.market` | 无逻辑 |
| `lib/editorial.js` | **否** | `marketImpact` 是**纯文本启发式**（`marketImpactScore(text)`），**与 market.json 无关** | — |
| `lib/events.js` | **否** | `maxImpact` 取自 `_marketImpact`（editorial 文本打分），**非行情** | — |
| `lib/dedup.js` | 否 | — | — |
| `lib/sources/*` | 否 | 采集层只产出文章 | — |

**结论**：市场数据目前是**纯展示层**，**完全未参与** 评分 / 事件 / 归因 的任何计算。

---

## 4. 当前新闻数据模型（article / _summary / event / daily_history）

### 4.1 article（`data/articles.json`，seed 34 篇；collected 另有同构记录）

```
{ id, sourceId, title, url, author, publishedAt, content }      ← 原始字段（data/articles.json）
+ 管线派生（内存，不落盘）：
  _category / _categoryLabel / _companies[{id,name}] / _industries[{id,name}]
  _assets[中文资产名, 如 "黄金" "原油" "USD/CNY"]   ← 注意：这里【已有资产名】，但无 symbol
  _score / _selected / _threshold / _tier / _itemType / _marketImpact / _breakdown
  _sourceName / _participationMode / _prefilter
  _summary（见下）
```

### 4.2 `article._summary`（D3/D4 产物，内存）

```
{
  title,                 // D3 AI 中文标题
  whatHappened,          // D3 AI 摘要（fallback=启发式）
  whyImportant,          // 启发式
  domains[],             // D3 AI tags（fallback=启发式 topic keys）
  relatedAssets[],       // editorial ASSETS 匹配结果（中文名，启发式）
  facts[],               // D3 AI keyFacts（fallback=原文切片）
  aiInterpretation,      // 启发式
  _byLLM,                // D3 是否 AI 成功
  // D4 双层评分：
  score, contentScore, impactScore, scoreConfidence,
  scoreSource,           // 'ai' | 'heuristic'
  scoreVersion           // 'editorial-score-v1' | null
}
```

### 4.3 event（`lib/events.js`）

```
{
  id: "evt-N",                    // ⚠️ 按归组顺序生成，【跨运行不稳定】
  key,                            // ✅ 稳定事件键：th:{主题} / co:{companyId} / as:{资产名} / in:{industryId} / cat:{category}
  title, firstSeen, lastUpdated,
  memberCount, publicMemberCount, sourceCount,
  sourceIds[], sourceNames[],
  companies[{id,name}],           // ← 已有公司 id
  industries[{id,name}],
  assets[中文资产名],              // ← 已有资产名，无 symbol
  facts[],                        // 来自 _summary.facts
  overview,                       // 来自 _summary.whatHappened
  relatedArticles[{id,title,sourceId,sourceName,url,publishedAt,summary,score,selected}],
  maxImpact,                      // 来自 _marketImpact（文本启发式）
  hotness
}
```

### 4.4 daily_history（`data/state/daily_history.json`）

```
{ "YYYY-MM-DD": { date, title, summary, status, model, duration, createdAt, updatedAt,
                  sections: { date, top5[], markets[], macro[], industries[], tomorrow[], generatedAt } } }
```
`markets[]` = `{ market:"A股", quotes:[{name,value,changePct}] }`（**只保留 3 字段**，丢失 `change` 与 `updatedAt`）。

### 4.5 「市场数据应挂在哪？」

**审计结论：不要塞进 article。** 建议链路：

```
article ──(eventKey)──► event ──(Entity/Asset Resolution)──► eventMarket ──► marketSnapshot
```

理由：
- 行情是**按 symbol 的截面/时序数据**，与文章是**多对多**（一篇宏观文章可关联多个资产；一个资产被多篇文章提及）。
- 把行情字段写进 article 会导致：同一 symbol 的行情在 N 篇文章里重复存储、时间口径混乱、且**下游排序（`_score`）已被 D4 明确冻结**，不应被行情污染。
- event 已是「多源文章聚合」的自然锚点（且已有 `companies[]`/`industries[]`/`assets[]`），在其上挂 **eventId × assetId × marketSnapshot** 最贴合 Step 8.4 目标。

---

## 5. 当前是否存在 symbol / ticker / 映射

| 映射 | 位置 | 内容 | 缺口 |
|---|---|---|---|
| 公司 ↔ ticker/exchange | `data/companies.json` | `{id,name,ticker,exchange,industry,aliases[],profile}`（如 nvidia → NVDA/美股） | **有 ticker，但无标准 `symbol` 命名、无 `assetType`、无 `market` 字段** |
| 行业 ↔ 公司 | `data/industries.json` | `{id,name,aliases,chain,hotness,companies[]}` | — |
| 分类/主题/实体标签 | `industry/finhot/taxonomy.json` | CATEGORIES / TOPIC_TAGS / **ENTITY_TAGS（12 公司）** | — |
| **行情 ↔ symbol** | **无** | market.json 只有中文 name | **market.json 的 20 条 name 与任何 ticker/symbol 均无连接** |
| **资产名 ↔ symbol** | **无** | `_assets`/`event.assets` 是中文名（黄金/原油/USD-CNY…） | 无 `data/assets.json` |

**结论**：Step 8.3 的 **Asset Registry（`data/assets.json`）是必需的**——它是把「中文资产名 / 公司别名 / 行情 name」统一到 **symbol** 的唯一枢纽。

---

## 6. 当前 article → event 关系

- 归组依据 `eventKey(article, ctx)`（`lib/events.js:33`）：
  `macro主题 > 公司(companies[0].id) > 资产(assets[0]) > 行业(industries[0].id) > 分类`。
- 一篇 article 归属**恰好一个** event（确定性）；event 反向保留 `relatedArticles[]`。
- **事件 id 不稳定**（`evt-N` 由 Map 迭代序决定），**eventKey 稳定**——Step 8.4 若需持久化关联，应使用 **key**（或用 `date+key` 派生稳定 id）。

---

## 7. 当前日报如何使用 market 数据

`lib/reports.js:12-15`：

```js
const markets = state.market.groups.map((g) => ({
  market: g.market,
  quotes: g.quotes.map((q) => ({ name: q.name, value: q.value, changePct: q.changePct })),
}));
```

- 日报**已包含**「全球市场」区块，但数据源是**静态 seed**，且只取 3 个字段。
- `daily.macro` 取 `_category==='macro'` 的文章；`daily.industries` 用事件热度 + 入选文章数；`daily.top5` 取事件热度。
- **日报目前不做任何「事件 × 行情」关联**。

---

## 8. 现有 `fetchMarketSnapshot()` 能否复用

**能复用其"位置/契约"，但不能直接复用实现**：

- 优点：已是 **async**、已是**唯一市场出口名**、已默认「离线读 seed → 不联网」。
- 问题：
  1. **它与 AI 同处 `lib/providers.js`**（该文件是 D2 `callLLM` 的家）——把行情继续塞进 AI 文件会造成 **AI ↔ 市场耦合**（见 §13）。
  2. 返回的是 `market.json` 原始形状（groups/quotes），**无 symbol / 无 assetType / 无逐条时间戳**，不满足 8.4 关联需求。
  3. **当前无调用方**，改动它不影响任何现有行为。

**建议**：新建 **`lib/market/`** 独立模块（provider/normalize/collector）；把 `providers.fetchMarketSnapshot` 保留为一个**薄委托**（或标注为 deprecated），**不把新逻辑写进 `providers.js`**。

---

## 9. 第一版 Market Provider 最小接口

```js
// lib/market/provider.js
export async function getMarketSnapshot({ symbols, now } = {})
  → Promise<{ updatedAt, source, quotes: { [symbol]: Quote } }>

// lib/market/normalize.js
export function normalizeQuote(raw)  → Quote | null
export function normalizeSnapshot(raw, { updatedAt }) → { updatedAt, source, quotes }

// Quote（内部标准结构，字段可逐项补齐，不强制一次到齐）
{ symbol, assetType, name, timestamp, open?, high?, low?, close?, price, change?, changePercent?, volume?, source }
```

设计要点：
- **纯函数 + 无副作用优先**：`normalize` 不做 I/O；`provider` 只负责取原始数据（第一版：读本地 seed / 可插拔，默认**不联网**）。
- **离线优先**：默认 provider 从本地读取（现成 `data/market.json` 或新增 `data/market/*.json`），网络 provider 仅在显式配置时启用——符合「不引入不稳定第三方接口」。
- **可注入 clock**（`now`）以保证确定性测试。

---

## 10. 哪些地方必须修改（8.2 阶段视角）

**8.2 可做到"零生产代码修改"**：仅**新增** `lib/market/*` + 新增测试。
可选（建议推迟到 8.4/8.5）：让 `reports.js` 的市场区块改走新 provider —— 但这属于"扩展"，非 8.2 必需。

| 文件 | 8.2 是否需要改 |
|---|---|
| `lib/market/*`（新） | ✅ 新增 |
| `lib/providers.js` | ❌ 不必改（`fetchMarketSnapshot` 保持原样或后续加薄委托） |
| `lib/reports.js` / `lib/events.js` / `lib/pipeline.js` / `lib/tasks.js` | ❌ 8.2 不改 |
| `data/market.json` | ❌ 不改（作为 provider 的只读输入之一） |
| `tests/*` | ❌ 不改既有；仅**新增** market 测试 |

---

## 11. 哪些地方明确不能修改

遵循项目一贯纪律与本次强约束：

- ❌ **D2-D5 AI 架构**：`lib/providers.js::callLLM` 及 `ai_budget.json` / `ai_receipts.jsonl` 逻辑（receipt/budget/timeout/retry）**不得触碰**。
- ❌ `lib/source-scheduler.js`、`lib/adaptive-intervals.js`、`lib/sources/*`（Source Collector）**不得改造为市场采集**（两者数据性质不同，见 §12）。
- ❌ `data/**`（含 `data/state/**`）
- ❌ `lib/scheduler.js`、`server.js`、`public/**`
- ❌ 既有测试文件（只增不改）
- ❌ `package.json` / 新增依赖
- ❌ 真实外部 API、真实行情授权

---

## 12. 是否需要新增数据文件

| 文件 | 阶段 | 必要性 | 说明 |
|---|---|---|---|
| `data/assets.json` | **8.3** | **必需** | 新闻实体/资产名 → 标准 symbol 的唯一映射表 |
| `data/market/`（按 symbol 的本地快照，或沿用 `data/market.json`） | 8.2 | 可选 | 第一版可直接复用 `data/market.json` 作为 provider 输入；若需 symbol 化，再引入新文件 |
| `data/state/market_snapshot.json` | 8.2/8.4 | 可选 | 运行时缓存（**不得**与 `ai_*` 混用命名空间） |

> 8.1 阶段**不新增任何文件**。

---

## 13. 是否存在与 Step 7 AI 的耦合风险

**存在一处结构性耦合，需在 8.2 解决**：

- `lib/providers.js` 目前**同时**承载：
  1. **AI**（`callLLM`，D2 成本/回执/超时/重试，写 `ai_budget.json` / `ai_receipts.jsonl`）；
  2. **市场**（`fetchMarketSnapshot`，预留未用）。
- 风险：若把 Market Provider 继续写在 `providers.js`，会诱发 **AI 与行情共用同一模块/同一状态目录**，未来极易误把行情请求计入 AI 预算、或让行情逻辑依赖 AI env。

**规避措施（8.2 遵循）**：
1. 市场代码**独立**到 `lib/market/`，**不 import `callLLM`**（行情是事实数据，**绝不经 AI**）。
2. 市场状态（若需持久化）使用**独立文件名**（如 `market_snapshot.json`），**不写 `ai_*`**。
3. 测试用独立 `FINHOT_STATE_DIR`，**不得触碰 `ai_budget.json` / `ai_receipts.jsonl`**。
4. `fetchMarketSnapshot` 不改变 `callLLM` 的任何行为。

其余方面**无耦合**：`editorial/events/reports/pipeline/tasks` 均**不消费** market.json 参与计算（§3），因此新增市场层不会改变 D2-D5 的任何既有行为。

---

## 14. `data/state/` 现状（供 8.x 参考，本次未改）

| 文件 | 内容 | 大小(mtime) |
|---|---|---|
| `task_state.json` | 8 个任务状态（report 已 SUCCESS，其余 IDLE） | 09-29 21:24 |
| `run_log.jsonl` | report 任务日志 4 行 | 09-29 21:24 |
| `daily_history.json` | `2026-09-29` 日报（含 `markets` 区块，静态 seed） | 09-29 21:24 |

**无** `ai_budget.json` / `ai_receipts.jsonl` / `collected.json`（生产环境尚未跑过 D2-D5 AI 路径）。Step 8 新增的任何状态文件都应落在此目录并**使用独立命名**。

---

## 15. 推荐 8.2 最小实现方案

### 目标
建立一个与新闻采集层**完全解耦**的市场数据层，为 8.3（Asset Registry）/ 8.4（Event × Market）提供标准化的 **symbol 化快照**。

### 新增文件（仅此，不改生产代码）
```
lib/market/
├── provider.js     // getMarketSnapshot({symbols, now}) —— 默认离线读取，可插拔
├── normalize.js    // normalizeQuote / normalizeSnapshot（纯函数，严格校验）
└── sources.js      // （可选）本地 seed 读取器；未来网络 provider 的登记点
tests/market-provider.test.mjs
```

### 接口契约（第一版）
```js
getMarketSnapshot({ symbols?, now? })
  → { updatedAt, source: 'seed'|..., quotes: { [symbol]: { symbol, assetType, name, timestamp,
        price, change?, changePercent?, /* 预留 open/high/low/close/volume */ source } } }
```
- `symbols` 省略 = 返回全部；给定时只返回命中项。
- 无法解析/越界的原始行情 → **丢弃该条**（不抛错），与 D3/D4「非法即回退、绝不拖垮管线」一致。
- 默认**不联网**；网络 provider 仅在显式配置时启用（本阶段不接入真实外部 API）。

### 关键原则（对齐用户约束）
1. 市场 ≠ 新闻：**不改造** Source Collector；新建独立模块。
2. **AI 不参与市场数据**：`lib/market/*` 不 import `callLLM`。
3. **不预测**：只输出**事实型**行情字段（价格/涨跌/时间），无利好利空/涨跌概率。
4. **零生产改动**（8.2 目标）：新增模块 + 新增测试；`reports.js` 接入推迟到 8.4/8.5。
5. **测试隔离**：独立 `FINHOT_STATE_DIR`；mock 任何 I/O；不写 `ai_*`、不改 `data/**`。

### 8.2 验收要点（建议）
- symbol 化快照的规范化 / 非法过滤 / 缺字段容错 / 空输入 / 时间戳注入；
- 与 `data/market.json` 现网 shape 的**向后兼容读取**（20 条 quote 均可被规范化）；
- **market 模块不产生任何 AI 调用**（fetch/budget/receipt 零交互）；
- 既有测试全量回归不新增失败（persist/scheduler 的 EBUSY 除外）。

---

## 16. 审计结论摘要（TL;DR）

1. **市场数据当前是纯展示层**，只有 20 条 quote、4 个字段，**无 symbol、无 assetType、无逐条时间戳、无交易日**。
2. **`fetchMarketSnapshot()` 存在但零调用**，且与 AI 同居 `providers.js`——存在结构性耦合风险。
3. **article/event 已有 `_assets` / `assets[]`（中文名）与 `companies[].id`**，但**没有任何到 symbol 的映射**——这正是 8.3 的缺口。
4. **event 是「Event × Market」的正确挂载点**（勿塞进 article）；关联键应使用**稳定的 `eventKey`**，而非 `evt-N`。
5. **8.2 可做到零生产代码修改**：新增 `lib/market/*` + 新测试；市场状态与 `ai_*` 严格分家；市场层**不引入 AI、不联网、不预测**。

---

**停在 Step 8.1，等待验收；不进入 8.2 实现。**

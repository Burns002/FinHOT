# FinHOT Step 8.5.3 — Market Snapshot 生产集成审计与接口设计

> 阶段性质：**只审计 + 只设计**。
> 本阶段未修改任何生产代码 / 测试代码 / 数据文件 / 配置，未新增依赖，未调用 AI，未发起真实网络请求。
> 唯一新增文件：本文件 `docs/Step8.5.3-market-integration-audit.md`。
>
> 前置：Step 8.5.2 PASS（`lib/market/providers/*` + `lib/market/manager.js` 已实现并通过 151 断言）。
> 目标：回答「真实 Market Snapshot 如何安全进入 `state.market` / Daily Report，而不破坏现有日报、Pipeline、Scheduler、Event × Market 与旧数据兼容性」。

---

## 1. 审计范围

### 1.1 已读文件（全部真实读取，无路径猜测）

**Market 层**
- `lib/market/normalize.js`（102 行）
- `lib/market/provider.js`（65 行）
- `lib/market/index.js`（38 行）
- `lib/market/manager.js`（153 行）
- `lib/market/asset-map.js`（135 行）
- `lib/market/event-market.js`（110 行）
- `lib/market/providers/http.js`
- `lib/market/providers/eastmoney.js`
- `lib/market/providers/cfets.js`
- `lib/market/providers/ecb.js`

**Asset 层**
- `lib/assets/registry.js`（93 行）
- `lib/assets/association.js`（120 行）
- `data/assets.json`（33 资产）
- `data/companies.json`

**现有数据**
- `data/market.json`
- `data/state/task_state.json`
- `data/state/daily_history.json`
- `data/state/run_log.jsonl`

> `data/state/` 下当前**只有 3 个文件**：`daily_history.json` / `run_log.jsonl` / `task_state.json`。
> `source_state.json` / `fetch_runs.jsonl` / `collected.json` 当前**不存在**（由采集层按需创建，本阶段未创建）。

**Pipeline / Task / Report**
- `lib/store.js`、`lib/pipeline.js`、`lib/tasks.js`、`lib/reports.js`、`lib/events.js`、`lib/providers.js`、`lib/persist.js`

**Scheduler**
- `lib/scheduler.js`、`lib/source-scheduler.js`

**Server / Frontend**
- `server.js`（426 行）、`public/app.js`（474 行）

**测试**
- `tests/market-provider.test.mjs`、`tests/market-providers.test.mjs`、`tests/market-asset-map.test.mjs`、`tests/event-market.test.mjs`、`tests/asset-association.test.mjs`、`tests/tasks.test.mjs`

### 1.2 要求阅读但**实际不存在**的文件（如实记录，未创建占位）

| 要求文件 | 实际情况 |
|---|---|
| `tests/reports.test.mjs` | **不存在**（`ls` 报 `No such file or directory`） |
| `tests/pipeline.test.mjs` | **不存在**（存在的是 `tests/pipeline-ingestion.test.mjs`，19 场景 / 99 断言 / 1 跳过） |

> 因此 §6「Report 对异常数据的行为」无法依赖既有测试，改为**本地静态验证**（见 §6.3）。

### 1.3 本阶段禁止事项遵守情况

| 禁止项 | 状态 |
|---|---|
| 修改 `lib/market/providers/*`、`manager.js`、`normalize.js`、`asset-map.js`、`event-market.js` | ✅ 未修改 |
| 修改 `lib/reports.js` / `pipeline.js` / `tasks.js` / `store.js` / `server.js` / Scheduler | ✅ 未修改 |
| 修改 `data/market.json` / `data/assets.json` / `data/state/*` | ✅ 未修改 |
| 接入真实行情到生产 Pipeline / 写 Last Known / stale 持久化 / Event×Market 生产链 | ✅ 未做 |
| 创建 `lib/market/persistence.js` / `lib/market/integration.js` / 新生产 API | ✅ 未创建 |
| 安装 npm 依赖 / 调用 AI | ✅ 0 |

---

## 2. 当前 Market 数据流

### 2.1 OLD MARKET PATH（旧链：唯一真正进入生产 / 日报的链路）

```
data/market.json                       （静态 JSON，updatedAt = "2026-09-29T15:30:00+08:00" 永不更新）
      ↓  fs.readFileSync + JSON.parse
lib/store.js:22   loadData()            →  return { ..., market }        【原样返回，零转换】
      ↓
   ┌──┴────────────────────────────────────────────────────────┐
   ↓                                                            ↓
lib/pipeline.js:77                                    lib/tasks.js:82  stageIngest()
  state.market = data.market                            state.market = data.market
   ↓                                                            ↓
lib/pipeline.js:87                                     lib/tasks.js:161 stageReport()
  buildDailyReport(state, ctx)                           buildDailyReport(reportState, ctx)
   ↓  reports.js:12-15                                          ↓
  state.daily.markets[]                                 persist.upsertDaily(record)
                                                                ↓
                                                     data/state/daily_history.json
   ↓
server.js:310  GET /api/market   → sendJSON(state.market)          【旧结构直出】
server.js:295  GET /api/home     → { market: state.market, ... }   【旧结构直出】
   ↓
public/app.js:37-40   marketTicker（首页跑马灯）
public/app.js:122-126 market 页（读 m.groups / m.updatedAt）
public/app.js:417-420 日报页（读 s.markets）
```

**唯一的「转换者」**：`lib/reports.js:12-15`，做一次投影

```js
const markets = state.market.groups.map((g) => ({
  market: g.market,
  quotes: g.quotes.map((q) => ({ name: q.name, value: q.value, changePct: q.changePct })),
}));
```

→ 投影时**丢弃** `change` 与 `updatedAt`（`updatedAt` 根本没进 Daily Report）。

### 2.2 NEW MARKET PATH（新链：8.2 / 8.3 / 8.4 / 8.5.2 建成的链）

```
data/assets.json
      ↓  fs.readFileSync
lib/assets/registry.js  loadAssets() / resolveAsset()
      ↓
lib/market/manager.js  fetchMarketSnapshot({ assets, fetchImpl, now, retries })
      ↓  selectProvider(asset) 按 Provider 分组
      ├─→ lib/market/providers/eastmoney.js  → 105.NVDA / 1.000001 …（secid 只在 Adapter 内）
      ├─→ lib/market/providers/cfets.js      → USD/CNY
      └─→ lib/market/providers/ecb.js        → EUR/USD 直取 + USD/JPY 交叉
      ↓  buildQuote(asset, r, providerName)
Standard Quote { symbol, name, assetType, market, value, change, changePct,
                 timestamp, source, providerSymbol, provenance }
      ↓
Standard Snapshot { updatedAt, source:'market-providers', quotes[], stats }
      ↓
lib/market/asset-map.js  mapMarketSnapshotToAssets()      → resolved / ambiguous / unresolved / conflict
      ↓
lib/market/event-market.js  buildEventMarketLinks()       → links / unresolved / ambiguous / conflicts
      ↓
❓ 无生产消费者
```

### 2.3 关键函数真实调用点（全仓 grep 结果）

| 函数 | 定义位置 | 生产调用 | 测试调用 |
|---|---|---|---|
| `getMarketSnapshot()` | `lib/market/provider.js:44` | **0** | `market-provider.test.mjs`（15 处）、`market-asset-map.test.mjs:59`、`event-market.test.mjs:62` |
| `normalizeSnapshot()` | `lib/market/normalize.js:67` | **0**（仅被 `provider.js:48` 内部调用） | `market-asset-map.test.mjs:223`（仅断言导出存在） |
| `mapMarketSnapshotToAssets()` | `lib/market/asset-map.js:115` | **0**（仅被 `event-market.js:41` 内部调用） | `market-asset-map`、`event-market`、`market-providers` |
| `buildEventMarketLinks()` | `lib/market/event-market.js:38` | **0** | `event-market`、`market-providers` |
| `fetchMarketSnapshot()`（manager） | `lib/market/manager.js:78` | **0** | `market-providers.test.mjs`（6 处） |
| `buildDailyReport()` | `lib/reports.js:4` | **2**（`pipeline.js:87`、`tasks.js:161`） | 0 |
| `buildAssetAssociations()` | `lib/assets/association.js:116` | **0**（仅被 `event-market.js:40` 内部调用） | `asset-association`、`event-market`、`market-providers` |

### 2.4 结论：**存在完整的「定义了但无生产消费者」的新 Market 链**

```
NEW MARKET PATH:  Provider → Manager → Snapshot → ❌（无任何生产消费者）
OLD MARKET PATH:  market.json → store → state.market → reports → Daily Report ✅
```

两条链**在 `state.market` 处断开**：新链从未写入 `state.market`，旧链从未读取新链。
`lib/market/*` 与 `lib/assets/*` **在 `lib/*.js` 与 `server.js` 中零 import**（已用 grep 确认：生产代码 import 语句中无 `market` 字样）。

### 2.5 ⚠️ 命名冲突（必须记录的集成地雷）

`lib/providers.js:331` 存在一个**同名**的历史遗留函数：

```js
// lib/providers.js:331（AI 适配层，与 Market 无关）
export async function fetchMarketSnapshot() {
  const { loadData } = await import('./store.js');
  const { market } = loadData();
  return market;                       // ← 返回 data/market.json 的原始旧结构
}
```

- 它与 `lib/market/manager.js:78` 的 `fetchMarketSnapshot()` **同名但语义完全不同**（前者返回旧 `groups` 结构且不联网，后者返回标准 Snapshot）。
- 当前两者均**无人调用**（`lib/providers.js` 的 `fetchMarketSnapshot` 全仓无调用点）。
- `lib/market/index.js:36` 已 export manager 版。未来若某处 `import { fetchMarketSnapshot } from './lib/providers.js'` 与 `from './lib/market/index.js'` 混用，**会得到结构完全不同的对象且类型系统无法发现**。

→ **Open Decision D-1**：8.5.4 之前必须先消歧（建议重命名 providers.js 的版本为 `fetchSeedMarketRaw()` 或直接删除），否则集成期必然踩坑。本阶段**不修**。

---

## 3. 新旧 Market 链路对比

| 维度 | 旧链（market.json） | 新链（Manager） |
|---|---|---|
| 数据来源 | 本地静态 JSON 文件 | 东方财富 / CFETS / ECB 真实 HTTP |
| 资产数 | 20（13 index + 4 commodity + 3 fx） | 33（13 index + **13 stock** + 4 commodity + 3 fx） |
| 失败可能 | 无（文件在就有数据） | 有（网络/限流/解析/无 Provider） |
| 时间语义 | 单一静态 `updatedAt`（写死于文件，永不前进） | `snapshot.updatedAt`（本次口径时间）+ `quote.timestamp`（可能 null） |
| 溯源 | 无 | `provenance{provider,method,inputs,ref,timestampKind}` + `providerSymbol` |
| 状态 | 无（隐式「永远有效」） | `stats.unavailable[]` + `stats.providers{}` |
| `group` 字段 | 有（`A股`/`港股`/`美股`/`大宗商品`/`外汇`） | **恒为 null**（`manager.js:60` 硬编码 `group: null`） |
| 生产消费者 | `reports.js` + `/api/market` + `/api/home` + 前端 3 处 | **0** |
| 是否可能阻断日报 | 当前不会（静态） | 若直接替换且不做防御 → **会**（见 §6.3） |

### 3.1 关键结构性缺口（影响后续所有方案）

1. **`group` 缺失**：`buildQuote()` 输出 `group: null`。而旧 `state.market` / 前端 / `/api/market` 全部依赖 `groups[].market`。
   `normalize.js:16` 的 `GROUP_META` 只有「group 名 → (assetType, market)」的**正向**映射，**没有反向**映射。
2. **13 个 stock 无 group 归属**：`data/assets.json` 中 `stock|CN`(4) / `stock|HK`(2) / `stock|US`(7) 无对应旧 group 标签（`GROUP_META` 里 `A股/港股/美股` 的 assetType 都是 `index`）。
   → 若把新 Snapshot 投影成旧 `groups`，**13 只个股无处安放**。
3. **`stats` Schema 不一致**：
   - `normalizeSnapshot` → `stats: { groups, total, normalized, dropped, duplicates }`
   - `fetchMarketSnapshot` → `stats: { total, normalized, dropped, duplicates, unavailable[], providers{} }`（**无 `groups`**）
   → 任何按 `stats.groups` 读取的代码在 Provider 路径上会拿到 `undefined`。

---

## 4. state.market Schema

### 4.1 来源（以代码为准）

`state.market` **只有一个来源**：`lib/store.js:22` 的 `loadData()` 原样返回 `data/market.json`。

```js
// lib/store.js:22
const market = readJSON(path.join(DATA, 'market.json'));   // JSON.parse(fs.readFileSync(...))
return { sources, articles, companies, industries, market, calendar, financials };
```

写入 `state.market` 的位置只有两处：
- `lib/pipeline.js:77` — `market: data.market`
- `lib/tasks.js:82`（`stageIngest`）— `state.market = data.market`

**不存在**任何 `getMarketSnapshot()` / `normalizeSnapshot()` / `fetchMarketSnapshot()` 写入 `state.market` 的路径。

### 4.2 真实 Schema（从代码 + 真实 JSON 得出）

```
state.market                                   ← data/market.json 原样
├── updatedAt : string (ISO8601, 带 +08:00)    ← 例 "2026-09-29T15:30:00+08:00"
└── groups    : Array<Group>                   ← 当前 5 个
    ├── market : string                        ← "A股" | "港股" | "美股" | "大宗商品" | "外汇"
    └── quotes : Array<Quote>                  ← 6 / 3 / 4 / 4 / 3 = 20 条
        ├── name      : string
        ├── value     : number
        ├── change    : number
        └── changePct : number
```

⚠️ **与常见假设的差异**：
- `market` 字段在 **group 级**（`g.market`），**不在** quote 级。
- quote 级**没有** `symbol` / `timestamp` / `source` / `provider` / `provenance` / `assetId` / `group`。
- `updatedAt` 是**顶层字段**，不是每个 group 各自一份。

### 4.3 所有消费者（全仓搜索 `state.market` / `market.groups` / `market.quotes` / `updatedAt` / `changePct`）

| 文件 | 位置 | 使用字段 | 用途 |
|---|---|---|---|
| `lib/reports.js` | 12-15 | `market.groups[].market`、`quotes[].name/value/changePct` | 生成 `daily.markets[]`（**丢弃 change / updatedAt**） |
| `server.js` | 310 | `state.market`（整体） | `GET /api/market` 直出旧结构 |
| `server.js` | 295 | `state.market`（整体） | `GET /api/home` 的 `market` 字段 |
| `public/app.js` | 37-40 | `m.groups`、`g.quotes`、`g.market`、`q.name/value/changePct` | 首页跑马灯 |
| `public/app.js` | 122-126 | `m.groups`、`g.market`、`q.name/value/changePct`、`m.updatedAt` | 「市场行情」页 |
| `public/app.js` | 417-420 | `s.markets`、`g.market`、`q.name/value/changePct` | 日报页（有 `s.markets \|\| []` 防御） |
| `tests/*` | — | 无直接消费 `state.market` 的断言 | — |

**消费 `change` 的生产代码：0 处。**
**消费 `state.market.updatedAt` 的生产代码：0 处**（只有前端 `app.js:125` 消费 `/api/market` 的 `updatedAt`）。

---

## 5. data/market.json Schema

| 项目 | 实测值 |
|---|---|
| 顶层键 | `updatedAt`、`groups`（仅 2 个） |
| `updatedAt` | `"2026-09-29T15:30:00+08:00"`（**静态字符串，自 2026-09-29 起从未更新**） |
| group 数 | **5**（A股 / 港股 / 美股 / 大宗商品 / 外汇） |
| quote 总数 | **20**（6 + 3 + 4 + 4 + 3） |
| 是否有 `symbol` | ❌ 无 |
| 是否有 `timestamp` | ❌ 无 |
| 是否有 `source` | ❌ 无 |
| 是否有 `provider` | ❌ 无 |
| 是否有 `provenance` | ❌ 无 |
| 是否有 `assetId` | ❌ 无 |

### 5.1 定位判断

`data/market.json` 当前**同时**承担两个角色，这两个角色必须被拆开：

1. **生产供给源**（当前事实上的唯一行情来源）— 这是**错误**的角色，必须退出。
2. **seed / fixture / 兜底样本**（供 8.2 normalizer 与单元测试使用）— 这个角色应当**保留**。

→ 推荐：保留文件、**剥离生产供给职责**。具体方案见 §22。

> 注意：`lib/market/provider.js:21` 的 `SEED_FILE` 常量指向该文件，`getMarketSnapshot()` 默认读它。因此删除文件会让 8.2 的测试基线崩塌 —— **不能删**。

---

## 6. Daily Report Market 消费

### 6.1 Report 实际使用的 Market 字段（`lib/reports.js` 全文 48 行）

| 字段 | 是否使用 | 位置 |
|---|---|---|
| `market.groups` | ✅ | line 12 `state.market.groups.map(...)` |
| `g.market` | ✅ | line 13 |
| `q.name` | ✅ | line 14 |
| `q.value` | ✅ | line 14 |
| `q.changePct` | ✅ | line 14 |
| `q.change` | ❌ **不使用** | — |
| `market.updatedAt` | ❌ **不使用** | — |
| `market.source` | ❌ | — |
| `market.stats` | ❌ | — |

→ **Daily Report 对 Market 的最小依赖只有 4 个字段**：`groups[].market`、`quotes[].name/value/changePct`。

### 6.2 依赖链上的其它非 Market 字段（保证上下文完整）

`buildDailyReport` 还读 `state.events`（top5）、`state.selected`（macro）、`state.industries`、`state.calendar`、`ctx.now`。
→ 只要 Market 侧不抛异常，其余部分与 Market 完全解耦。

### 6.3 异常数据行为（**本地静态验证实测**，未修改任何代码/测试）

方法：以 `node --input-type=module -e` 动态 import `lib/reports.js`，注入不同 `state.market`，观察输出。
（`tests/reports.test.mjs` 不存在，故采用静态验证。**未联网、未写文件。**）

| # | 输入 | 实测结果 |
|---|---|---|
| R1 | `market = null` | ❌ **THROW** `TypeError: Cannot read properties of null (reading 'groups')` |
| R2 | `market = {}` | ❌ **THROW** `TypeError: Cannot read properties of undefined (reading 'map')` |
| R3 | `market = { groups: [] }` | ✅ OK，`markets = []` |
| R4 | `groups=[{ market:'A股', quotes: [] }]` | ✅ OK，`markets = [{ market:'A股', quotes: [] }]` |
| R5 | `changePct = null` | ✅ OK，透传 `{"name":"X","value":1,"changePct":null}` |
| R6 | `g.market` 缺失 | ✅ OK，输出对象缺 `market` 键 |
| R7 | `groups = [null, {...}]` | ❌ **THROW** `TypeError: Cannot read properties of null (reading 'market')` |

### 6.4 「Market 缺失会怎样」的判定

**当前行为：Market 结构异常 → 日报整体失败。**

证据链：
- `buildDailyReport` 抛 `TypeError`（R1/R2/R7）
- `lib/tasks.js:161` 在 `stageReport` 内**同步调用**，无 try/catch
- `lib/tasks.js:285` 的 `catch` 捕获 → `persist.finishTask(name, { status:'FAILED' })` + `appendRunLog(FAILED)`
- **结果：当天日报完全不生成**（`upsertDaily` 从未被调用）

> 当前**不会**触发，因为 `state.market` 永远来自静态文件。
> 但一旦把 `state.market` 换成「可能失败的真实 Snapshot」且不做防御，**这个 latent bug 会立刻变成「Provider 挂了 → 日报停更」**。
> 这正是用户原则「Market 失败不应该阻止金融资讯日报生成」与当前代码之间的**直接冲突**。

### 6.5 「是否允许部分行情缺失」判定

| 情形 | 当前是否允许 | 依据 |
|---|---|---|
| 某个 group 缺失 | ✅ 允许 | R3/R4：`groups` 少一个 group 不抛，`markets` 就少一项 |
| 某个市场缺失 | ✅ 允许 | 同上 |
| 所有市场缺失（`groups=[]`） | ✅ 允许 | R3：`markets = []`，日报照常生成 |
| `changePct` 为 null | ✅ 允许（但**语义失真**） | R5 通过；但前端 `fmtPct(null)` → `(p ?? 0).toFixed(2)` → 显示 **`+0.00%`**，`pctClass(null)` → `''`。**视觉上等价于「持平」** |
| `market` 整体为 null / 结构异常 | ❌ **不允许** | R1/R2/R7 抛异常 → 日报失败 |

→ **结论：当前为「部分定义」状态**：数量缺失可容忍，**对象缺失不可容忍**，`null` 数值会被前端伪装成 0%。

### 6.6 ⚠️ 前端「假数据」风险（记录，不修）

```js
// public/app.js:8
function fmtPct(p) { return (p > 0 ? '+' : '') + (p ?? 0).toFixed(2) + '%'; }
```

`changePct = null` → 渲染为 `+0.00%`。这违反 8.5.1/8.5.2 确立的「不伪造数据」原则。
→ 列为 8.5.5（Market → Report 集成）必须一并处理的点：**缺失应渲染为 `-` 或「无数据」，不得渲染为 0%**。

---

## 7. Pipeline / Tasks 数据流

### 7.1 阶段顺序（以 `lib/tasks.js:33` 为准）

```js
export const STAGE_ORDER = ['ingest', 'process', 'aiScreen', 'score', 'editorial', 'events', 'report'];
```

**与假设一致**：`ingest → process → aiScreen → score → editorial → events → report`。
`pipeline` 是组合任务（`lib/tasks.js:216`：`freshState()` + 逐个跑完所有 stage）。

### 7.2 Market 在 Stage 中的位置

| 问题 | 答案 | 代码依据 |
|---|---|---|
| Market 是否属于某个 Pipeline Stage | **是，`ingest`**（不是独立 stage） | `lib/tasks.js:82` `state.market = data.market` |
| `stageEvents()` 是否消费 Market | ❌ 否 | `lib/tasks.js:146-150` 只读 `state.allProcessed` |
| `stageReport()` 是否消费 Market | ✅ 是 | `lib/tasks.js:156` `market: state.market` → `:161 buildDailyReport` |
| `runTask('report')` 是否请求 Market | **取决于 `currentState` 是否存在** | 见 7.3 |
| `runTask('pipeline')` 是否请求 Market | ✅ 是（走 `ingest`） | `lib/tasks.js:216-218` |
| `runPipeline()` 是否请求 Market | ✅ 是（每次 `loadData()`） | `lib/pipeline.js:14` + `:77` |

### 7.3 `runTask('report')` 的真实行为（`lib/tasks.js:214-229`）

```
execute('report', state):
  ├─ state 存在（进程内有缓存）:
  │     ensureUpstream('report', state)  → 补跑 _done 缺失的上游 stage（已 done 则跳过）
  │     runFrom('report', state)         → 只跑 report
  │     ⇒ 不重读 market.json，用上次 ingest 时的 state.market
  └─ state 为 null（进程刚启动 / 无缓存）:
        state = freshState(); await runStage('ingest', state)
        ⇒ 重新 loadData()，重新读 market.json
        ensureUpstream(...)  → ingest 已 done，跳过
        runFrom('report')    → 只跑 report
```

**关键结论**：`runTask('report')` 在**无缓存时会重新 ingest**（从而重读 Market），在**有缓存时不重读 Market**。

### 7.4 Pipeline 与 Report 是否可能看到不同时间的 Market

| 场景 | 是否可能看到不同 Market | 当前影响 |
|---|---|---|
| 同一进程内 `pipeline` → `report` | 否（共用 `currentState`，Market 在 ingest 时定格） | 无 |
| 进程 A 07:00 跑 pipeline，进程 B 08:00 跑 report | 是（各自 `loadData()`） | **当前无影响**（静态文件），**接入真实行情后会有影响** |
| 08:00 report（无缓存→ingest）与 09:00 手动 refresh（`runPipeline()`） | 是（两次 `loadData()`） | 同上 |
| 同一轮 pipeline 内部 | 否（单次 `loadData()`，单份 `data.market`） | 无 |

→ **当前「同一时刻」是靠「静态文件不会变」侥幸成立的，不是设计保证。** 接入真实行情后必须显式解决（见 §19）。

### 7.5 `POST /api/admin/report` 当前会发生什么

实际端点：**`POST /api/admin/automation/run/report`**（`server.js:101-105`）

```js
const result = await runTask('report');
const date = persist.shanghaiDate();
return sendJSON(res, { ...result, date, daily: persist.getDaily(date) });
```

- 走 `runTask` 的**单进程锁**：若 report 正在跑 → 返回 `{ ok:false, skipped:true, reason:'任务已在运行（单进程锁）' }`，**不排队、不重试**。
- 若空闲 → 按 7.3 执行；成功则 `persist.upsertDaily()` **按 `date` 幂等覆盖**（`persist.js:212-232`，保留 `createdAt`，更新 `updatedAt`）。
- **不会产生第二份日报**（`daily1/2/3`）。

→ 幂等性在「日报」层面**已经成立**；在「Market 请求」层面**尚无概念**（因为当前没有 Market 请求）。

---

## 8. Scheduler 数据流

### 8.1 当前调度拓扑（实测）

```
【Report Scheduler】lib/scheduler.js
    每天 08:00 Asia/Shanghai（Intl 显式时区，非进程本地时区）
      ↓  trigger('report') → runTask('report')   ← 唯一执行入口
      ↓  启动补跑策略：错过 08:00 且当天无日报 → 立即补跑一次
      ↓  arm() 重排下一次 08:00
    ❌ 完全不知道 Market 的存在

【Source Scheduler】lib/source-scheduler.js（Step 7-B4，独立并存）
    tick 60s（DEFAULT_TICK_MS）
      ↓  dueSources(sources, now)  按 nextFetchAt / retryAt 判断到期
      ↓  collectSource(s, { trigger:'scheduler' })
      ↓  若 newCount > 0 → runTask('pipeline')   ← 复用既有 pipeline 锁
    ❌ 完全不知道 Market 的存在

【server.js 启动】startAutomation()
    persist.initTaskState() → scheduler.startScheduler()
    （Source Scheduler 需 FINHOT_SOURCE_SCHEDULER=1 才自动启动）
```

**当前拓扑确实是 `08:00 → report`（单个任务），不是 `08:00 → pipeline → report`。**
`pipeline` 只在 Source Scheduler 采集到新文章时，或手动 `POST /api/admin/refresh` 时触发。

### 8.2 回答 §33 的问题清单

| 问题 | 答案 |
|---|---|
| scheduler 当前是否知道 Market | ❌ 不知道 |
| source scheduler 是否知道 Market | ❌ 不知道 |
| Market 是否有自己的调度机制 | ❌ 无（Manager 只能被手动调用） |
| Report 手动运行是否会触发 Market | ❌ 不会（当前无 Market 概念） |
| Pipeline 手动运行是否会触发 Market | ✅ 会重读 `data/market.json`（静态文件） |

### 8.3 未来 `market refresh` 应该放在哪里（**只设计**）

**结论：既不应放进 `lib/scheduler.js`，也不应放进 `lib/source-scheduler.js`。**

理由：
- `lib/scheduler.js` 是 **report 专用**（文件注释第 8 行明确「唯一执行入口：runTask('report')」），塞进 Market 会把两种排程耦合。
- `lib/source-scheduler.js` 是 **信源采集专用**（source 级 nextFetchAt/retryAt 语义），Market 不是信源。

→ 建议 **8.5.7 新建 `lib/market-scheduler.js`**（或复用 tasks.js 新增 `market` task + 一个极简定时触发器），与既有两套 scheduler **并列并存**，沿用 `lib/source-scheduler.js` 已验证的「独立 scheduler」模式。详见 §26。

---

## 9. API / Frontend 依赖

### 9.1 后端（`server.js`）

| 端点 | 位置 | 数据来源 | 结构 |
|---|---|---|---|
| `GET /api/market` | `server.js:310` | `state.market`（= `data.market.json`） | **旧 `groups` 结构直出** |
| `GET /api/home` | `server.js:295` | `market: state.market` | **旧结构** |
| 新 Snapshot API | — | **不存在** | — |
| `/api/admin/*` 中的 market | — | **不存在** | — |

### 9.2 前端（`public/app.js`）

| 位置 | 依赖 | 是否有防御 |
|---|---|---|
| `:37-40` 首页跑马灯 | `m.groups.flatMap(g => g.quotes.map(...))` | ❌ **无**（`groups` 缺失即抛） |
| `:122-126` 市场行情页 | `m.groups.map(...)` + `m.updatedAt` | ❌ 无 |
| `:417-420` 日报页 | `(s.markets \|\| []).map(...)` + `(g.quotes \|\| [])` | ✅ 有 |
| `provider` / `provenance` / `stale` 展示 | **不存在** | — |

### 9.3 判定

**`/api/market` 与 `/api/home` 直接依赖旧 `data/market.json` 结构；前端 2/3 处无防御。**

→ 记录为**未来集成问题（8.5.5）**，本阶段不修改。
→ 硬约束：任何集成方案**不得改变 `GET /api/market` 与 `GET /api/home` 的响应结构**，否则前端两处立即崩溃。这直接决定了 §22 的方案选择。

---

## 10. Market Manager 当前生产调用情况

| 检查项 | 结果 |
|---|---|
| `fetchMarketSnapshot()`（manager）被生产代码调用 | **0 次** |
| `lib/market/*` 被 `lib/*.js` import | **0 处** |
| `lib/market/*` 被 `server.js` import | **0 处** |
| `lib/assets/*` 被生产代码 import | **0 处** |
| Manager 是否写入任何状态文件 | ❌ 不写（`manager.js:22` 明确声明） |
| Manager 是否调用 Event / Article | ❌ 不调用 |

**结论：Market Provider 层（8.5.2 产出）目前是一个「已实现但完全未接线」的孤岛。**
`lib/market/index.js:31-37` 的 export 存在，但没有任何生产模块使用它。

---

## 11. 三种集成方案比较

### 方案 A — Report 阶段实时调用 Market Manager

```
08:00 → runTask('report') → stageReport → fetchMarketSnapshot() → Snapshot → buildDailyReport
```

| 维度 | 评价 |
|---|---|
| 优点 | 实现最简单；无需持久化；无 stale 概念需要维护；改动集中在 `tasks.js` 一处 |
| 缺点 | **Report 与 Provider 强耦合**：Provider 慢/挂 → report stage 慢/失败 |
| Provider 失败影响 | 若 Manager 抛异常 → `stageReport` 抛 → **当天日报整体 FAILED**（见 §6.4）。即使 Manager 不抛，也会出现「每次 report 都发一批 HTTP」 |
| 幂等 | ❌ 重跑 report = 重发一次全量 Provider 请求（东方财富/CFETS/ECB 各 1 次） |
| 重跑行为 | 每次手动重跑都刷新行情 → **日报里的行情与资讯时间线不一致**，且刷掉上一次成功结果 |
| 性能 | 每次 report +N 次 HTTP（当前 3 次）；report 变成有网络 IO 的任务 |
| 数据一致性 | ❌ `runTask('report')` 无缓存时先 ingest（资讯）再 report（行情），两者时间不同且无记录 |
| Last Known / stale | ❌ 无法支持（无持久化，失败即丢失） |
| 与 Stage 架构兼容性 | ⚠️ 名义兼容，但让 `report` stage 承担了网络 IO 职责，违背「report = 纯渲染」 |
| PostgreSQL 迁移 | 差（无存储边界，难以无痛切换） |

**判定：❌ 不推荐。** 核心缺陷是「Provider 失败 → 日报失败」与「无法支持 Last Known」两条硬伤。

### 方案 B — Pipeline 独立增加 Market Stage

```
ingest → process → aiScreen → score → editorial → events → market → report
```

| 维度 | 评价 |
|---|---|
| 优点 | 完全符合现有 `STAGE_ORDER` 架构；可单独重跑 `runTask('market')`；天然获得 checkpoint（`_done.market`）；`ensureUpstream` 自动补跑 |
| 缺点 | **把资讯 Pipeline 与行情 Provider 绑在一条链上**：`market` stage 失败会阻塞 `report`，进而阻塞日报 |
| Provider 失败影响 | 需要在 `stageMarket` 内 try/catch 兜住（否则 `runFrom` 会把异常抛到 `runTask` → FAILED）。即使兜住，也必须解决「行情从哪来」 |
| 是否需要新 task | ✅ 需要：新增 `market` 到 `STAGE_ORDER` + `RUNNERS` + `countProcessed` |
| 是否容易重跑 | ✅ 容易（`runTask('market')` 会连跑 `market` + `report`） |
| 是否容易 checkpoint | ✅ 容易（`state._done.market` + `state.marketSnapshot`） |
| 是否容易加 Last Known | ⚠️ 中等：需要 `state` 之外再引入持久化（`currentState` 是进程内存，重启即失） |
| Last Known / stale | ⚠️ 只在**同进程内**有效；进程重启后 Last Known 丢失 → 退化为 unavailable |
| 与「不让 Market 阻塞资讯日报」的符合度 | ⚠️ 需要额外设计（stage 内 try/catch + fallback）才能满足 |
| PostgreSQL 迁移 | 中等（Snapshot 存于 `state`，需另建 Repository 才能落库） |

**判定：⚠️ 部分可用，但不作为主干。** 它解决了「在哪执行」，没解决「行情存哪 / 失败用什么兜底」。

### 方案 C — 独立 Market Refresh + Snapshot Repository

```
Market Refresh（独立触发，独立节奏）
      ↓  Manager.fetchMarketSnapshot()
      ↓  Repository.saveSnapshot()      ← 唯一持久化边界
Latest / Last Known Snapshot
      ↓  Repository.getLatestSnapshot()
Report（只读 Repository，永不发起网络请求）
```

| 维度 | 评价 |
|---|---|
| 优点 | Provider 与 Report **彻底解耦**：Report 变回纯渲染，无网络 IO；Provider 挂了 Report 照样生成 |
| 缺点 | 需要新建持久化层（Repository）；需要处理 stale 语义与文件并发写；多出一个组件 |
| Provider 失败影响 | ✅ **完全隔离**：Refresh 失败 → Repository 保留上一次 → Report 读 Last Known（标 stale）或 unavailable，日报照常 |
| 幂等 | ✅ `snapshotId` 唯一键，重复 refresh 覆盖同一份；`upsertDaily` 已按 date 幂等 |
| 重跑行为 | ✅ 重跑 `report` **不触发任何 Provider 请求**；重跑 `market` 才刷新行情 |
| 性能 | ✅ Report 零网络 IO；行情刷新频率可与日报频率解耦（如 5 min 一次） |
| 数据一致性 | ✅ Report 读「一个 snapshotId 下的全部 quotes」，`fetchedAt` 统一 |
| Last Known / stale | ✅ **原生支持**（Repository 就是为它而存在） |
| 与 Stage 架构兼容性 | ✅ 兼容：`market` 可作为独立 task 注册到 `tasks.js`（复用锁/run_log），但 **report 不依赖它执行**，只依赖 Repository |
| PostgreSQL 迁移 | ✅ **最优**：Repository 是唯一替换边界，业务层零改动（与 `persist.js` 的设计原则一致） |
| 不让 Provider 了解 Event/Article | ✅ 天然满足（Provider → Manager → Repository → Report 单向） |

**判定：✅ 推荐（见 §12）。**

### 11.4 三方案对照表

| 判据（用户优先级） | A | B | C |
|---|:--:|:--:|:--:|
| 1. 与现有 tasks.js Stage 架构兼容 | ⚠️ | ✅ | ✅ |
| 2. 不破坏现有日报 | ❌ | ⚠️ | ✅ |
| 3. Provider 失败不阻断资讯日报 | ❌ | ⚠️ | ✅ |
| 4. 支持 Provider 失败隔离 | ❌ | ⚠️ | ✅ |
| 5. 支持 partial success | ✅ | ✅ | ✅ |
| 6. 支持 Last Known | ❌ | ⚠️ | ✅ |
| 7. 支持 stale | ❌ | ⚠️ | ✅ |
| 8. 支持未来 PostgreSQL | ❌ | ⚠️ | ✅ |
| 9. 支持 Scheduler | ⚠️ | ✅ | ✅ |
| 10. 支持 Pipeline 重跑 | ❌ | ✅ | ✅ |
| 11. 支持幂等 | ❌ | ⚠️ | ✅ |
| 12. Provider 与 Article/Event 解耦 | ✅ | ✅ | ✅ |
| 实现成本 | 低 | 中 | 中高 |

---

## 12. 推荐方案

> ## **RECOMMENDED：方案 C —— 独立 Market Refresh + Snapshot Repository**

### 12.1 形态定义（消除「骑墙」误解）

方案 C 的**本质判据**只有一条：**Report 是否发起网络请求**。
- 方案 A/B：Report（或其上游 stage）在生成日报时**会**触发 Provider。
- **方案 C：Report 永远不会触发 Provider，它只读 Repository。**

在此前提下，**Refresh 的执行载体可以自由选择**：
- 可以注册为 `tasks.js` 的 `market` task（复用 `acquireLock` / `appendRunLog` / `finishTask`，获得可观测性）；
- 也可以由独立 Market Scheduler 定时触发；
- 甚至可以先只支持手动（8.5.4 阶段）。

**只要 Report 读 Repository 而非实时调用，就是方案 C。**

### 12.2 为什么是 C（逐条对应优先级）

1. **Provider 失败不阻断日报**（用户原则 §44）：Report 无网络 IO，物理上不可能被 Provider 拖垮。
2. **支持 Last Known / stale**：只有 C 有持久化落点。A 无存储，B 只有进程内存（重启即失）。
3. **PostgreSQL 迁移最优**：Repository 与 `persist.js` 同构 —— 业务层只调接口，介质切换零改动。这与项目 Step 1 已确立的「persist 是唯一存储边界」原则**完全一致**，不引入第二套哲学。
4. **幂等**：`snapshotId` 唯一键 + `upsertDaily(date)` 已幂等 → 重跑不产生第二份、不破坏历史。
5. **Scheduler 友好**：行情刷新频率可与日报解耦（日报 1 次/天，行情可 5~15 min/次），不会因日报补跑而重复打 Provider。
6. **不让 Provider 了解 Event/Article**：Provider → Manager → Repository → Report 严格单向。
7. **不破坏现有日报**：Report 侧只多一步「读 Repository，失败/unavailable 时降级为旧结构或空 markets」，且**必须加防御**（见 §18）。
8. **与 Stage 架构兼容**：可选地在 `tasks.js` 注册 `market` task；若不注册也不影响 C 成立。

### 12.3 明确排除项（防止范围蔓延）

- ❌ **不顺手重构 `reports.js` 的输入契约**为「直接消费 Standard Snapshot」。
  → 8.5.5 采用**投影层**把 Snapshot 转成旧 `groups` 结构喂给 Report，`reports.js` 主体不变（详见 §22）。
- ❌ 不在本阶段改 `/api/market` / `/api/home` 的响应结构。
- ❌ 不在 8.5.4~8.5.7 期间把 Event × Market 接入生产（那是 8.5.8 之后的事）。

---

## 13. Market Snapshot 生命周期（只设计）

### 13.1 三个层级必须分开

| 层级 | 状态机 | 存在位置 |
|---|---|---|
| **FetchRun 级**（一次 refresh） | `REQUESTED → FETCHING → SUCCESS \| PARTIAL_SUCCESS \| PROVIDER_FAILED` | `market_fetch_runs` |
| **Snapshot 级**（一次合成结果） | `FRESH \| PARTIAL \| STALE \| UNAVAILABLE` | `market_snapshots` |
| **Quote 级**（单资产） | `FRESH \| STALE \| UNAVAILABLE` | `market_quotes` |

### 13.2 状态机

**FetchRun 级**
```
REQUESTED ──► FETCHING ──┬──► SUCCESS          （所有 Provider 成功）
                         ├──► PARTIAL_SUCCESS  （部分 Provider / 部分资产成功）
                         └──► PROVIDER_FAILED  （所有 Provider 均失败）
```

**Snapshot 级**
```
                    ┌──────────────► FRESH        （本次取到 ≥1 条新行情，且无 unavailable 资产）
FETCHING ───────────┼──────────────► PARTIAL      （本次取到 ≥1 条新行情，但有 unavailable / 回退资产）
                    │
                    └── PROVIDER_FAILED ──┬──► STALE        （存在合法 Last Known）
                                          └──► UNAVAILABLE  （无 Last Known）
```

**Quote 级**
```
本次 Provider 返回有效值 ─────────────► FRESH
本次无值 + 上次 Last Known 有值 ──────► STALE   （沿用旧 value，但保留旧 fetchedAt，见 §14）
本次无值 + 无历史 ────────────────────► UNAVAILABLE （不出现在快照的可用区，或 value=null）
```

### 13.3 状态归属明确表

| 状态 | Snapshot 级 | Provider 级 | Quote 级 |
|---|:--:|:--:|:--:|
| `REQUESTED` / `FETCHING` | ❌ | ✅（FetchRun） | ❌ |
| `SUCCESS` / `PARTIAL_SUCCESS` / `PROVIDER_FAILED` | ❌ | ✅（FetchRun） | ❌ |
| `FRESH` | ✅ | ❌ | ✅ |
| `PARTIAL` | ✅ | ❌ | ❌ |
| `STALE` | ✅ | ❌ | ✅ |
| `UNAVAILABLE` | ✅ | ❌ | ✅ |

---

## 14. fresh / stale / unavailable 正式定义

### 14.1 定义

| 状态 | 正式定义 |
|---|---|
| **fresh** | 本次 Provider 请求成功，且该 Quote 取得了**本次**的有效行情值。时间语义：`quote.fetchedAt` = 本次请求完成时刻。 |
| **stale** | 本次**没有**取到新的有效行情，但存在此前**合法保存**的 Last Known Snapshot，且该 Quote 在其中有值。<br>**必须**携带：① `status='stale'`；② 沿用**旧快照的 `fetchedAt` / `snapshotUpdatedAt`**（**绝不**写成当前时间）；③ `lastKnownFrom = <旧 snapshotId>`。 |
| **unavailable** | 本次无有效行情，**且**没有可安全使用的 Last Known。Quote 不提供可用数值（`value=null` 或不进入 `quotes[]`），Snapshot 记为 `stats.unavailable`。 |

### 14.2 🚫 硬性禁止（写入实现约束）

```
旧价格 + 当前时间  =  假 fresh        ← 绝对禁止
```

具体禁止清单：
1. ❌ 用 stale 的 `value` 配 `fetchedAt = now` → 视为伪造。
2. ❌ 把 `snapshot.updatedAt` 写成当前时间，而 quotes 实际来自旧快照。
3. ❌ 把 `quote.timestamp = null` 静默填成当前时间（8.5.2 已确立 `timestampKind='unknown'` 语义，必须沿用）。
4. ❌ 把 `changePct = null` 显示为 `0%`（见 §6.6 前端风险）。

### 14.3 时间语义三分（§39）

| 字段 | 含义 | 来源 | 允许为 null |
|---|---|---|---|
| `fetchedAt` | FinHOT **实际发起/完成** Provider 请求的时刻（UTC ISO）。由 Repository/Manager 写入，Provider 不得伪造 | 代码（请求结束时刻） | ❌ |
| `snapshot.updatedAt` | **该 Snapshot 的数据口径时间**。Provider 路径下 = 本次合成时刻；Last Known 路径下 = **旧快照的口径时间** | Manager / Repository | ❌（可等于 `fetchedAt`） |
| `quote.timestamp` | **单个 Quote 的实际市场时间**（真实成交/报价时间） | Provider 返回 | ✅ **允许 null** |

配套：
- `quote.timestampKind`：`'provider' | 'unknown' | 'derived' | 'not_provided'`。当不可靠时为 `'unknown'` 且 `timestamp = null`。
- 东方财富 `f86` 语义跨接口不一致（8.5.1 已记录）→ **当前一律 `timestamp=null, timestampKind='unknown'`**。
- CFETS `head.ts` / ECB `<Cube time>` 语义可靠 → 可用于 `snapshotUpdatedAt`，但**不是**逐 quote 的成交时间。

**三者不可相互冒充**：`fetchedAt ≠ snapshot.updatedAt ≠ quote.timestamp` 是常态，不是异常。

---

## 15. Last Known Snapshot 设计（只设计，不落盘）

### 15.1 保存什么

```
LastKnownSnapshot = {
  snapshotId,               // 唯一键（见 §20.3）
  status,                   // 'FRESH' | 'PARTIAL' | 'STALE' | 'UNAVAILABLE'
  fetchedAt,                // 本次请求完成时刻（UTC ISO）
  snapshotUpdatedAt,        // 数据口径时间
  source,                   // 'market-providers' | 'seed'
  providers: {              // 逐 Provider 运行摘要
    eastmoney: { requested, quoted, error },
    cfets:     { ... },
    ecb:       { ... },
  },
  quotes: [                 // 完整 Quote（含 status）
    { assetId, symbol, name, assetType, market, value, change, changePct,
      timestamp, timestampKind, status, provider, providerSymbol, provenance }
  ],
  unavailable: [ { assetId, reason } ],
}
```

**必须保存 `providers` 与 `unavailable` 的理由**：否则无法回答「为什么这条是 stale / 哪个 Provider 挂了」。

### 15.2 保存在哪里

| 选项 | 评价 |
|---|---|
| **`data/state/market_snapshot.json`（经 `lib/persist.js`）** | ✅ **当前阶段推荐**。理由：① 复用既有「单一存储边界」原则（业务层不直接 fs）；② 支持 `FINHOT_STATE_DIR` 隔离（测试不污染默认目录，既有测试已用此模式）；③ 与 `daily_history.json` 同目录，运维一致 |
| 直接写 `data/market.json` | ❌ **禁止**。会摧毁 8.2 normalizer 的 seed fixture，且混淆「seed」与「运行时快照」 |
| 新建 `lib/market/persistence.js` 自管 fs | ❌ 违反「persist 是唯一存储边界」；本阶段也已被明确禁止创建该文件 |
| 进程内存 | ❌ 重启即失，无法达成 Last Known 目标 |
| PostgreSQL | 🎯 最终目标，但本阶段及 8.5.4 不引入 |

### 15.3 JSON → PostgreSQL 平滑迁移路径

```
8.5.4  新建 lib/market/repository.js（接口层）
          └─ 实现：JsonSnapshotRepository（内部调用 persist 的读写接口）
8.5.5~8.5.7  业务层只 import repository 接口
          └─ saveSnapshot / getLatestSnapshot / getLastKnownSnapshot / getSnapshotById
8.6.x   新增 PgSnapshotRepository（同接口，内部用 pg）
          └─ 通过环境变量或工厂函数切换实现
          └─ 业务层【零改动】
```

迁移要点：
1. **JSON 字段名与未来 PG 列名 1:1 对齐**（见 §24），避免迁移期做字段映射。
2. **时间戳统一 UTC ISO 字符串**（与 `persist.js` 现状一致），PG 侧存 `timestamptz`。
3. **枚举值用字符串**（`'FRESH'` / `'STALE'` …），不用数字，迁移期零转换。
4. **`provenance` / `providers` 用 JSON 列**（PG `jsonb`），JSON 阶段直接存对象。
5. Repository 接口**从第一天就是 async**（即使 JSON 实现是同步的），避免迁移时签名变更。

---

## 16. Failure / Fallback 设计

> **不重新设计 HTTP retry**。8.5.2 的 `lib/market/providers/http.js` 已实现并已测试。
> 本节只讨论：**Provider Adapter 已经返回「成功/失败结果」之后**，Manager / Repository / Report 如何处理。

### 16.1 单资产 / 单 Provider / 全 Provider 失败矩阵

| 场景 | Provider Adapter 已返回 | Market 层处理 | Snapshot 状态 | Report 行为 |
|---|---|---|---|---|
| **timeout** | `{ error:'timeout' }` | 该 Provider 全部资产 → `unavailable(reason:'provider_error:timeout')`；尝试 Last Known | `PARTIAL` 或 `STALE` | 照常生成 |
| **429** | `{ error:'rate_limited' }` | 同上；**不**在 Manager 层重试（http.js 已重试过）；记录 `providers[x].error` | `PARTIAL` / `STALE` | 照常生成 |
| **401 / 403** | `{ error:'auth_failed' }` | 视为**配置错误**，该 Provider 标记 `error='auth_failed'`，其资产全部 unavailable；**不**退避重试 | `PARTIAL` / `STALE` | 照常生成 |
| **404** | `{ error:'not_found' }` | 该资产 secid 映射可能有误 → `unavailable(reason:'provider_error:not_found')` + 告警级日志 | `PARTIAL` | 照常生成 |
| **5xx** | `{ error:'server_error' }` | 同 timeout | `PARTIAL` / `STALE` | 照常生成 |
| **malformed JSON/XML** | `{ error:'parse_error' }` | 该 Provider 全部资产 unavailable；**保留原始响应前 N 字节**用于诊断（不写 value） | `PARTIAL` / `STALE` | 照常生成 |
| **单资产失败**（如某 secid 无数据） | `results` 中缺该 assetId | 该资产 → `unavailable(reason:'provider_no_data')`；**其它资产不受影响** | `PARTIAL` | 照常生成 |
| **单 Provider 失败** | 该 Provider 抛错/返回 error | 只影响它认领的资产；其它 Provider 照常 | `PARTIAL` | 照常生成 |
| **多 Provider 失败** | 部分失败 | 成功部分照常入库；失败部分走 Last Known | `PARTIAL` / `STALE` | 照常生成 |
| **全部 Provider 失败 + Last Known 存在** | 全部 error | **合成 STALE Snapshot**：沿用旧 quotes 的 value，但 `fetchedAt` / `snapshotUpdatedAt` **沿用旧值**，每条 quote 标 `status='stale'` | `STALE` | 照常生成，标注 stale |
| **全部 Provider 失败 + Last Known 不存在** | 全部 error | **合成 UNAVAILABLE Snapshot**：`quotes=[]`，`stats.unavailable` 列全部资产 | `UNAVAILABLE` | 照常生成，markets 为空 / 标注无行情 |

### 16.2 Primary → Secondary → Last Known → Unavailable（**按资产类别差异化**）

**禁止强行让所有资产走同一条 Provider 链。**

| 资产类别 | Primary | Secondary | 然后 | 最后 |
|---|---|---|---|---|
| A股 / 港股 / 美股（index + stock） | Eastmoney | Tencent（8.5.1 已验证可达，未实现） | Last Known | Unavailable |
| USD/CNY | CFETS | Last Known | — | Unavailable |
| EUR/USD、USD/JPY | ECB | Last Known | — | Unavailable |
| 商品（gold/silver/wti/copper） | **无（8.5.2 明确 unavailable）** | **无** | Last Known（历史上有过？无 → 跳过） | Unavailable |

实现约束：
- Provider 链是**资产类别级配置**，写在一个显式的 `PROVIDER_CHAINS`（或 `fallbackOrder`）常量里，**不硬编码在 Adapter 内**。
- 单资产一旦 Primary 成功，**不再**请求 Secondary（避免无谓的配额消耗）。
- 商品当前**不产生任何 HTTP 请求**（8.5.2 已保证），进入集成后仍是 `unavailable(reason:'no_provider')`，不得为了「填满表格」而返回旧 seed 价。

### 16.3 兜底的兜底：seed 要不要用？

**结论：允许，但必须标注为 `source:'seed'` + `status='stale'`，且 `snapshotUpdatedAt` = `data/market.json` 里的静态 `updatedAt` 字符串（2026-09-29T15:30:00+08:00），不得改写为当前时间。**

理由：`data/market.json` 的价格是**过期的真实快照**（不是编造），用作「无 Last Known 时的最后兜底」在语义上是诚实的 —— 只要明确标注它不是 fresh。
→ 列为 **Open Decision D-3**（见 §28），需要用户拍板是否允许 seed 兜底。

---

## 17. Partial Success 设计

### 17.1 三层状态如何同时表达

```jsonc
{
  "snapshotId": "msnap-20261007T001500Z-0007",
  "status": "PARTIAL",                       // ← Snapshot 级
  "source": "market-providers",
  "fetchedAt": "2026-10-07T00:15:00.123Z",
  "snapshotUpdatedAt": "2026-10-07T00:15:00.123Z",
  "quotes": [
    { "assetId": "nvidia", "status": "FRESH",       "value": 239.24, "provider": "eastmoney", ... },
    { "assetId": "hsi",    "status": "STALE",       "value": 19876.54, "lastKnownFrom": "msnap-...-0006", "lastKnownFetchedAt": "...", ... },
    { "assetId": "gold",   "status": "UNAVAILABLE", "value": null,  ... }
  ],
  "unavailable": [ { "assetId": "gold", "reason": "no_provider" } ],
  "providers": {                              // ← Provider 级
    "eastmoney": { "requested": 26, "quoted": 26, "error": null },
    "cfets":     { "requested": 1,  "quoted": 1,  "error": null },
    "ecb":       { "requested": 2,  "quoted": 0,  "error": "timeout" }
  }
}
```

### 17.2 判定规则（实现约束）

| 规则 | 说明 |
|---|---|
| R-1 | **Snapshot 状态绝不因单资产失败而整体标失败**。只要有 ≥1 条 FRESH/STALE quote → `PARTIAL` |
| R-2 | 全部 quote FRESH 且 `unavailable` 为空 → `FRESH` |
| R-3 | quote 状态永远以**该资产自己的取数结果**为准，不被兄弟资产连坐 |
| R-4 | `stats.providers[x].error` 只描述 Provider，**不**决定 Snapshot 状态 |
| R-5 | `unavailable[]` 是**枚举**（每个资产一条），不是计数 |

> 对应 §43 的例子（A股 fresh / 港股 fresh / 美股 fresh / FX fresh / Commodity unavailable）→ Snapshot = **`PARTIAL`**，日报照常生成。

---

## 18. Daily Report 行为设计

### 18.1 五种情况

| 情况 | Market 状态 | 日报 | 说明 |
|---|---|---|---|
| **1. 全部 fresh** | `FRESH` | ✅ 正常生成 | 无需额外标注 |
| **2. 部分 fresh + 部分 unavailable** | `PARTIAL` | ✅ **正常生成** | 缺失资产**不出现**在 markets 中；建议在 Market 区加一行说明（如「4 项商品行情暂不可用」）。**不**把不可用资产渲染成 0 或 `-` 冒充数据 |
| **3. 全部 stale** | `STALE` | ✅ 正常生成，**必须明确标注 stale** | 展示旧的 `snapshotUpdatedAt`（**不是当前时间**），并注明「截至 X，行情未刷新」 |
| **4. 全部 unavailable** | `UNAVAILABLE` | ✅ **仍然生成** | markets 为空数组；日报其余部分（top5 / macro / industries / tomorrow）完整 |
| **5. Provider 失败但 AI / Event 正常** | `STALE` 或 `UNAVAILABLE` | ✅ **仍然生成** | 依据：**FinHOT 的核心产品是金融资讯，不应因行情 Provider 故障而让整个资讯日报失败** |

### 18.2 「当前代码做不到」的部分 → 列为下一阶段修改点（**本阶段不修**）

| # | 问题 | 当前行为 | 建议修改位置 | 建议修改方式 |
|---|---|---|---|---|
| M-1 | `market = null` / 结构异常 → `TypeError` → 日报 FAILED | §6.4 R1/R2/R7 | `lib/reports.js:12` | 改为 `const groups = Array.isArray(state.market?.groups) ? state.market.groups : [];` 并过滤 `groups` 中的 null/非对象 |
| M-2 | Report 无法表达 `stale` / `partial` | §6.1 只读 4 个字段 | `lib/reports.js` 的 `markets` 投影 | 增加 `marketMeta: { status, snapshotId, snapshotUpdatedAt, unavailableCount }`（**新增字段，不改 `markets` 结构**） |
| M-3 | 前端把 `changePct=null` 显示为 `+0.00%` | §6.6 | `public/app.js:8` `fmtPct` | `p == null → '-'`；`pctClass(null) → ''`（已有） |
| M-4 | 前端 `marketTicker` / 市场页无 `groups` 防御 | §9.2 | `public/app.js:38` / `:125` | `(m.groups \|\| [])` |
| M-5 | `run_from` 的 `report` stage 无局部 try/catch | `lib/tasks.js:152-174` | `stageReport` | 把 Market 读取包在 try/catch 里，失败降级为空 markets（防御性，不掩盖其它错误） |

> 以上**只记录**，8.5.3 不实施。

---

## 19. Snapshot 一致性设计

### 19.1 要解决的问题

```
❌ 禁止出现的形态：
   A股 → 08:00:01 取到
   港股 → 08:00:04 取到
   美股 → 08:00:07 取到
   FX   → 08:00:10 取到
   然后报告把它们当成「同一时刻的数据」且不记录来源
```

### 19.2 设计

| 机制 | 说明 |
|---|---|
| **统一 `snapshotId`** | 一次 Refresh 合成**一个** `snapshotId`，其下所有 quote 共享。即使各 Provider 请求时刻相差数秒，对外呈现为同一逻辑快照 |
| **统一 `fetchedAt`** | 取**该轮 Refresh 全部 Provider 请求完成后的时刻**（而非每个 Provider 各自的完成时刻）。各 Provider 的真实起止时刻记入 `market_fetch_runs` |
| **`snapshotUpdatedAt`** | 该 Snapshot 的数据口径时间（Provider 路径 = `fetchedAt`；ECB/CFETS 可用其官方发布时间口径，单独记入 `provenance.ref`） |
| **Report 必须记录 `marketSnapshotId`** | 日报里写入 `marketSnapshotId`，使「哪个报告用了哪份行情」可追溯、可复现 |
| **Report 只读一个 Snapshot** | 严禁在 Report 内循环调用 `getQuote()` 触发多次请求；一次 Report = 一次 `getLatestSnapshot()` |

### 19.3 校验约束

- 一个 Snapshot 内**不允许**存在同一 `assetId` 的两条不同来源 quote（8.5.2 的 `seen` Set 已保证，集成后必须保持）。
- `snapshotId` 与 `quotes[]` 必须**原子写入**（先写临时文件再 rename，或整体 JSON 覆写），杜绝「读到半个 Snapshot」。

---

## 20. 重跑与幂等设计

### 20.1 当前行为（`POST /api/admin/automation/run/report`）

| 问题 | 当前答案 |
|---|---|
| 是否重复请求 Provider | **N/A**（当前无任何 Provider 请求） |
| 是否重复保存 Snapshot | N/A |
| 是否覆盖 Last Known | N/A |
| 是否重复生成 Daily Report | ❌ 否。`upsertDaily` 按 `date` 覆盖（`persist.js:212`） |
| 是否改变历史日报 | ❌ 否。只覆盖当天的 key，保留 `createdAt` |
| 并发 | 单进程锁，正在跑则 `skipped:true`，**不排队** |

### 20.2 未来（Market Refresh + Report）的幂等要求

| 动作 | 是否重复请求 Provider | 是否覆盖 Last Known | 是否产生第二份 Snapshot | 是否改变历史日报 |
|---|---|---|---|---|
| 重跑 `report`（不跑 market） | ❌ **否**（Report 只读 Repository） | ❌ 否 | ❌ 否 | ❌ 否（按 date 覆盖） |
| 重跑 `market`（refresh） | ✅ 是（这是它的职责） | ✅ 是（**仅当新快照有效时**） | ❌ 否（同一 `snapshotId` 覆盖写） | ❌ 否 |
| 重跑 `pipeline` | ⚠️ 视是否包含 market stage | 同上 | 同上 | ❌ 否 |
| Scheduler 补跑 `report` | ❌ 否 | ❌ 否 | ❌ 否 | ❌ 否 |

### 20.3 `snapshotId` 唯一键设计

```
snapshotId = `msnap-${shanghaiDate(fetchedAt)}-${runSeq}`
  例：msnap-20261007-0007
```

- `runSeq`：该上海自然日内的 refresh 序号（4 位补零），从 `market_fetch_runs` 计数派生。
- 唯一约束：`UNIQUE(snapshotId)`。
- **同一 `snapshotId` 重复写 = 覆盖，不新增**（幂等）。
- 不把 `value` / `changePct` 混入 `snapshotId`（数值变化不应改变快照身份）。

### 20.4 Last Known 覆盖规则（**关键**）

| 规则 | 说明 |
|---|---|
| LK-1 | **只有 `status ∈ {FRESH, PARTIAL}` 的新快照才能更新 Last Known** |
| LK-2 | `status = UNAVAILABLE` 的快照**不得**写入 Last Known（不能把「空」存成历史，否则永久污染） |
| LK-3 | 全部 Provider 失败时：保留旧 Last Known 记录**原样不动**，只新增一条 `PROVIDER_FAILED` 的 `market_fetch_runs` |
| LK-4 | 重跑**可能**回退 Last Known 的内容（新价覆盖旧价），但**绝不**删除/清空 |
| LK-5 | stale Snapshot 是在**读取时**由「旧 Last Known + 本次失败」合成的，**不写回** Last Known（否则 Last Known 会被自己污染成 stale） |

---

## 21. Event × Market 兼容性

### 21.1 链路是否可继续工作

```
Market Manager → Snapshot → mapMarketSnapshotToAssets() → buildEventMarketLinks()
```

**结论：✅ 可以继续工作，无需改动这两个模块。** 依据：

| 检查项 | 结论 | 依据 |
|---|---|---|
| `assetId` 是否稳定 | ✅ | `buildQuote` 的 quote 来自 Registry 资产；`asset-map` 用 `resolveAsset()` 精确匹配（id→alias→name），返回 Registry `id` |
| `eventKey` 是否稳定 | ✅ | `event-market.js:15` 明确「不使用 `event.id`（evt-N）」，只用 `event.key`；`linkKey = ${eventKey}\|${assetId}` |
| `providerSymbol` 是否参与 Join | ❌ **完全不参与** | `asset-map.js:58-61` 的 `mapQuote` 只读 `q.symbol` / `q.name` / `q.assetType` / `q.market`，**从不读 `providerSymbol`** |
| `provenance` 是否参与 Join | ❌ **完全不参与** | 同上；`provenance` 只被 `quoteCopy` 整体带出，不参与任何比较 |
| Join 依据 | ✅ 仅 `assetId` + `eventKey` | `event-market.js:84` `hits.length === 1` 时按 `marketByAsset.get(assetId)` |
| Manager Snapshot 是否已验证可喂入 | ✅ | `tests/market-providers.test.mjs` H1/H2 场景（491~513 行）已断言：`fetchMarketSnapshot` → `mapMarketSnapshotToAssets` → `buildEventMarketLinks` 全链路可用 |

### 21.2 各状态下的关联规则

| Market 状态 | 是否关联 | 依据 / 需要的工作 |
|---|---|---|
| **fresh + resolved** | ✅ **正式关联** | 现有行为已满足 |
| **stale + resolved** | ✅ **关联，但必须带 stale 语义** | ⚠️ **当前 link 结构无状态字段**：`event-market.js:88-96` 的 link 只有 `{linkKey, eventKey, assetId, association, market:{status,matchedBy,quote}, eventTime, snapshotUpdatedAt}`。<br>→ 需新增 `market.quoteStatus`（`'fresh'\|'stale'`）与 `marketSnapshotId`。**列为 8.5.6 修改点，本阶段不改** |
| **unavailable** | ❌ **禁止关联** | ✅ **现有行为已满足**：unavailable 资产不进入 `quotes[]` → `marketByAsset` 无该 assetId → `hits.length === 0` → 落入 `market_unresolved`（`event-market.js:105`） |
| **ambiguous** | ❌ **禁止关联** | ✅ 已满足：`asset-map` 标 `ambiguous` → 不进 `marketByAsset` → `market_unresolved`；Alibaba 双 Asset 的 `market_duplicate` 也进 `ambiguous` |
| **conflict** | ❌ **禁止关联** | ✅ 已满足：`conflict` 的 candidates 进入 `marketConflictedAssets` → `event-market.js:102-103` 落入 `conflicts` |

### 21.3 我认可的规则（无需改动）+ 一处补充

用户建议的规则（fresh+resolved ✅ / stale+resolved ✅ 带语义 / unavailable ❌ / ambiguous ❌ / conflict ❌）**与现有实现完全一致**，我不提出变更。

**唯一补充**：`linkKey` 必须保持 `${eventKey}|${assetId}`，**不得**混入 `snapshotId` 或 `status`。
理由：行情数值/状态变化**不应**改变 Link 身份（`event-market.js:16-17` 已确立）。stale 语义应作为 link 的**属性**（`market.quoteStatus`），而非身份的一部分。

---

## 22. 旧 `data/market.json` 兼容方案

### 22.1 三方案比较

| 维度 | 方案 1：保留旧文件，真实 Provider 独立运行 | 方案 2：Snapshot → 旧 `groups` 投影 | 方案 3：彻底改造 Report 输入，直消费 Standard Snapshot |
|---|---|---|---|
| 兼容性 | ✅ 旧链完全不动 | ✅ `/api/market` / `/api/home` / 前端零改动 | ❌ 需同步改 `reports.js` + 2 个 API + 前端 3 处 |
| 改动规模 | 最小（但**等于没集成**） | 中（新增一个纯函数投影层） | 最大 |
| 风险 | **零集成价值**：日报仍是静态假数据，违反阶段目标 | 低（投影是纯函数，可独立测试） | 高（一次动 6 个文件） |
| 数据迁移 | 无需 | 无需 | 需要把 `daily_history` 历史 `markets[]` 一并兼容 |
| 前端影响 | 无 | 无 | 大（`groups` → `quotes` 结构变化，2 处无防御） |
| API 影响 | 无 | 无 | 大 |
| 测试影响 | 无 | 新增 1 个测试文件 | 需改 `reports` / `server` 相关测试（**当前 `reports.test.mjs` 不存在**，改造无测试网） |
| Last Known / stale | 不支持 | 支持（投影时可传入 `marketMeta`） | 支持 |
| 13 只个股的 group 归属 | N/A | ⚠️ 需新增 `assetType+market → group` 显式映射 | 无此问题（不需要 group） |

### 22.2 🎯 推荐：**方案 2（投影层）为主，方案 1 作为兜底语义**

**推荐：方案 2 —— 新增纯函数投影层，把 Standard Snapshot 转成旧 `groups[]` 结构。**

```
Repository.getLatestSnapshot()
      ↓
toLegacyMarketView(snapshot)     ← 新增纯函数（8.5.5）
      ↓  { updatedAt, groups:[{ market, quotes:[{name,value,change,changePct}] }] }
state.market  ← 替换 data.market
      ↓
reports.js（**不改**）/ /api/market（**不改**）/ /api/home（**不改**）/ 前端（**不改**）
```

理由：
1. **零破坏**：`reports.js`、`server.js`、`public/app.js` 全部不动 → 满足「不破坏现有日报」最高优先级。
2. **可独立测试**：投影层是纯函数，可像 8.4.x 那样写几十条断言。
3. **可回退**：投影失败 → 降级到方案 1（旧 `data/market.json` 作 seed），风险可控。
4. **符合既有哲学**：8.5.2 已经用「Adapter 把 Provider 私有编码关在内部」的方式保护了下游；投影层是同一手法在集成侧的延伸。

**同时保留方案 1 的语义**：`data/market.json` **不删除**，继续作为：
- 8.2 normalizer 的 seed fixture（`getMarketSnapshot()` 默认读它，测试依赖）；
- 无 Last Known 且全部 unavailable 时的**兜底源**（但必须标 `source:'seed'` + `status:'stale'` + 沿用其静态 `updatedAt`，见 §16.3 Open Decision D-3）。

### 22.3 投影层必须解决的 `group` 缺口（§3.1）

`buildQuote` 输出 `group: null`，且 `GROUP_META` 无反向映射。建议在投影层内新增**显式**正向表（**不写入 `data/assets.json`**，符合 8.5.1「Registry 是资产唯一来源，Provider/Adapter 只做适配」的边界）：

| assetType + market | → group |
|---|---|
| `index` + `CN` | A股 |
| `index` + `HK` | 港股 |
| `index` + `US` | 美股 |
| `commodity` + `GLOBAL` | 大宗商品 |
| `fx` + `FX` | 外汇 |
| `stock` + `CN` / `HK` / `US` | ⚠️ **无对应旧 group** |

→ 第一版建议：**只投影 `index + commodity + fx` 共 20 条**（与现状完全一致），13 只个股**暂不投影**进旧 `groups`。
理由：① 避免前端市场页突然多出 13 项、改变既有展示语义；② 个股行情属于未来「个股页」范畴，不应由 Market 区承载。
→ 列为 **Open Decision D-4**。

---

## 23. Repository 接口设计（**只设计，不创建文件**）

> 未来文件名建议：`lib/market/repository.js`（8.5.4 才创建，本阶段**未创建**）。
> **定位：Repository 是未来 JSON → PostgreSQL 的唯一替换边界。** 业务层（Manager / Report / Scheduler）只依赖接口，绝不直接 fs 或 SQL。

```js
// ---- 快照读写 ----
saveSnapshot(snapshot)          // → { snapshotId, isNew }     按 snapshotId 幂等覆盖
getLatestSnapshot()             // → Snapshot | null            最新一次有效快照（FRESH/PARTIAL）
getLastKnownSnapshot()          // → Snapshot | null            最后一次「有效」快照（LK-1 语义）
getSnapshotById(snapshotId)     // → Snapshot | null
listRecentSnapshots({ limit })  // → Snapshot[]                 运维/诊断

// ---- 运行记录 ----
saveFetchRun(run)               // → runId    { snapshotId, providers, status, startedAt, finishedAt, error, trigger }
getRecentFetchRuns({ limit, status })  // → Run[]

// ---- 语义说明 ----
// getLatestSnapshot() 与 getLastKnownSnapshot() 的区别：
//   latest   = 「最后一次成功写入的快照」（可能是 STALE 合成的？不 —— STALE 不写回，见 LK-5）
//   lastKnown= 「最后一次 status ∈ {FRESH, PARTIAL} 的快照」
// 当前实现下二者返回同一条；差异在引入 STALE 写回策略后才显现，接口先留好。
```

**硬性约束**：
1. 所有方法**从第一天就是 `async`**（即使 JSON 实现同步），避免迁移 PG 时签名变更。
2. Repository **不 import** `lib/market/providers/*`（Provider 与存储解耦）。
3. Repository **不 import** `lib/reports.js` / `lib/tasks.js`（存储与消费解耦）。
4. JSON 实现内部**只调用 `lib/persist.js` 的读写接口**，不自行 `fs`（沿用「persist 是唯一存储边界」）。

---

## 24. PostgreSQL 未来设计（**不创建表、不安装 PG/pg-boss**）

### 24.1 `market_snapshots`（快照头）

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | `bigserial` | **PK**（代理主键） |
| `snapshot_id` | `text` | **UNIQUE**。业务唯一键 `msnap-YYYYMMDD-NNNN` |
| `status` | `text` | `FRESH` / `PARTIAL` / `STALE` / `UNAVAILABLE`（枚举字符串，不用数字） |
| `source` | `text` | `market-providers` / `seed` |
| `fetched_at` | `timestamptz` | 本轮请求完成时刻 |
| `snapshot_updated_at` | `timestamptz` | 数据口径时间 |
| `shanghai_date` | `date` | `fetched_at` 对应的 Asia/Shanghai 日历日（与 `persist.shanghaiDate` 同语义） |
| `quote_count` | `int` | quotes 条数 |
| `unavailable` | `jsonb` | `[{assetId, reason}]` |
| `providers` | `jsonb` | `{eastmoney:{requested,quoted,error}, ...}` |
| `created_at` | `timestamptz` | 写入时刻 |

- 索引：`UNIQUE(snapshot_id)`、`INDEX(shanghai_date, fetched_at DESC)`、`INDEX(status)`
- 分区（可选）：按 `shanghai_date` 月分区，便于历史行情归档。

### 24.2 `market_quotes`（逐资产行情）

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | `bigserial` | **PK** |
| `snapshot_id` | `text` | **FK → market_snapshots(snapshot_id)** |
| `asset_id` | `text` | FK → 未来 `assets(id)`；当前对齐 `data/assets.json` 的 `id` |
| `status` | `text` | `FRESH` / `STALE` / `UNAVAILABLE` |
| `provider` | `text` | `eastmoney` / `cfets` / `ecb` / `seed` |
| `symbol` | `text` | Registry symbol（NVDA / 600036 …），index/commodity 可为 null |
| `name` | `text` | Registry name |
| `asset_type` | `text` | `stock` / `index` / `commodity` / `fx` |
| `market` | `text` | `CN` / `HK` / `US` / `FX` / `GLOBAL` |
| `value` | `numeric(20,6)` | 可为 NULL（unavailable） |
| `change` | `numeric(20,6)` | 可为 NULL |
| `change_pct` | `numeric(12,6)` | 可为 NULL（**严禁填 0 代替 null**） |
| `quote_timestamp` | `timestamptz` | 市场实际时间，**可为 NULL** |
| `timestamp_kind` | `text` | `provider` / `unknown` / `derived` / `not_provided` |
| `provider_symbol` | `text` | Provider 私有编码（如 `105.NVDA`），**仅诊断用，禁止参与 Join** |
| `provenance` | `jsonb` | `{provider, method, inputs, ref, timestampKind}` |
| `last_known_from` | `text` | stale 时指向旧 `snapshot_id`，可为 NULL |
| `fetched_at` | `timestamptz` | 冗余自 snapshot，便于按资产查询 |

- **唯一约束**：`UNIQUE(snapshot_id, asset_id)` —— 一个快照内同一资产只能一条。
- 索引：`UNIQUE(snapshot_id, asset_id)`、`INDEX(asset_id, fetched_at DESC)`（按资产查历史）、`INDEX(status)`。

### 24.3 `market_fetch_runs`（运行日志，对应 `fetch_runs.jsonl` 的同类设计）

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | `bigserial` | **PK** |
| `snapshot_id` | `text` | 可为 NULL（全失败时） |
| `provider` | `text` | `eastmoney` / `cfets` / `ecb` / `all` |
| `status` | `text` | `SUCCESS` / `PARTIAL_SUCCESS` / `PROVIDER_FAILED` |
| `trigger` | `text` | `manual` / `scheduler` / `pipeline`（与既有 `fetch_runs.trigger` 同名同义） |
| `requested` | `int` | 请求资产数 |
| `quoted` | `int` | 成功返回数 |
| `error` | `text` | `timeout` / `rate_limited` / `auth_failed` / `parse_error` / … |
| `duration_ms` | `int` | |
| `started_at` / `finished_at` | `timestamptz` | |

- 索引：`INDEX(started_at DESC)`、`INDEX(provider, status)`、`INDEX(snapshot_id)`

### 24.4 分层约束（**重点**）

```
Provider Adapter  ❌ 不得直接操作 PostgreSQL
      ↓
Manager（合成 Snapshot）
      ↓
Repository（唯一落库者）
      ↓
PostgreSQL
```

与既有 `run_log` / `fetch_runs` 的分层一致：Provider 只产出数据，Repository 只管落库。

---

## 25. Snapshot / Quote Schema 结论（**本阶段不改字段**）

### 25.1 当前真实 Schema（代码确认，非猜测）

**Snapshot（两条路径不同构 —— 见 §3.1 缺口 3）**

```js
// lib/market/normalize.js:96  （seed 路径）
{ updatedAt, source, quotes, stats:{ groups, total, normalized, dropped, duplicates } }

// lib/market/manager.js:140  （Provider 路径）
{ updatedAt, source, quotes,
  stats:{ total, normalized, dropped, duplicates, unavailable[], providers{} } }
```

**Quote**

```js
// lib/market/normalize.js:52  （seed 路径）
{ symbol, name, assetType, market, group, value, change, changePct, timestamp, source }
//                                  ↑ group 有值        ↑ source = 'seed'

// lib/market/manager.js:55  （Provider 路径）
{ symbol, name, assetType, market, group: null, value, change, changePct,
  timestamp, source, providerSymbol, provenance:{ provider, method, inputs, ref, timestampKind } }
//                         ↑ group 恒 null      ↑ source = provider 名
```

### 25.2 字段分类

| 分类 | 字段 | 说明 |
|---|---|---|
| **长期核心字段**（必须保留，业务语义） | `name`、`symbol`、`assetType`、`market`、`value`、`change`、`changePct`、`timestamp`、`timestampKind` | Report / Event×Market / 前端全部依赖 |
| **Provider 溯源字段**（保留，仅诊断/审计） | `providerSymbol`、`provenance{provider, method, inputs, ref, timestampKind}` | 8.5.2 已确立；**禁止参与 Join / 匹配** |
| **运行时字段**（可不下沉到持久化，或下沉但仅作诊断） | `stats.dropped`、`stats.duplicates`、`group`（Provider 路径恒 null） | `dropped/duplicates` 属于本次运行统计，写入亦无妨但不参与业务 |
| **持久化字段**（Last Known 必须存） | `snapshotId`、`status`、`fetchedAt`、`snapshotUpdatedAt`、`providers`、`unavailable`、`quote.status`、`quote.lastKnownFrom`、`quote.provenance` | 缺一不可，否则无法解释 stale |
| **未来新增字段**（8.5.4+ 引入，本阶段不落地） | `snapshotId`、`snapshot.status`、`quote.status`、`fetchedAt`、`lastKnownFrom`、`marketSnapshotId`（写在日报里） | 见 §13 / §15 / §19 |
| **应当保留但语义需收敛** | `group` | Provider 路径恒 null 是**有意为之**（避免 Provider 侧概念泄漏到 Registry）；group 归属应由投影层按 `assetType+market` 决定（§22.3） |

### 25.3 建议（不改，只建议）

- **统一 `stats`**：未来让 Provider 路径也补上 `groups` 计数（或让两条路径都显式标注「无 groups」），避免下游 `stats.groups` 出现 `undefined`。
- `quote.status` 建议放在 **Quote 级**（不是 Snapshot 级替代理），以支撑 partial success。
- 所有新增字段**只加不改**：`updatedAt` / `source` / `quotes` / `symbol` / `value` 等既有字段名与类型不得变更。

---

## 26. 下一阶段实施拆分

> 用户建议顺序为 8.5.4 Repository → 8.5.5 Report 集成 → 8.5.6 Last Known/Stale → 8.5.7 Scheduler → 8.5.8 E2E。
> **我基本认可，但建议插入一个 8.5.3b 前置步骤**，理由见下。

| 阶段 | 内容 | 与用户建议的差异 |
|---|---|---|
| **8.5.3b（新增，最小）** | ① 消歧 `lib/providers.js:331` 的 `fetchMarketSnapshot`（重命名或删除，见 D-1）<br>② `lib/reports.js:12` 加 `market?.groups` 防御（M-1）<br>③ `public/app.js:8` `fmtPct(null) → '-'`（M-3）<br>④ `public/app.js:38/125` 加 `groups \|\| []` 防御（M-4） | **新增**。理由：这 4 项都是「不改则后续集成必然踩坑 / 不改则存在伪造数据」的最小防御，且每项改动都在 5 行内、零架构影响。**若用户坚持严格按 8.5.4 顺序，这些也可并入 8.5.5** |
| **8.5.4** | Market Snapshot Repository / Persistence：新建 `lib/market/repository.js`（JSON 实现，经 `persist`）、`snapshotId` 生成、`saveSnapshot` / `getLatestSnapshot` / `getSnapshotById`、`market_fetch_runs` 记录 | 与用户一致 |
| **8.5.5** | Market → Daily Report 集成：新增 `toLegacyMarketView(snapshot)` 投影层；`stageIngest` 改为「Repository 读快照 → 投影 → `state.market`」；`market` 作为独立 refresh 入口（先支持手动）；`reports.js` 增加 `marketMeta`（M-2） | 与用户一致 |
| **8.5.6** | Last Known / Stale / Failure Fallback：`STALE` 合成、`lastKnownFrom`、Provider 链按资产类别差异化（§16.2）、部分成功矩阵（§16.1）、Event×Market 的 `market.quoteStatus`（§21.2） | 与用户一致 |
| **8.5.7** | Scheduler / Pipeline 集成：新建 `lib/market-scheduler.js`（与既有两套并存），把 `market` 注册为 tasks.js 的 task（复用锁 + run_log），接线 `startAutomation()` | 与用户一致 |
| **8.5.8** | Market End-to-End Acceptance：真实链路验收（**此阶段才允许真实 HTTP**）、PG 迁移演练、完整回归 | 与用户一致 |

**未列入**：Event × Market 生产接线（建议 8.5.8 之后单独开 8.6.x），避免 Market 集成与 Event 集成互相干扰。

---

## 27. 下一阶段测试计划（**本阶段不新增任何测试**）

| 类别 | 建议用例 |
|---|---|
| **Snapshot** | fresh / stale / unavailable / partial success 四种状态的合成与判定；`snapshotId` 唯一性；`fetchedAt` vs `snapshotUpdatedAt` vs `quote.timestamp` 三者不混淆；禁止「旧价 + 现时」的回归断言 |
| **Persistence** | save / load / 重启恢复 / 幂等（同 `snapshotId` 重复写不新增）/ `UNAVAILABLE` 不写 Last Known（LK-2）/ 原子写（不读半个快照） |
| **投影层** | `groups` 结构正确；`changePct=null` 不被填 0；13 只个股不进入旧 groups（D-4）；unavailable 资产不出现 |
| **Report** | market fresh / partial market / stale market / unavailable market 四种日报行为；`market=null` 时日报仍生成（M-1 回归）；`market.groups=[]` 时日报仍生成 |
| **Failure** | Primary failed → Secondary；Secondary failed → Last Known；Last Known 不存在 → Unavailable；401/403 不重试；429 不额外重试；malformed 响应不产生 value |
| **Scheduler** | 定时 market refresh；手动重跑；重复执行不产生第二份 Snapshot；refresh 与 report 并发时的锁行为 |
| **Event × Market** | fresh link ✅ / stale link（带 `quoteStatus='stale'`）✅ / unavailable 不产生 link ❌ / ambiguous 不产生 link ❌ / conflict 不产生 link ❌；`linkKey` 不因 stale 或数值变化而改变 |
| **边界** | `lib/market/providers/*` 不含 Event/Article 引用；`repository.js` 不 import providers；新代码不含真实联网关键字（沿用 8.5.2 的 G1 断言模式） |

---

## 28. 当前限制与 Open Decisions

| # | 主题 | 问题 | 建议 | 需谁拍板 |
|---|---|---|---|---|
| **D-1** | 命名冲突 | `lib/providers.js:331` 与 `lib/market/manager.js:78` 有两个同名 `fetchMarketSnapshot()`，语义完全不同 | 8.5.3b 重命名 providers.js 的版本为 `fetchSeedMarketRaw()`（或删除，当前无人调用） | 用户 |
| **D-2** | 商品缺源 | gold / silver / wti / copper 无已验证免费源（8.5.1 结论） | 维持 `unavailable(reason:'no_provider')`，等专门的商品 Provider 审计 | 用户（8.5.1 已认可，此处仅确认） |
| **D-3** | seed 兜底 | 全部 Provider 失败且无 Last Known 时，是否允许用 `data/market.json` 的**过期**价格兜底 | 允许，但必须标 `source:'seed'` + `status:'stale'` + 沿用其静态 `updatedAt`，**不得**改写为当前时间。若认为风险大于收益，则改为「markets 为空」 | **用户** |
| **D-4** | 个股 group | 13 只 stock 在旧 `groups` 结构中无归属 | 第一版**只投影 index+commodity+fx 20 条**，个股暂不进 Market 区 | **用户** |
| **D-5** | `stats` 不同构 | `normalizeSnapshot` 有 `stats.groups`，`fetchMarketSnapshot` 没有 | Provider 路径补 `groups` 计数（或两条路径都显式标注） | 8.5.4 |
| **D-6** | Last Known 介质 | 短期 `data/state/market_snapshot.json` vs 直接上 PG | 短期 JSON（经 `persist`，支持 `FINHOT_STATE_DIR` 隔离）；Repository 接口先行，PG 后到 | 用户（当前建议已给出） |
| **D-7** | 刷新频率 | Market Refresh 多久一次 | 建议 15 min（交易时段）或按需；日报 08:00 固定一次。**与日报频率解耦是方案 C 的核心收益** | 8.5.7 |
| **D-8** | 多实例锁 | `persist.acquireLock` 仅为单进程内存锁 | 沿用既有边界，PG 阶段用 advisory lock。**当前不解决** | 已知限制 |
| **D-9** | 历史行情 / 收益率 | 当前无任何历史行情存储，无法算涨跌幅区间 | 明确**不在** 8.5.x 范围；PG 表已预留按 `asset_id` 查历史的能力 | 已知限制 |

---

## 29. 测试结果

### 29.1 指定相关测试（逐个运行）

| 套件 | 结果 |
|---|---|
| `tests/market-provider.test.mjs` | 场景 26 / 断言 **57** / 失败 0 / 跳过 0 |
| `tests/market-providers.test.mjs` | 场景 54 / 断言 **151** / 失败 0 / 跳过 0 |
| `tests/market-asset-map.test.mjs` | 场景 28 / 断言 **54** / 失败 0 / 跳过 0 |
| `tests/event-market.test.mjs` | 场景 35 / 断言 **76** / 失败 0 / 跳过 0 |
| `tests/asset-association.test.mjs` | 场景 23 / 断言 **72** / 失败 0 / 跳过 0 |
| `tests/reports.test.mjs` | **文件不存在**（未创建占位） |
| `tests/pipeline.test.mjs` | **文件不存在**（未创建占位） |
| `tests/tasks.test.mjs` | 断言 **27** / 失败 0 / 跳过 0 |

相关套件合计：**437 断言 / 0 失败 / 0 跳过**。

### 29.2 完整回归（`node --test tests/*.test.mjs`）

| 指标 | 值 |
|---|---|
| 测试文件数 | **21** |
| PASS 文件 | **21** |
| FAIL 文件 | **0** |
| 断言通过（`#   ✓` 计数） | **1680** |
| 断言跳过（`#   ⃝` 计数） | **8** |
| 断言失败（`#   ✗` 计数） | **0** |

逐套件明细：

| 套件 | 断言 | 失败 | 跳过 |
|---|---:|---:|---:|
| adaptive-intervals | 39 | 0 | 0 |
| adaptive-scheduling | 45 | 0 | 0 |
| ai-budget | 69 | 0 | 0 |
| ai-e2e | 121 | 0 | 0 |
| ai-editorial | 77 | 0 | 0 |
| ai-score | 79 | 0 | 0 |
| asset-association | 72 | 0 | 0 |
| asset-registry | 99 | 0 | 0 |
| event-market | 76 | 0 | 0 |
| json-sources | 141 | 0 | 4 |
| market-asset-map | 54 | 0 | 0 |
| market-provider | 57 | 0 | 0 |
| market-providers | 151 | 0 | 0 |
| persist | 54 | 0 | 0 |
| pipeline-ingestion | 99 | 0 | 1 |
| rss-sources | 154 | 0 | 1 |
| scheduler | 39 | 0 | 0 |
| server-automation | 31 | 0 | 0 |
| source-management | 110 | 0 | 1 |
| source-scheduler | 86 | 0 | 1 |
| tasks | 27 | 0 | 0 |
| **合计** | **1680** | **0** | **8** |

### 29.3 环境问题

- **EBUSY / 端口冲突**：本次完整回归输出中 `EBUSY` / `EADDRINUSE` 出现 **0 次**。
- `persist.test.mjs` 本次**正常执行**（历史上曾因本机 `spawnSync` EBUSY 被阻塞，本次未复现）。
- `rss-sources.test.mjs` 使用固定端口 2993，并行执行下历史上偶发 flake；本次结果为 154 / 0 / 1（内部计数与文件级 pass 一致）。
- 无其它环境问题。

---

## 30. Git / 文件边界验证

### 30.1 ⚠️ 本项目**不是 Git 仓库**

```
$ git status --short
fatal: not a git repository (or any of the parent directories): .git

$ git rev-parse --abbrev-ref HEAD
fatal: not a git repository (or any of the parent directories): .git
```

已向上查找至 `../../../..`（`workbudu-workpace` 的父级），**均未找到 `.git` 目录**。
→ 用户要求的 `git status --short` / `git diff --stat` / `git diff -- docs/...` **无法执行**，如实报告。

### 30.2 替代验证：文件哈希快照对比（等效边界检查）

方法：在**审计开始前后**各计算一次 `lib` / `data` / `tests` / `public` / `server.js` / `package.json` / `package-lock.json` 下**全部文件**的 MD5 并 `diff`。

| 项 | 值 |
|---|---|
| 纳入对比的文件数 | **69** |
| `diff` 结果 | **空** |
| 结论 | **0 个文件发生变化** |

关键数据文件哈希（前后一致）：

| 文件 | MD5 |
|---|---|
| `data/market.json` | `a8a5604cabc7e972b6d3bd7629ae1f14` |
| `data/assets.json` | `b6187fd646cad5f5bfcd916a56634fb6` |
| `data/companies.json` | `a9ca10a63571097bb2745dbb49b7ffb3` |
| `data/state/daily_history.json` | `52e4e33d913bc65af938d5819a06caeb` |
| `data/state/run_log.jsonl` | `164f69bc9011fc2eaa610b0d0f70cf73` |
| `data/state/task_state.json` | `c9d037e8a3e9f242bc53516a7529b900` |

### 30.3 边界结论表

| 路径 | 要求 | 实测 |
|---|---|---|
| `lib/**` | 0 修改 | ✅ 0 |
| `data/**` | 0 修改 | ✅ 0 |
| `tests/**` | 0 修改 | ✅ 0 |
| `public/**` | 0 修改 | ✅ 0 |
| `server.js` | 0 修改 | ✅ 0 |
| `package.json` | 0 修改 | ✅ 0 |
| `package-lock.json` | 0 修改 | ✅ 0 |
| 新增文件 | 仅 `docs/Step8.5.3-market-integration-audit.md` | ✅ 仅此 1 个 |

### 30.4 临时文件清理

- 审计过程中产生的临时文件全部写在系统临时目录（`/tmp`），**未在项目内创建任何临时/中间文件**。
- 项目根目录无 `.smoke*` / `probe*` / `baseline*` 残留。
- 未发现本阶段之前存在的用户修改需要保留/回避（因无 Git，无法判定「未提交的用户修改」，故**未做任何 reset / checkout / 删除**）。

---

## 31. AI / 网络 / 依赖 / 数据污染

| 检查项 | 结果 | 证据 |
|---|---|---|
| **AI calls** | **0** | 未调用 `callLLM` / 未触发任何 AI Screen / Score / Editorial。运行的 `ai-*.test.mjs` 全部使用既有 mock，不发起真实 AI 请求 |
| **真实 HTTP 请求** | **0** | 未访问东方财富 / CFETS / ECB；未批量抓取任何市场数据。§6.3 的静态验证为纯本地函数调用（`node --input-type=module -e` + 动态 import 本地模块） |
| **New dependencies** | **0** | `package.json` / `package-lock.json` 哈希未变；未执行任何 `npm install` |
| **Production code changes** | **0** | `lib/**` 69 文件子集哈希全等 |
| **Test code changes** | **0** | `tests/**` 哈希全等 |
| **Data changes** | **0** | `data/market.json` / `data/assets.json` / `data/companies.json` / `data/state/*` 哈希全等 |
| **Production data pollution** | **NONE** | 见下表 |

### 31.1 数据污染逐项确认

| 文件 | 是否被测试/审计修改 |
|---|---|
| `data/market.json` | ❌ 未变（MD5 `a8a5604c…`） |
| `data/assets.json` | ❌ 未变（MD5 `b6187fd6…`） |
| `data/companies.json` | ❌ 未变（MD5 `a9ca10a6…`） |
| `data/state/daily_history.json` | ❌ 未变（MD5 `52e4e33d…`） |
| `data/state/run_log.jsonl` | ❌ 未变（MD5 `164f69bc…`） |
| `data/state/task_state.json` | ❌ 未变（MD5 `c9d037e8…`） |

> `tasks.test.mjs` 等使用 `FINHOT_STATE_DIR` 指向 `os.tmpdir()` 下的临时目录，不触碰默认 `data/state/`（与既有设计一致）。

**Production data pollution: NONE**

---

## 32. 最终 PASS / BLOCKED

### 32.1 PASS 标准逐项核对

| # | 标准 | 状态 |
|---|---|---|
| 1 | 当前旧 Market 数据流完整追踪 | ✅ §2.1 |
| 2 | 新 Market Provider 数据流完整追踪 | ✅ §2.2 |
| 3 | 新旧链路断层明确 | ✅ §2.4（新链 0 生产消费者） |
| 4 | `state.market` Schema 已确认 | ✅ §4.2 |
| 5 | `data/market.json` Schema 已确认 | ✅ §5 |
| 6 | Daily Report Market 消费已确认 | ✅ §6（含静态实测 7 例） |
| 7 | Pipeline / Tasks 已确认 | ✅ §7 |
| 8 | Scheduler 已确认 | ✅ §8 |
| 9 | API / Frontend 影响已确认 | ✅ §9 |
| 10 | 三种集成方案已比较 | ✅ §11 |
| 11 | 明确推荐方案 | ✅ §12 → **方案 C** |
| 12 | Snapshot 生命周期已设计 | ✅ §13 |
| 13 | fresh / stale / unavailable 已定义 | ✅ §14 |
| 14 | Last Known 已设计 | ✅ §15 |
| 15 | Failure / Fallback 已设计 | ✅ §16 |
| 16 | Partial Success 已设计 | ✅ §17 |
| 17 | Daily Report 行为已设计 | ✅ §18 |
| 18 | Snapshot 时间一致性已设计 | ✅ §19 |
| 19 | 重跑 / 幂等已设计 | ✅ §20 |
| 20 | Event × Market 兼容性已确认 | ✅ §21 |
| 21 | `market.json` 兼容方案已确定 | ✅ §22 → **方案 2（投影层）** |
| 22 | Repository 接口已设计 | ✅ §23 |
| 23 | PostgreSQL 迁移方案已设计 | ✅ §24 |
| 24 | 下一阶段实施顺序明确 | ✅ §26 |
| 25 | 下一阶段测试方案明确 | ✅ §27 |
| 26 | 生产代码修改 = 0 | ✅ §30.3 |
| 27 | 测试代码修改 = 0 | ✅ §30.3 |
| 28 | 数据修改 = 0 | ✅ §31.1 |
| 29 | 新依赖 = 0 | ✅ §31 |
| 30 | AI = 0 | ✅ §31 |
| 31 | 真实网络请求 = 0 | ✅ §31 |
| 32 | 相关测试通过 | ✅ §29.1（437 / 0） |
| 33 | 全量回归通过 | ✅ §29.2（21/21，1680 / 0 / 8） |
| 34 | Git diff 边界正确 | ⚠️ **N/A — 非 Git 仓库**；已用 69 文件哈希对比等效验证，0 变化（§30） |

### 32.2 判定

> ## **FinHOT Step 8.5.3 — PASS**

34 项标准中 33 项 ✅、1 项 ⚠️（Git 边界因项目非 Git 仓库而无法执行 `git diff`，已用哈希快照做等效验证，结果为 0 变化）。
该 ⚠️ 属于**环境事实**而非审计缺失，不影响阶段结论。

### 32.3 需要用户拍板的 Open Decisions（下一阶段实施前）

1. **D-1** 是否同意 8.5.3b 消歧 `lib/providers.js` 的 `fetchMarketSnapshot`
2. **D-3** 全部 Provider 失败且无 Last Known 时，是否允许用过期 `data/market.json` 兜底（标 stale）
3. **D-4** 13 只个股是否暂不进入旧 `groups` 展示
4. **D-6** Last Known 短期介质：`data/state/market_snapshot.json`（经 persist）是否认可

---

*文档结束。本阶段到此停止，不进入 Step 8.5.4。*

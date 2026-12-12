# Step 8.2 交付报告：Local Market Provider / Normalizer

> **目标锁定**：把现有 `data/market.json`（旧格式）转换为标准化、内部一致的市场快照。
> **明确不做**：真实联网行情、认证、缓存、调度、symbol 猜测（留给 8.3）。
> **零既有生产/测试文件修改**；新增模块 + 新增测试。

---

## 1. 新增 / 修改文件

| 文件 | 动作 | 说明 |
|---|---|---|
| `lib/market/normalize.js` | **新增** | 纯函数：`GROUP_META / toFiniteNumber / toIsoTimestamp / normalizeQuote / normalizeSnapshot` |
| `lib/market/provider.js` | **新增** | 本地 Provider：`SEED_FILE / readSeedRaw / getMarketSnapshot / getQuote / listGroups` |
| `lib/market/index.js` | **新增** | barrel 出口（聚合上述导出） |
| `tests/market-provider.test.mjs` | **新增** | 26 场景 / 57 断言 |

**未修改**任何既有文件（`lib/providers.js` / `pipeline.js` / `tasks.js` / `events.js` / `reports.js` / `editorial.js` / `dedup.js` / `source-scheduler.js` / `adaptive-intervals.js` / `sources/*` / `server.js` / `public/*` / `data/*` / `package.json` / 既有 `tests/*.test.mjs`）。
**未创建** `data/assets.json`（属 8.3）。

---

## 2. 标准数据结构（实际输出）

```json
{
  "symbol": null,
  "name": "上证指数",
  "assetType": "index",
  "market": "CN",
  "group": "A股",
  "value": 3200.12,
  "change": 12.35,
  "changePct": 0.39,
  "timestamp": "2026-09-30T00:00:00.000Z",
  "source": "seed"
}
```

**关键取舍**：
- **`symbol` 一律 `null`** —— 8.2 不猜、不硬编码任何金融代码（`上证指数→000001.SS`、`黄金→XAU/USD` 等属 8.3）。
- 新增 `group` 字段保留原始分组（供 8.3 做映射溯源）。
- `assetType` / `market` 由**分组标签**派生（**分类**而非代码）：

| 分组 | assetType | market |
|---|---|---|
| A股 | index | CN |
| 港股 | index | HK |
| 美股 | index | US |
| 大宗商品 | commodity | GLOBAL |
| 外汇 | fx | FX |
| 未知分组 | unknown | null |

### Snapshot 结构
```js
{ updatedAt, source, quotes: Quote[], stats: { groups, total, normalized, dropped, duplicates, filtered? } }
```

### 接口契约
```js
getMarketSnapshot({ names?, groups?, now?, raw?, file?, source? }) → Promise<Snapshot>
getQuote(name, opts?)   → Promise<Quote|null>
listGroups(opts?)       → Promise<string[]>
```
- 省略 `raw`/`file` → 读取默认 seed（`data/market.json`）；`raw` 可注入（便于测试，无 I/O）。
- `names`/`groups` 为可选过滤（按标准 `name`/`group`，非 symbol 猜测）。
- `now` 可注入以保证时间戳确定性。
- 返回 `Promise`（便于未来替换为联网 provider 而不改调用点）。

---

## 3. 容错规则（绝不因单条坏数据失败）

| 情况 | 行为 |
|---|---|
| 非对象 / 数组 | 丢弃 |
| `name` 缺失 / 空白 | **丢弃该条** |
| `value` 缺失 / 非法（字符串非数字、NaN、Infinity、对象） | **丢弃该条** |
| `change` / `changePct` 非数字 | **保留记录**，该字段置 `null` |
| 数字字符串（如 `"3421.56"`） | 解析为数字 |
| 空 `groups` / 空 `quotes` / 缺 `groups` | 返回空快照，不抛 |
| 重复 quote（同 `group`+`name`） | 去重保留首条，计入 `stats.duplicates` |
| 未知 `market` | 保留记录，`assetType='unknown'` / `market=null` |
| 坏分组 / 坏元素（null、字符串、数字） | 跳过并计入 `stats.dropped` |
| 非法 / 缺失 `updatedAt` | 回退注入的 `now`；两者均非法 → `null` |

---

## 4. 验收对照（用户 A~G）

| 项 | 要求 | 结果 |
|---|---|---|
| **A** 正常转换 | 合法 old-format → 标准 Snapshot | ✅ A1（7 断言） |
| **B** 20 条兼容读取 | 真实 `data/market.json` 20 条全部转换 | ✅ B1：`groups=5 / total=20 / normalized=20 / dropped=0`，全部 `symbol=null` |
| **C** 容错 | 缺 name/缺 value/change 非数字/changePct 非数字/非法 timestamp/空 groups/空 quotes/重复/未知 market | ✅ C1–C8 |
| **D** 数据不篡改 | `data/market.json` 完全不变 | ✅ F3（mtime 未变，测试内断言） |
| **E** 无联网 | fetch/HTTP/API key/LLM 均不发生 | ✅ F2（全局 fetch 被替换为抛错，全程 0 次调用） |
| **F** 无 AI 耦合 | `lib/market/*` 无 `callLLM`/`ai_budget`/`ai_receipts`/`MODEL_CALLS_ENABLED` 等 | ✅ G1（源码扫描 0 命中）+ F1（隔离目录零 AI 状态文件） |
| **G** 不进入 Pipeline | pipeline/tasks/events/reports 行为不变 | ✅ G2（六者均未 import market 模块；且 8.2 未改其一） |

**测试要求（用户 G 列表）**：正常 market.json ✅ / 20 条兼容 ✅ / 单条非法过滤 ✅ / 空输入 ✅ / 缺字段 ✅ / 数字字符串 ✅ / 时间戳 ✅ / name 查询 ✅（现状 symbol 均 null，故以 name 筛选；symbol 查询待 8.3）/ 全量查询 ✅ / 不产生 AI 状态 ✅ / 不产生生产数据污染 ✅ / 边界（时间戳、无耦合）✅。

---

## 5. 测试结果

**`tests/market-provider.test.mjs`：26 场景 / 57 断言 / 0 失败 / 0 跳过**

| 组 | 场景 | 结果 |
|---|---|---|
| A 正常转换 | 1 | ✅ |
| B 20 条兼容读取 | 1 | ✅ |
| C 容错 | 8 | ✅ |
| D 时间戳 | 4 | ✅ |
| E 查询 | 5 | ✅ |
| F 隔离 | 4 | ✅ |
| G 边界 | 3 | ✅ |

---

## 6. 全量回归

| 套件 | 结果 |
|---|---|
| **market-provider（8.2 新增）** | **57 / 0 / 0** |
| ai-e2e | 121 / 0 / 0 |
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

**可运行套件合计：1135 断言 / 0 失败 / 8 跳过**（除已知 persist/scheduler EBUSY，**无新增失败**）。

---

## 7. 污染与范围

- **生产零污染**：`data/market.json` / `data/sources.json` / `data/state/*` mtime 仍 **2026-09-29 21:24**；未创建 `data/assets.json`、`ai_budget.json`、`ai_receipts.jsonl`。
- **范围**：仅新增 4 个文件（3 模块 + 1 测试）；既有生产/测试文件零改动；无新依赖；无联网；无 AI。
- **EBUSY**：仍只有 `persist` / `scheduler`（`spawnSync node` errno -4082），与 8.2 无关。

---

## 8. 与后续阶段的衔接

- 8.3 Asset Registry 将负责：中文 `name` → 标准资产 → `symbol`（`data/assets.json`）。
- 8.4 Event × Market 将在此标准快照之上，把 `event`（用稳定 `eventKey`）关联到 `assetId` + `marketSnapshot`。
- 本阶段**刻意保留** `symbol=null` 与 `group` 字段，避免 8.2/8.3 职责混乱与隐性耦合。

**停在 Step 8.2，等待验收；通过后进入 8.3，不自动推进。**

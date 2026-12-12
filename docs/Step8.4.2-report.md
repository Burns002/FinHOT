# Step 8.4.2 交付报告：Market Snapshot → Asset Registry 对齐

> 把 Step 8.2 的 Market Snapshot 每条 quote 经 Asset Registry 映射为稳定 `assetId`。
> **不接 Event、不做历史行情、不落盘、不联网、不调用 AI。**

---

## 1. 修改文件

| 文件 | 改动 |
|---|---|
| `lib/market/index.js` | **追加 1 行 export**（`export { mapMarketSnapshotToAssets } from './asset-map.js';`）—— 属用户允许的"最小 export 修改" |

**其余既有文件零改动**：`lib/editorial.js` / `lib/events.js` / `lib/pipeline.js` / `lib/tasks.js` / `lib/reports.js` / `lib/assets/registry.js` / `lib/assets/association.js` / `lib/market/normalize.js` / `lib/market/provider.js` / `lib/sources/*` / `lib/source-scheduler.js` / `lib/scheduler.js` / `lib/providers.js` / `server.js` / `public/*` / `data/*.json` / `package.json`。

## 2. 新增文件

| 文件 | 说明 |
|---|---|
| `lib/market/asset-map.js` | **新增**：纯函数 `mapMarketSnapshotToAssets(snapshot, opts)` |
| `tests/market-asset-map.test.mjs` | **新增**：28 场景 / 54 断言 |

## 3. Market → Asset 映射结果（真实 20 条 quote）

| 分组 | quote.name | → assetId | matchedBy | assetType / market |
|---|---|---|---|---|
| A股 | 上证指数 | `sh-comp` | name | index / CN |
| A股 | 深证成指 | `sz-comp` | name | index / CN |
| A股 | 创业板指 | `chinext` | name | index / CN |
| A股 | 科创50 | `star50` | name | index / CN |
| A股 | 沪深300 | `csi300` | name | index / CN |
| A股 | 中证500 | `csi500` | name | index / CN |
| 港股 | 恒生指数 | `hsi` | name | index / HK |
| 港股 | 恒生科技 | `hstech` | name | index / HK |
| 港股 | 国企指数 | `hscei` | name | index / HK |
| 美股 | 道琼斯 | `dji` | name | index / US |
| 美股 | 纳斯达克 | `ixic` | name | index / US |
| 美股 | 标普500 | `sp500` | name | index / US |
| 美股 | 纳斯达克100 | `ndx100` | name | index / US |
| 大宗商品 | 黄金 | `gold` | name | commodity / GLOBAL |
| 大宗商品 | 白银 | `silver` | name | commodity / GLOBAL |
| 大宗商品 | 原油 | `wti` | name | commodity / GLOBAL |
| 大宗商品 | 铜 | `copper` | name | commodity / GLOBAL |
| 外汇 | USD/CNY | `usd-cny` | name | fx / FX |
| 外汇 | EUR/USD | `eur-usd` | name | fx / FX |
| 外汇 | USD/JPY | `usd-jpy` | name | fx / FX |

> `matchedBy` 全为 `name`：因 **8.2 快照中 `symbol` 一律为 `null`**（8.2 刻意不猜 symbol），故走 name 路径。symbol 路径由合成用例覆盖（见 §5、§7）。

## 4. 20/20 是否全部 resolved

**是。`total=20 / resolved=20 / ambiguous=0 / unresolved=0 / conflict=0`**；`resolvedAssetIds` 覆盖 **20 个不同 assetId**（无重复、无遗漏）。

## 5. resolved / ambiguous / unresolved / conflict 数量

| 数据 | resolved | ambiguous | unresolved | conflict |
|---|---|---|---|---|
| **真实 20 条快照** | **20** | 0 | 0 | 0 |
| 合成用例（验证四态） | 有（stock symbol、symbol+name） | 有（`阿里巴巴` → 2 候选） | 有（未登记名称） | 有（`symbol_name_mismatch` / `asset_type_mismatch` / `market_mismatch`） |

**四态语义（代码内明确处理）**：
- `resolved`：唯一命中；`assetType`/`market` **以 Registry 为准**。
- `ambiguous`：候选 >1（如 name/symbol 交集 >1，或单路命中多个）→ 保留 `candidates`，**不猜**。
- `unresolved`：Registry 无匹配 → **不创建 asset、不猜**。
- `conflict`：① symbol 与 name 指向**不同** Asset；② Registry 命中但 `quote.assetType` 与该 Asset 明显不符；③ `quote.market` 与 Asset `market` 明显不符 → **不强制 resolved**，给出 `reason` 与 `candidates`。

## 6. symbol=null 的处理结果

- 真实快照 **20/20 quote.symbol 均为 null**；其中 **13 个指数 + 4 个商品**（Registry 中 symbol 亦为 null）**全部经 `name` 成功 resolved**。
- **未给任何指数/商品补 symbol**：输出 `quote.symbol` 仍为 `null`，且映射结果无 `guessedSymbol` / `symbolGuess` / `exchange` 等字段。
- 3 个 FX 在 Registry 中 symbol == name（标准配对记号），同样经 name 命中 `usd-cny` / `eur-usd` / `usd-jpy`。

## 7. 时间字段如何保留

- **完全沿用 snapshot**：输出 `updatedAt` = `snapshot.updatedAt`；每条 `quote.timestamp` **原样保留**。
- **未新增任何时间字段**（无 `snapshotAt` / `occurredAt` / `publishedAt`），**未重定义时间模型**（测试 E3 断言）。

## 8. 测试数量 / assertions / failures / skips

**`tests/market-asset-map.test.mjs`：28 场景 / 54 断言 / 0 失败 / 0 跳过**（覆盖 §十二 全部 25 项 + barrel/污染/时间语义边界）。

## 9. 完整回归数量

| 套件 | 结果 |
|---|---|
| **market-asset-map（8.4.2 新增）** | **54 / 0 / 0** |
| market-provider（8.2） | 57 / 0 / 0 |
| asset-registry（8.3.2） | 99 / 0 / 0 |
| asset-association（8.4.1） | 72 / 0 / 0 |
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

**可运行套件合计：1360 断言 / 0 失败 / 8 跳过**（除已知 persist/scheduler EBUSY，**无新增失败**）。

## 10. 是否有网络请求

**无**：全局 `fetch` 被替换为抛错，全程 **0 次**调用；`asset-map.js`（剥离注释后）无 `fetch(` / URL 关键字。

## 11. 是否有 AI 调用

**无**：`asset-map.js` 不 import AI 模块，无 `callLLM` / `ai_budget` / `ai_receipts`；未产生任何 `ai_*` 文件。

## 12. 是否有数据污染

**零污染**：`data/market.json` / `assets.json` / `companies.json` / `articles.json` / `industries.json` / `package.json` / `data/state/*` **mtime 全部未变**；临时 `FINHOT_STATE_DIR` 为空；未创建 `market_snapshot.json` / `asset_associations.json` / `asset_map.json` 等任何文件。

## 13. 是否修改 8.4.1

**否**。`lib/assets/association.js` **未改动**（mtime 保持 13:10）；`asset-association.test.mjs` 仍 **72/0/0**；`event.assets` / `event.companies` / `article._assets` / Asset Registry / Market Snapshot 原有行为**全部不变**。

## 14. 遗留问题

| # | 遗留 | 说明 |
|---|---|---|
| L1 | 未接入 Event × Market | 本阶段只做 Snapshot→Asset；事件与行情的关联属 8.4.3+ |
| L2 | 未持久化 | 按计划为运行期纯计算 |
| L3 | 快照内 symbol 全为 null | 8.2 设计如此；若未来 provider 提供真实 symbol，本层已支持 `symbol`/`symbol+name` 路径与冲突检测，无需改动 |
| L4 | `conflict` 为第 4 态 | 用户 §八 允许（"返回 status='conflict' 或纳入 ambiguous/error"）；已明确实现并测试 |
| L5 | 无历史快照 | 行情仍只有一份当前快照；时间窗口/收益率不在本阶段范围 |

## 15. PASS / BLOCKED

**PASS** ✅
- 20/20 quote 全部 resolved 且 assetId 与预期逐条一致；
- 四态齐备（resolved / ambiguous / unresolved / conflict）；
- 不改输入、保序、不去重、不猜 symbol、不新增 asset；
- 映射随 Registry 变化（注入合成/空 registry 验证非硬编码）；
- 8.4.1 / 8.3.2 / 8.2 行为不变；全量回归无新增失败；
- 无网络、无 AI、无污染、无新依赖。

**停在 Step 8.4.2，等待验收。**

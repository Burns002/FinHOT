# Step 8.4.3 交付报告：Event × Market 汇合层

> 把 8.4.1 的 **Event → Asset Association** 与 8.4.2 的 **Market → Asset 映射**，经稳定 `assetId` **精确汇合**：
> `Event ──event.key──► Association ──assetId──► exact match ──assetId──► Market Mapping ──quote`
> **不接历史行情、不算收益率、不落盘、不联网、不调用 AI、不改任何 schema。**

---

## 1. 修改文件

| 文件 | 改动 |
|---|---|
| `lib/market/index.js` | **追加 1 行 export**（`buildEventMarketLinks`）—— 属允许的"最小 export 修改" |

**其余既有文件零改动**：`lib/events.js` / `lib/assets/association.js` / `lib/assets/registry.js` / `lib/market/normalize.js` / `lib/market/provider.js` / `lib/market/asset-map.js` / `lib/pipeline.js` / `lib/tasks.js` / `lib/reports.js` / `lib/editorial.js` / `lib/providers.js` / `server.js` / `public/*` / `data/*.json` / `package.json` / `lib/sources/*` / `lib/source-scheduler.js` / `lib/scheduler.js`。

## 2. 新增文件

| 文件 | 说明 |
|---|---|
| `lib/market/event-market.js` | **新增**：纯函数 `buildEventMarketLinks(events, marketSnapshot, opts)` |
| `tests/event-market.test.mjs` | **新增**：35 场景 / 76 断言 |

## 3–7. 数量统计（真实数据）

| 指标 | 数量 |
|---|---|
| **正式 Event × Market Link** | **7** |
| resolved Link | **7**（全部 link 均为 resolved） |
| `market_unresolved`（Event 资产有效但快照无对应行情） | **11** |
| ambiguous | **2** |
| conflict | **0** |

> `unresolved` 11 条**全部来自 company 路径**（`nvidia`/`tsmc`/`smci`/`byd`/`catl`/`cmbank`/`icbc`/`tencent`/`novo`）——因为 `data/market.json` **只有指数/商品/外汇报价，没有任何个股**。这是**数据事实**，非缺陷。
> `ambiguous` 2 条均为 **Alibaba**（`co:alibaba`、`co:tencent` 事件中 company 路径命中 `alibaba`，1→2 候选）。

## 8. 当前 14 Event 实际映射结果

| event.key | 结果 |
|---|---|
| `th:降准` | ✅ link `th:降准\|sh-comp`（quote.value=3421.56）；`icbc`/`cmbank` → market_unresolved |
| `co:nvidia` | `nvidia`/`tsmc`/`smci` → market_unresolved |
| `th:出口管制` | 无资产（events.assets/companies 均无） |
| `co:byd` | `byd`/`catl` → market_unresolved |
| `co:catl` | `catl` → market_unresolved |
| `th:降息` | ✅ link `th:降息\|gold`、`th:降息\|wti` |
| `co:cmbank` | `cmbank` → market_unresolved |
| `co:alibaba` | **ambiguous**（alibaba-hk / alibaba-us，不建 link） |
| `co:tencent` | `tencent` → market_unresolved；**ambiguous**（alibaba） |
| `cat:market` | 无资产 |
| `as:上证指数` | ✅ 3 条 link：`sh-comp`、`chinext`、`star50` |
| `as:沪深300` | ✅ link `as:沪深300\|csi300` |
| `co:novo` | `novo` → market_unresolved |
| `in:ai` | 无资产 |

**7 条 link 与用户 §十六 的预期逐条一致**（`th:降准→sh-comp`、`th:降息→gold/wti`、`as:上证指数→sh-comp/chinext/star50`、`as:沪深300→csi300`）。

## 9. Alibaba 的处理结果

- 真实数据：`co:alibaba`、`co:tencent` 中的 alibaba → **association `ambiguous`** → 进入 `ambiguous` 桶（`reason:'association_ambiguous'`，保留 `candidates:['alibaba-hk','alibaba-us']`），**不生成任何 link**；真实 link 中**无** `alibaba-hk`/`alibaba-us`。
- 仅当**显式代码**出现才建立 link（合成用例验证）：`09988 →` link `co:alibaba\|alibaba-hk`；`BABA →` link `co:alibaba\|alibaba-us`。

## 10. linkKey 规则

```
linkKey = `${eventKey}|${assetId}`
```
- **不含** `event.id`（`evt-N`）、**不含** `quote.value` / `change` / `changePct` / `timestamp` / 数组顺序。
- 测试验证：`evt-1` 与 `evt-9` 同 `event.key` → linkKey 完全相同；quote 数值/时间戳变化 → linkKey 不变；linkKey 全局唯一。
- 同 Event 同 Asset 多来源（`event_asset`+`company`）**合并为 1 条 link**，保留 `association.source` 集合。

## 11. 时间字段处理

- **仅透传既有时间**：`event.firstSeen` / `event.lastUpdated` → `link.eventTime`；`snapshot.updatedAt` → `link.snapshotUpdatedAt`；`quote.timestamp` 原样保留。
- **未创建** `occurredAt` / `snapshotAt` / `publishedAt` / `returnStartAt` / `returnEndAt`；**未计算**任何 1h/4h/1d 收益；**未把 `event.firstSeen` 当作行情时间**。

## 12. 测试 assertions / failures / skips

**`tests/event-market.test.mjs`：35 场景 / 76 断言 / 0 失败 / 0 跳过**（覆盖 §二十 全部 34 项 + barrel 边界）。

## 13. 完整回归

| 套件 | 结果 |
|---|---|
| **event-market（8.4.3 新增）** | **76 / 0 / 0** |
| market-asset-map（8.4.2） | 54 / 0 / 0 |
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

**可运行套件合计：1436 断言 / 0 失败 / 8 跳过**（除已知 persist/scheduler EBUSY，**无新增失败**）。

## 14. 网络请求数量

**0**（全局 `fetch` 被替换为抛错；`event-market.js` 无 `fetch(` / URL）。

## 15. AI 调用数量

**0**（不 import AI 模块，未产生任何 `ai_*` 文件）。

## 16. 数据污染情况

**零污染**：`data/market.json` / `assets.json` / `companies.json` / `articles.json` / `industries.json` / `package.json` / `data/state/*` **mtime 全未变**；临时 `FINHOT_STATE_DIR` 为空；**未创建** `event_market.json` / `market_history.json` / `asset_links.json` 等运行期文件。

## 17. 是否修改 8.4.1 / 8.4.2

**否**。`lib/assets/association.js`、`lib/market/asset-map.js` **未改动**；其测试仍 **72/0/0**、**54/0/0**；Asset Registry、Market Snapshot、Event、Article schema 与原行为**全部不变**。

## 18. 遗留问题

| # | 遗留 | 说明 |
|---|---|---|
| L1 | 个股无行情 | `data/market.json` 不含个股 → 11 条 company→asset 关联为 `market_unresolved`；待真实行情 provider 提供个股报价后即可自动成 link（无需改本层） |
| L2 | 未接入 Pipeline / 未持久化 | 按计划为运行期纯计算；接入点由后续阶段决定 |
| L3 | `ambiguous` 无消歧通道 | Alibaba 类 1:N 仍只能靠显式 ticker 消歧（未改 Company schema） |
| L4 | 无历史/收益率 | 单份快照；1h/4h/1d 收益不在范围 |
| L5 | `market_duplicate` 已处理但当前无实例 | 若快照出现同 assetId 多条 quote → 进 `ambiguous`（不擅自选一条）；真实数据未出现 |

## 19. PASS / BLOCKED

**PASS** ✅
- 真实 14 Event × 20 Quote → **7 条 link**，与预期逐条一致；
- 严格汇合条件（双 resolved 且 assetId 严格相等）；非确定状态一律不建 link；
- `linkKey = eventKey|assetId`，与 `evt-N`/行情数值/时间戳/顺序无关；
- 不改 events / snapshot / associations；空/null snapshot 不报错；
- 无模糊匹配/contains/网络/AI/落盘；生产零污染；
- 8.4.1 / 8.4.2 / 8.3.2 / 8.2 行为不变；全量回归无新增失败；
- **未发现需要修改 Event / Market / Association 既有 schema 的情形**。

**停在 Step 8.4.3，等待验收。**

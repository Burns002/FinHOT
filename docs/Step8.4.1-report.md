# Step 8.4.1 交付报告：Event / Company → Asset Association 基础层

> 实现 **Event / Company → Asset Registry → Asset Association**：把事件级实体标准化为稳定 `assetId` 关联。
> **本阶段不接 Market Snapshot，不产生任何行情数据，不改任何现有 schema。**

---

## 1. 修改文件

**无。** 未修改任何既有文件（`lib/editorial.js` / `lib/events.js` / `lib/pipeline.js` / `lib/tasks.js` / `lib/reports.js` / `lib/market/*` / `lib/assets/registry.js` / `server.js` / `public/*` / `data/*` / `package.json` / 既有 `tests/*`）。

## 2. 新增文件

| 文件 | 说明 |
|---|---|
| `lib/assets/association.js` | **新增**：纯函数关联层 `buildAssetAssociations(events, opts)` / `buildEventAssociations(event, opts)` |
| `tests/asset-association.test.mjs` | **新增**：23 场景 / 72 断言 |

> **未创建 `lib/assets/index.js`**：`registry.js` / `association.js` 直接按需 import 即可，无需 barrel（遵循"不为模块数量而拆"）。

## 3. Association 数据结构

```jsonc
// resolved（资产身份确定）
{ "associationKey":"co:nvidia|company|nvidia", "eventKey":"co:nvidia",
  "status":"resolved", "source":"company", "assetId":"nvidia",
  "companyId":"nvidia", "raw":"英伟达" }

// ambiguous（多义，不猜市场）
{ "associationKey":"co:alibaba|company|阿里巴巴|ambiguous", "eventKey":"co:alibaba",
  "status":"ambiguous", "source":"company", "companyId":"alibaba", "raw":"阿里巴巴",
  "candidates":["alibaba-hk","alibaba-us"] }

// unresolved（Registry 未命中，不猜）
{ "associationKey":"th:x|event_asset|不存在的资产|unresolved", "eventKey":"th:x",
  "status":"unresolved", "source":"event_asset", "raw":"不存在的资产" }
```
- `source`：单来源为字符串 `'event_asset' | 'company'`；**多来源合并**时为数组（按 `event_asset`→`company` 排序）。
- `raws`：仅当合并了 ≥2 种不同原文命中词时出现。
- `companyId` / `companyIds`：company 来源时给出。

## 4. Event Asset 映射结果（路径 A：`event.assets` → `resolveAsset`）

| 输入 | 结果 |
|---|---|
| 黄金 | `gold` ✅ |
| 原油 | `wti` ✅ |
| 上证指数 | `sh-comp` ✅ |
| 创业板指 / 科创50 / 沪深300 | `chinext` / `star50` / `csi300` ✅ |
| `09988` / `BABA` | `alibaba-hk` / `alibaba-us` ✅（显式 ticker 可消歧） |
| 不存在的资产 | `unresolved`（不猜）✅ |

## 5. Company Asset 映射结果（路径 B：`event.companies[].id` → `getAssetsByCompany`）

| companyId | 结果 |
|---|---|
| nvidia / tsmc / smci | `nvidia` / `tsmc` / `smci` ✅ |
| byd / catl | `byd` / `catl` ✅ |
| icbc / cmbank | `icbc` / `cmbank` ✅ |
| tencent / pinduoduo / jpm / novo | 各自 1:1 ✅ |
| **alibaba** | **1:N → `ambiguous`**（`alibaba-hk` / `alibaba-us`）✅ |

> **重要收益**：8.3.3 的 R2 风险（`_assets` 不含公司 → 公司类事件无资产）由本阶段解决 —— 真实数据中 `co:nvidia` 事件经 company 路径获得 `nvidia/tsmc/smci`，`co:byd` → `byd/catl` 等。

## 6. Alibaba ambiguous 验证

- `event.companies=[{id:'alibaba',name:'阿里巴巴'}]` → **1 条 `status:'ambiguous'`**，`candidates = ["alibaba-hk","alibaba-us"]`，**无 `assetId`**（不自动选 HK/US）。
- 真实数据：`co:alibaba`、`co:tencent` 等事件中的 alibaba 均为 `ambiguous`，**无任何** `companyId==='alibaba' && status==='resolved'` 的关联。
- 仅当显式代码出现时消歧：`09988 → alibaba-hk`、`BABA → alibaba-us`。

## 7. 山东黄金验证

- `resolveAsset("山东黄金") === null`（Registry 精确匹配，不识别复合词）。
- Association 层对 `event.assets=['山东黄金']` → **1 条 `unresolved`**，**不自行 contains/fuzzy**。
- **`raw` 字段完整保留**上游原文命中词（如 `"黄金"`），使误判可追溯、可撤销。
- 源码校验（剥离注释后）：无 `.startsWith(` / `levenshtein` / `similarity` / `fuzzy` / `toLowerCase` / `callLLM` / `fetch(` / URL / `title|content` 引用；实体匹配**委托** `resolveAsset`。

## 8. associationKey 设计

```
resolved   : eventKey + "|" + source(s) + "|" + assetId
ambiguous  : eventKey + "|" + source(s) + "|" + raw + "|ambiguous"
unresolved : eventKey + "|" + source(s) + "|" + raw + "|unresolved"
```
- 多来源时 `source(s)` = 排序后来源以 `+` 连接（如 `event_asset+company`）。
- **`event.id`（`evt-N`）绝不参与 identity**（测试 F：`evt-1` vs `evt-7` 同 `event.key` → `associationKey` 完全相同；无任一 key 含 `evt-\d`）。
- 缺失 `event.key` 的事件**跳过**（不抛、不猜）。

## 9. 去重结果

- **Asset identity 去重**：`event.assets=['黄金','黄金']` → **仅 1 条** `...|event_asset|gold`。
- **多来源合并**：`event_asset → gold` 与 `company → gold` 合并为**一条**，`source = ["event_asset","company"]`，`raws = ["黄金","金山"]`，key = `co:testH|event_asset+company|gold`（合成 registry 验证，未污染生产数据）。
- 真实数据：14 事件 → **20 条关联**，`associationKey` **全局唯一**，无冲突。

## 10. 测试数量

**`tests/asset-association.test.mjs`：23 场景 / 72 断言 / 0 失败 / 0 跳过**（覆盖 A~K）。
`node --test tests/asset-association.test.mjs` 亦通过（`# pass 1 / # fail 0`）。

## 11. 完整回归结果

`package.json` 无 `test` 脚本（未修改）；按仓库既有方式逐个运行：

| 套件 | 结果 |
|---|---|
| **asset-association（8.4.1 新增）** | **72 / 0 / 0** |
| asset-registry（8.3.2） | 99 / 0 / 0 |
| market-provider（8.2） | 57 / 0 / 0 |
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

**可运行套件合计：1306 断言 / 0 失败 / 8 跳过**（除已知 persist/scheduler EBUSY，**无新增失败**；未为绕过 EBUSY 修改任何代码/测试）。

## 12. 数据污染检查

**零污染**：`data/assets.json` / `companies.json` / `articles.json` / `market.json` / `industries.json` / `data/state/*` **mtime 未变**；未创建任何 `association`/`cache`/`snapshot`/`market`/`AI` 文件；测试用 `FINHOT_STATE_DIR` 临时目录保持为空。

## 13. 是否联网

**否**：全局 `fetch` 被替换为抛错，全程 **0 次**调用；源码无 URL / `fetch(`。

## 14. 是否调用 AI

**否**：未调用 `callLLM`，未读写任何 `ai_*` 文件。

## 15. 是否修改现有 Event schema

**否**：`event.assets` / `event.companies` **原样保留**（仍为中文名 / `{id,name}`）；未新增 `event.assetRefs` / `event.market` / `event.associations`（测试 J2 断言）。
Association 为**独立的纯计算结果**（`buildAssetAssociations(events)`），可用于单元测试与后续接入。

## 16. 是否接入 Market Snapshot

**否**。未 import `lib/market/*`；关联记录**不含** `value` / `change` / `changePct` / `snapshotAt` / `price` / `quote` / `market` 等行情字段（测试 J5 断言）。

## 17. 遗留问题

| # | 遗留 | 说明 |
|---|---|---|
| L1 | 未接入 Pipeline | 本阶段只提供纯函数；在何处调用 `buildAssetAssociations` 由 8.4.2 决定 |
| L2 | 未持久化 | 按计划不落盘（避免身份层与行情版本层混淆） |
| L3 | 上游子串假阳性未修 | `山东黄金 ⊃ 黄金` 仍由 `editorial.extractEntities` 产生；本层已保留 `raw` 以便追溯，但 `editorial.js` 禁改 |
| L4 | 事件资产覆盖率仍低 | 真实数据仅 4/14 事件有 `assets`；company 路径已把公司类事件补上，但**行业类**（`in:ai`）、**主题类**（`th:出口管制`）仍无资产 |
| L5 | `ambiguous` 消歧手段有限 | 当前仅能凭显式 ticker（`09988`/`BABA`）消歧；未改造 Company schema（符合本阶段约束） |
| L6 | 行情层待定 | `snapshotAt` 口径、snapshot 表结构留待 8.4.2 |

---

**停在 Step 8.4.1，等待验收；不进入 Step 8.4.2。**

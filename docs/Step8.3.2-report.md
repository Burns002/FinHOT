# Step 8.3.2 交付报告：Asset Registry 实现

> 依据已验收的 `docs/Step8.3.1-asset-registry-audit.md`，建立**独立、确定性、无 AI、无联网**的 Asset Registry。
> 本阶段**只做** Registry（数据 + 模块 + 测试），**不做** Event × Market、不改任何既有生产文件。

---

## 1. 新增文件

| 文件 | 说明 |
|---|---|
| `data/assets.json` | **新增**：33 条人工审定资产（version 1） |
| `lib/assets/registry.js` | **新增**：确定性 Resolver（`loadAssets / getAssetById / resolveAsset / getAssetsByCompany`） |
| `tests/asset-registry.test.mjs` | **新增**：60 场景 / 99 断言 |

## 2. 未修改文件确认

以下**全部未改动**（mtime 保持原值）：
`lib/providers.js`、`lib/market/{provider,normalize}.js`、`lib/{events,reports,pipeline,tasks,editorial}.js`、`lib/source-scheduler.js`、`lib/adaptive-intervals.js`、`lib/sources/*`、`server.js`、`public/*`、`data/{market,companies,industries}.json`、`package.json`、既有 `tests/*.test.mjs`。
**未创建**：`data/state/*` 新文件、`data/assets-cache.json`、其他配置/依赖。

## 3. Registry 总资产数量

**33**（`assets.length === 33`，`version=1`）。

## 4. 各类型数量

| assetType | 数量 | 说明 |
|---|---|---|
| `stock` | **13** | 12 家公司 + Alibaba ADR 拆出的 1 条 |
| `index` | **13** | A股 6 + 港股 3 + 美股 4 |
| `commodity` | **4** | 黄金/白银/原油/铜 |
| `fx` | **3** | USD/CNY、EUR/USD、USD/JPY |
| **合计** | **33** | = 12 + 1 + 13 + 4 + 3 |

## 5. Alibaba 1 Company → 2 Asset

| id | name | symbol | market | companyId |
|---|---|---|---|---|
| `alibaba-hk` | 阿里巴巴 | `09988` | HK | `alibaba` |
| `alibaba-us` | 阿里巴巴 | `BABA` | US | `alibaba` |

`getAssetsByCompany('alibaba')` → **2 条**（`alibaba-hk` / `alibaba-us`）；`data/companies.json` **未改**（仍只有 1 个 `companyId="alibaba"`）。

## 6. Resolver 测试结果

`resolveAsset` 采用**确定性精确匹配**：`id exact → alias exact → name exact → null`；ASCII 大小写不敏感，CJK 精确。
覆盖 34 个精确用例（全部通过），含：
`NVDA/nvda/NvDa/英伟达/NVIDIA → nvidia`；`TSMC/台积电 → tsmc`；`09988 → alibaba-hk`；`BABA → alibaba-us`；`601398→icbc`、`600036→cmbank`、`002594→byd`、`300750→catl`、`00700→tencent`；13 个指数名 → 各自 id；`黄金→gold`、`白银→silver`、`原油→wti`、`铜→copper`；`USD/CNY→usd-cny` 等 3 个 FX；不存在 → `null`。

## 7. ambiguous 测试结果

- **自然歧义**：`阿里巴巴`、`阿里`、`Alibaba`、`alibaba` → 均返回 **`{status:'ambiguous', matchedBy:'alias', candidates:[alibaba-hk, alibaba-us]}`**，**不硬选、不按数组顺序**，且**不返回单条 `asset` 字段**（不伪装成功）。
- **合成歧义**：注入临时表（两条共享别名）→ 同样 `ambiguous`；唯一别名 → 正常命中；且**生产 `data/assets.json` 不受注入表影响**。
- 说明：Resolver 只按 **id/alias/name** 匹配（规范优先级不含 `symbol`）；真实数据中 ticker 均同时存在于 `aliases`，故 `symbol` 仍可解析回自身 asset（已加断言覆盖）。

## 8. symbol / null 规则测试结果

- 13 `stock` **全部有 symbol**，且与 `companies.json` 的 `ticker` **逐条一致**（Alibaba 双市场分别为 `09988`/`BABA`）；
- 13 `index` **全部 `symbol:null`**；4 `commodity` **全部 `symbol:null`**；
- 3 `fx` 全部有 symbol，值为项目自带标准货币对记号（`USD/CNY`/`EUR/USD`/`USD/JPY`）；
- **不存在** `000001.SS`/`399001.SZ`/`XAU/USD`/`WTI`/`HG` 等臆造代码（已断言）；
- `exchange` **全部 `null`**；`market` 仅出现 `US/CN/HK/GLOBAL/FX`；`assetType` 仅出现 `stock/index/commodity/fx`。

## 9. 完整回归测试结果

`package.json` **无 `test` 脚本**（故无 `npm test`，**未修改 package.json**）；按仓库既有方式逐个运行全部测试文件：

| 套件 | 结果 |
|---|---|
| **asset-registry（8.3.2 新增）** | **99 / 0 / 0** |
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

**可运行套件合计：1234 断言 / 0 失败 / 8 跳过**（除已知 persist/scheduler EBUSY，**无新增失败**）。

## 10. 是否产生运行时数据污染

**零污染**（测试内断言 + 运行后复核）：
- `data/assets.json` / `data/companies.json` / `data/market.json` / `data/industries.json` / `data/state/*` **mtime 全部未变**；
- 未创建任何 `state` 文件（`FINHOT_STATE_DIR` 临时目录保持为空）；
- 未创建 `data/assets-cache.json`。

## 11. 是否联网

**否**。全局 `fetch` 在测试中被替换为抛错，全程 **0 次**调用；`lib/assets/registry.js` 源码不含任何 URL/`fetch(`。

## 12. 是否调用 AI

**否**。`lib/assets/registry.js` 不 import 任何 AI 模块，源码不含 `callLLM`/`ai_budget` 等；未读写任何 `ai_*` 文件。

---

## 附：关键设计原则（与用户约束一致）

1. **严格精确匹配**：无 `contains`/`startsWith`/模糊/相似度/AI；源码级断言校验（十一2）。
2. **Registry 不做实体识别**：`山东黄金`/`上证`/`纳斯`/`NVD`/`NVDAX`/`Apple` 等一律 **`null`**（已断言），不放大上游 `editorial.extractEntities` 的子串问题。
3. **歧义安全**：返回显式 `ambiguous`，绝不静默取第一个。
4. **未接入生产链路**：`pipeline/tasks/events/reports/editorial/market/server` 均**未** import `lib/assets/*`（`extractEntities`/`event.assets` 未改，`_assets` 未被替换为 assetId）。
5. **无新依赖**：`dependencies` 仍仅 `fast-xml-parser`。

**停在 Step 8.3.2，等待验收；不进入 8.3.3 / 8.4。**

# Step 8.3.1 — Asset Registry Audit（只读审计）

> 阶段：**Step 8.3.1 Asset Registry 审计**
> 性质：**只读**。唯一产物即本文件；**未修改任何生产代码 / 数据 / 配置 / 依赖 / 既有测试**；**未创建 `data/assets.json`**；无联网；未调用 AI。
> 统计方法：以**真实代码**（`lib/store.js` + `lib/editorial.js::extractEntities` + `lib/events.js::groupEvents`）对 `data/articles.json` 的 34 篇 seed 文章实跑实体抽取与事件归组（`FINHOT_STATE_DIR` 指向临时目录，运行后为空 → 证实零写入）。

---

## 0. 审计范围

已读取：`data/{companies,industries,articles,market}.json`、`industry/finhot/{taxonomy,selection}.json`、`lib/{editorial,events,reports}.js`、`lib/market/{normalize,provider}.js`、`lib/store.js`、`tests/*`（实体/资产相关断言）。

---

## 1. 当前公司实体（12 家，全部含 ticker）

| id | name | ticker | exchange(实为市场标签) | industry(中文名) | aliases |
|---|---|---|---|---|---|
| `nvidia` | 英伟达 | NVDA | 美股 | 半导体 | NVIDIA, 英伟达, NVDA |
| `tsmc` | 台积电 | TSM | 美股 | 半导体 | 台积电, TSMC, TSM |
| `smci` | 超微电脑 | SMCI | 美股 | 半导体 | 超微, Supermicro, SMCI |
| `icbc` | 工商银行 | 601398 | A股 | 银行 | 工商银行, ICBC, 601398 |
| `cmbank` | 招商银行 | 600036 | A股 | 银行 | 招商银行, 招行, 600036, CMB |
| `byd` | 比亚迪 | 002594 | A股 | 新能源 | 比亚迪, BYD, 002594 |
| `catl` | 宁德时代 | 300750 | A股 | 新能源 | 宁德时代, CATL, 300750 |
| `tencent` | 腾讯控股 | 00700 | 港股 | 通信 | 腾讯, Tencent, 00700 |
| `alibaba` | 阿里巴巴 | 09988 | 港股 | 消费 | 阿里巴巴, 阿里, Alibaba, 09988, **BABA** |
| `pinduoduo` | 拼多多 | PDD | 美股 | 消费 | 拼多多, PDD, Temu |
| `jpm` | 摩根大通 | JPM | 美股 | 银行 | 摩根大通, JPMorgan, JPM |
| `novo` | 诺和诺德 | NVO | 美股 | 医药 | 诺和诺德, Novo Nordisk, NVO |

**唯一性检查（回答 §三.1）**：
- `id` 唯一 ✅（12/12）。
- `ticker` 唯一 ✅（12/12，无重复）。
- **`id → name → ticker` 一一对应** ✅。
- ⚠️ **`exchange` 并非交易所代码**：字段值是「**美股 / A股 / 港股**」——这是**市场粗标签**，**不是** `NASDAQ / NYSE / SSE / HKEX`。→ 审计结论：**项目数据没有交易所代码**（见 §9）。
- ⚠️ `alibaba` 的 aliases 同时含 `09988`(HK) 与 `BABA`(US ADR) → **一个 companyId 对应两个市场代码**（一对多，见 §6）。
- `industry` 字段是**中文名**（如「半导体」），而 `industries.json` 用 **ascii id**（`semi`）→ 存在**词表口径不一致**（见 §6）。

---

## 2. 当前文章资产：`article._assets`（实测）

抽取器（`lib/editorial.js`）的 `ASSETS` 常量共 **21** 个词：黄金、白银、原油、铜、比特币、上证指数、深证成指、创业板指、科创50、沪深300、中证500、恒生指数、恒生科技、国企指数、道琼斯、纳斯达克、标普500、纳斯达克100、USD/CNY、EUR/USD、USD/JPY。

**34 篇 seed 实际命中的不同资产名仅 6 个**：

| 资产名 | 出现次数 | 出现在文章 | 是否有公司映射 |
|---|---|---|---|
| 上证指数 | 2 | a05, a29 | 否（指数） |
| 黄金 | 2 | a20, a21 | 否（商品） |
| 原油 | 1 | a20 | 否（商品） |
| 创业板指 | 1 | a29 | 否（指数） |
| 科创50 | 1 | a29 | 否（指数） |
| 沪深300 | 1 | a30 | 否（指数） |

> 未命中的 15 个 ASSETS 词（白银/铜/比特币/深证成指/中证500/恒生…/USD-CNY 等）在当前 seed 中**从未出现**，但**是合法词表成员**，Registry 应一并覆盖以备未来文章。

**参考**：34 篇中仅 **5 篇**有非空 `_assets`（其余 **29 篇** `_assets=[]`）；这 5 篇共产生 **8 次**资产命中，去重后为 **6** 个不同名称（见上表）。文章分布：a05、a20、a21、a29、a30。

> **勘误 2（2026-09-30）**：初版误写为「6 篇有非空 `_assets`；其余 28 篇」；正确为 **5 篇非空 / 29 篇为空**（「6」是**去重后的不同资产名数量**，不是文章数）。

---

## 3. 当前 Event Assets：`event.assets`（实测）

14 个事件中，`assets` 非空的 4 个：

| event | key | assets |
|---|---|---|
| evt-1 | `th:降准` | 上证指数 |
| evt-6 | `th:降息` | 黄金, 原油 |
| evt-11 | `as:上证指数` | 上证指数, 创业板指, 科创50 |
| evt-12 | `as:沪深300` | 沪深300 |

**EVENT_ASSET_UNION（6）**：上证指数、创业板指、科创50、沪深300、黄金、原油 —— **与 §2 的 article._assets 词表完全一致**。

**回答 §三.3（event.assets 是什么类型？）**：
- 它是**异质字符串混合体**：**指数**（上证指数/创业板指/科创50/沪深300）+ **大宗商品**（黄金/原油）。
- **`event.assets[]` 不等于「可交易资产」**：其中 4 个是指数（不可直接交易、无单一 ticker），2 个是商品（无项目内 symbol）。
- 另有 **6/14 事件完全没有公司**（`evt-3 th:出口管制`、`evt-6 th:降息`、`evt-10 cat:market`、`evt-11 as:…`、`evt-12 as:…`、`evt-14 in:ai`）→ 8.4 的 Event×Market 必须支持「**事件只有指数/商品、或只有主题**」的情形。
- ⚠️ `eventKey` 前缀 `th:`（宏观主题，如降准/降息）**不是资产**，8.4 关联时须排除，勿把主题当资产。

---

## 4. 当前 `market.name`（8.2 的 20 条）与交叉比对

| # | market 分组 | name | 8.2 assetType / market |
|---|---|---|---|
| 1-6 | A股 | 上证指数 / 深证成指 / 创业板指 / 科创50 / 沪深300 / 中证500 | index / CN |
| 7-9 | 港股 | 恒生指数 / 恒生科技 / 国企指数 | index / HK |
| 10-13 | 美股 | 道琼斯 / 纳斯达克 / 标普500 / 纳斯达克100 | index / US |
| 14-17 | 大宗商品 | 黄金 / 白银 / 原油 / 铜 | commodity / GLOBAL |
| 18-20 | 外汇 | USD/CNY / EUR/USD / USD/JPY | fx / FX |

**交叉比对结果（回答 §三.4）**：

| 比对 | 结果 |
|---|---|
| `market.name` ∩ `companies.json` 名称/别名 | **∅ 无交集**（market 全为指数/商品/外汇，companies 全为个股） |
| `market.name` ∩ `article._assets` | **6/6 全部命中**（§2 的 6 个资产名同时存在于 market.json） |
| `market.name` 是否含 ticker | **否**（8.2 已证 `symbol` 一律 null） |
| `market.name` 是否需独立 Registry | **需要** —— 它们与 companies 是**两类不同资产**，必须独立登记 |

---

## 5. Entity 与 Asset 的区分（§四 核心）

审计确认必须区分以下身份层：

```
Company Entity（公司主体，data/companies.json）
        │  companyId = nvidia          ← 已有，稳定
        ▼
Asset（可标识的金融标的，待建 data/assets.json）
        │  assetId = nvda   symbol = NVDA   assetType = stock
        ▼
Market Instrument（行情标的，data/market.json）
           name = 上证指数    （目前与 Company 无任何连接）
```

**实测证据**：
- 「英伟达」= Company Entity（`nvidia`）↔ Asset（应为 `nvda`/NVDA）→ 需表达 **`companyId → assetId`** 关系。
- 「上证指数」「黄金」是 Asset / Market Instrument，**没有** Company Entity → `companyId = null`。
- 因此 **不能把 company 等同于 asset**，Schema 需保留 **`companyId` 可空** 字段。

---

## 6. 重名 / 别名 / 冲突（§八）

| 类型 | 实例 | 结论 |
|---|---|---|
| 一对多（companyId → 多代码） | `alibaba`：`ticker=09988`(HK) 但 aliases 含 `BABA`(US ADR) | ⚠️ **冲突**：解析「BABA」应得到 alibaba 的**美股** asset，与 `09988` 的**港股** asset 不同 → 建议 companyId→assetId 允许 1→N。**修正方向：拆 Asset、不拆 Company**（见下） |
| 多对一（别名归一） | `英伟达 / NVIDIA / NVDA` → `nvidia` | ✅ 可统一，典型的 alias 归一 |
| 词表口径不一致 | `companies.industry="半导体"`（名） vs `industries.json.id="semi"`（码） | ⚠️ 需 **name→id** 归一（非本阶段修复） |
| 子串误命中 | `"山东黄金"` ⊃ `"黄金"` → a21 被抽出资产「黄金」 | ⚠️ **既有 editorial 子串匹配的假阳性**（金矿股 ≠ 黄金商品）；8.3 不修 editorial，8.4 需知晓 |
| 潜在真实世界歧义（本数据未出现） | `超微`(smci, 超微电脑) vs `AMD`(超微半导体)；`Apple/苹果` | 需 Resolver 在**命中多个**时返回 `ambiguous`，不得硬选 |
| 大小写 / 中英 | `TSMC`/`台积电`、`NVO`/`诺和诺德` | ✅ 可归一（大小写不敏感 + 精确中文匹配） |

**未发现**：ticker 冲突（12 个互不相同）、companyId 冲突。

---

## 7. Symbol：可确定 / 不可确定 / 冲突（§七）

| 类别 | 数量 | symbol | 依据 |
|---|---|---|---|
| **可确定**：companies | 12 | `NVDA`/`TSM`/`SMCI`/`601398`/`600036`/`002594`/`300750`/`00700`/`09988`/`PDD`/`JPM`/`NVO` | **项目数据自带 `ticker`**（唯一、可靠） |
| **可确定（数据自带标准配对记号）** | 3 | `USD/CNY`、`EUR/USD`、`USD/JPY` | market.json 的 name **本身就是标准货币对记号**（非猜测） |
| **不可确定**（symbol=null） | 13 指数 + 4 商品 | A股6 + 港股3 + 美股4 = **13** 个指数，加黄金/白银/原油/铜 | **项目无任何代码**；`000001.SS`、`XAU/USD`、`WTI` 等属外部标准，**不得自行填** |
| **冲突** | 1 | `alibaba`：`09988` vs `BABA` | 同一公司两个市场代码 → 需拆成两个 asset |

> **结论**：8.3.2 的 `data/assets.json` 中，**仅 12 家公司的 symbol 有数据依据**；指数/商品 `symbol=null`（可由人工在后续**显式**补录为标准代码，但那属于人工配置，不是运行期猜测）。FX 配对可考虑直接用 name 作 symbol。

---

## 8. Asset Type：现有数据能支持的类型（§五.E）

| assetType | 数量 | 数据依据 |
|---|---|---|
| `stock` | 12 | companies.json（有 ticker） |
| `index` | 13 | market.json（A股 6 + 港股 3 + 美股 4 = **13**） |
| `commodity` | 4 | market.json（黄金/白银/原油/铜） |
| `fx` | 3 | market.json（3 个货币对） |
| `macro` | — | 仅存在于 eventKey `th:` 主题与 taxonomy 主题标签，**不是资产**，**不进入 Registry** |
| `unknown` | — | 8.2 对未知分组的兜底（保留） |

**共可支撑 4 类资产、32 项标的**（12 stock + **13** index + 4 commodity + 3 fx）。

> **勘误（2026-09-30）**：本报告初版误将 `index` 记为 12（总数 31）；正确为 **13**（A股 6 + 港股 3 + 美股 4），总数 **32**。此处及各相关小节已修正。
> 注：8.3.2 的 Registry **条目数**还取决于 Alibaba ADR 拆分方案（若 `alibaba` 拆为 `alibaba-hk` + `alibaba-us` 两个 stock asset，则条目数为 33；若单条并挂双代码则仍为 32）——**最终总数以 8.3.2 采用的拆分方案为准，不在此预先硬编码**。

---

## 9. Exchange / Market 依据（§五.F）

| 维度 | 是否有现成依据 | 说明 |
|---|---|---|
| `market`（地区）| ✅ 有 | companies.`exchange`（美股/A股/港股）↔ market.json 分组名（A股/港股/美股）**同一套词表** → 可归一为 `US`/`CN`/`HK` |
| `exchange`（交易所代码）| ❌ **无** | 项目**只有市场粗标签**，**没有** NASDAQ/NYSE/SSE 等交易所代码 → 8.3.2 的 `exchange` 应为 **null** |
| `GLOBAL` | ✅ 可用 | market.json「大宗商品」组（8.2 已派生 GLOBAL） |
| `FX` | ✅ 可用 | market.json「外汇」组（8.2 已派生 FX） |

**映射建议**：`美股 → market:"US"`、`A股 → market:"CN"`、`港股 → market:"HK"`；指数/商品/外汇沿用 8.2 的 `CN/HK/US/GLOBAL/FX`。

---

## 10. 推荐的 `data/assets.json` 最小 Schema（基于实测，8.3.2 再创建）

```jsonc
{
  "version": 1,
  "generatedFrom": ["data/companies.json", "data/market.json", "industry/finhot/taxonomy.json"],
  "assets": [
    // 个股（有 companyId、有 symbol）
    { "id": "nvda", "name": "英伟达", "assetType": "stock", "symbol": "NVDA",
      "market": "US", "exchange": null, "companyId": "nvidia",
      "aliases": ["NVIDIA", "英伟达", "NVDA"] },

    // 指数（无 companyId、无 symbol）
    { "id": "sh-comp", "name": "上证指数", "assetType": "index", "symbol": null,
      "market": "CN", "exchange": null, "companyId": null, "aliases": [] },

    // 商品（无 symbol）
    { "id": "gold", "name": "黄金", "assetType": "commodity", "symbol": null,
      "market": "GLOBAL", "exchange": null, "companyId": null, "aliases": [] },

    // 外汇（name 即标准配对 → 可作 symbol）
    { "id": "usd-cny", "name": "USD/CNY", "assetType": "fx", "symbol": "USD/CNY",
      "market": "FX", "exchange": null, "companyId": null, "aliases": ["美元人民币", "USDCNY"] }
  ]
}
```

**必守规则**：
1. **`symbol` 只在有数据依据时填写**：12 公司（ticker）+ 3 FX（配对记号）；指数/商品一律 `null`。
2. **`exchange` 一律 `null`**（项目无交易所代码）；若需保留，改用 `market`。
3. **`assetId` 稳定、机器可读、长期不变**：公司复用 `companyId`（`nvda`…）；非公司用**人工审定的 ascii slug**（见 §11 建议表），**严禁** `evt-1` / `article-23` / `今天黄金` 之类运行时/临时标识。
4. **`companyId` 可空**（指数/商品/外汇为 null）；支持 1 个 companyId ↔ N 个 asset（ADR/双上市）—— **拆 Asset、不拆 Company**。

### §11 assetId 建议表（**人工审定，非运行时猜测**；待 8.3.2 确认）

| 类别 | 建议 assetId |
|---|---|
| 公司（12） | 直接复用 companyId：`nvidia, tsmc, smci, icbc, cmbank, byd, catl, tencent, alibaba, pinduoduo, jpm, novo`（alibaba 若拆 ADR 可加 `alibaba-us`） |
| A股指数 | `sh-comp, sz-comp, chinext, star50, csi300, csi500` |
| 港股指数 | `hsi, hstech, hscei` |
| 美股指数 | `dji, ixic, sp500, ndx100` |
| 商品 | `gold, silver, wti, copper` |
| 外汇 | `usd-cny, eur-usd, usd-jpy` |

> 上表**仅命名约定**（不含金融代码）；是否采纳由 8.3.2 决定。

---

## 11. Resolver 接口建议（8.3.3）

```js
// 确定性、无 AI、无联网
resolveAsset(text)        → { assetId, symbol, assetType, market, companyId, matchedBy, ambiguous } | null
resolveAssets(texts)      → Asset[]            // 逐项解析，过滤 null
getAsset(assetId)         → Asset | null
listAssets({ assetType }) → Asset[]
```

**匹配规则（确定性优先）**：
1. 归一化：trim；拉丁串大小写不敏感；CJK 精确匹配。
2. 先 **id** 精确 → 再 **alias 精确** → 再 **name 精确**。
3. **命中 ≥2 个不同 asset → 返回 `ambiguous`（或对应列表），绝不硬选一个**。
4. 未命中 → `null`（**不猜测、不返回最近似**）。
5. **AI 只提供候选文本**；最终 assetId/symbol **一律由 Registry 决定**（延续 D3/D4「代码负责标准化」原则）。
6. **不越界做实体识别**：Registry 只「标准化已明确识别出的实体」，**不重新进行全文实体识别**。不得因为 Registry 存在 `黄金 → gold`，就把文中任意 `黄金` 子串（如 `山东黄金`）重新解释为商品资产。（`extractEntities` 的子串假阳性属 editorial 议题，**8.3 不修**。）
7. **Alibaba 拆 Asset、不拆 Company**：`companies.json` 公司实体体系不变（仍只有 `companyId="alibaba"`）；仅在 Registry 派生 `alibaba-hk`(09988) 与 `alibaba-us`(BABA) 两个 stock asset，各挂 `companyId: "alibaba"`。

---

## 12. 生产范围与禁改（§十）

- 本阶段唯一产物：`docs/Step8.3.1-asset-registry-audit.md`（已交付）。
- 8.3.2/8.3.3 预计允许新增：`data/assets.json`、`lib/assets/*`、`tests/asset-registry.test.mjs`。
- **禁止修改**：`lib/providers.js`、`lib/market/provider.js`、`lib/market/normalize.js`、`lib/{events,reports,pipeline,tasks,editorial}.js`、`lib/source-scheduler.js`、`lib/adaptive-intervals.js`、`lib/sources/*`、`server.js`、`public/*`、`data/{market,companies,industries}.json`、`package.json`、既有 `tests/*.test.mjs`。
- **8.3 不改 Event**（Event × Market 属 8.4）。
- 既有测试中**无**任何 `_assets`/assetType/ticker 断言（仅 8.2 的 market 测试涉及 `symbol=null`）→ 8.3 不会破坏既有回归。

---

## 13. TL;DR（验收 A–G 对照）

| 验收项 | 结论 |
|---|---|
| **A 公司** | 12 家，**全部有唯一 ticker**；但 `exchange` 实为「市场标签」而非交易所代码 |
| **B 资产统计** | `article._assets` 实测仅 **6** 个不同名（上证指数/黄金/原油/创业板指/科创50/沪深300）；`event.assets` 并集同为这 6 个；`market.name` 20 个 |
| **C 重名/别名** | 可归一：英伟达/NVIDIA 等；**冲突**：alibaba = 09988 与 BABA（1→2）；**假阳性**：'山东黄金' ⊃ '黄金'；**口径不一致**：company.industry(名) vs industries.id(码) |
| **D Symbol** | 可确定：12 公司 + 3 FX；**不可确定**：13 指数 + 4 商品（symbol=null）；冲突：alibaba |
| **E assetType** | 可支撑 **stock / index / commodity / fx**；`macro` 是主题不是资产（排除） |
| **F market/exchange** | `market` 有依据（US/CN/HK/GLOBAL/FX）；**`exchange` 无依据 → null** |
| **G Registry Schema** | 见 §10（基于实测；`symbol` 仅在有据时填写，`companyId` 可空，assetId 稳定 ascii，`exchange=null`） |

**最大风险**：index/commodity 的 symbol 在项目内**无任何可靠来源**——8.3.2 必须**留 null**，不可凭常识填 `000001.SS`/`XAU/USD`。

---

**停在 Step 8.3.1，等待验收；不进入 8.3.2，不创建 `data/assets.json`。**

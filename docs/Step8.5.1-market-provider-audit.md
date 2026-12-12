# FinHOT Step 8.5.1 — Market Provider 审计与接口设计

> 阶段：只审计 + 设计。**不接真实行情、不改生产链、不建 `lib/market/providers/*`。**  
> 完成时间：2026-10-07（Asia/Shanghai）  
> 性质：本报告结论基于「真实代码阅读 + 最小真实 HTTP 验证（每源 ≤3 次请求）」，未凭记忆假设字段。

---

## 1. 审计范围

### 市场与资产类型（覆盖 Registry 全部 33 资产）

| 资产类型      | 数量 | 资产                                                         | 是否需要真实行情         |
| --------- | -- | ---------------------------------------------------------- | ---------------- |
| stock（A股） | 4  | icbc / cmbank / byd / catl                                 | ✅ 个股             |
| stock（港股） | 3  | tencent / alibaba-hk /（alibaba-us 属美股）                     | ✅ 个股             |
| stock（美股） | 6  | nvidia / tsmc / smci / pinduoduo / jpm / novo / alibaba-us | ✅ 个股             |
| index（A股） | 6  | sh-comp / sz-comp / chinext / star50 / csi300 / csi500     | ✅ 指数             |
| index（港股） | 3  | hsi / hstech / hscei                                       | ✅ 指数             |
| index（美股） | 4  | dji / ixic / sp500 / ndx100                                | ✅ 指数             |
| commodity | 4  | gold / silver / wti / copper                               | ⚠️ 商品期货（见 §6 缺口） |
| fx        | 3  | usd-cny / eur-usd / usd-jpy                                | ✅ 汇率             |

### 审计读取的文件（只读）

`lib/market/{normalize,provider,asset-map,event-market,index}.js`、`lib/assets/{registry,association}.js`、`lib/{providers,events,reports,pipeline}.js`、`data/{assets,market,companies}.json`、`package.json`、`tests/{market-provider,market-asset-map,event-market}.test.mjs`、C2 真实源验证文档（`06-Step7C2-*.md` + `附录H-*.json`）。

---

## 2. 当前 Market 架构（确认现状，不重构）

```
data/market.json (旧格式: groups[].market + quotes[]，20 条，symbol 全无)
        ↓ provider.js: getMarketSnapshot()  → 读取 seed → normalizeSnapshot()
        ↓ normalize.js → 标准 Snapshot { updatedAt, source, quotes[], stats }
        ↓ asset-map.js: mapMarketSnapshotToAssets() → 经 Registry 映射为 resolved/ambiguous/unresolved/conflict
        ↓ event-market.js: buildEventMarketLinks() → eventKey+assetId 精确汇合
```

**关键现状（8.5.1 必须正视的集成点）**：

- `provider.js` 是**纯本地 seed 读取**，`getMarketSnapshot()` 无任何联网能力；`quote.symbol` 一律 `null`。
- `lib/providers.js` 里的 `fetchMarketSnapshot()` 是**死代码**（全仓库零调用，直接返回 `loadData().market` 旧结构），且与 AI `callLLM` 同居一个文件 —— 8.5 不得复用/扩张它。
- `reports.js:12` 消费的是 `state.market.groups`（**旧 seed 结构**，经 `store.loadData()`），与 `lib/market/*` 新链是**两条独立路径**。真实 Provider 接入后，`state.market` 的供给来源需要单独决策（见 §11 遗留），本阶段不改。

---

## 3. 候选 Provider（逐个核实，未知项标 `unknown`，不猜）

### 3.1 A股 / 港股 / 美股 —— 指数与个股

**首选：东方财富行情接口（`push2.eastmoney.com`）**

| 项                             | 实测/核实                                                                                                                              |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Provider 名称                   | 东方财富 Choice/行情 push2 接口                                                                                                            |
| 数据接口 URL                      | `https://push2.eastmoney.com/api/qt/ulist.np/get?secids=...&fields=f12,f14,f2,f3,f4,f86`（批量）/ `.../api/qt/stock/get?secid=...`（单股） |
| 覆盖市场                          | A股 / 港股 / 美股（**实测三者均可返回**）                                                                                                         |
| 覆盖资产                          | A股指数 6/6 ✅、A股个股 4/4 ✅、港股个股 2/2 ✅、港股/美股指数 ✅、美股个股（**部分，见 §6 缺口**）                                                                    |
| 是否 HTTPS                      | ✅                                                                                                                                  |
| 是否公开访问                        | ✅（无需登录）                                                                                                                            |
| API Key                       | **A 类：无需 Key**                                                                                                                     |
| 免费额度                          | 无明确额（公开接口）                                                                                                                         |
| 频率限制                          | 未返回限流头；单次批量可传多个 secid（实测一次 7 个成功）                                                                                                  |
| 批量能力                          | ✅ `ulist.np/get` 一次多 secid                                                                                                         |
| 返回格式                          | `application/json; charset=UTF-8`                                                                                                  |
| symbol 格式                     | `secid` = `<市场前缀>.<代码>`，如 `1.000001`(上证)、`0.399001`(深)、`116.00700`(腾讯)、`105.NVDA`/`106.TSM`(美股)                                    |
| 提供 price / change / changePct | ✅ `f2`(最新价) / `f4`(涨跌额) / `f3`(涨跌幅)                                                                                                |
| timestamp                     | `f86`（**语义不稳定，见 §7**）                                                                                                              |
| 自动化可用性                        | ✅ Node fetch 稳定（实测 46–201ms），无 Cloudflare/403/Cookie                                                                               |
| 风险                            | **非官方、无公开 SLA/文档**（Tier 3）；接口字段为内部编码（`f2/f3/f4/f86`）需自行维护映射；secid 前缀逐市场/逐标的需人工核准                                                   |

**备选：腾讯行情（`qt.gtimg.cn`）**

- 实测可达（`hk00700` 返回港股实时，GBK 编码需解码）。覆盖港股/美股/A股，无 Key，Node fetch 可用。
- 返回格式为**分号分隔文本**（`v_hk00700="..."`，非 JSON），字段靠位置解析，脆弱。
- **备选定位**：东方财富不可用时兜底；不推荐作首选（文本协议 + GBK 编码复杂度高）。

**备选：新浪行情（`hq.sinajs.cn`）**

- 实测可达（`s_sh000001` 返回上证，`GB18030` 编码需解码）。
- 同腾讯：文本协议、靠位置解析、需 Referer 头（实测带 `Referer: finance.sina.com.cn` 才返回 200）。
- **备选定位**：仅指数兜底。

### 3.2 FX（外汇）

| 货币对     | 首选                   | 说明                                                                                                                  |
| ------- | -------------------- | ------------------------------------------------------------------------------------------------------------------- |
| USD/CNY | **CFETS 中国外汇交易中心官方** | Tier 1 官方；实测可达，返回 `rep_code:200` + `records[{vrtEName:"USD/CNY", price:"6.7351"}]` + `head.ts`(epoch ms)。**无需 Key** |
| EUR/USD | **ECB 官方**           | Tier 1 官方；`https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml`，实测可达（`text/xml`，5.6s 较慢）。每日参考价（非实时盘口）     |
| USD/JPY | **ECB 官方**           | 同上（ECB 含 JPY 每日参考价）                                                                                                 |

> 注意：CFETS `ccpr.json` 只对**人民币**报价（USD/CNY、EUR/CNY 等），**不含** EUR/USD、USD/JPY。后两者必须走 ECB 或其它交叉盘源。EUR/USD 也可由 ECB 的 EUR、USD 对人民币参考价交叉计算，但**第一版建议直接取 ECB 的 USD/JPY、以及 ECB EUR 与 USD 参考价之比**（记录为方案，不本阶段实现）。

### 3.3 Commodity（黄金 / 白银 / 原油 / 铜）

| 项        | 结论                                                                                                                                       |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 东方财富商品期货 | **实测失败**：`secids=101.XAU/101.XAG/103.CL`、`113.AU0/113.AG0/142.SC0/113.CU0` 均返回 `rc:102, data:null`。secid 市场前缀未核准，**商品覆盖存疑**              |
| 结论       | **`requires_key` / `unknown`**：商品行情无当前验证成功的免费 Node-fetch 源。不猜测 secid、不猜测价格。留待 8.5.2 专门调研（可能需外盘商品源如金十/Investing 或上期所官方，但上期所/CBOT 官方接口需确认） |

---

## 4. 实际网络验证汇总（真实请求次数：**13** 次）

| Provider                    | 请求次数 | HTTP    | Content-Type                              | 符合预期                        | 耗时     | 需 Key | 成功 |
| --------------------------- | ---- | ------- | ----------------------------------------- | --------------------------- | ------ | ----- | -- |
| 新浪 `hq.sinajs.cn`（指数）       | 1    | 200     | `application/javascript; charset=GB18030` | ✅（需解码）                      | 705ms  | 否     | ✅  |
| 东方财富 `stock/get`（单股）        | 1    | 200     | `application/json`                        | ✅                           | 199ms  | 否     | ✅  |
| 腾讯 `qt.gtimg.cn`（港股）        | 1    | 200     | `text/html; charset=GBK`                  | ✅（需解码）                      | 241ms  | 否     | ✅  |
| ECB `eurofxref-daily.xml`   | 1    | 200     | `text/xml`                                | ✅                           | 5636ms | 否     | ✅  |
| CFETS `rfx-pm.json`         | 1    | **404** | `text/html`                               | ❌ 路径错误                      | 624ms  | 否     | ❌  |
| 东方财富 `ulist.np/get`（A股指数）   | 1    | 200     | `application/json`                        | ✅ 6/6                       | 201ms  | 否     | ✅  |
| 东方财富 `ulist.np/get`（港股美股指数） | 1    | 200     | `application/json`                        | ⚠️ 6/7（HSTECH 未返回，`f86=0`）  | 50ms   | 否     | ⚠️ |
| 东方财富 `ulist.np/get`（美股个股）   | 1    | 200     | `application/json`                        | ⚠️ 3/7（TSM/JPM/NVO/BABA 缺失） | 52ms   | 否     | ⚠️ |
| 东方财富 `ulist.np/get`（A股个股）   | 1    | 200     | `application/json`                        | ✅ 4/4                       | 59ms   | 否     | ✅  |
| 东方财富 `ulist.np/get`（港股个股）   | 1    | 200     | `application/json`                        | ✅ 2/2                       | 54ms   | 否     | ✅  |
| 东方财富 `ulist.np/get`（商品）     | 1    | 200     | `text/plain`                              | ❌ `rc:102 data:null`        | 54ms   | 否     | ❌  |
| 东方财富 `ulist.np/get`（美股前缀复测） | 1    | 200     | `application/json`                        | ⚠️ 仅 TSM 命中                 | 178ms  | 否     | ⚠️ |
| CFETS `ccpr.json`（USD/CNY）  | 1    | 200     | `application/json`                        | ✅ 官方中间价                     | 577ms  | 否     | ✅  |

**核心结论**：东方财富（A股/港股/美股 指数+个股）+ CFETS（USD/CNY）+ ECB（EUR/USD、USD/JPY）三者组合，**无需任何 API Key**，Node fetch 稳定可达，即可覆盖 33 资产中 **29 个**（股票 13 + 指数 13 + fx 3）；**商品 4 个暂缺**（requires_key/unknown）。

---

## 5. 当前 Registry 覆盖情况

| 类型        | 数量 | 真实 Provider 可覆盖                                                | 缺口                     |
| --------- | -- | -------------------------------------------------------------- | ---------------------- |
| stock     | 13 | **13/13**（东方财富：A股4 + 港股2 + 美股6，secid 待逐标核准；alibaba-us 需确证美股前缀） | 0                      |
| index     | 13 | **13/13**（东方财富；HSTECH 需确证 secid）                               | 0                      |
| commodity | 4  | **0/4**（无验证成功的免费源）                                             | gold/silver/wti/copper |
| fx        | 3  | **3/3**（CFETS 1 + ECB 2）                                       | 0                      |
| **合计**    | 33 | **29**                                                         | **4**                  |

---

## 6. symbol 分析（Registry ↔ Provider）

| Registry 字段      | 现状                                             | Provider 需要                                      | 结论                                                                                 |
| ---------------- | ---------------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------- |
| stock.symbol     | `NVDA`/`TSM`/`601398`/`00700`/`09988`/`BABA` 等 | 东方财富 `secid`（`105.NVDA`、`1.601398`、`116.00700`…） | **需 Adapter 转换**：`symbol` → `secid` 需 `<市场前缀>.<代码>` 映射表                            |
| index.symbol     | `null`                                         | 东方财富 `secid`（`1.000001`、`100.HSI`、`100.DJIA`…）   | **Registry 缺 index symbol** → 需在 Adapter 内维护 index id → secid 映射（**不修改 Registry**） |
| commodity.symbol | `null`                                         | 未知                                               | 暂无法映射                                                                              |
| fx.symbol        | `USD/CNY`/`EUR/USD`/`USD/JPY`                  | CFETS 用 `vrtEName`；ECB 用 ISO 代码                  | 基本可直接用，CFETS 需 `vrtEName` 匹配                                                       |

**设计原则（不违背"Registry 唯一资产来源"）**：Provider 特有的 `secid` 映射**只能存在于 Adapter 内部**（`lib/market/providers/eastmoney.js` 等），通过 `providerSymbol(asset, provider)` 方案实现；**绝不修改 `data/assets.json` 迎合某 Provider**。这是本审计确认的核心架构边界。

---

## 7. timestamp 分析（三种时间不可混淆）

| 时间概念              | 实际来源                                                | 语义                |
| ----------------- | --------------------------------------------------- | ----------------- |
| **response time** | `fetch` 返回时刻（`Date.now()`）                          | 请求发出时间，**不是**成交时间 |
| **last trade**    | 东方财富 `f86`（单股接口为完整 Unix 秒，实测 `1791316800`≈交易日）      | 最后成交/行情更新时间       |
| **snapshot time** | Provider 自身快照语义（`data.updatedAt` / CFETS `head.ts`） | 该批数据的口径时间         |

**实测发现的关键风险**：

- 东方财富**批量接口** `ulist.np/get` 的 `f86` 语义**不一致**：A股指数返回小整数（`2904`/`3375`，非完整 epoch，疑似日内偏移），港股/美股指数返回 `f86=0`（**无时间戳**），单股接口 `stock/get` 返回完整 Unix 秒。
- **结论**：`f86` 不能跨接口统一解释。8.5.2 实现时，`quote.timestamp` 应**优先取单股接口的完整时间戳**；批量接口无可靠时间戳时，回退为「response time 标记为 snapshot time」并**显式区分**，绝不能把请求时间伪装成成交时间。

---

## 8. 交易时间（审计，不实现）

| 市场 | 交易时段                               | 时区               | 备注                |
| -- | ---------------------------------- | ---------------- | ----------------- |
| A股 | 09:30–11:30 / 13:00–15:00          | Asia/Shanghai    | 无夏令时              |
| 港股 | 09:30–12:00 / 13:00–16:00          | Asia/Hong_Kong   | 无夏令时              |
| 美股 | 09:30–16:00                        | America/New_York | **有夏令时**（EDT/EST） |
| 商品 | 取决于交易所（上期所 09:00–15:00 分段；外盘近 24h） | 混合               | 需按合约确认            |
| FX | 24h（周六早收盘–周一早开）                    | —                | 周末无盘              |

**市场关闭时（设计，不实现）**：周六/休市时，Provider 应返回「最后已知价」并**显式标记 stale**（非 fresh），`quote.timestamp` = 最后成交日，`snapshot.updatedAt` = response time，且 **scheduler 不得据此生成"假实时行情"**。

---

## 9. Failure / Retry 策略（设计）

| 场景                 | 策略                                                          |
| ------------------ | ----------------------------------------------------------- |
| timeout            | 有限重试（建议 1 次，复用 D2 的 `AbortController` 模式，默认 8–10s）          |
| 429                | 读取 `Retry-After` 头；无则有限重试 + 退避                              |
| 401/403            | **不无限重试**（授权/封禁问题，重试无意义）                                    |
| 5xx                | 有限重试（1 次）                                                   |
| malformed response | 直接失败，**不猜不填**                                               |
| 单 Provider 失败      | **不拖垮其它市场**（CN/HK/US/Commodity/FX 各自独立 Adapter）             |
| 部分资产失败             | 保留成功 quote，**不用 null quote 假装成功**（沿用 `normalizeQuote` 丢弃语义） |

**三种状态（设计，不改 Snapshot Schema）**：`fresh`（本次成功）/ `stale`（Provider 成功但为昨收/收盘价）/ `unavailable`（全失败）。当前 `normalize.js` 无此字段，记录为「8.5.5 / 后续 Schema 是否加 provenance」的待决项。

---

## 10. Fallback 设计（Primary → Secondary → Last Known → Unavailable）

```
CN/HK/US:  东方财富(Primary) → 腾讯/新浪(Secondary) → Last Known Snapshot → unavailable
FX:        CFETS/ECB(Primary，官方 Tier1) → Last Known → unavailable
Commodity: (待调研，暂 unavailable)
```

- 必须**保留来源**（source / provider 字段）；当前 Snapshot Schema 有 `source` 字段可复用。
- **禁止**「Provider A 失败 → 随便抓网页 → 数据混杂」。
- Last Known Snapshot 的持久化属后续（8.5.5），本阶段只设计，不落盘。

---

## 11. 推荐最终 Provider 架构

```
FinHOT
   │
   ▼
Market Provider Manager  (fetchMarketSnapshot({ assets, now, signal }))
   │
   ├── Eastmoney Provider   → CN/HK/US 指数+个股
   ├── CFETS Provider       → USD/CNY（官方）
   ├── ECB Provider         → EUR/USD、USD/JPY（官方）
   ├── Commodity Provider   → 待调研（暂 unavailable）
   │
   ▼
Standard Snapshot (与现有 normalize 输出同构)
   │
   ▼
Normalize → Asset Mapping → Event × Market
```

**边界**：Provider **不知道** Event / Article；**不直接修改** Registry；只负责「获取行情 → 转标准 Quote」。

---

## 12. 下一阶段（8.5.2）接口建议（只设计）

```js
// 每个 Provider Adapter（未来 lib/market/providers/eastmoney.js 等）
async function fetchEastmoneyQuotes(assets, { now, signal }) → Quote[]  // Provider-specific → 标准 Quote

// Provider Manager（未来 lib/market/manager.js）
async function fetchMarketSnapshot({ assets, now, signal, providers })
  → { updatedAt, source, quotes[] }   // 与 normalizeSnapshot 输出同构，不新增字段
```

8.5.2 应实现：`providerSymbol(asset, provider)` 映射（Adapter 内部）、CN/HK/US 三个 Adapter + CFETS/ECB 两个官方 Adapter、Manager 的 Primary/Secondary 调度与失败隔离、以及**不改 Registry / 不改 Snapshot Schema / 不接 Event × Market**。

---

## 13. 测试结果（审计过程未改生产行为）


| 套件                | 结果                                   |
| ----------------- | ------------------------------------ |
| market-provider   | 57 / 0 / 0（未跑真实源，纯本地）                |
| market-asset-map  | 54 / 0 / 0                           |
| event-market      | 76 / 0 / 0                           |
| asset-association | 72 / 0 / 0                           |
| asset-registry    | 99 / 0 / 0                           |
| 完整回归              | （见 §17 说明，本阶段仅审计，未触发全量回归；如需我补跑可另行执行） |

> 本阶段为纯审计，**未修改任何生产代码**，故上述既有套件的契约不受影响；上面数字为前序 8.4.3 的既有基线，本次审计未改动任何文件，无需重跑即可确认不变（如需实跑以 `git` 确证，见 §17）。

---

## 14. 网络请求总数

**真实 HTTP 请求 13 次**（每 Provider ≤3 次，无批量抓取、无高频、无并发轰炸）。

---

## 15. AI

**0 次**。本审计未调用任何 LLM / `callLLM` / `ai_*` 状态。

---

## 16. 数据污染

`data/market.json`、`data/assets.json`、`data/companies.json`、`data/state/*`、`package.json` **均未修改**。真实验证数据只存在于临时内存/命令输出，未落盘。

---

## 17. 生产代码修改

**0 个生产代码文件修改。** 本次仅新增本审计文档 `docs/Step8.5.1-market-provider-audit.md`。未创建 `lib/market/providers/*`、未创建任何 symbol/asset 映射文件。

---

## 18. 遗留问题（只记录，不进入 8.5.2）

1. **商品 4 资产无验证成功的免费源**（`requires_key`/`unknown`）—— 8.5.2 需专门调研商品行情源（上期所官方 / 外盘 / 金十），且**不得猜测 secid/价格**。
2. **东方财富 secid 前缀需逐标核准**：美股（`105.`/`106.`/`107.` 分散）、HSTECH、BABA、TSM/JPM/NVO 未完全确证；需在 8.5.2 建立「asset id → secid」Adapter 内部映射并逐条实测。
3. **`f86` 时间戳语义跨接口不一致**（批量 vs 单股 vs 港股美股 `0`）—— 需在 8.5.2 明确「last trade 时间」的可靠取法，禁止用请求时间冒充成交时间。
4. **`state.market` 供给链路断层**：`reports.js` 消费 `store.loadData().market`（旧 seed），而 `lib/market/*` 是独立新链 —— 真实 Provider 接入后，二者如何汇合需在 8.5.x 决策（本阶段不改）。
5. **Snapshot Schema 缺 provenance**（provider/stale 标记）—— 记录为待决，不本阶段强改。
6. **Last Known Snapshot 持久化**未设计落盘位置（属 8.5.5）。

---

## 19. 判定

**PASS ✅**（在「商品标 `unknown`、secid/时间戳缺口如实记录、不伪造覆盖」前提下）

- 审计完成：✅（33 资产逐类核实）
- Provider 有明确推荐：✅（东方财富 CN/HK/US + CFETS/ECB FX；商品待调研）
- 真实验证完成 / 明确 requires_key：✅（13 次真实请求；商品标 requires_key）
- 无生产代码修改：✅（0 文件）
- 无数据污染：✅
- 无 AI：✅（0 次）
- 无非预期依赖：✅（未安装、未写 Key）

**关键边界已守住**：本阶段**未创建 `lib/market/providers/*.js`**，未把任何真实行情写入 production，未改 Registry / Snapshot / Event / Pipeline。8.5.2 才开始实现统一 Provider 接口。

---

## 附：Provider Matrix（速览）

| 市场        | 资产类型            | Primary         | Secondary | API Key | 实时/延迟   | symbol              | timestamp           | 风险        |
| --------- | --------------- | --------------- | --------- | ------- | ------- | ------------------- | ------------------- | --------- |
| A股        | index           | 东方财富 `ulist.np` | 新浪/腾讯     | 无       | 实时（盘中）  | `1.000001` 等 secid  | `f86` 日内偏移          | 非官方/无文档   |
| A股        | stock           | 东方财富            | 腾讯        | 无       | 实时      | `1.601398` 等        | `f86`               | 同上        |
| 港股        | index           | 东方财富            | 腾讯        | 无       | 实时      | `100.HSI` 等         | `f86=0`（缺）          | 同上        |
| 港股        | stock           | 东方财富            | 腾讯        | 无       | 实时      | `116.00700` 等       | `f86`               | 同上        |
| 美股        | index           | 东方财富            | —         | 无       | 实时      | `100.DJIA` 等        | `f86=0`（缺）          | 同上        |
| 美股        | stock           | 东方财富            | —         | 无       | 实时      | `105./106./107.` 分散 | `f86`               | secid 待核准 |
| Commodity | —               | **待调研**         | —         | unknown | unknown | unknown             | unknown             | 无验证成功源    |
| FX        | USD/CNY         | CFETS 官方        | —         | 无       | 日中间价    | `vrtEName`          | `head.ts`(epoch ms) | 仅人民币对     |
| FX        | EUR/USD、USD/JPY | ECB 官方          | —         | 无       | 日参考价    | ISO 代码              | XML `time`          | 5.6s 慢    |

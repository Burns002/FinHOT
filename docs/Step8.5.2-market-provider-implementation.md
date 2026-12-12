# FinHOT Step 8.5.2 — Market Provider 实现（真实行情接入）

> 阶段：**实现**（8.5.1 审计已 PASS，本阶段不再重复审计）。
> 完成时间：2026-10-07（Asia/Shanghai）
> 前置：Step 8.5.1 PASS + 验收后的 3 项文档订正 + 1 个 C3.2 测试夹具时间漂移修复。

---

## 1. 本阶段范围（严格执行用户给定边界）

### 实现
| Provider | 覆盖 | 状态 |
|---|---|---|
| 东方财富 | A股指数 / A股个股 / 港股指数 / 港股个股 / 美股指数 / 美股个股（26 个标的） | ✅ 已实现 |
| CFETS | USD/CNY | ✅ 已实现 |
| ECB | EUR/USD（直取）+ USD/JPY（交叉计算） | ✅ 已实现 |

### 明确不做
- ❌ 黄金 / 白银 / WTI / 铜 → 继续 `unavailable(no_provider)`，等专门的商品 Provider 审计，**不猜价、不猜 secid**。
- ❌ **不顺手重构 `reports.js → state.market` 旧链路**（属 8.5.x 独立集成决策；本阶段有测试断言守护，见 §6 G4）。
- ❌ 不接 Event × Market 生产链、不接 Pipeline / Scheduler。
- ❌ 不改 `data/assets.json`、不改 Snapshot 顶层 Schema。
- ❌ 无 AI 调用、无新依赖、无数据落盘。

---

## 2. 建立的链路

```
data/assets.json          （Registry：唯一资产来源，未改动）
        ↓
Asset Registry            （loadAssets）
        ↓
Provider Adapter          （lib/market/providers/*.js）
        ↓  providerSymbol(asset)   ← secid 只存在于 Adapter 内部
provider-specific symbol  （105.NVDA / 1.601398 / 124.HSTECH / vrtEName / ISO 代码）
        ↓
真实 API
        ↓
标准 Quote                （symbol 恒为 Registry symbol，如 NVDA）
        ↓
Market Snapshot           （{ updatedAt, source, quotes, stats }）
```

**关键约束已落地（有测试守护）**：
- `105.NVDA` **绝不进入 `data/assets.json`**（测试 A4a/A4b 逐条扫描断言）。
- `quote.symbol` 恒为 Registry symbol（NVDA / 09988 / USD/CNY），`quote.name` 恒为 Registry name，
  保证下游 `asset-map` 仍走 Registry 精确匹配（测试 F4、H1）。
- Provider 专属代码只放在 `quote.providerSymbol`（调试用，不参与匹配）。

---

## 3. secid 映射：**真实请求逐条核准，不猜**

8.5.1 审计遗留「东方财富 secid 前缀需逐标核准」。本阶段用 **10 次真实 HTTP 请求**（`ulist.np/get` 批量，每市场 1 次 + 补测 3 次）把 26 个标的全部核准，未命中者不入表。

| 市场 | 前缀规则（实测） | 标的 |
|---|---|---|
| A股个股 | `1.` = 上交所，`0.` = 深交所 | `1.601398` `1.600036` `0.002594` `0.300750` |
| A股指数 | 同上 | `1.000001` `0.399001` `0.399006` `1.000688` `1.000300` `1.000905` |
| 港股个股 | `116.` | `116.00700` `116.09988` |
| 港股指数 | `100.` / **`124.`** | `100.HSI` `100.HSCEI` **`124.HSTECH`** |
| 美股个股 | `105.` = NASDAQ，`106.` = NYSE | `105.NVDA` `105.SMCI` `105.PDD` / `106.TSM` `106.BABA` `106.JPM` `106.NVO` |
| 美股指数 | `100.` | `100.DJIA` `100.NDX` `100.SPX` `100.NDX100` |

**实测修正的 4 个错值（说明为什么必须实跑而不是凭印象）**：
1. `cmbank` 招商银行 → 应为 **`1.600036`**（6 开头属上交所），初判 `0.600036` 实测 MISS。
2. `hstech` 恒生科技 → 应为 **`124.HSTECH`**，`100.HSTECH` 实测 MISS。
3. `jpm` / `novo` → 应为 **`106.JPM` / `106.NVO`**（NYSE），`105.*` 实测 MISS。
4. 纳斯达克两个指数 → **`100.NDX` = 纳斯达克（综合，对应 `ixic`）**，**`100.NDX100` = 纳斯达克100（对应 `ndx100`）**；`100.IXIC` 实测 MISS。

---

## 4. 三个 Adapter 的关键语义

### 4.1 东方财富
- 批量一次最多 40 个 secid；26 个标的 → **1 次请求**（测试 B5b）。
- 字段：`f2`=最新价、`f3`=涨跌幅、`f4`=涨跌额（已用实测值校验：NVDA 239.24 × 0.14% ≈ 0.34）。
- **`f86` 不冒充成交时间**：批量接口 `f86` 语义跨市场不一致（A股为小数值、港股/美股指数为 `0` 或 `'-'`），
  故 `timestamp = null` + `timestampKind='unknown'`，由 `snapshot.updatedAt`（response time）承载快照时间 —— 与 8.5.1 §7 结论一致。

### 4.2 CFETS（USD/CNY）
- 官方中间价，直取 `records[vrtEName==='USD/CNY'].price`。
- **不提供涨跌 → `change/changePct = null`**（不计算、不伪造）。
- `timestamp` 取 `head.ts`（epoch ms），`timestampKind='snapshot'`。
- 本日无该货币对 → **不产出、不回填昨值**。

### 4.3 ECB（EUR/USD 直取 + USD/JPY 交叉）
按 8.5.1 §3.2.1 落地：
```
同一 <Cube time="T"> 下：
  R_usd = Cube[currency="USD"].rate   // 即 EUR/USD
  R_jpy = Cube[currency="JPY"].rate   // 即 EUR/JPY

EUR/USD = R_usd              → method='direct'
USD/JPY = R_jpy / R_usd      → method='cross'
```
实测值校验：`182.35 / 1.1573 = 157.565…`
强制要求（均有测试）：
1. 两个 pair **取自同一 `<Cube time>` 节点**（D2d 断言 `ref` 相同）。
2. 交叉值显式标 `provenance.method='cross'` + `inputs=['EUR/USD','EUR/JPY']`，**不伪装成 ECB 原始字段**（D2b/D2c）。
3. `R_usd` 缺失 / ≤ 0 → **USD/JPY 不产出**，不近似、不回填（D4、D5）。
4. `timestampKind='reference'`（每日参考价，非实时盘口）。

---

## 5. Manager（`lib/market/manager.js`）

- 路由：`selectProvider(asset)` 取第一个 `supports()` 命中的 Adapter；商品 → `null` → `unavailable('no_provider')`。
- **失败隔离**：每个 Provider 独立 `try/catch`；东方财富 500 或抛异常时，CFETS / ECB 仍正常产出（F7/F8）。
- 输出 `{ updatedAt, source:'market-providers', quotes, stats }`，**顶层字段与 `normalizeSnapshot` 完全一致**（F3a 精确断言键集合）。
- `stats.providers` 记录每个 Adapter 的 `requested / quoted / error`；`stats.unavailable` 记录未产出资产与原因。
- 不写任何状态文件、不调用 AI、不引入新依赖（ECB 复用既有 `fast-xml-parser`，与 `lib/sources/rss.js` 同一依赖）。

### ⚠️ 需要你确认的一处偏离
为落实「保存计算来源」的要求，在 **Quote 级**（不是 Snapshot 顶层）追加了两个字段：
- `providerSymbol`：Provider 侧代码（调试用）
- `provenance`：`{ provider, method, inputs, ref, timestampKind }`

顶层 Snapshot 字段**未变**；但 8.5.1 §18.5 曾把「Snapshot Schema 加 provenance」列为待决项。
若你认为应改为其它落点（例如单独一张旁表），请指示，改动面仅限 `buildQuote()`。

---

## 6. 测试结果

| 套件 | 场景 | 断言 | 失败 | 跳过 |
|---|---|---|---|---|
| **market-providers（新增）** | 54 | **151** | 0 | 0 |
| adaptive-intervals（夹具修复后） | — | 39 | 0 | 0 |

**完整回归（`node --test tests/*.test.mjs`）：21 文件 / 21 pass / 0 fail；断言合计 1680（0 失败 / 8 跳过）**

新增套件的覆盖矩阵：
- **A** Adapter 边界 —— 含硬约束断言：**`data/assets.json` 不含任何 eastmoney secid**（A4a 逐条扫描 + A4b 前缀正则）
- **B** 东财 —— 解析 / f86 不冒充时间 / 无价丢弃 / 对象 diff / 单次批量 / 500 / 坏 JSON / 空输入 / 网络异常
- **C** CFETS —— 直取 / 缺对不回填 / head.ts 缺失 / 人民币对专属 / 503
- **D** ECB —— 直取 / 交叉值 / 同节点 / 参考日 / 缺 USD 不近似 / 除零 / 多日取首 / 坏 XML / 空 XML
- **E** http —— 超时 / 429 重试 / 404 不重试 / 网络错误重试 / 外部 abort 零调用 / 坏 JSON / fetch 不可用
- **F** Manager —— 3 次 HTTP / 商品 unavailable / 顶层字段精确 / symbol 恒取 Registry / provenance / Alibaba 港美不混淆 / 失败隔离 / selectProvider 路由 / buildQuote 丢弃
- **G** 不污染 —— `assets.json` 与 `market.json` 哈希未变 / 无 AI·无写文件关键字 / **无生产消费者 import 新层（旧 `reports.js` 链未被顺手重构）** / 删除 `globalThis.fetch` 后不发真实网络
- **H** 兼容 —— Manager 输出直接喂 `mapMarketSnapshotToAssets`（29/29 resolved），再喂 `buildEventMarketLinks`（linkKey = `ev-nvda|nvidia`）

---

## 7. 副作用清单

| 项 | 数量 / 内容 |
|---|---|
| 新增生产文件 | 5：`lib/market/providers/{http,eastmoney,cfets,ecb}.js` + `lib/market/manager.js` |
| 修改生产文件 | 1：`lib/market/index.js`（仅追加 5 行 export，未改既有导出） |
| 新增测试 | 1：`tests/market-providers.test.mjs` |
| 修改测试 | 1：`tests/adaptive-intervals.test.mjs`（夹具时间基准，不动断言） |
| 修改文档 | 1：`docs/Step8.5.1-market-provider-audit.md`（验收订正 + 回归实跑） |
| 真实 HTTP 请求 | **10 次**（secid 核准；测试全程 `fetchImpl` mock，零真实网络） |
| AI 调用 | **0** |
| 新依赖 | **0** |
| 数据落盘 / `data/**` 改动 | **0**（哈希断言守护） |

---

## 8. 遗留（不进入 8.5.2，留给 8.5.x）

1. **商品 4 资产仍无源**（gold/silver/wti/copper → `no_provider`），需专门商品 Provider 审计。
2. **东财 `f86` 时间戳不可用** → 26 个股/指数 quote 的 `timestamp` 均为 `null`（`timestampKind='unknown'`）。
   若要拿到可靠 last-trade 时间，需另找字段或走单股接口（26 次请求，代价大）—— 列为待决。
3. **新 Snapshot 如何进入 `state.market` / Daily Report** —— 未做，属独立集成决策（`reports.js` 仍读旧 seed）。
4. **Secondary Provider（腾讯 / 新浪）未实现** —— Manager 已预留注册位，暂只注册 3 个 Primary。
5. **Last Known Snapshot / stale 语义持久化** —— 未落盘（8.5.5）。
6. `rss-sources.test.mjs` 固定端口 2993 在并行执行下偶发 flake（内部计数仍 154/0/1）—— 测试环境并发问题，未修。

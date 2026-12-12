# Step 8.3.3 — Registry 集成边界审计（只读）

> 阶段：**Step 8.3.3 Registry 集成边界审计**
> 性质：**只读**。唯一新增产物即本文件；**未修改任何生产代码 / 数据 / 配置 / 依赖 / 既有测试**；未创建 Event×Market、未创建任何 association/缓存文件；无联网；未调用 AI。
> 目的：确定 `article._assets` / `event.assets` 与 `data/assets.json` + `lib/assets/registry.js` 在 **Step 8.4** 中如何**安全连接**，且不破坏现有 pipeline / events / reports / 幂等性。

---

## 1. 审计范围

**读取文件**：`data/{articles,companies,market,assets}.json`、`lib/{editorial,events,reports,pipeline,tasks,store}.js`、`lib/assets/registry.js`、`lib/market/{normalize,provider}.js`、`tests/asset-registry.test.mjs`（+ 相关测试契约）。
**只读实跑**（内存中，`FINHOT_STATE_DIR` 指向临时目录，运行后为空 → 证实零写入）：用真实 `extractEntities` / `groupEvents` / `resolveAsset` 跑 34 篇 seed 与 14 个事件。
**未修改**：任何文件（除本报告）。`git` 无仓库，改用 mtime + 内容核对。

---

## 2. Article `_assets` 当前行为（§四.1）

| 维度 | 结论 |
|---|---|
| 数据类型 | `string[]`（中文资产名数组） |
| 元素格式 | 取自 `lib/editorial.js` 的 **`ASSETS` 常量**（21 个词：黄金/白银/原油/铜/比特币/上证指数/深证成指/创业板指/科创50/沪深300/中证500/恒生指数/恒生科技/国企指数/道琼斯/纳斯达克/标普500/纳斯达克100/USD-CNY/EUR-USD/USD-JPY） |
| 来源 | `extractEntities()`：`ASSETS.filter(a => (title+content).includes(a))` —— **子串匹配**（`lib/editorial.js:70` 附近的 `ent.assets`） |
| 是否稳定 | **确定性**：同一文章文本 + 同一 `ASSETS` 常量 → 同一结果；`ASSETS` 常量变更则可能变化 |
| 是否可能重复 | **否**：对**固定词表**逐个 `filter`，每个名称至多出现一次 |
| 是否可能出现未知名称 | **否**（就当前实现而言）：结果必为 `ASSETS` 词表子集，不产生词表外名称 |
| 是否可能出现假阳性 | **是**（见 §8）：子串匹配会把复合词命中（如 `山东黄金` ⊃ `黄金`） |
| 是否可能为空 | **是**：常见（29/34 为空） |

**关键结构事实**：`_assets` **只含指数/商品/外汇类名称，不含任何公司名**（`ASSETS` 常量里没有公司）——即 `_assets` 与 `_companies` 在当前数据中**天然不相交**。

---

## 3. 34 篇 seed 实测（§四.2）

```
文章总数                      34
_assets 非空文章数             5      （a05, a20, a21, a29, a30）
不同资产名称数量               6
资产命中总次数                 8
未知资产名称数量               0      （全部落在 ASSETS 词表内）
```

| 资产名 | 命中次数 | 分布文章 |
|---|---|---|
| 上证指数 | 2 | a05, a29 |
| 黄金 | 2 | a20, a21 |
| 原油 | 1 | a20 |
| 创业板指 | 1 | a29 |
| 科创50 | 1 | a29 |
| 沪深300 | 1 | a30 |

> 未修改 `data/articles.json`（只读）。

---

## 4. Article → Registry 映射结果（§四.3）

对上述 **6 个不同名称**逐一调用 `resolveAsset()`（内存，只读）：

| 名称 | resolveAsset 结果 |
|---|---|
| 上证指数 | ✅ `resolved → sh-comp`（matchedBy=name） |
| 黄金 | ✅ `resolved → gold`（name） |
| 原油 | ✅ `resolved → wti`（name） |
| 创业板指 | ✅ `resolved → chinext`（name） |
| 科创50 | ✅ `resolved → star50`（name） |
| 沪深300 | ✅ `resolved → csi300`（name） |

**统计：resolved = 6，ambiguous = 0，null = 0**（文档中列出的全部 6 项均成功）。
**`山东黄金` 直接解析 = `null`**（Registry 不做子串识别，见 §8）。

---

## 5. Article Asset 不应直接覆盖原字段（§五）

### 5.1 `_assets` 的下游消费（真实代码）
| 位置 | 用法 |
|---|---|
| `lib/pipeline.js:52` / `lib/tasks.js:123` | **写入** `art._assets = ent.assets` |
| `lib/pipeline.js:114` | `toArticleView()` → `assets: a._assets`（**对外 API/前端视图**） |
| `lib/events.js:74,100` | **重新计算**（`extractEntities(m, ctx)`），**不读 `article._assets` 字段** |
| `lib/editorial.js` | `prefilter` / `buildWhy` / `buildInterpretation` / `_summary.relatedAssets` 使用 `ent.assets`（计算结果，非字段） |
| `public/app.js:71,161` | 渲染 **`event.assets`**（中文 pill），不读 `article._assets` |

**关键结论**：`event.assets` **不来自** `article._assets` 字段，而是 `buildEvent` 对成员文章**重新做 `extractEntities`** 后求并集（见 §6）。因此把 `_assets` 覆写成 assetId **既不会自动改进 events，又会让 `toArticleView.assets` 的语义突变**（前端/API 依赖中文名）。

### 5.2 建议（不实现）
- **保留 `article._assets` 原样**（中文名字符串，兼容旧数据与前端）。
- **新增派生结构**（如 `article._assetRefs` / `event.assetRefs`），仅在 **8.4** 由 Registry 生成，形如 `[{ raw, assetId, status }]`。
- **不持久化 assetId**：`_assets`/`_assetRefs` 均为**运行期派生**（与 `_summary`/`_score` 一样不落盘），因此：
  - **不产生数据迁移**；
  - **Registry 更新后历史数据自动重算**（下次运行时反映新 Registry），无需回填。
- **不要**把 `_assets` 直接改成 `["gold","sh-comp"]`：会破坏 API/前端语义，且与 `_companies` 的 `[{id,name}]` 风格不一致。

---

## 6. Event → Asset Registry（§六）

### 6.1 `event.assets` 的来源（真实代码）
`lib/events.js::buildEvent()`：
```js
for (const m of members) { const e = extractEntities(m, ctx); for (const a of e.assets) assets.add(a); }
...
assets: [...assets],   // 成员文章 extractEntities 结果的【并集】
```
→ **是「聚合多个 article 的 `extractEntities` 结果」，不是直接读 `article._assets` 字段**（二者内容当前等价，但计算路径不同）。

### 6.2 当前 `event.assets` 类型
实测 14 个事件中，`assets` 非空的仅 4 个，且**只出现 index 与 commodity**：
- **index**：上证指数、创业板指、科创50、沪深300
- **commodity**：黄金、原油
- **company**：0（companies 单独放在 `event.companies`）
- **theme**：0（`th:` 主题**不进** `assets`）
- **unknown**：0
- **duplicate**：无（用 `Set` 去重）

### 6.3 `event.id` 与 `event.key` 稳定性
```
ids : evt-1, evt-2, ..., evt-14
keys: th:降准, co:nvidia, th:出口管制, co:byd, co:catl, th:降息, co:cmbank,
      co:alibaba, co:tencent, cat:market, as:上证指数, as:沪深300, co:novo, in:ai
```
| 字段 | 稳定性 | 依据 |
|---|---|---|
| `event.id` = `evt-N` | ❌ **不稳定** | `groupEvents` 用 `Map` 插入序生成 `evt-${idx+1}`；**文章集合/顺序变化 → 编号漂移** |
| `event.key` | ✅ **稳定** | `eventKey()` 由「宏观主题 > 公司 id > 资产名 > 行业 id > 分类」**确定性派生**，只依赖文章内容与上下文 |

> **硬结论：Event × Market 的持久化关联不得使用 `evt-N` 作为唯一稳定键**；应使用 `event.key`（当前稳定），或未来另建稳定 `eventId`（本阶段不建）。

---

## 7. event.assets → assetId 映射结果（§七）

```
event 总数                     14
有 assets 的 event 数           4
成功解析 (resolved)             7
ambiguous                      0
null                           0
```

| event | key | assets | 映射结果 |
|---|---|---|---|
| evt-1 | `th:降准` | [上证指数] | 上证指数 → `sh-comp` |
| evt-6 | `th:降息` | [黄金, 原油] | 黄金 → `gold`；原油 → `wti` |
| evt-11 | `as:上证指数` | [上证指数, 创业板指, 科创50] | → `sh-comp`, `chinext`, `star50` |
| evt-12 | `as:沪深300` | [沪深300] | → `csi300` |

**逐条异常：无（0 ambiguous / 0 null）。**
**`th:` 不产生 Asset ✅**：`evt-1(th:降准)` 的资产来自 `assets` 字段（上证指数），**不来自 key**；`evt-3(th:出口管制)`/`evt-6(th:降息)` 主题本身也不被当作资产（`evt-6` 的资产仍是 黄金/原油）。

---

## 8. 山东黄金 假阳性风险（§八，重点）

**验证**：
- `resolveAsset("山东黄金")` → **`null`**（Registry 只做精确匹配，**不会**把它识别成商品）✅
- 但**上游** `extractEntities` 会对 a21 正文「山东黄金、赤峰黄金等标的跟涨」做**子串匹配**，命中 `ASSETS` 中的 `黄金` → 该文章 `_assets = ["黄金"]`。实测 a21 的 `黄金` 命中**正是**此来源（标题「金价新高站上2780 贵金属板块走强」不含"黄金"二字）。

**风险链**：
```
真实语义：山东黄金(股票)  ← 被 extractEntities 子串匹配 → "黄金"
Registry：resolveAsset("黄金") → gold（商品）
8.4 若直接 { _assets → assetId }：会把【金矿股】错误关联到【黄金商品】
```
**Registry 无法知道 `"黄金"` 来自「黄金商品」还是「山东黄金公司」** —— 字符串层面**丢失了来源上下文**。

**审计结论（仅建议，不修 editorial）**：
1. **会放大**：若 8.4 直接把 `_assets` 批量转 assetId 并写入关联，会把该假阳性固化。
2. **保留原始文本上下文**：关联记录必须同时保留 `raw`（原文命中字符串）与**生成它的文章 id**，使误关可追溯/可撤销。
3. **由 Association 层负责来源与置信度**：`raw → assetId` 的转换由 8.4 的关联层承担，并把 `matchedBy`、来源 articleId 一并记录；不做「沉默的批量替换」。
4. **只接受精确匹配**：Registry 已是 exact-only；8.4 也必须**只**用 `resolveAsset` 结果，**禁止**自行加 contains/fuzzy 补救。
5. **未来可让上游 Entity 类型参与**：若日后修 editorial（非 8.3/8.4 范围），应让 `extractEntities` 区分「公司实体」与「资产名」，从源头消除该假阳性。
6. **本阶段不修 editorial**（`lib/editorial.js` 禁改）。

---

## 9. Company 与 Asset 的边界（§九）

| 字段 | 形态 | 词表 |
|---|---|---|
| `article._companies` | `[{id,name}]` | `data/companies.json`（12 家） |
| `article._assets` | `[string]` | `editorial.ASSETS`（指数/商品/外汇，**无公司**） |
| `event.companies` | `[{id,name}]` | 同上 |
| `event.assets` | `[string]` | 同上 |

**结论：`英伟达` ≠ `NVDA`。** 应为：
```
Company Entity  nvidia  ──(companyId→assetId, 1:N)──►  Asset  nvidia / NVDA
```
实测 `getAssetsByCompany('nvidia') → [nvidia]`；`getAssetsByCompany('alibaba') → [alibaba-hk, alibaba-us]`。

**Alibaba 原则验证 ✅**：
- `resolveAsset('阿里巴巴')` → **`{status:'ambiguous', candidates:[alibaba-hk, alibaba-us]}`** ← **不自动选 HK/US**，与预期一致；
- 只有携带明确代码才可定位：`resolveAsset('09988') → alibaba-hk`、`resolveAsset('BABA') → alibaba-us` ✅。
- 当前数据中 `_assets` **从不包含公司名**，故「文章只识别出阿里巴巴」这一情形**今天不会由 `_assets` 触发**（Alibaba 只出现在 `_companies`/`text`）；但一旦未来把公司实体也接入资产关联，**必须保留 ambiguous，禁止默认市场**。

---

## 10. Event × Market 关联粒度（§十，核心）

| 方案 | 形态 | 评价 |
|---|---|---|
| **A** `eventKey → assetId` | 只存身份 | 缺行情；无法回答"事件前后市场表现" |
| **B** `eventKey → quote(值)` | 直接存数值 | ❌ **把 volatile 数值写进 identity**；换日/换源即需重写；无法多资产/多时点；重复存储 |
| **C** `eventKey → assetId → market snapshot` | **三层分离** | ✅ **推荐** |

**推荐方案 C 的分层职责**：
| 层 | 负责 | 载体 |
|---|---|---|
| 事件层 | 事件身份 | `eventKey`（稳定）+ 展示用 `evt-N` |
| 资产身份层 | 资产身份（不变量） | `assetId`（Registry） |
| 行情数据层 | 行情数值（会变） | `market snapshot`（`{symbol/name, value, change, changePct, timestamp, source}`） |

**方案 C 满足**：支持指数/商品/FX（Registry 已覆盖）；支持 company→asset **1:N**（alibaba）；未来真实行情 symbol 可无缝接入（snapshot 层）；**避免重复存储 quote**（同一快照可被多事件引用）；支持历史快照与**同一资产多时点**；便于日报按 `eventKey` 取行情展示。
> **核心原则：Event × Market 不得把当前 quote 数值写死进 Event/Asset 身份。**

---

## 11. 时间与快照边界（§十一）

| 数据 | 时间字段 | 现状 |
|---|---|---|
| `data/market.json` | 顶层**唯一** `updatedAt`（如 `2026-09-29T15:30:00+08:00`） | quote **无**逐条 timestamp；**无历史快照**（只有当前一份） |
| `event` | `firstSeen` / `lastUpdated` | 由成员文章 `publishedAt` 聚合 |
| `article` | `publishedAt` | 每篇一个 |

**三种时间的语义**：
- `eventTime`：事件发生/被报道的时间（`firstSeen`=最早，`lastUpdated`=最近）——**多篇聚合**，非单值。
- `snapshotAt`：**行情快照时间**（= `market.updatedAt`，8.2 会把它规范化为 ISO 并写入每个 quote 的 `timestamp`）。
- `article.publishedAt`：**文章级**时间。

**推荐规则（仅建议，8.4 再实现）**：
1. **关联时间用 `snapshotAt`（行情快照时间）**，因为要回答的是"事件发生时**市场处于什么状态**"。
2. **事件时间单独保留**（建议 `eventTime = event.firstSeen`，或同时记 `lastUpdated`），**不得与 `snapshotAt` 混为一个字段**。
3. **禁止**把 `article.publishedAt` 当行情时间。
4. 第一版**不做**「事件后 1h/4h/1d 收益」这类时间窗口归因（行情无历史、无逐条时间戳，无法支撑）——留待真实行情接入后。

---

## 12. 幂等 identity 建议（§十二）

| 候选字段 | 是否可入 identity | 理由 |
|---|---|---|
| `event.id` (`evt-N`) | ❌ **禁止** | 排序相关，漂移 |
| `event.key` | ✅ | 确定性派生，稳定 |
| `assetId` | ✅ | Registry 稳定 id |
| `snapshotAt` | ✅（作为"版本"） | 行情快照的时间身份；同一天多次拉取需以它区分/覆盖 |
| `quote.value/change` 等数值 | ❌ **禁止** | volatile，不该进 identity |
| `raw`（原文命中词） | ⚠️ 可作为溯源字段，**不入 identity** | 同一 assetId 可能有多种原始写法 |

**建议 identity**：`associationKey = eventKey + assetId + snapshotAt`
- 连续 `runPipeline()` ×3：同一 `eventKey+assetId+snapshotAt` → **幂等 upsert 覆盖**，不重复；
- 行情刷新（新 `snapshotAt`）→ **新增版本**而非改旧记录（或按策略保留 N 个快照）；
- 当前系统**尚不存在** `snapshotAt` 的持久化，故本阶段**不实现**，仅给出 identity 设计。

---

## 13. ambiguous / null 行为（§十）

| Resolver 状态 | 8.4 应如何处理 |
|---|---|
| `resolved` | **正常建立** asset 关联（记录 assetId） |
| `ambiguous` | **不建立资产关联**；但**保留可追踪状态**（如 `status:'ambiguous'` + `candidates`），供人工/后续消歧（例如文章若同时含 `09988`/`BABA` 则可消歧为确定 asset） |
| `null` | **不建立**；**不猜测**（不 fallback 到近似、不查公司、不联网） |

---

## 14. 数据结构建议（§十一，仅建议，不创建文件）

三种形态比较：

| 形态 | 优点 | 缺点 |
|---|---|---|
| ① `{eventKey, assetId, status}` | 最简、纯身份 | 无行情，需再 join |
| ② `{eventKey, assetId, status, market, snapshotAt, value, change, changePct}` | 单表可读 | **identity 与 snapshot 混在一行** → 行情刷新即产生"身份记录"膨胀 |
| ③ `{eventKey, assets:[{assetId,status}]}` | 事件内聚 | 仍把行情排除在外；与②相同问题 |

**推荐**：**身份与快照分离**（对应 §10 方案 C）
```
association(row):  { key, eventKey, assetId, raw, matchedBy, status, eventTime, snapshotAt, createdAt }
                   ↑ identity = eventKey + assetId + snapshotAt（幂等 upsert）
snapshot(row):     { snapshotAt, assetId, market, value, change, changePct, source }   // 可被多 association 引用
```
- **需要 association 表**（event × asset 关系 + 溯源）；
- **需要 snapshot 表**（行情数据，可复用）；
- **不要直接扩展 `event`**（会把行情数值污染进事件对象，破坏现有 `event` schema 与前端 `event.assets` 渲染）；
- **`event.assets` 保持中文名不变**（前端 pill 依赖）。

---

## 15. Step 8.4 输入 / 处理 / 输出契约（§十二）

**输入**
```
events[]            （含 eventKey、assets[]、companies[]、firstSeen/lastUpdated）
assets registry     （data/assets.json via lib/assets/registry.js）
market snapshot     （lib/market/provider.getMarketSnapshot()，8.2）
```

**中间处理**
```
event.assets[]  ──resolveAsset──►  { resolved | ambiguous | null }
                                        │
                    resolved ───────────┴──► assetId
                                        │
                          market lookup ┴──► snapshot[assetId]（按 name 匹配 quote；symbol 待 8.4+ 落地）
```

**输出（建议）**
```
{
  eventKey,
  assets: [ { raw, assetId|null, status:'resolved'|'ambiguous'|'null', candidates? } ],
  marketRefs: [ { assetId, snapshotAt, value, change, changePct, market } ],   // 可能为空
  eventTime, snapshotAt
}
```
**三态处理**：`resolved` → 建关联 + 取行情；`ambiguous` → 记录状态、**不取行情**；`null` → 忽略、不取行情、不猜测。

---

## 16. 测试要求执行情况（§十三）

本阶段**未新增测试文件、未修改既有测试**；仅运行**临时只读脚本**（不落盘、不留文件），验证：

| 项 | 期望 | 实测 |
|---|---|---|
| Article | 34 篇 seed | ✅ 34 |
| Event | 14 个 event | ✅ 14 |
| Asset Registry | 33 assets | ✅ 33 |
| Resolver | `黄金→gold`、`上证指数→sh-comp`、`NVDA→nvidia`、`09988→alibaba-hk`、`BABA→alibaba-us`、`不存在→null` | ✅ 全部符合 |
| Ambiguous | `阿里巴巴 → ambiguous` | ✅ `[alibaba-hk, alibaba-us]` |
| False positive | `山东黄金` 直接解析 = `null` | ✅ `null`（并记录上游 `extractEntities` 可能已产生 `"黄金"`） |

---

## 17. 结论汇总

1. **Article**：`_assets` 是**子串匹配**产生的中文名数组，**只含指数/商品/外汇**、无公司、无重复、可为空、**存在假阳性**。
2. **Article→Registry**：当前 6 个名称 **100% resolved**（0 ambiguous / 0 null）。
3. **Event**：`assets` 由**成员文章 `extractEntities` 并集**得到（非读 `_assets` 字段）；当前只含 index/commodity。
4. **Event→Registry**：4 个事件共 7 次映射 **全部 resolved**（0 ambiguous / 0 null）。
5. **Identity**：`event.id(evt-N)` **不稳定，禁止用作关联键**；`event.key` **稳定**。
6. **粒度**：推荐 **`eventKey → assetId → market snapshot`** 三层分离；**行情数值不得写进身份**。
7. **时间**：`eventTime` 与 `snapshotAt` **必须分开**；关联以 `snapshotAt` 为准。
8. **ambiguous**：不建关联、保留可追踪状态；**null**：不建、不猜。
9. **Alibaba**：1 Company → 2 Asset，**不自动选市场**，仅凭 `09988`/`BABA` 才可定位。
10. **山东黄金**：Registry 层安全（`null`），**风险在上游子串匹配**；8.4 必须保留 `raw` 溯源、只做 exact 匹配、由关联层承载置信度。

---

## 18. 风险与未决事项

| # | 风险/未决 | 说明 | 建议处置 |
|---|---|---|---|
| R1 | 子串假阳性放大 | `_assets` 已丢失来源；若 8.4 静默批量转换将固化错误 | 保留 `raw`+来源 articleId；association 层承担 |
| R2 | `event.assets` 覆盖范围窄 | 当前 10/14 事件无资产，且公司类事件（nvidia/byd…）**没有对应资产**（`_assets` 不含公司） | 8.4 需**另行**从 `event.companies`→Registry 取 asset（companyId→assetId），否则 nvidia 类事件永远没有行情 |
| R3 | 行情仅一份快照、无历史 | 无逐条 timestamp、无历史 | 8.4 只做"当前状态"关联；历史/窗口留待真实行情 |
| R4 | `_assets` 命中率低 | 34 篇仅 5 篇有资产 | 8.4 关联覆盖率会很低（预期内，非缺陷） |
| R5 | `as:` 事件键与资产名强耦合 | `eventKey='as:上证指数'` 直接内嵌中文名 | 可作为 8.4 的一条映射捷径，但**不应**作为唯一来源 |
| R6 | 未决：association/snapshot 是否落盘 | 涉及新状态文件命名与幂等 | 见 §14；**本阶段不创建** |
| R7 | 未决：`snapshotAt` 的取值口径 | `market.updatedAt` 是数据源时间，非采集时间 | 8.4 需明确（建议用 `updatedAt` 规范化后的 ISO） |

---

## 19. 生产代码是否修改

**否。** `lib/**`、`server.js`、`public/**`、`data/**`、`package.json`、既有 `tests/**` 全部零改动（mtime 未变）。
**唯一文档变更**：`docs/Step8.3.1-asset-registry-audit.md` 修正一处**事实性数字错误**（§2「6 篇非空」→ 实测 **5 篇非空 / 29 篇为空**；「6」实为去重后名称数）。该文件属文档，不含代码/数据。

## 20. 数据是否污染

**零污染**：只读实跑使用 `FINHOT_STATE_DIR` 临时目录，运行后**为空**；`data/**` mtime 未变；未创建任何 state/association/cache 文件。

## 21. 是否联网

**否**：仅读取本地文件，未发起任何 HTTP 请求。

## 22. 是否调用 AI

**否**：未调用 `callLLM`，未读写任何 `ai_*` 文件（`editorial` 被 import 但 `summarize` 从未执行）。

---

**停在 Step 8.3.3，等待验收；不进入 Step 8.4。**

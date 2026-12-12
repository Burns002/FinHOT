# FinHOT · 金融资讯站

> 基于开源项目 [AIHOT](https://github.com/KKKKhazix/AIHOT) 构建的金融资讯站。
> **FinHOT = AIHOT 采集与热点底座 + 金融行情 + 金融事件 + 公司/行业知识体系 + AI 金融信息整理。**

本仓库是一套**可直接运行的参考实现**：在无法克隆完整 AIHOT（含 Postgres / pg-boss / LLM Key）的环境下，它用零依赖 Node 复刻了 AIHOT 的核心管线与架构，并把金融场景的所有定制收敛到一套**与 AIHOT `industry/` 完全对齐的行业包**（`industry/finhot/`），该包可直接放进克隆的 AIHOT 仓库使用。

---

## 最终核心体验

用户进入网站后，可以快速回答三个问题：

- **现在市场怎么样？** —— 顶部行情条 + 市场页（A股/港股/美股/大宗/外汇，红涨绿跌）
- **今天发生了什么重要事情？** —— 今日金融热点（事件级热度排序）+ 财经日报
- **这些事与哪些公司、行业、资产有关？** —— 事件详情、公司专题、行业页、AI 搜索

---

## 架构（对齐 AIHOT）

AIHOT 的核心代码几乎不动，**行业定制全部在 `industry/`**。本实现遵循同一哲学：

```
采集(种子) → 去重 → 预筛 → 双次评分(5维+分级门槛) → 分类打标 → 实体抽取 → AI摘要
                                                                          ↓
                                    事件归组 → 事件级热度 → 事件综述 → 财经日报 → 公开读取层 → 网页/RSS/API
```

关键不变规则（来自 AIHOT `docs/architecture.md`）：

1. **单一公开读取层**：网页、API 都读 `公开读取层`（本实现的 `lib/pipeline.js` 产出的 `state`），各出口内容一致。
2. **页面不调模型**：读者看到的都是管线已算好的结果；模型只在管线（worker 角色）里调用。
3. **事实与 AI 解读分离**：摘要里“发生了什么/为什么重要”来自来源，“AI 解读”单独标识、明确非事实、不构成投资建议。
4. **事件级热度，而非文章数**：同源重复发文只计一个来源，避免虚假热度。
5. **来源可追溯**：每条精选都保留原始信源与时间。

---

## 目录结构

```
finhot/
├── server.js                 # 零依赖 Node HTTP 服务（API + 静态托管），启动即跑管线
├── package.json
├── lib/                      # 核心管线（可复用于真实 AIHOT 的 worker）
│   ├── store.js              # 加载种子数据 + 金融行业包
│   ├── dedup.js              # 去重（URL + 近重复）
│   ├── editorial.js          # 预筛 / 双次评分 / 分类 / 实体 / AI摘要
│   ├── events.js             # 确定性事件键归组 / 事件级热度 / 事件综述
│   ├── reports.js            # 财经日报
│   ├── providers.js          # 可插拔适配器：LLM / 行情（未配置时回退启发式）
│   └── pipeline.js           # 编排全链路 + 构建公开读取层与聚合视图
├── industry/finhot/          # ★ 金融行业包（对齐 AIHOT industry/，可直接迁移）
│   ├── site.json             # 站名、文案、MCP 前缀
│   ├── taxonomy.json         # 分类 / 标签 / 实体
│   ├── topics.json           # 主题（公司/方向/形态）
│   ├── sources.json          # 导入信源（AIHOT 格式，含 T1/T2/EXCLUDE 分级）
│   ├── selection.json        # 评分门槛、维度权重、热度公式
│   ├── features.json         # 特性开关（关闭 AIHOT 的模型榜/重置监控）
│   └── prompts/              # 金融行业 KnowHow 提示词（预筛/评分/摘要/归组/日报…）
├── data/                     # 种子数据（真实部署由采集系统替代）
│   ├── sources.json articles.json companies.json industries.json
│   └── market.json calendar.json financials.json
├── public/                   # 前端 SPA（原生 JS，无构建步骤）
│   ├── index.html app.css app.js
└── docs/calibration.md       # 评分门槛与信源校准说明
```

---

## 运行

```bash
cd finhot
npm start            # 等价于 node server.js
# 打开 http://localhost:3000
```

无外部依赖、无需数据库、无需 API Key 即可运行（演示数据已内置，LLM 未配置时摘要/归组使用确定性启发式，站点照常工作）。

可选：配置真实 LLM 后，摘要/归组/日报自动改用模型生成：

```bash
export LLM_BASE_URL=https://your-openai-compatible-endpoint
export LLM_API_KEY=sk-xxx
export LLM_MODEL=gpt-4o-mini
node server.js
```
或在 `.env` 中设置（与 AIHOT 一致：`LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL`）。

---

## 核心算法

### 1. 去重（`lib/dedup.js`）
URL 精确去重 + 标题/正文 4-gram Jaccard 近重复去重。

### 2. 预筛（`editorial.js`）
宽召回：命中金融信号词（中英文）或命中任何已知公司/行业/资产即视为金融范畴，否则剔除。

### 3. 双次评分（`editorial.js` + `selection.json`）
5 个维度加权（重要性 0.30 / 时效性 0.20 / 市场影响 0.25 / 稀缺性 0.15 / 可信度 0.10）× 内容类型权重，**两次独立评分取平均**，平均 ≥ 信源分级门槛才入选：

| 分级 | 含义 | 门槛 | 权重 |
|---|---|---|---|
| S | 官方一手 | 52 | 1.00 |
| A | 专业财经媒体 | 55 | 0.80 |
| B | 行业/机构媒体 | 58 | 0.50 |
| C | 社媒补充 | 82（仅作热度证据） | 0.30 |

> 门槛为财经场景初始值，需用 `gold` 样本校准（见 `docs/calibration.md`）。

### 4. 事件归组（`events.js`）
采用**确定性事件键**，避免跨主题误并：

```
公司 > 资产 > 宏观/政策主题(降准/降息/出口管制/…) > 行业 > 分类
```

同一事件的多源报道共享同一键聚合成一个金融事件。

### 5. 事件级热度（`events.js`）
```
hotness = 独立信源数 × Σ(信源权重) × 时间衰减 × (1+市场影响) × (1+增长率)
```
时间衰减半衰期 24h；同源多篇文章只计 1 个信源 —— 这是与“文章数级热度”最关键的差异。

### 6. AI 摘要（`editorial.js`）
产出结构化结果并**显式分离事实与解读**：

- 发生了什么（基于来源）
- 为什么重要
- 涉及领域 / 相关资产
- 关键事实（可追溯到来源）
- **AI 解读（单独标识，非事实，不构成投资建议）**

---

## 页面（V1 范围，对齐方案第十八章）

| 页面 | 路由 | 说明 |
|---|---|---|
| 首页 | `#/home` | 行情条 + 今日热点 + 最新精选 + 财经日报 + 行业热点 + 日历 |
| 资讯 | `#/news` | 宏观/市场/行业/公司 分类筛选 |
| 市场 | `#/market` | A股/港股/美股/大宗/外汇 行情（红涨绿跌） |
| 事件 | `#/events` `#/event/:id` | 事件列表 + 详情（概述/关键事实/相关资产行业/相关新闻/来源） |
| 公司 | `#/companies` `#/company/:id` | 公司列表 + 详情（简介/事件/新闻/财报） |
| 行业 | `#/industries` `#/industry/:id` | 行业详情（热度/事件/新闻/核心公司/产业链） |
| 搜索 | `#/search?q=` | 公司 / 事件 / 资讯 一站式搜索 |
| 自选 | `#/watchlist` | 本地存储关注的公司与行业，聚合相关事件与资讯 |
| 后台 | `#/admin` | 信源 / 内容 / 事件 / AI 评分 管理视图 |

> 按方案第十九章，暂未实现：社交/评论、复杂社区、证券交易、自动荐股、复杂量化、用户等级、付费会员。

---

## 接入真实数据（生产路径）

1. **信源**：把 `data/articles.json` 的采集替换为 AIHOT 采集系统（RSS / 网页 / JSON / 官方公告 / 公众号 / 外部推送）。本实现的 `industry/finhot/sources.json` 已是 AIHOT 导入格式。
2. **行情**：替换 `lib/providers.js` 的 `fetchMarketSnapshot` 为交易所/行情商 API（注意授权与频率）。
3. **LLM**：设置 `LLM_*` 环境变量，摘要/归组/日报自动走 `industry/finhot/prompts/` 中的金融 KnowHow。
4. **存储**：生产建议用 AIHOT 原生的 **PostgreSQL + pg-boss**（本参考实现用内存/JSON 以便零依赖运行）。

---

## 迁移到真正的 AIHOT

`industry/finhot/` 即为 AIHOT 的 `industry/` 行业包，字段命名与 AIHOT 一致：

```bash
git clone https://github.com/KKKKhazix/AIHOT
cp -r industry/finhot <AIHOT>/industry/finhot
cd <AIHOT> && npm install && cp .env.example .env   # 填写 LLM_* 与 DATABASE_URL
npm run typecheck && node scripts/smoke.ts
```

业务代码（apps/api、apps/worker、apps/web、packages/backend）无需改动，FinHOT 即作为“金融”行业站运行，复用其采集、去重、双次评分、事件聚簇、热点计算、AI 写作、日报、搜索与后台等全部能力。

---

## 许可

代码采用 MIT 许可证（与 AIHOT 一致）。AIHOT 名称与 Logo 不在许可范围内；金融事实来自公开信源，AI 解读仅供参考，不构成投资建议。

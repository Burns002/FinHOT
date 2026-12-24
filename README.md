# FinHOT · 极简依赖的个人金融资讯与行情聚合系统

> 受开源项目 [KKKKhazix/AIHOT](https://github.com/KKKKhazix/AIHOT) 的内容管线与行业包设计启发并独立工程化实现：在**无 Web 框架、无前端构建链、无外部数据库**的轻量 Node.js（ESM）架构下，跑通「多源财经采集 → 近重复去重 → 五维双次 / AI 双层评分 → 事件聚合与热度衰减 → 三源实时行情融合 → 定时日报、自选简报与多渠道告警」全链路。

`Node.js >= 20.12` · `仅 1 个轻量运行时依赖 (fast-xml-parser)` · `RSS/JSON 实时采集 + 三源行情` · `LLM 预算熔断与幂等回执` · `Liquid Glass UI` · `MIT`

![FinHOT 首页预览](./docs/images/home.png)

---

## 为什么做这个改造（工程取舍与我的核心工作）

原版 AIHOT 面向多行业、多租户生产环境，依赖 PostgreSQL、pg-boss 与多应用 Monorepo；在个人单机部署场景下，运维与冷启动成本偏高。本项目在保留其核心内容治理思想与 `industry/` 行业包契约的前提下，完成了以下独立设计与工程落地：

* **极简依赖与即开即用架构**：使用原生 `node:http` 提供 API 与静态托管、原生 HTML/CSS/JS 构建支持浅/深色主题与 SDF 光学折射动效的 Liquid Glass 前端、本地 JSON/JSONL 实现状态持久化。全仓仅保留 `fast-xml-parser` 1 个轻量依赖（用于 RSS/Atom 与 ECB 汇率 XML 解析，避免脆弱正则），无需数据库与 API Key 即可一键启动。
* **多源真实财经采集与自适应调度**：移植并落地 RSS/Atom（支持 ETag / Last-Modified 304 条件请求）与 JSON List 采集器，内置 **6 个已启用真实财经源**（美联储 Fed、美国 SEC、欧洲央行 ECB、CNBC Finance、东方财富 7×24 快讯、华尔街见闻 7×24 快讯）及凭证脱敏；实现基于最近 7 天日均新增量的**规则型自适应采集间隔**（15–180 分钟动态分桶）。
* **三源行情引擎与逐资产降级诊断**：接入**东方财富**（A 股/港股/美股指数与核心个股）、**CFETS**（USD/CNY 官方中间价）、**ECB**（EUR/USD 直取 + 同日期节点交叉计算 USD/JPY 并显式标注 `method='cross'`）。严格区分抓取时间（`fetchedAt`）与业务时间（`timestamp`）、可用性（`FRESH / STALE / UNAVAILABLE`）与新鲜度（`freshness`）；单源故障隔离，缺失资产**逐 Quote 回退至最近一次已知有效值（Last Known）**，绝不伪造价格。
* **LLM 安全阀与事实/解读显式分离**：所有模型请求统一经 `callLLM` 单出口，内置 **Asia/Shanghai 自然日预算闸门**（默认 20 万 tokens / \$0.50 + 单进程在途预留）、**SHA-256 幂等回执缓存**、30s 超时与有限重试；摘要强制拆分「来源事实」与「AI 解读」，避免模型幻觉污染原始信息。
* **自动化闭环与可观测性**：内置基于 `Intl` 显式 `Asia/Shanghai` 时区的每日 08:00 财经日报、08:05 个人自选简报（带日报依赖等待与当日有限重试）、Telegram / 企业微信 / Email 零依赖统一推送（幂等去重 + 失败按 `runId` 重试）以及 6 维故障告警。

---

## 核心能力与降级兜底矩阵

| 能力域 | 实时 / 生产能力 | 离线 / 故障降级兜底 |
| --- | --- | --- |
| **多源财经采集** | 6 个已启用真实源（Fed / SEC / ECB / CNBC / 东方财富快讯 / 华尔街见闻快讯），支持自适应间隔与单源手采 | 默认关闭自动外网采集，零配置以内置种子数据冷启动；单源失败写入 `retryAt` 冷却，不影响其他信源与站点展示 |
| **全球市场行情** | 东方财富 + CFETS + ECB 每 15 分钟自动刷新（启动不阻塞首屏），支持后台一键手刷与快照质量诊断 | 单 Provider 失败隔离；缺失资产逐 Quote 回退至 Last Known；无快照时优雅回退 `data/market.json` 静态种子并诚实标注；无可靠免费源的商品直接标 `UNAVAILABLE` |
| **AI 摘要与评分** | OpenAI 兼容接口驱动结构化摘要（`title/summary/tags/keyFacts`）与 AI 双层评分（`Content × 0.45 + Impact × 0.55`） | 未配置密钥、触发 `MODEL_CALLS_ENABLED=false`、超时/5xx 重试失败、JSON 校验失败或触达每日预算上限时，均按字段或整体无感回退启发式实现 |
| **定时日报与个人简报** | 每天 08:00 自动归档财经日报、08:05 基于后端持久化自选列表生成个人简报（含错过补跑与单日幂等） | 08:05 日报未落盘时按 2s 探测等待（5 分钟预算）+ 当日有限重试，绝不拿昨日日报冒充；空自选明确标 `NO_PERSONALIZATION_DATA` |
| **推送与故障告警** | 原生 `fetch` 支持 Telegram / 企业微信群机器人 / Email Webhook，覆盖日报、简报、重大事件与 6 维故障告警 | 未配置渠道安全跳过不报错；推送按 `(channel, dedupKey)` 幂等防重，失败记录落盘支持后台单条重试；告警按上海自然日去重 |

---

## 系统架构与数据流

```mermaid
flowchart LR
    A["多源输入<br/>RSS / JSON 快讯 / 种子"] --> B["两阶段去重<br/>URL + 3/4-gram Jaccard"]
    B --> C["宽召回预筛 & 实体抽取<br/>公司 / 行业 / 资产"]
    C --> D["双次评分 & AI 结构化<br/>5维门槛 + LLM 安全阀"]
    D --> E["确定性事件归组<br/>24h 半衰期事件热度"]
    M["三源实时行情<br/>东方财富 / CFETS / ECB"] --> M2["逐 Quote Last Known<br/>质量诊断 & 投影"]
    E --> P["单一公开读取层<br/>pipeline state"]
    M2 --> P
    P --> U["Liquid Glass Web SPA<br/>首页 / 行情 / 事件 / 自选 / 后台"]
    P --> R["08:00 财经日报<br/>08:05 个人简报"]
    R --> N["统一推送 & 6 维故障告警<br/>Telegram / 企微 / Email"]
```

### 模块边界：复用的理念契约 vs 独立实现的工程模块

* **借鉴与兼容上游 AIHOT**：单出口公开读取层原则、页面零模型调用原则、事件级热度思想，以及与上游 `industry/` 字段规范完全对齐的金融行业包（`industry/finhot/`）。
* **独立设计与实现的模块**：极简 HTTP 服务与原子状态持久层（`server.js`、`lib/persist.js`、`lib/env.js`）、自适应信源采集调度（`lib/sources/*`、`lib/source-scheduler.js`、`lib/adaptive-intervals.js`）、三源行情与质量诊断体系（`lib/market/*`、`lib/assets/*`）、LLM 预算闸门与幂等回执（`lib/providers.js`）、AI 双层评分（`lib/editorial.js`）、后端自选与个人简报调度（`lib/watchlist/*`、`lib/digest/*`）、统一推送与 6 维告警（`lib/notify.js`、`lib/alerts.js`）以及 Liquid Glass 原生前端（`public/*`）。

### 关键架构约束

1. **单一公开读取层**：页面、公开 API 与日报统一消费 `lib/pipeline.js` 产出的 `state`，保证多端数据一致；管理/观测接口（`/api/admin/*`、`/api/watchlist`）在管线 `rebuild()` 之前分发，访问监控状态不会阻塞触发全量重算。
2. **页面零模型调用**：LLM 仅在异步管线阶段触发，且同一 `(articleId, operation, model, promptVersion)` 命中回执直接复用，避免重复计费与页面阻塞。
3. **事件级热度防刷屏**：同一信源对同一事件的连续发文只计 1 个独立信源；C 级社媒默认 `participationMode = hot_signal`，仅作热度辅助证据，不进入公开新闻列表。
4. **事实与解读分离、质量诚实透明**：摘要显式区分来源事实与 AI 解读；行情接口通过独立的 `marketQuality` 通道向前端与日报透出降级/陈旧/不可用状态，不向终端泄露内部 Provider 细节或密钥。

---

## 核心算法设计

### 1. 两阶段去重（[`lib/dedup.js`](./lib/dedup.js)）
先做 URL 精确去重，再做文本归一化后的 n-gram Jaccard 相似度检测：**同信源标题 3-gram 相似度 `> 0.6`**（抑制单媒体改稿连发）或 **跨信源标题+正文 4-gram 相似度 `> 0.82`**（合并通稿转载）即剔除重复项。

### 2. 五维双次评分与 AI 双层评分（[`lib/editorial.js`](./lib/editorial.js)）
* **基线五维双次评分**：按重要性（`0.30`）、市场影响（`0.25`）、时效性（`0.20`）、稀缺性（`0.15`）、可信度（`0.10`）加权并乘以内容类型系数（政策 `1.2` / 财报 `1.15` / 行情异动 `1.0` / 事件 `1.0` / 分析 `0.9` / 社媒 `0.5`），两次独立评分取均值后对照信源分级门槛入选：

| 分级 | 信源定位 | 入选门槛 | 热度权重 | 参与方式 |
| --- | --- | --- | --- | --- |
| **S** | 官方一手（央行 / 统计局 / 交易所 / Fed / SEC / ECB / 公司 IR） | 52 | 1.00 | `editorial` |
| **A** | 专业财经媒体（东方财富快讯 / 华尔街见闻 / CNBC / Reuters 等） | 55 | 0.80 | `editorial` |
| **B** | 行业与机构媒体 | 58 | 0.50 | `editorial` |
| **C** | 社媒补充（降权） | 82 | 0.30 | `hot_signal`（仅作热度证据） |

* **AI 双层评分增强（启用 LLM 时）**：独立执行 `operation='score'`，模型仅对内容质量（`Content Score`，5 项子维度满分 100）与潜在影响（`Impact Score`，5 项子维度满分 100）分别打分，由代码严格校验分值合法性并计算最终得分 $\text{Final} = 0.45 \times \text{Content} + 0.55 \times \text{Impact}$，避免模型直出总分飘移；任一字段越界或超时均自动回退启发式分数。阈值校准流程见 [`docs/calibration.md`](./docs/calibration.md)。

### 3. 确定性事件归组（[`lib/events.js`](./lib/events.js)）
按优先级 **`宏观/政策主题（含中英文跨语言主题映射） > 公司 > 资产 > 行业 > 分类`** 计算确定性事件键，将多源报道聚合为独立金融事件。相比黑盒向量聚类，在无模型或降级运行时仍保持可解释、零跨主题误并。

### 4. 事件级热度模型（[`lib/events.js`](./lib/events.js)）
以独立信源而非文章数衡量事件重要性，时间衰减半衰期 $T_{1/2} = 24\text{h}$（下限 $0.25$）：

$$
\text{hotness} = N_{\text{sources}} \times \left(\sum_{s \in S} w_s\right) \times \max\left(0.25,\ 0.5^{\Delta t / 24\text{h}}\right) \times (1 + I_{\text{market}}) \times (1 + g_{24\text{h}})
$$

其中 $N_{\text{sources}}$ 为去重后的独立信源数，$w_s$ 为信源分级权重，$\Delta t$ 为距最近更新的小时数，$I_{\text{market}} \in [0, 1]$ 为事件内最大市场影响分，$g_{24\text{h}} = 0.5 \times (\text{近 24h 报道数} / \text{总报道数})$ 为时效增速系数。

### 5. 事实与 AI 解读显式分离
所有精选文章的结构化输出均明确拆分「发生了什么 / 为什么重要 / 关键事实（追溯原文）」与独立标识的「【AI 解读，非事实】」，系统提示词严禁补充原文外数字、预测涨跌或输出投资建议。

---

## 界面预览

| 事件聚合详情与事实 / AI 解读分离 | 多市场实时行情与质量标注 |
| :---: | :---: |
| ![事件详情与事实解读分离](./docs/images/event-detail.png) | ![全球市场行情](./docs/images/market.png) |

<p align="center">
  <img src="./docs/images/automation.png" alt="自动化调度、行情刷新与预算告警监控台" width="96%" />
  <br />
  <sub>自动化调度中心：08:00 财经日报、15 分钟行情刷新质量观测、LLM 每日预算熔断、推送与 6 维故障告警</sub>
</p>

| 模块分组 | 页面入口 | 核心体验 |
| --- | --- | --- |
| **热点与资讯** | `#/home` · `#/news` · `#/events` · `#/event/:id` | 顶部行情条、今日事件级热点、分类精选资讯、事件详情（关键事实 + 原始来源 + AI 解读分离） |
| **行情与实体图谱** | `#/market` · `#/companies` · `#/industries` · `#/search` | A/港/美/外汇行情（红涨绿跌与质量标识）、公司财报与动态、行业产业链热度、一站式检索 |
| **自选与日报** | `#/watchlist` · `#/daily` | 后端持久化关注公司/行业、个人每日简报一键生成与定时归档、按上海自然日浏览历史财经日报 |
| **管理与自动化** | `#/admin` · `#/admin/automation` | 信源/内容/事件/评分明细审计；调度启停、行情手动刷新、LLM 预算监控、推送测试与告警确认 |

---

## 快速启动与模式切换

> 环境要求：**Node.js >= 20.12**（内置 `node:util` `parseEnv` 零依赖解析 `.env`）。

### 1. 零配置演示模式（推荐首次体验，无需数据库与 API Key）

```bash
git clone https://github.com/Burns002/FinHOT.git
cd FinHOT
npm install
npm start
# 打开 http://localhost:3000
```

* 无 `.env` 时使用内置种子数据完成首屏渲染，LLM 未配置自动走确定性启发式摘要与评分。
* `FINHOT_SOURCE_SCHEDULER` 默认关闭（避免未配置环境外网刷错）；`FINHOT_MARKET_SCHEDULER` 默认开启且启动不阻塞（首次自动刷新排在 15 分钟后，可在 `#/admin/automation` 点击「立即刷新」体验真实行情）。
* 如需纯离线运行，启动时设置 `FINHOT_MARKET_SCHEDULER=0` 即可。

### 2. 实时采集、LLM 与推送模式（生产路径）

```bash
cp .env.example .env
# 编辑 .env，按需开启自动信源采集、填写 OpenAI 兼容接口或推送渠道凭据
npm start
```

| 环境变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `PORT` | 否 | `3000` | HTTP 服务监听端口 |
| `FINHOT_STATE_DIR` | 否 | `./data/state` | 运行时状态持久化目录（采集库、行情快照、自选、日报、告警等） |
| `FINHOT_SOURCE_SCHEDULER` | 否 | 未开启 | 设为 `1` 时随服务自动启动周期信源采集（亦可在后台按需启停） |
| `FINHOT_MARKET_SCHEDULER` | 否 | 开启 | 设为 `0` 关闭定时行情刷新；间隔可通过 `FINHOT_MARKET_REFRESH_MINUTES` 调整（默认 15 分钟） |
| `LLM_BASE_URL` / `LLM_API_KEY` | 否 | 空（启发式） | OpenAI 兼容 API 地址与密钥；留空自动降级启发式 |
| `LLM_MODEL` | 否 | `gpt-4o-mini` | 模型名称（兼容 DeepSeek / OpenAI / 各类兼容网关） |
| `MODEL_CALLS_ENABLED` | 否 | `true` | 全局 LLM 熔断开关，设为 `false` 立即切回启发式 |
| `LLM_PRICE_IN_1M` / `LLM_PRICE_OUT_1M` | 否 | 空 | 可选输入/输出单价（美元 / 百万 tokens），用于每日美元预算精确计费 |
| `NOTIFY_TELEGRAM_BOT_TOKEN` / `NOTIFY_TELEGRAM_CHAT_ID` | 否 | 空 | Telegram Bot 推送凭据（仅读环境变量，绝不落盘或回传前端） |
| `NOTIFY_WECHAT_WEBHOOK` | 否 | 空 | 企业微信群机器人 Webhook |
| `NOTIFY_EMAIL_WEBHOOK` / `NOTIFY_EMAIL_FROM` / `NOTIFY_EMAIL_TO` | 否 | 空 | HTTP 邮件推送接口（兼容 Resend 等）及可选 `NOTIFY_EMAIL_API_KEY` |
| `NOTIFY_DAILY_REPORT` / `NOTIFY_PERSONAL_DIGEST` / `NOTIFY_BREAKING_NEWS` | 否 | `true` | 场景级推送开关；重大事件阈值可由 `BREAKING_NEWS_MIN_HOTNESS`（60）/ `BREAKING_NEWS_MIN_SCORE`（82）调整 |
| `ALERTS_ENABLED` / `ALERT_FAIL_THRESHOLD` | 否 | `true` / `2` | 失败告警开关及连续失败触发阈值 |

---

## 测试验证与工程边界

仓库 `tests/` 目录共包含 **46 个独立自动化测试文件**（覆盖采集器、去重与自适应间隔、AI 预算/摘要/双层评分、三源行情/新鲜度/质量诊断、自选持久化、个人简报、推送与告警）。

```bash
# 运行核心回归套件（25 个环境无关套件，在干净克隆与本地运行态均可稳定全绿）
npm test

# 独立执行内容管线并输出去重 / 入选 / 事件热度统计
npm run pipeline

# 按需运行单模块专项测试（使用独立临时 FINHOT_STATE_DIR 隔离运行）
node tests/ai-budget.test.mjs
node tests/market-refresh.test.mjs
```

### 已知工程边界

* **单机轻量定位**：任务锁、采集锁、行情刷新锁与 AI 在途预算均为**单进程内存锁 + 本地 JSON/JSONL 原子写**，无用户鉴权与多实例分布式锁，面向个人自部署使用；团队/多实例部署可通过 `industry/finhot/` 平滑迁移至上游 AIHOT（PostgreSQL + pg-boss）。
* **大宗商品行情**：当前仅接入经实测验证的免 Key 公开源（东方财富 / CFETS / ECB），大宗商品（黄金/白银/原油/铜）在实时快照中明确标记为 `UNAVAILABLE` 而非伪造报价，待接入稳定授权数据源后即可无缝扩展。

---

<details>
<summary>目录结构与上游 AIHOT 行业包兼容说明（点击展开）</summary>

### 精简目录结构

```text
FinHOT/
├── server.js                 # 原生 node:http 服务（公开 API + 管理观测 API + 静态 SPA 托管）
├── package.json              # 仅 1 个轻量依赖 fast-xml-parser
├── .env.example              # 完整环境变量配置模板
├── scripts/
│   └── test.mjs              # 零依赖核心回归测试运行器
├── lib/
│   ├── pipeline.js           # 内容管线编排与单一公开读取层
│   ├── dedup.js              # URL + 3/4-gram Jaccard 两阶段去重
│   ├── editorial.js          # 预筛 / 分类 / 实体 / 五维双次评分 / AI 结构化与双层评分
│   ├── events.js             # 确定性事件归组与 24h 半衰期事件热度模型
│   ├── providers.js          # callLLM 统一出口（预算闸门 / 幂等回执 / 超时重试）
│   ├── sources/              # RSS/Atom 与 JSON List 采集器、配置注册与凭证脱敏
│   ├── market/               # 三源行情（东方财富/CFETS/ECB）、Last Known 回退、新鲜度与质量诊断
│   ├── assets/               # 金融资产注册表与实体关联
│   ├── watchlist/ & digest/  # 后端自选持久化与每日 08:05 个人简报调度
│   ├── notify.js & alerts.js # Telegram/企微/Email 统一推送与 6 维故障告警
│   └── persist.js / scheduler.js / source-scheduler.js / adaptive-intervals.js
├── industry/finhot/          # 与上游 AIHOT industry/ 对齐的金融行业包（配置 + 7 份金融提示词）
├── data/                     # 内置种子数据与 23 个分级金融信源定义（data/state/ 已 gitignore）
├── public/                   # 无构建原生 SPA（Liquid Glass 样式、SDF 折射、主题切换）
├── docs/                     # 评分校准说明（calibration.md）、界面截图（images/）与阶段审计记录
└── tests/                    # 46 个模块与集成测试套件
```

### 迁移到上游 AIHOT（PostgreSQL + pg-boss 生产底座）

`industry/finhot/` 与上游 AIHOT 的 `industry/` 规范完全对齐，可直接复用上游采集、Worker、Web 与数据库底座：

```bash
git clone https://github.com/KKKKhazix/AIHOT
cp -r industry/finhot <AIHOT>/industry/finhot
cd <AIHOT> && npm install && cp .env.example .env   # 填写 LLM_* 与 DATABASE_URL
npm run typecheck && node scripts/smoke.ts
```

</details>

---

## 致谢与开源协议

* 本项目管线理念与行业包契约参考自开源项目 [KKKKhazix/AIHOT](https://github.com/KKKKhazix/AIHOT)，特此致谢。AIHOT 名称与 Logo 不在本项目许可范围内。
* 代码采用 **MIT 协议**开源，详见根目录 [`LICENSE`](./LICENSE)。
* 金融资讯来自公开信源，AI 解读仅供信息整理参考，不构成任何投资建议。

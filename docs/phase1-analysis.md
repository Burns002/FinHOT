# FinHOT 自动化系统 — 第一阶段分析（仅分析，暂不修改代码）

> 依据《FinHOT_自动化系统开发规格》第二十三、二十六条：**先完整分析，不修改任何代码，输出差异分析与实施计划，等待确认后再进入第二阶段。**
> 本文档即第一阶段的唯一交付物。

---

## 0. 方法与环境约束说明

- **本环境无法克隆 AIHOT 仓库**（git/curl 的 TLS 被拦截，仅 WebFetch 可访问外网）。因此 AIHOT 的能力判断来自其官方 `architecture.md` / `AGENTS.md`（已通过 WebFetch 获取）。
- **FinHOT 是 AIHOT 架构的零依赖 Node 复刻**：行业定制全部收敛在 `industry/finhot/`，业务管线在 `lib/`，单一公开读取层在 `server.js`。本文档以 FinHOT 当前真实代码（已逐文件核对）为基线做差异分析。
- 若你后续把 `industry/finhot/` 直接 `cp` 进克隆的 AIHOT 仓库，本文档的"模块映射"可 1:1 对应到 `packages/backend/` 的真实位置。

---

## 1. AIHOT 真实已有的自动化能力（来自官方文档）

| 能力 | AIHOT 真实实现位置 | 说明 |
|---|---|---|
| 采集调度 | `packages/backend/src/sources/collect.ts` | 六种信源(RSS/网页/JSON/X/公众号/外部推送)，频率按产出自动调整 |
| 入库判重清洗 | `packages/backend/src/content/` | 资料入库、判重、正文提取清洗 |
| 判断与写作（预筛/双评分/标题摘要/结构化） | `packages/backend/src/editorial/analyze.ts` + `prompts.ts` + `models.ts` | 双次独立评分；中文标题/摘要/标签；事实与解读分离 |
| 事件归组 / 热度 / 综述 | `packages/backend/src/events/` | 同事件多源聚合，事件级热度 |
| 公开读取层 | `packages/backend/src/publication/` | **单一出口**，网页/RSS/API/MCP/站点地图均读此 |
| 日报/周报/月报 | `packages/backend/src/reports/` | 每天 08:00 日报，周一/每月1日周/月报 |
| 定时任务队列 | `apps/worker/` + **pg-boss** | worker 进程跑 pg-boss 队列与定时任务 |
| 付费请求回执（幂等） | `packages/backend/src/providers/receipts.ts` | 重启/重试复用已付费结果，不重复花钱 |
| 预算熔断 | `packages/backend/src/providers/` | 每服务每分钟/小时/天上限，超限暂停 |
| 推送 | `packages/backend/src/notify/` | 当前为**飞书(Feishu)** |
| 告警/备份/清理 | `packages/backend/src/operations/` | 告警、备份、清理、IndexNow |
| 后台 | `packages/backend/src/admin/` | 信源管理、内容诊断、运行记录与告警、预算熔断 |
| 不变规则 | 架构文档 | 单一公开层、页面不调模型、旧文(48h+)归档不刷屏、来源可追溯、公开匿名 |

**结论**：规格里绝大多数"复用"项，AIHOT 确实有对应实现。FinHOT 已复刻其中的**管线逻辑与网站**，但**没有 worker/调度/日志/推送/预算/告警**这一整套自动化外壳。

---

## 2. FinHOT 当前已有能力（已核对代码）

| 模块 | 文件 | 已实现 |
|---|---|---|
| 采集(种子) | `data/*.json` + `lib/store.js` | ✅ 34 篇种子文章、信源/公司/行业/行情/日历/财报 |
| 去重 | `lib/dedup.js` | ✅ URL/标题/内容相似去重 |
| 预筛 / 分类 / 实体 / 双评分 / 摘要 | `lib/editorial.js` | ✅ 5 维双评分 + 信源分级门槛；分类(14 类)；实体抽取；事实/解读分离摘要 |
| 事件归组 / 热度 | `lib/events.js` | ✅ 确定性事件键归组；事件级热度(独立信源数/等级/时间衰减) |
| 财经日报 | `lib/reports.js` | ✅ `buildDailyReport()` 生成单份日报对象（内存，无持久化/无历史/无 FAILED 状态） |
| 行情(种子) | `data/market.json` + `lib/providers.js` | ✅ 多指数/商品/外汇种子；可插拔行情适配器（默认回退种子） |
| LLM 适配器 | `lib/providers.js` | ✅ 可选 `LLM_*` 环境变量；未配置回退启发式 |
| 公开读取层 + REST API | `server.js` | ✅ home/news/market/events/companies/industries/search/calendar/financials + 后台 sources/content/events/scores |
| 前端 SPA | `public/*` | ✅ 首页/资讯/市场/事件/公司/行业/搜索/自选/后台 |

**关键缺口（当前完全没有）**：调度器、任务状态、运行日志、失败告警、推送层、个人简报、行情自动刷新与开闭市、历史日报、预算计量、幂等锁/断点恢复、自动化后台页。

---

## 3. 现有能力 vs 需要新增能力（差异表）

| 规格要求（章节） | AIHOT 已有 | FinHOT 现状 | 缺口等级 |
|---|---|---|---|
| 三、任务调度(enabled/schedule/tz/lastRunAt/nextRunAt/status/duration/success/failure/retry/error) | worker + pg-boss | ❌ 无调度器 | **高** |
| 二、总流程可自动/手动/单步重跑/失败重试/日志/告警 | worker + operations | ❌ 仅 `POST /api/admin/refresh` 全量重建 | **高** |
| 四、8+ 个自动化任务(source_ingest…heat_calculation) | sources/content/editorial/events | ⚠️ 管线函数存在但无任务封装 | **高** |
| 八、行情自动更新(A股/港股/美股/商品/外汇) | collect + providers | ⚠️ 仅静态种子，无定时刷新 | **高** |
| 九、开闭市逻辑(时区/周末/节假日) | —（需新建） | ❌ 无 | **中** |
| 十、每日 08:00 日报(分节) | reports | ⚠️ 能生成但无定时/无持久化 | **高** |
| 十一、日报失败重试/FAILED/重生成 | operations | ❌ 无 | **高** |
| 十二、个人每日简报(自选股票/公司/行业/资产/主题) | —（需新建） | ❌ 无 | **中** |
| 十三、统一 Notification(Telegram/Email/企业微信)+开关 | notify(飞书) | ❌ 无推送层 | **高** |
| 十四、重大事件 Breaking News 推送+阈值 | notify + editorial | ❌ 无 | **中** |
| 十五、历史日报(按日期/不覆盖) | reports 持久化 | ❌ 无 | **中** |
| 十六、自动化后台 /admin/automation | admin | ❌ 仅基础后台 | **高** |
| 十七、运行日志(10 字段/筛选)+失败告警 | operations + DB 表 | ❌ 无 | **高** |
| 十八、幂等/任务锁/断点恢复 | receipts + worker | ❌ 无 | **高** |
| 十九、AI 成本计量+预算熔断 | providers 预算 | ❌ 无计量 | **中** |
| 二十一、UTC 存储/Asia/Shanghai 显示 | — | ⚠️ 仅单时区本地时间 | **低** |
| 二十二、10 项测试 | tests | ❌ 无 | **中** |
| 五/六、金融分类(14 类)/AI 内容规范 | taxonomy + editorial | ✅ 已对齐 | 无 |
| 七、事件聚簇与热点(独立信源/等级/衰减/新/进展/相关性) | events | ✅ 已对齐 | 无 |

---

## 4. 可直接复用模块（不重造）

**FinHOT 内可直接复用（核心算法已验证通过 34 篇种子 → 14 事件）：**

| 复用对象 | 位置 | 复用于 |
|---|---|---|
| 双评分 + 信源分级门槛 | `lib/editorial.js: scoreArticle` | ai_screen / ai_score 任务 |
| 分类(14 类) + 金融分类法 | `lib/editorial.js: classify` + `industry/finhot/taxonomy.json` | ai_screen |
| 实体识别(公司/代码/指数/行业/央行/指标/商品/货币/政策) | `lib/editorial.js: extractEntities` | entity_recognition |
| 事实/解读分离摘要 | `lib/editorial.js: summarize` + `industry/finhot/prompts/*` | content_write |
| 事件键归组 + 热度 | `lib/events.js: groupEvents / computeHotness` | event_cluster / heat_calculation |
| 财经日报分节生成 | `lib/reports.js: buildDailyReport` | daily_report（加持久化/重试） |
| 行情数据模型 + 适配器 | `lib/providers.js` | market_update（加定时拉取） |
| 公开读取层 | `server.js` 各 `/api/*` | 所有新页面/API 统一从此读 |

**对应 AIHOT 真实模块（若迁移）：** `editorial/analyze.ts`、`events/`、`reports/`、`providers/`、`notify/`、`operations/`、`admin/`、`apps/worker/`。

---

## 5. 需要修改的模块

| 文件 | 修改内容 | 关联规格 |
|---|---|---|
| `server.js` | 启动后挂载调度器；新增 `/api/admin/automation`、`/api/tasks/*`、`/api/daily/history`、`/api/watchlist`、`/api/budget`、`/api/logs`、`/api/notify` 等路由；`refresh` 改为触发任务而非全量重建 | 三/十六/十七/十九 |
| `lib/pipeline.js` | 拆分为可单步调用的任务函数（source_ingest / content_process / ai_screen / ai_score / content_write / entity_recognition / event_cluster / heat_calculation 各自独立、可重跑、带回执） | 二/四 |
| `lib/reports.js` | `buildDailyReport` 改为纯函数（输入 state→日报对象），由任务层负责持久化/重试/FAILED/每日唯一版本；新增 `buildPersonalDigest(watchlist, state)` | 十/十一/十二/十五 |
| `lib/providers.js` | 新增 push providers（telegram/email/wechat）、预算计量与熔断、回执（receipts）封装 | 十三/十四/十八/十九 |
| `lib/events.js` | 热度函数增加"讨论增长/市场相关性"权重入参（来自行情适配器） | 七 |
| `industry/finhot/selection.json` | 增加 breakingNews 重要性阈值配置 | 十四 |
| `public/app.js` + `app.css` | 新增 `/admin/automation` 页、历史日报 `/daily`、个人简报、日志查看、推送/预算/自选设置 UI | 十二/十五/十六/十七/十九 |
| `public/index.html` | 增加自动化后台、历史日报、个人简报路由 | 同上 |

---

## 6. 需要新增的模块

| 新文件 | 职责 | 关联规格 |
|---|---|---|
| `lib/scheduler.js` | 进程内轻量调度器：cron 式调度、enabled/schedule/timezone、nextRunAt 计算、RUNNING 锁（幂等）、手动触发/暂停/恢复 | 三/十八 |
| `lib/tasks.js` | 8+ 任务定义与执行体，每个任务产出 run-log 并带回执/幂等 | 二/四 |
| `lib/runlog.js` | 运行日志存储与查询（按日期/任务/状态筛选），10 字段 | 十七 |
| `lib/alerts.js` | 失败告警判定（采集/AI/DB/日报/行情/推送连续失败）→ FAILED + 管理员告警 | 十七 |
| `lib/notify.js` | 统一 Notification 层：Telegram / Email / 企业微信；开关 dailyReportPush / personalDigestPush / breakingNewsPush | 十三/十四 |
| `lib/market.js` | 行情定时拉取（适配器可插拔）、开闭市逻辑（A股/港股/美股/周末/节假日）、失败显式标 stale | 八/九 |
| `lib/budget.js` | AI 调用量/Token/成本计量、日/月预算、软阈值降频+硬上限熔断、核心任务优先级 | 十九 |
| `lib/digests.js` | 个人简报生成（watchlist: 股票/公司/行业/资产/宏观主题）+ "无重要变化"空状态 | 十二 |
| `lib/store-persist.js` | 轻量持久化（SQLite 或 JSON）：task_state / run_log / daily_history / watchlist / budgets / receipts | 十五/十八/十九 |
| `data/watchlist.sample.json` | 自选关注示例 | 十二 |
| `tests/automation.test.mjs` | 规格二十二 10 项端到端测试 | 二十二 |

---

## 7. 数据库 / 存储变化

> 规格假设 PostgreSQL。FinHOT 当前**无数据库**（全内存 + JSON 种子）。两种落地路径：

**路径 A — 留在 FinHOT 参考实现（本环境可运行，推荐）**
用轻量持久化 `lib/store-persist.js`：优先 **SQLite**（Node 内置 `node:sqlite`，Node 22 可用；零依赖），降级用 JSON 文件。新增"表"：

| 存储对象 | 字段（含规格要求） |
|---|---|
| `task_state` | taskId, name, enabled, schedule, timezone, lastRunAt(UTC), nextRunAt(UTC), status(RUNNING/SUCCESS/FAILED/PAUSED), duration, successCount, failureCount, retryCount, errorMessage |
| `run_log` | taskId, taskName, startedAt(UTC), finishedAt(UTC), duration, status, processedCount, successCount, failureCount, errorMessage |
| `daily_history` | date, title, summary, sections(JSON), createdAt(UTC), updatedAt(UTC), status(OK/FAILED/RETRYING), model, duration |
| `personal_digest` | date, userId, content(JSON), createdAt(UTC) |
| `watchlist` | userId, stocks[], companies[], industries[], assets[], macroThemes[] |
| `ai_budget` | day, month, calls, tokens, cost, dailyLimit, monthlyLimit, hardCapHit |
| `receipts` | key(sha), service, payload(JSON), createdAt(UTC) — 幂等复用付费结果 |

**路径 B — 迁移进真实 AIHOT**
对应 `database/migrations/` 追加向后兼容增量迁移，位置映射到 `packages/backend/src/`（见第 5/6 节映射）。

**统一原则（来自 AIHOT 不变规则）**：所有时间 **UTC 存储**；前端默认 **Asia/Shanghai** 显示；付费请求走 `receipts` 幂等；旧文(48h+)归档不进"今天"、不推送。

---

## 8. 文件修改计划（分阶段，每完成一模块即测一模块）

**阶段 A — 调度与任务外壳（自动化骨架）**
1. `lib/store-persist.js`（SQLite/JSON 持久化）
2. `lib/scheduler.js`（调度 + RUNNING 锁 + 手动/暂停/恢复）
3. `lib/tasks.js`（把 `pipeline.js` 拆为单步任务，逐个接调度器）
4. `lib/runlog.js`（运行日志）
5. `server.js` 增加自动化路由 + `public` 自动化后台页

**阶段 B — 行情与日报自动化**
6. `lib/market.js`（定时拉取 + 开闭市 + stale 标记）
7. `lib/reports.js` 改造为持久化 + 重试 + 每日唯一版本
8. `public` 历史日报 `/daily` 页

**阶段 C — 推送 / 简报 / 告警 / 预算**
9. `lib/notify.js`（Telegram/Email/企业微信 + 开关）
10. `lib/digests.js`（个人简报）
11. `lib/alerts.js`（失败告警）
12. `lib/budget.js`（成本计量 + 熔断）

**阶段 D — 测试与校验**
13. `tests/automation.test.mjs`（规格 10 项）
14. 端到端联调

---

## 9. 架构风险

| 风险 | 说明 | 缓解 |
|---|---|---|
| **行情数据源合法性** | 规格第八条明确"不要假设行情 API，先检查现有接口能力"。本环境无可用行情密钥 | 保留可插拔适配器；默认仅标记 stale，绝不伪装实时；提供接入说明 |
| **开闭市/节假日数据源** | 规格第九条"交易日历不得自行猜测" | 用 `library`/已验证库或配置化交易日历，**不硬编码**；失败回退保守（非交易时段低频） |
| **幂等与并发** | 重复运行造成重复新闻/日报/推送/热度 | RUNNING 锁跳过并发；日报按 date 唯一键 upsert；receipts 复用付费结果 |
| **推送可靠性** | 推送失败不应丢失日报 | 推送与生成解耦；推送失败记 run_log + 可重试；FAILED 不发送空日报 |
| **预算失控** | AI 调用超支 | 软阈值降非核心、硬上限停非核心；核心任务(筛选/聚簇/日报)优先 |
| **时区混乱** | 服务器本地时间混用 | 全 UTC 存储，仅展示层转 Asia/Shanghai |
| **环境 TLS 限制** | 无法访问外部 AIHOT/行情/推送 | 全部走可插拔适配器，未配置即回退启发式/种子，保证本地可跑可测 |
| **与 AIHOT 漂移** | FinHOT 是复刻非同源 | 行业包 `industry/finhot/` 保持与 AIHOT `industry/` 格式一致，便于整体迁移 |

---

## 10. 测试计划（对齐规格第二十二条）

| # | 测试项 | 验证方式 |
|---|---|---|
| 1 | 手动触发采集 | 调 `/api/tasks/source_ingest POST` 或 `scheduler.runOnce()`，确认 run_log 成功 |
| 2 | 重复采集同新闻不重复插入 | 同 URL 二次 ingest，断言 `task_state` 去重计数 +0，无新事件 |
| 3 | 5 个媒体同事件聚合成 1 个 | 注入 5 源同事件文章，断言 `events` 仅 1 条且 sourceCount=5 |
| 4 | 重复运行日报不产生重复正式日报 | 同日多次 `daily_report`，断言 `daily_history` 同日仅 1 条(updatedAt 更新) |
| 5 | 模拟日报失败自动重试 | mock 生成抛错，断言 status=RETRYING→FAILED，retryCount 递增 |
| 6 | 任务运行中再触发不并发 | 任务 RUNNING 中再触发，断言被跳过(返回 already running) |
| 7 | 模拟推送失败记录并支持重试 | mock 推送抛错，断言 run_log FAILURE + 可 `/api/notify/retry` |
| 8 | 模拟行情 API 失败显示不可用 | mock 行情 500，断言行情 `stale=true` 且前端标"数据不可用"非伪实时 |
| 9 | 服务器重启已完成任务不重复 | 进程退出重启，断言未重跑已完成且幂等锁释放 |
| 10 | AI 达预算上限预算保护生效 | 注入预算耗尽，断言非核心任务暂停、核心任务继续 |

---

## 11. 待你确认后再进入第二阶段

请确认以下任一问题，我将开始实施（每模块完成即测）：

1. **落地路径**：留在 FinHOT 零依赖参考实现（SQLite/JSON，本环境可即跑），还是直接对接克隆的 AIHOT（Postgres + pg-boss）？
2. **推送渠道**：第一版优先 Telegram + Email（规格建议），是否需要企业微信？请提供对应 Webhook/Token（或我先留配置占位）。
3. **行情/LLM 真实密钥**：是否提供行情 API 与 `LLM_*` 密钥？不提供则全部走回退（种子/启发式），功能可跑但数据非实时。
4. **实施范围**：按本文第 8 节四阶段全做，还是先交付"阶段 A 调度骨架 + 阶段 B 日报自动化"最小可用？
5. **自选关注(watchlist)**：是否提供你的初始关注列表（股票/公司/行业/资产/宏观主题）？

> 在收到确认前，我不会修改任何 FinHOT 代码。

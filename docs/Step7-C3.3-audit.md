# Step 7-C3.3 审计：自适应 interval 接入后「多 Source 调度」正确性

> 性质：**只读审计，未修改任何代码 / 测试 / 数据 / 配置。**
> 日期：2026-09-30
> 审计对象（用户指定 5 个文件）：
> - `lib/source-scheduler.js`（B4，调度主循环）
> - `lib/sources/collector.js`（C3.2 已改成功路径）
> - `lib/adaptive-intervals.js`（C3.2 新增纯函数）
> - `lib/pipeline.js`
> - `lib/tasks.js`
> 辅助核对：`lib/persist.js`（既有，未改）、`tests/source-scheduler.test.mjs`（B4）、`tests/adaptive-intervals.test.mjs`（C3.2）。

---

## 1. 当前多 Source 调度链路

```
startSourceScheduler()
   └─ arm() 每 tickMs(默认 60s) 触发一次 runSourceSchedulerTick()
        │
        ├─ state.inTick 守卫（重入即跳过 → 串行 tick，不重叠）
        ├─ loadSources()  → loadData().sources（数组，顺序 = sources.json）
        ├─ dueSources(sources, now)
        │     for 每个 source:
        │       isDueSource(s, getSourceState(s.id), now)
        │         ├─ enabled===false          → false（禁用不调度）
        │         ├─ nextFetchAt 存在且 > now  → false（未到下个周期）
        │         ├─ retryAt 存在且 > now      → false（失败冷却中）
        │         └─ 其余                       → true（含 nextFetchAt=null 的新源）
        │
        ├─ for (const s of dueSources) {           ← 串行 await，按数组顺序
        │     r = await collectSource(s, {trigger:'scheduler'})
        │       ├─ acquireSourceLock(s.id)         ← 单进程内存锁（与 manual 互斥）
        │       ├─ 成功：computeAdaptiveInterval(source, getFetchRuns({source:s.id}))
        │       │         → nextFetchAt = now + adaptiveMinutes
        │       │         → saveSourceState({ ..., retryAt:null, nextFetchAt })
        │       └─ 失败：saveSourceState({ nextFetchAt: prev, retryAt 不动 })
        │     if r.skipped → continue（已被 manual 占锁，不碰 retryAt/nextFetchAt）
        │     if r.ok     → clear retryAt(s.id); newCount += r.newCount
        │     else        → saveSourceState(s.id,{ retryAt: computeRetryAt(now, base) })
        │   }
        │
        └─ if (newCount > 0) await runPipeline()   ← 整轮最多触发一次（复用 tasks 单进程锁）
```

**关键事实**：自适应 interval 只在 `collector.js:71-72` 成功路径、且**只写入 `nextFetchAt`**。`source-scheduler.js` 的主循环、`isDueSource`、`dueSources`、`computeRetryAt` **完全不知道 adaptive 的存在**，它只认 `nextFetchAt` 与 `retryAt` 两个已存在的字段。这就是「最小改动、主循环零触碰」的结构保证。

---

## 2. 状态流转（每个 source 独立）

```
                       ┌─────────────────────────────┐
                       │  source_state[s.id]         │
                       │   { nextFetchAt, retryAt,   │
                       │     failCount, health, ...} │
                       └──────────────┬──────────────┘
                                      │ 每 source 独立一份（按 id 索引）
        ┌─────────────────────────────┼─────────────────────────────┐
        │                             │                             │
  成功 collect                 失败 collect                 被 manual 占锁(skipped)
        │                             │                             │
   nextFetchAt = now+adaptive    retryAt = now+base           不写任何字段
   retryAt = null（清除冷却）     nextFetchAt 保持原值         下个 tick 再判断
   failCount=0 / health=ok       failCount+1 / health 降级
        │                             │
        └──────────→ 下一 tick isDueSource 重新读这两个字段 ←──┘
```

- `nextFetchAt` 与 `retryAt` 都是 **per-source**（`source_state[id]`），不存在跨 source 共享的调度状态。
- `adaptive interval` 本身**不持久化**——它每次成功采集时用 `fetch_runs` + `intervalMinutes` 现算，结果只落到 `nextFetchAt`。因此重启后无需「恢复自适应状态」，下一轮采集会自动重算。

---

## 3. C3.2 接入后的实际行为（逐项回答 14 问）

| # | 问题 | 结论 | 代码依据 |
|---|---|---|---|
| 1 | 多 Source 各自独立算 adaptive？ | **是** | `collector.js:71` 用 `source.intervalMinutes`（各自 base）+ `getFetchRuns({source:s.id})`（各自历史）；`adaptive-intervals.js` 只读入参，不碰其他 source |
| 2 | 一个 Source 的 nextFetchAt 影响另一个？ | **否** | `isDueSource` 只读 `sourceState?.nextFetchAt`（该 id 专属）；`dueSources` 逐 id 独立读 |
| 3 | 一个 Source 的 retryAt 影响另一个？ | **否** | 同上，`retryAt` 也是 per-id；`saveSourceState(s.id,{retryAt})` 只写该 id |
| 4 | scheduler 仍串行处理？ | **是** | `runSourceSchedulerTick` 内 `for(...){ await collectSource(s) }` + `state.inTick` 重入守卫 |
| 5 | 同一 tick 多源到期执行顺序？ | **按 `sources.json` 数组顺序**（非按紧急度排序） | `dueSources` 直接 `for` 遍历 `loadSources()` 返回的数组，保持原序；无 `sort` |
| 6 | 多源有 newCount → pipeline 只触发一次？ | **是** | `source-scheduler.js:159` `if (newCount>0) await runPipeline()` 在循环外，整轮最多 1 次 |
| 7 | 全部无新内容 → pipeline 0 次？ | **是** | 同上，`newCount>0` 为假则不触发；304（notModified）也把 newCount 归 0 |
| 8 | 一个 FAILED 阻塞其他？ | **否** | 循环体 `try/catch` 包裹单 source；失败（返回 ok=false 或抛错）仅影响该源 state，循环继续（`source-scheduler.js:129-154`） |
| 9 | stop/start 后 nextFetchAt 保持？ | **是** | `nextFetchAt` 持久化在 `source_state`；`stop` 只清内存定时器，`start` 重新 arm，每 tick 重读 state |
| 10 | 重启后 adaptive 重新正确计算？ | **是** | 自适应值不持久化，每次成功采集现算；重启后下一 tick 用持久化的 `fetch_runs`+`intervalMinutes` 重算 |
| 11 | manual 与 scheduler 互斥？ | **是（按 source）** | 两者都走 `collectSource`→`acquireSourceLock(s.id)`；manual 占锁时 scheduler 侧 `r.skipped`→`continue`（`source-scheduler.js:141`） |
| 12 | retryAt 优先于 adaptive？ | **是** | `isDueSource` 要求 `nextFetchAt<=now 且 retryAt<=now` 才 due；`computeRetryAt` 用固定 base（`intervalMinutesOf`），**adaptive 从不写入 retryAt** |
| 13 | disabled 不被调度？ | **是** | `isDueSource` 首行 `if (source.enabled===false) return false` |
| 14 | C3.2 是否需要任何生产代码修改来满足上述？ | **否** | 上述 13 项由既有 `source-scheduler.js`+`collector.js`（含 C3.2 接入）已保证；C3.3 只需新增**测试文件**，不动生产代码 |

> 附加说明（Q12 的微妙点）：自适应值**只写入 `nextFetchAt`**；`retryAt` 永远由 scheduler 用固定 base 计算（`source-scheduler.js:94-97,148`）。因此「失败退避」与「成功节奏」是两条完全独立的时钟，符合 C3.2 硬约束 #3/#5。

---

## 4. 潜在问题 / 需注意（非 C3.2 引入的缺陷，列明供决策）

1. **采集调用未注入 `opts.now`**：`collector.js:71` 调用 `computeAdaptiveInterval(source, runs)` 时**未传 `opts.now`**，因此 7 天窗口边界取真实 `Date.now()`。生产环境正确；但**写多源自适应集成测试时，`fetch_runs.startedAt` 必须是「相对真实 now 的近 7 天内」时间戳**才能被计入，不能写死绝对日期（否则窗口过滤会落空）。纯函数测试（A 系列）已用 `now` 注入规避，collector 集成测试（B 系列）用 `1/2/3 分钟前` 的相对时间戳规避——多源新测试需沿用此约定。
2. **自适应值不落库**：当前无「当前 adaptive interval」持久字段。若管理页未来要**展示**某 source 的当前自适应间隔，需要现算或新增可选字段（C3.2 设计决策 #2 明确「不新增持久化字段」，故暂不加；仅作提示）。
3. **同 tick 串行 + 慢源延迟（延迟非正确性）**：`for` 循环 `await` 每个 `collectSource`，若某源网络挂起会延迟同 tick 后续源（但**不失败、不丢失**，下个 tick 正常）。这是 B4 既有设计，C3.2 未改变；属延迟考量，非正确性缺陷。
4. **多实例锁未实现**：`source-scheduler.js` 头部已标注 `Multi-instance source locking: NOT IMPLEMENTED`（单进程内存锁）。多进程部署可能双采集——与 C3.2 无关，超出本阶段。
5. **fetch_runs 增长**：`appendFetchRun` 为追加日志，长期增长无轮换（AIHOT 侧应有轮换策略）。属持久化运维考量，不影响本阶段正确性。

---

## 5. 是否需要修改代码

**不需要修改任何生产代码。** Q1–Q13 的正确性已由 `source-scheduler.js` 与 `collector.js`（含 C3.2 接入）保证；`adaptive-intervals.js` 为纯函数、不读全局状态。

---

## 6. 最小修改文件清单

- **生产代码：0 个文件需要改。**
- 新增（仅测试，不属生产代码）：建议新增 `tests/adaptive-scheduling.test.mjs`（或在 `adaptive-intervals.test.mjs` 内追加 `[C] 多源调度集成` 段）。**实现阶段（非本审计）再决定。**

---

## 7. C3.3 测试矩阵（待实现阶段新增）

> 以下为建议矩阵；标注「已覆盖」的由 B4 / C3.2 既有测试保证，标注「需新增」的为本阶段缺口。

| 编号 | 场景 | 验证点 | 状态 |
|---|---|---|---|
| M1 | 两源不同历史 → 各自 interval 不同 | A 高频(≥10/天)→短，B 低频(<0.5/天)→长；断言 `nextFetchAt` 间隔不同 | **需新增** |
| M2 | 一源长 interval 不影响另一源 due | A 远处未来、B 到期短；tick 后 B 被采、A 未采，互不影响 | **需新增**（覆盖 Q2/Q3） |
| M3 | 同 tick 多源到期顺序 = 数组顺序 | 断言 `collected` 顺序 == `sources.json` 顺序 | **需新增**（覆盖 Q5） |
| M4 | 多源 newCount → pipeline 一次 | 同 B4[21]，可在自适应上下文复跑 | 已覆盖（B4[21]） |
| M5 | 全部无新 → pipeline 0 | 同 B4[22] | 已覆盖（B4[22]） |
| M6 | 一源 FAILED 不阻塞其他 | 同 B4[16-18]（建议补真实 collector 版） | 已覆盖（B4[16-18]） |
| M7 | stop/start 后 nextFetchAt 保持 | 同 B4[25] | 已覆盖（B4[25]） |
| M8 | 重启后用持久化 fetch_runs 重算 adaptive | 种子历史 + 状态 → 模拟重启（`_resetForTest` 或新进程）→ tick → 断言 active 源得到更短 interval | **需新增**（覆盖 Q10） |
| M9 | retryAt 优先于 adaptive | 源 adaptive `nextFetchAt` 已过但 `retryAt` 仍在未来 → `isDueSource` 返回 false | **需新增**（覆盖 Q12 微妙点） |
| M10 | 新源(<3 成功)用 base，不影响他源 | 新源 A 用 base，活跃源 B 用 adaptive；互不影响 | **需新增**（覆盖 Q1/Q14） |
| M11 | disabled 不调度 | 同 B4[5] | 已覆盖（B4[5]） |
| M12 | manual 与 scheduler 互斥 | 同 B4[14] | 已覆盖（B4[14]） |
| M13 | 钳制在多源集成下仍生效 | 源 C 应命中 max(180)、源 D 应命中 min(15)；断言各自被钳制 | **需新增**（覆盖 Q1 边界） |

**必须新增的测试**：M1、M2、M3、M8、M9、M10、M13（共 7 组，覆盖 C3.2 接入后真正未被现有测试触及的「多源 + 自适应」交互面）。
**可沿用既有**：M4、M5、M6、M7、M11、M12。

---

## 8. 哪些行为已被现有测试覆盖（核对结果）

- **`tests/source-scheduler.test.mjs`（B4，86/0/1）**：[5] 禁用不调度、[8] 多源全执行、[9/10] 成功后 nextFetchAt 推进（新源<3成功→base，与 C3.2 一致）、[11] 新源立即执行、[12] 时区无关、[13] 重入拒绝、[14] manual/scheduler 互斥、[15] 不重复执行、[16-18] 多源失败隔离 + retryAt 写入、[19/20] 冷却与清除、[20b] 真实 500、[21] 多源 pipeline 一次、[22] 无新不触发、[23/24] pipeline 失败不杀调度、[25/26] 重启恢复 + 状态跨进程保留。
- **`tests/adaptive-intervals.test.mjs`（C3.2，39/0）**：A1–A28 纯函数（<3→base、四桶、min/max 钳制、7天窗口、窗口外不计、FAILED 不计、base 不改、稳定、整数非负、now 注入确定性）；B10 成功用 adaptive、B11 失败保留 retryAt、B12 intervalMinutes 不改。
- **缺口**：现有测试**没有**在「同一个 scheduler tick / 同一个多源上下文」里断言「不同源得到不同 adaptive interval」「retryAt 在 adaptive 已到期后仍优先」「重启后用持久化历史重算 adaptive」。这正是 M1/M2/M8/M9/M10/M13 要补的。

---

## 9. 结论

- C3.2 把自适应 interval 接入 `collector.js` 成功路径、仅写 `nextFetchAt`，对 `source-scheduler.js` 主循环、多源并发/隔离/互斥/重启恢复等既有语义**零破坏**（Q1–Q13 全部满足）。
- **无需修改生产代码**即可满足多源正确性要求；C3.3 实现阶段只需新增 `tests/adaptive-scheduling.test.mjs`（或等价段），补齐 M1/M2/M3/M8/M9/M10/M13 共 7 组多源自适应集成测试。
- 唯一实现期需注意的约定：collector 调 `computeAdaptiveInterval` 未注入 `opts.now`，多源集成测试的种子 `fetch_runs.startedAt` 必须相对真实 now 落在 7 天内（沿用 B 系列的相对时间戳写法）。

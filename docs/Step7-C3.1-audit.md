# Step 7-C3.1 审计报告：自适应调度机制（FinHOT × AIHOT）

> 审计性质：**只读，未修改任何源码 / 数据 / 配置**。
> 审计日期：2026-09-30。
> AIHOT 实现取自 `github.com/KKKKhazix/AIHOT`（仓库实测，`main` 分支，`packages/backend/src/sources/collect.ts`、`apps/worker/src/schedules.ts`、`packages/backend/src/sources/types.ts`、`industry/sources.json`）。

---

## 1. 当前 FinHOT 调度链路（现状）

```
data/sources.json (definition)
   id / kind / enabled / intervalMinutes / config   ← 人工配置，静态
        │
        ▼
lib/source-scheduler.js  （独立 scheduler，每 60s tick）
   ├─ isDueSource(source, state, now)  读 source_state.nextFetchAt / retryAt
   ├─ 到期 → collectSource(s, {trigger:'scheduler'})
   └─ 失败 → saveSourceState(retryAt = now + intervalMinutes)   ← 仅写 retryAt
        │
        ▼
lib/sources/collector.js  （单源采集编排）
   ├─ 成功：saveSourceState({
   │      lastFetchAt, lastOkAt, failCount:0, health:'ok',
   │      retryAt:null,                                  ← 清除失败冷却
   │      nextFetchAt: now + intervalMinutes             ← ★固定间隔，无历史参与
   │   })
   └─ 失败：saveSourceState({
          lastFetchAt, failCount+1, lastError,
          health: fc>=3?'failing':(fc>0?'degraded':'ok'),
          nextFetchAt: prev.nextFetchAt ?? null          ← 不推进
       })
        │
        ▼
persist.appendFetchRun({sourceId, startedAt, finishedAt, status, foundCount, newCount, error, trigger})
   └─ 写入 data/state/fetch_runs.jsonl
```

**关键现状事实**：
- `source-scheduler.js:18` 注释明确写明：「不实现自适应频率（AIHOT adapt-intervals），只用固定 interval_minutes。」—— C3 正是补齐这段被推迟的逻辑。
- 主循环（`runSourceSchedulerTick` / `isDueSource`）**只读** `source_state.nextFetchAt` 与 `retryAt`，从不计算间隔。间隔只在 `collector.js:68` 成功路径一处计算。
- `retryAt` 与 `nextFetchAt` 是**两个独立时钟**：前者管失败冷却，后者管成功节奏。

---

## 2. 当前可直接复用的字段

| 来源 | 字段 | 对自适应的用途 | 是否已存在 |
|---|---|---|---|
| `fetch_runs` | `sourceId` | 按源分组历史 | ✓ |
| `fetch_runs` | `status`（`'ok'\|'failed'`） | 成功率 / 失败计数 | ✓ |
| `fetch_runs` | `newCount` | 活跃度（近期新增条目数） | ✓ |
| `fetch_runs` | `foundCount` | 抓取产出量 | ✓ |
| `fetch_runs` | `startedAt` / `finishedAt` | 抓取耗时 `finishedAt-startedAt` | ✓ |
| `source_state` | `failCount` | 连续失败数（成功即归零，故只反映"当前连续"） | ✓ |
| `sources.json` | `intervalMinutes` | **人工基准间隔（base）** | ✓ |
| `sources.json` | `participationMode` / `tier` / `kind` | 可选的 min/max 分档依据 | ✓ |

**结论**：活跃度（新增数）、成功/失败次数、抓取耗时，**全部可直接由 `getFetchRuns({source})` 实时派生**，无需新增任何采集埋点。

---

## 3. nextFetchAt / retryAt 生命周期

**nextFetchAt**
- 写入点唯一：`collector.js:68-80`（成功路径）。
- 公式：`now + source.intervalMinutes`（固定值，不读历史、不读 `source_state` 旧值）。
- 失败路径**不写** `nextFetchAt`（保留旧值，`prev.nextFetchAt ?? null`）。

**retryAt**
- 写入点唯一：`source-scheduler.js:94-97`（`computeRetryAt`，失败 / 异常时）。
- 公式：`now + intervalMinutes`（与成功同节奏，非指数退避）。
- 清除点：`collector.js:77`（成功时 `retryAt:null`）。

**到期判定**（`isDueSource`, source-scheduler.js:74-83）
- `enabled===false` → 永不执行。
- `nextFetchAt` 在未来 → 未到期。
- `retryAt` 在未来 → 失败冷却中，未到期。
- 两者都不在未来（含 `nextFetchAt===null` 的新源）→ 立即执行。

**配合关系**：失败 → 写 `retryAt`、保留旧 `nextFetchAt`；下一 tick 因 `retryAt` 在未来而跳过（防忙等）。成功 → 清 `retryAt`、推 `nextFetchAt`。**两条时钟互不覆盖。**

---

## 4. 你提的 8 个问题的明确回答

1. **FinHOT 当前 nextFetchAt 在哪里计算？**
   唯一在 `collector.js:68`，成功路径：`now + source.intervalMinutes`。`source-scheduler.js` 从不计算 nextFetchAt，只计算 `retryAt`。

2. **Source 成功后如何更新 nextFetchAt？**
   `collector.js:69-80`：`saveSourceState({ ..., nextFetchAt: now + intervalMinutes, retryAt:null, failCount:0, health:'ok' })`。注意它**不读** `source_state` 旧 `nextFetchAt`，每次成功都从"现在"重新加固定间隔。

3. **失败后 retryAt 与 nextFetchAt 如何配合？**
   失败写 `retryAt=now+interval`（`source-scheduler.js:148/153`），`nextFetchAt` 保留旧值（`collector.js:93`）。`isDueSource` 同时尊重两字段，任一在未来即不触发。成功时 `retryAt` 被清空。两套时钟互不改写 → **失败退避与成功节奏天然隔离**。

4. **fetch_runs 里哪些字段可直接用于自适应？**
   `status`（成功/失败）、`newCount`（活跃度）、`foundCount`（产出）、`startedAt/finishedAt`（耗时）。全部现成，无需新增埋点。

5. **Source 是否已有 intervalMinutes 上下限？**
   **没有。** `registry.js:52-56` 只校验"正整数分钟"，无 min/max；`source-scheduler.computeRetryAt` 与 `collector` 都是裸用 `intervalMinutes`。C3 必须自己引入 min/max。

6. **是否已存在"历史成功次数 / 新增数量 / 抓取耗时"数据？**
   有，且全部来自 `fetch_runs`（`getFetchRuns({source, limit})` 可捞）。`source_state.failCount` 也可用但只反映"当前连续失败"，完整历史应读 `fetch_runs.status`。

7. **能否在不改主循环的情况下接入动态 interval？**
   **可以，且这是最小改动的核心结论。** 主循环只读 `source_state.nextFetchAt`；只要把 `collector.js:68` 的 `source.intervalMinutes` 换成 `computeAdaptiveInterval(source, history)`，主循环（`tick`/`isDueSource`/`runSourceSchedulerTick`）**一行都不用改**。无需新增独立 cron——每次成功采集即"下一轮重新计算"，与你设计的图一致。

8. **AIHOT 哪些可借鉴、哪些不能照搬？**
   见 §6。

---

## 5. AIHOT 自适应机制（真实代码，非凭记忆）

**调度编排**（`apps/worker/src/schedules.ts`）：
- `sources.schedule` → `scheduleDueSources()`，`cron: "* * * * *"`（每分钟）。
- `sources.adapt-intervals` → `adaptIntervals()`，`cron: "20 4 * * *"`（**每日北京 04:20**）。
- 两者是**独立 cron**：自适应调整与到期检查、与成功/失败路径完全解耦。

**自适应公式**（`collect.ts::adaptIntervals()`）：
```ts
const perDay = (近 7 天 discovered 且非 backfill 的文章数) / 7.0;
const max = participation_mode==="hot_signal" ? 180
          : (kind==="x_search" || paid_listing) ? 120 : 60;
const min = paid_listing ? 60 : 15;
const target = shardHandle(r) ? shardMinutes(mode)
              : perDay <= 0.15 ? max
              : Math.round(Math.min(max, Math.max(min, (24*60)/(perDay*3))));
UPDATE sources SET interval_minutes = target WHERE id=? AND interval_minutes <> target;
```

**失败退避**（`collect.ts` catch 块，独立于 interval）：
```ts
next_fetch_at = now + LEAST(interval_minutes * (fail_count + 2), 360)  // 指数退避，封顶 360min
// 预算超限：固定 15min；fail_count>=5 → health='failing'
```
成功时：`fail_count=0, health='ok', next_fetch_at = now + interval_minutes`。

**AIHOT 模型本质**：`interval_minutes` 字段**本身**就是自适应值，由每日 `adaptIntervals` 直接覆写；成功路径拿它算 `next_fetch_at`。失败退避是另一条独立时钟（指数封顶 360）。

---

## 6. FinHOT 与 AIHOT 的差异（决定不能照搬的点）

| 维度 | AIHOT | FinHOT（现状 / C3 目标） | 能否照搬 |
|---|---|---|---|
| 基准间隔 | `interval_minutes` 即自适应值，每日覆写 | `intervalMinutes` 是**人工基准 base**，禁止算法覆写（你的硬要求 #9） | ❌ 不能照搬覆写 |
| 自适应落地 | 每日独立 cron 覆写字段 | 每次成功采集时实时算 `nextFetchAt`（无需 cron） | ✅ 思路可借鉴（解耦），实现更简 |
| 失败退避 | 指数 `i*(fc+2)` 封顶 360 | 固定 `now+i` 的 `retryAt`（你已定，不破坏） | ✅ 保留 FinHOT 现有 |
| min/max | 按 `participation_mode/kind/paid_listing` 分档（15/60/120/180） | 先用全局常量（建议 15 / 180），按 base 缩放可选 | ⚠️ 分档逻辑是 AIHOT 自有基建（Jina 付费），FinHOT 暂不需要 |
| 活跃度度量 | `articles.discovered_at` 7 天窗口（管线产出） | `fetch_runs.newCount` 窗口（采集层去重后） | ✅ 等价替换，够用 |
| 采样门槛 | 无显式"≥3 次才自适应" | 你要求**新源/样本<3 次用 base** | ✅ FinHOT 更稳，建议采纳 |
| 健康阈值 | `fail_count>=5 → failing` | 已是 `>=3 → failing` | ✅ 保留 FinHOT |
| 存储/调度底座 | PostgreSQL + pg-boss + 每分钟入队锁 | fs-JSON + 单进程锁 + 60s tick | ✅ FinHOT 已覆盖，勿复制其 infra 专属逻辑 |

**可借鉴**："自适应与到期检查/成功失败路径解耦"、"min/max 钳制"、"按活跃度分桶而非逐次微调"、"失败退避与间隔是两件事"。
**不能照搬**："每日覆写 `interval_minutes` 字段"（违背你的 #9）；"按 Jina 付费/分片的分档 min/max"（FinHOT 无此基建）；"指数退避公式"（FinHOT 已用固定 `retryAt`，保留）。

---

## 7. 推荐的最小 C3 实现方案（规则型 · 指数桶）

**原则**：base = 人工 `intervalMinutes`（算法只读不改）；动态值 = `clamp(base × 桶系数, min, max)`；仅在**成功路径**生效，`retryAt` 完全不动。

**新增纯函数模块** `lib/adaptive-intervals.js`：
```js
// 输入：source（含 intervalMinutes）、fetch_runs 数组、opts（窗口/阈值/上下限）
// 输出：整数分钟
export function computeAdaptiveInterval(source, runs, opts = {}) {
  const base = Number(source?.intervalMinutes) || 60;
  const minI = opts.minInterval ?? Math.max(15, Math.round(base / 2));
  const maxI = opts.maxInterval ?? 180;
  const windowMs = opts.windowMs ?? 7 * 86400_000;
  const now = opts.now ?? Date.now();
  const okRuns = runs.filter(r => r.status === 'ok' && now - Date.parse(r.startedAt) <= windowMs);

  // 新源 / 样本不足 → 直接用 base，不进入自适应（你的"≥3 次才自适应"）
  if (okRuns.length < 3) return clamp(base, minI, maxI);

  const newTotal = okRuns.reduce((s, r) => s + (r.newCount || 0), 0);
  const windowDays = windowMs / 86400_000;
  const perDay = newTotal / windowDays;

  let factor;
  if (perDay >= opts.activePerDay ?? 6)  factor = 0.5;  // 非常活跃 → 缩短
  else if (perDay >= opts.normalPerDay ?? 1) factor = 1; // 正常
  else if (perDay >= opts.lowPerDay ?? 0.2) factor = 2; // 低频
  else factor = 4;                                      // 长期无更新 → 拉长
  return clamp(Math.round(base * factor), minI, maxI);
}
```
**桶系数集 `{0.5, 1, 2, 4}`**：离散取值 → 不会出现 `29→31→28→34` 抖动（你的要求）。
**钳制**：`minI ≤ adaptive ≤ maxI`，保证非负、整数、有界。
**失败处理**：完全不动 `retryAt`；`retryAt` 永远优先（`isDueSource` 双字段判定），自适应只影响成功后的 `nextFetchAt`。

**接入口（唯一生产改动点）**：`collector.js:68` 把
`nextFetchAt = now + intervalMinutes`
改为
`nextFetchAt = now + computeAdaptiveInterval(source, persist.getFetchRuns({ source: source.id, limit: 200 }))`

**主循环零改动**：`source-scheduler.js` 的 `tick` / `isDueSource` / `runSourceSchedulerTick` 完全不动。

---

## 8. 是否需要新增字段？

**结论：可不新增。**
- 活跃度、成功/失败、耗时全部可实时由 `fetch_runs` 派生；`base` 来自 `sources.json`。
- 自适应值是**即时计算、即时写入 `nextFetchAt`** 的，无需持久化单独字段（符合你"能复用就不扩张"原则，也符合 §10"实时计算就不加字段"）。
- **可选增强**（非必需，待你定）：若管理页/调试视图需要"展示当前自适应值而不等采集"，可在 `source_state` 增一个**可选**字段 `adaptiveIntervalMinutes`（仍不写 `sources.json`）。建议 C3 第一版**不加**，保持最小面。

---

## 9. 预计修改 / 新增文件（C3.2 起，非本次）

| 文件 | 动作 | 说明 |
|---|---|---|
| `lib/adaptive-intervals.js` | **新增** | 纯函数 `computeAdaptiveInterval` + 窗口/桶/钳制逻辑，零依赖 |
| `lib/sources/collector.js` | 改 1 处 | `:68` 成功路径改用 `computeAdaptiveInterval` |
| `lib/sources/registry.js` | **不改**（第一版） | min/max 走全局常量；若日后要 per-source 上下限再扩白名单 |
| `lib/source-scheduler.js` | **不改** | 主循环只读 `nextFetchAt`，自动适配 |
| `lib/persist.js` | **不改**（第一版） | `getFetchRuns` 已支持按源捞历史 |
| `data/sources.json` | **不改** | `intervalMinutes` 继续代表人工 base |
| `server.js` / 管理 API | 可选 | 如需暴露自适应值再动；C3.1 不要求 |

---

## 10. 预计新增测试（C3.3 / C3.4）

**A. 纯函数单测 `tests/adaptive-intervals.test.mjs`**
- 新源（okRuns<3）→ 返回 base。
- 样本不足 3 次 → 不进入自适应。
- 高频（perDay≥活跃阈值）→ `base×0.5`。
- 正常 → `base×1`。
- 低频 → `base×2`。
- 长期无更新 → `base×4` 且钳到 `maxI`。
- 边界：不低于 `minI`、不超过 `maxI`、结果为正整数、无负数/小数。
- 稳定性：相同输入 → 相同输出（无抖动）。
- 抓取耗时字段（`foundCount`/`startedAt`/`finishedAt`）可参与（若采用耗时分桶）。

**B. 调度集成测试（扩 `source-scheduler.test.mjs` 或新增 `source-adaptive.test.mjs`）**
- 新 Source 使用默认 interval（首次/样本不足）。
- 历史不足 3 次，不进入 adaptive。
- 正常 Source 保持 base。
- 活跃 → 实际 `nextFetchAt` 缩短（验证 `source_state.nextFetchAt` 间隔）。
- 低频/无更新 → 拉长，达到 `maxI`。
- 边界：不低于 min、不超过 max、整数。
- **失败**：连续失败不绕过 `retryAt`；`retryAt` 优先于 adaptive `nextFetchAt`（必须保留现有断言强度）。
- 成功恢复后 `retryAt` 清除、adaptive 重新计算。
- 手工 collect 与 scheduler 仍互斥（现有断言不退化）。
- 多 Source 按各自动态 interval 分别调度。
- 单 Source 失败不阻塞其他 Source。
- scheduler 重启后动态状态从 `source_state` 恢复。

---

## 11. 关键风险 / 待你确认的判断节点（进入 C3.2 前）

1. **基准间隔不可被算法覆写**是硬约束（你的 #9）。本方案用"计算时读取 base、结果只写 `nextFetchAt`"满足，不碰 `sources.json`。→ 请确认此落地方式符合预期。
2. **"≥3 次成功才自适应"** 用 `fetch_runs` 中 `status==='ok'` 计数实现（非 `source_state.failCount`）。→ 请确认以"成功次数"而非"总采集次数"作为门槛。
3. **桶阈值**（活跃/正常/低频/无更新的 `perDay` 切分点）与 **min/max 默认值**（建议 15 / 180，或 `max(15, base/2)` / `180`）需要你拍板；第一版建议先用你给的示例（base=30 场景：活跃15 / 正常30 / 低60 / 很低120）。
4. **窗口长度**：建议默认 7 天对齐 AIHOT；若 FinHOT 体量小、采集稀疏，可缩短到 1–3 天避免长期判定失真。→ 待定。
5. **抓取耗时**是否纳入自适应（你列了"抓取耗时"作为可复用数据），第一版可先只用"新增数/成功率"两维，耗时留作可选维度。→ 待定。

> 以上 5 点为进入 C3.2（写算法+测试）前需要你决策的判断节点；本步骤 C3.1 仅做审计，未动任何代码。请验收设计后指示是否进入 C3.2。

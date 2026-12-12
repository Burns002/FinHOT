// ============================================================================
// Source Scheduler（Step 7-B4）—— 自动执行到期信源的采集
//
// 【与既有 Report Scheduler 的关系（审计结论）】
//   现有 lib/scheduler.js 是 **report 专用**：只排「每天 08:00 Asia/Shanghai」一个任务，
//   带错过补跑策略，单例 + 时钟注入。它不适合承载「N 个 source、各自 interval、
//   各自 enabled/nextFetchAt」的语义，强行塞进去会把两种排程耦在一起。
//   → B4 新建本文件作为**独立 scheduler**，两者并存：
//       Report Scheduler  → 08:00 日报（保持不变，未删除、未修改）
//       Source Scheduler  → 按 source_state 到期采集
//     后续迁移 PG/pg-boss 时再统一替换。
//
// 【职责边界】
//   - 只决定「什么时候调用 collector」；source_state 的采集语义（lastFetchAt /
//     lastOkAt / failCount / health / lastError / cursor / nextFetchAt）全部由
//     collector 负责，本文件**不覆写**这些字段。
//   - 唯一新增的调度字段是 `retryAt`（见下），属于「调度决策」而非「采集结果」。
//   - 不实现自适应频率（AIHOT adapt-intervals），只用固定 interval_minutes。
//
// 【失败重试策略（最小、可解释）】
//   B1/B2 的既有语义：采集失败时 **nextFetchAt 不推进**（保留原值或 null）。
//   若直接按「nextFetchAt <= now」判断，失败源会在每个 tick（60s）被重试一次 → 忙等。
//   → 新增 `retryAt`：失败后由 scheduler 写入 `retryAt = now + intervalMinutes`
//     （与成功同节奏，「下一个周期再试」），成功后清除。
//     不做指数退避、不做抖动，保持可解释；到期判断同时尊重两个字段。
//
// 【锁语义】
//   - source 级：复用 collector 内已有的 persist.acquireSourceLock（单进程内存锁）。
//     因此「手动 collect 正在跑」与「scheduler tick」天然互斥，不会双发请求。
//   - pipeline 级：复用 tasks.runTask 内已有的 persist.acquireLock（单进程内存锁），
//     **不建立第二套 pipeline lock**。
//   - 以上均为单进程内存锁：**Multi-instance source locking: NOT IMPLEMENTED**。
// ============================================================================

import * as persist from './persist.js';
import { collectSource as defaultCollect } from './sources/collector.js';
import { runTask as defaultRunTask } from './tasks.js';
import { loadData } from './store.js';

// tick 是「检查频率」，与 source 的业务频率（interval_minutes）无关，默认 60s。
export const DEFAULT_TICK_MS = 60_000;

const realClock = {
  now: () => new Date(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

// 单例状态（一个进程只应有一个 source scheduler 定时器）
const state = {
  running: false,
  timer: null,
  inTick: false,
  tickMs: DEFAULT_TICK_MS,
  clock: realClock,
  deps: {
    loadSources: () => loadData().sources,
    collectSource: (s, opts) => defaultCollect(s, opts),
    runPipeline: () => defaultRunTask('pipeline'),
  },
  startedAt: null,
  tickCount: 0,
  lastTickAt: null,
  lastRun: null,
};

// ---------------------------------------------------------------------------
// 到期判断（纯函数，便于测试）
//   enabled=false               → 永不自动执行
//   nextFetchAt 存在且 > now    → 未到期
//   retryAt 存在且 > now        → 失败冷却中，未到期
//   nextFetchAt = null          → 视为到期（新 source 立即执行一次）
// ---------------------------------------------------------------------------
export function isDueSource(source, sourceState, now) {
  if (!source || !source.id) return false;
  if (source.enabled === false) return false;
  const t = now instanceof Date ? now.getTime() : Date.parse(now);
  const nf = sourceState?.nextFetchAt ? Date.parse(sourceState.nextFetchAt) : NaN;
  const ra = sourceState?.retryAt ? Date.parse(sourceState.retryAt) : NaN;
  if (Number.isFinite(nf) && nf > t) return false; // 未到下个周期
  if (Number.isFinite(ra) && ra > t) return false; // 失败冷却中
  return true;
}

export function dueSources(sources, now, readState = (id) => persist.getSourceState(id)) {
  const out = [];
  for (const s of sources || []) {
    if (isDueSource(s, readState(s.id), now)) out.push(s);
  }
  return out;
}

// 失败冷却：与成功同节奏（intervalMinutes），不做指数退避
export function computeRetryAt(now, intervalMinutes) {
  const ms = (Number(intervalMinutes) || 60) * 60_000;
  return new Date(now.getTime() + ms).toISOString();
}

function intervalMinutesOf(source) { return Number(source?.intervalMinutes) || 60; }

// ---------------------------------------------------------------------------
// 单次 tick
// ---------------------------------------------------------------------------
export async function runSourceSchedulerTick() {
  if (state.inTick) return { skipped: true, reason: 'tick already running' }; // 串行 tick，不重入
  state.inTick = true;
  const t0 = state.clock.now();
  const now = new Date(t0);
  const startedAt = now.toISOString();
  const collected = [];
  const due = [];
  let newCount = 0;
  let pipelineRan = false;
  let pipelineResult = null;
  let pipelineError = null;

  try {
    let sources = [];
    try {
      sources = await state.deps.loadSources();
    } catch (e) {
      // 读取信源失败不应杀死调度器（下一 tick 再试）
      state.lastRun = { startedAt, dueCount: 0, due, collected, newCount: 0, pipelineRan: false, error: String(e?.message || e) };
      return state.lastRun;
    }

    for (const s of dueSources(sources, now)) {
      due.push(s.id);
      try {
        const r = await state.deps.collectSource(s, { trigger: 'scheduler' });
        const rec = {
          sourceId: s.id,
          ok: !!r.ok,
          skipped: !!r.skipped,
          foundCount: r.foundCount || 0,
          newCount: r.newCount || 0,
          error: r.error ?? null,
          reason: r.reason ?? null,
        };
        collected.push(rec);
        if (r.skipped) continue; // 已被手动/其他调用占锁：不改 retryAt，下一 tick 再判断
        if (r.ok) {
          // 成功：清掉失败冷却（nextFetchAt 由 collector 推进，此处不碰）
          if (persist.getSourceState(s.id)?.retryAt) persist.saveSourceState(s.id, { retryAt: null });
          newCount += r.newCount || 0;
        } else {
          // 失败：写入冷却，避免每 tick 重试（nextFetchAt 按既有语义保持不推进）
          persist.saveSourceState(s.id, { retryAt: computeRetryAt(now, intervalMinutesOf(s)) });
        }
      } catch (e) {
        // 单 source 异常不得杀掉 scheduler
        collected.push({ sourceId: s.id, ok: false, skipped: false, foundCount: 0, newCount: 0, error: String(e?.message || e), reason: null });
        try { persist.saveSourceState(s.id, { retryAt: computeRetryAt(now, intervalMinutesOf(s)) }); } catch { /* ignore */ }
      }
    }

    // 批处理：本轮所有 source 采集完成后，只有新增 > 0 才统一触发一次既有 pipeline。
    // 复用 tasks.runTask 内已有的单进程任务锁，不建第二套锁。
    if (newCount > 0 && state.deps.runPipeline) {
      pipelineRan = true;
      try {
        pipelineResult = await state.deps.runPipeline();
      } catch (e) {
        pipelineError = String(e?.message || e); // pipeline 失败不得杀掉 scheduler
      }
    }
  } finally {
    state.inTick = false;
    state.tickCount += 1;
    state.lastTickAt = startedAt;
    state.lastRun = {
      startedAt,
      dueCount: due.length,
      due,
      collected,
      newCount,
      pipelineRan,
      pipelineResult: pipelineResult ? { ok: pipelineResult.ok, task: pipelineResult.task, stats: pipelineResult.stats ?? null } : null,
      pipelineError,
    };
    if (state.running) arm();
  }
  return state.lastRun;
}

function arm() {
  if (!state.running) return;
  if (state.timer) state.clock.clearTimeout(state.timer);
  state.timer = state.clock.setTimeout(() => { runSourceSchedulerTick(); }, state.tickMs);
}

// ---------------------------------------------------------------------------
// 启停（幂等；支持依赖注入，测试不依赖真实时间）
// ---------------------------------------------------------------------------
export function startSourceScheduler(opts = {}) {
  if (state.running) return { started: false, reason: 'already_started', info: getSourceSchedulerInfo() };
  if (opts.clock) state.clock = opts.clock;
  if (Number.isFinite(opts.tickMs)) state.tickMs = opts.tickMs;
  if (opts.deps) state.deps = { ...state.deps, ...opts.deps };
  state.running = true;
  state.startedAt = new Date(state.clock.now()).toISOString();
  // 启动后是否立即跑一次 tick：由 nextFetchAt 决定（nextFetchAt=null 的新 source 会立即执行），
  // 不是「全部 source 立即执行」。
  let pending = null;
  if (opts.runImmediate !== false) pending = runSourceSchedulerTick();
  arm(); // tick 结束后也会 arm；此处保证即使立即 tick 被跳过也有下一个定时器
  return { started: true, tickMs: state.tickMs, pending, info: getSourceSchedulerInfo() };
}

export function stopSourceScheduler() {
  state.running = false;
  if (state.timer) { try { state.clock.clearTimeout(state.timer); } catch { /* ignore */ } state.timer = null; }
  return { running: false };
}

export function isSourceSchedulerRunning() { return state.running; }

export function getSourceSchedulerInfo() {
  return {
    running: state.running,
    tickMs: state.tickMs,
    startedAt: state.startedAt,
    tickCount: state.tickCount,
    lastTickAt: state.lastTickAt,
    lastRun: state.lastRun,
    // 明确标注锁能力边界：仅为单进程内存锁
    lockScope: 'single-process',
    multiInstanceLock: false,
  };
}

// 仅供测试：重置单例状态与注入（不修改其他模块）
export function _resetForTest(opts = {}) {
  stopSourceScheduler();
  state.inTick = false;
  state.tickMs = opts.tickMs ?? DEFAULT_TICK_MS;
  state.clock = opts.clock ?? realClock;
  state.deps = { loadSources: () => loadData().sources, collectSource: (s, o) => defaultCollect(s, o), runPipeline: () => defaultRunTask('pipeline'), ...(opts.deps || {}) };
  state.startedAt = null;
  state.tickCount = 0;
  state.lastTickAt = null;
  state.lastRun = null;
}

// ============================================================================
// Step 8.5.8 — Market Refresh Production Trigger & Scheduling
//
// 【唯一职责】回答四个问题：谁调用 / 什么时候调用 / 如何防并发 / 失败如何继续。
//   它**只做 Trigger**，不碰数据语义：
//     - 不 Provider 抓取（manager.js / refresh.js）
//     - 不 Last Known 回退（refresh.js，8.5.6）
//     - 不 Repository 读写 Snapshot（repository.js；本层只读写「调度状态」）
//     - 不 Legacy Projection（legacy-view.js；本层不认识任何 Legacy 分组名）
//     - 不 Report / Pipeline / AI / Push
//
// 【为什么是独立 scheduler，而不是塞进 lib/scheduler.js】（8.5.8 §四/§五）
//   审计结论（与 Step 7-B4 新建 source-scheduler 同构）：
//     - lib/scheduler.js 是 **report 专用**：单例 + 单个 setTimeout 排「每天 08:00
//       Asia/Shanghai」，没有 tick，无法承载「每 15 分钟一次」的周期任务；
//       强行塞进去会把两种排程语义耦合（§十：不用 cron 表达 15 分钟业务周期）。
//     - lib/source-scheduler.js 是 **信源专用**（N 个 source × 各自 interval），
//       业务域与 Market 不同（§四十六：Source Lock ≠ Market Lock）。
//   → Market 沿用 B4 已确立的先例：**独立 tick scheduler**（默认 60s tick +
//     每次 tick 判断 nextRefreshAt，到期才执行），三者并存、互不阻塞。
//
// 【调度策略（第一版）】
//   intervalMinutes = 15（配置化，非法值 → 默认 15；最小 1，禁止 0 导致 busy loop）
//   enabled         = true（可关闭；关闭 = 不刷新，**绝不**清空已有 Market View）
//   startup         = **不立即请求 Provider**：无 nextRefreshAt 时排 now + interval（§27/§28）
//   restart         = 由 lastRefreshAt + interval 恢复（§29）
//   missed-run      = 最多 catch-up **一次**：跑完立刻把 nextRefreshAt 推到 now+interval（§30/§31）
//   timezone        = interval 是纯 duration（与墙钟无关）；持久化一律 UTC ISO（§三十二/三十三）
//
// 【锁】单进程内存锁（module 级 boolean），**不是**分布式锁（§十四）。
//   already_running 是明确的 SKIPPED 语义，**绝不**记成 PROVIDER_FAILED（§十五）。
//
// 【失败】本轮失败 → 记录 + 释放锁 + nextRefreshAt 推进一个周期 → 下一周期自然重试；
//   不做指数退避、不做 retry tree（§十七）；429/401/403/timeout 由 Provider 层处理（§十八/§十九）。
// ============================================================================

import * as persist from '../persist.js';
import { refreshAndProjectMarket } from './service.js';

// 调度状态文件（落在 FINHOT_STATE_DIR；生产 data/state 只在真正生产运行时出现）
export const MARKET_SCHEDULE_FILE = 'market_schedule.json';

export const DEFAULT_INTERVAL_MINUTES = 15;
export const MIN_INTERVAL_MINUTES = 1;
export const MAX_INTERVAL_MINUTES = 1440; // 1 天：周期上限，防止配置错误产生荒谬值
export const DEFAULT_TICK_MS = 60_000;    // tick 是「检查频率」，与业务 interval 无关（§十）

export const MARKET_REFRESH_STATUS = Object.freeze({
  SUCCESS: 'SUCCESS',
  FAILED: 'FAILED',
  SKIPPED: 'SKIPPED',
});

export const MARKET_SKIP_REASON = Object.freeze({
  DISABLED: 'disabled',
  NOT_DUE: 'not_due',
  ALREADY_RUNNING: 'already_running',
});

// ---------------------------------------------------------------------------
// 配置归一：非法值一律 fallback 到默认，**不让 Scheduler 崩溃 / busy loop**（§五十二/§五十三）
// ---------------------------------------------------------------------------

export function normalizeIntervalMinutes(v) {
  if (v === undefined || v === null || v === '') return DEFAULT_INTERVAL_MINUTES;
  const n = typeof v === 'number' ? v : Number(v); // 'abc' / {} / [] → NaN
  if (!Number.isFinite(n)) return DEFAULT_INTERVAL_MINUTES;
  const floored = Math.floor(n);
  // 0 / -1 / 0.5 → 小于最小周期 → 退回默认（绝不产生 busy loop）
  if (floored < MIN_INTERVAL_MINUTES) return DEFAULT_INTERVAL_MINUTES;
  return Math.min(floored, MAX_INTERVAL_MINUTES);
}

export function normalizeEnabled(v) {
  if (v === undefined || v === null || v === '') return true; // 默认开启
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
    if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  }
  return true; // 非法值 → 默认（与 interval 同一策略：不因配置错误静默停刷）
}

function envIntervalMinutes() {
  const raw = process.env.FINHOT_MARKET_REFRESH_MINUTES;
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
  return normalizeIntervalMinutes(raw);
}
function envEnabled() {
  const raw = process.env.FINHOT_MARKET_REFRESH_ENABLED;
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
  return normalizeEnabled(raw);
}

// ---------------------------------------------------------------------------
// 调度状态（最小集合：enabled / intervalMinutes / nextRefreshAt / lastRefreshAt + 诊断）
// ---------------------------------------------------------------------------

function emptySchedule() {
  return {
    enabled: true,
    intervalMinutes: DEFAULT_INTERVAL_MINUTES,
    nextRefreshAt: null,
    lastRefreshAt: null,     // 最后一次**触发**（含失败），用于重启恢复（§29）
    lastSuccessAt: null,
    lastStatus: null,        // SUCCESS / FAILED / SKIPPED
    lastError: null,
    lastSnapshotId: null,
    lastApplied: null,       // 本次 view 是否成功写入运行时 state.market
    refreshCount: 0,
    updatedAt: null,
  };
}

/** 读取（并归一）调度状态；missing/empty/corrupt 都不抛，corrupt 只 warn 不覆盖。 */
export function readMarketSchedule() {
  const r = persist.readStateJson(MARKET_SCHEDULE_FILE);
  const d = r.status === 'ok' && r.data && typeof r.data === 'object' && !Array.isArray(r.data) ? r.data : {};
  if (r.status === 'corrupt') {
    log('调度状态文件损坏，本次按默认配置启动（不覆盖原文件，直到下次写入）', 'error');
  }
  const base = emptySchedule();
  return {
    ...base,
    enabled: normalizeEnabled(d.enabled),
    intervalMinutes: normalizeIntervalMinutes(d.intervalMinutes),
    nextRefreshAt: typeof d.nextRefreshAt === 'string' ? d.nextRefreshAt : null,
    lastRefreshAt: typeof d.lastRefreshAt === 'string' ? d.lastRefreshAt : null,
    lastSuccessAt: typeof d.lastSuccessAt === 'string' ? d.lastSuccessAt : null,
    lastStatus: typeof d.lastStatus === 'string' ? d.lastStatus : null,
    lastError: typeof d.lastError === 'string' ? d.lastError : null,
    lastSnapshotId: typeof d.lastSnapshotId === 'string' ? d.lastSnapshotId : null,
    lastApplied: typeof d.lastApplied === 'boolean' ? d.lastApplied : null,
    refreshCount: Number.isFinite(Number(d.refreshCount)) ? Number(d.refreshCount) : 0,
    updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : null,
  };
}

function saveSchedule(patch) {
  const next = { ...readMarketSchedule(), ...patch, updatedAt: new Date().toISOString() };
  try {
    persist.writeStateJson(MARKET_SCHEDULE_FILE, next);
  } catch (e) {
    log(`写入调度状态失败（不影响本轮刷新结果）：${e?.message ?? String(e)}`, 'error');
  }
  return next;
}

// ---------------------------------------------------------------------------
// 到期计算（纯函数，便于测试；interval 是纯 duration，与墙钟/时区无关）
// ---------------------------------------------------------------------------

/** 下一次刷新时间：有 lastRefreshAt → last + interval；无 → now + interval（启动不立即刷新）。 */
export function computeNextRefreshAt(lastRefreshAt, intervalMinutes, now) {
  const ms = normalizeIntervalMinutes(intervalMinutes) * 60_000;
  const t = now instanceof Date ? now.getTime() : Date.parse(now);
  const from = Number.isFinite(t) ? t : Date.now();
  const base = lastRefreshAt ? Date.parse(lastRefreshAt) : NaN;
  return new Date((Number.isFinite(base) ? base : from) + ms).toISOString();
}

/** 是否到期：enabled=false 永不到期；无 nextRefreshAt → 不视为到期（启动不补跑）。 */
export function isMarketRefreshDue(schedule, now) {
  if (!schedule || schedule.enabled !== true) return false;
  const t = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(t)) return false;
  const n = schedule.nextRefreshAt ? Date.parse(schedule.nextRefreshAt) : NaN;
  if (!Number.isFinite(n)) return false;
  return n <= t;
}

// ---------------------------------------------------------------------------
// 单进程内存锁（**不是**分布式锁）—— Market 域专用，与 source/pipeline 锁隔离（§四十六）
// ---------------------------------------------------------------------------

let marketRefreshLock = false;
export function isMarketRefreshRunning() { return marketRefreshLock; }
function acquireMarketLock() {
  if (marketRefreshLock) return false;
  marketRefreshLock = true;
  return true;
}
function releaseMarketLock() { marketRefreshLock = false; }

// ---------------------------------------------------------------------------
// 运行时状态（单例；一个进程只有一个 Market Scheduler 定时器）
// ---------------------------------------------------------------------------

const realClock = {
  now: () => new Date(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

const state = {
  running: false,
  timer: null,
  tickMs: DEFAULT_TICK_MS,
  clock: realClock,
  startedAt: null,
  tickCount: 0,
  lastTickAt: null,
  lastTick: null,
  // 依赖注入（生产默认走 8.5.7 的 refreshAndProjectMarket；测试注入 mock）
  deps: {
    refresh: (opts) => refreshAndProjectMarket(opts),
    // 运行时 state.market 写入回调：由持有 state 的调用方注入（server.js）。
    // 默认 null = 本层不持有运行时 state（Scheduler 不知道 state 的存在，§二十二）
    applyView: null,
  },
  refreshOpts: {},   // 透传给 refreshMarketSnapshot（生产只带 trigger）
  logger: null,
};

function log(line, level = 'info') {
  const fn = state.logger;
  if (typeof fn === 'function') {
    try { fn(line, level); } catch { /* logger 失败不得影响调度 */ }
    return;
  }
  // §六十一：只输出可诊断摘要，绝不输出 Provider payload / secrets；错误截断防刷屏
  const safe = String(line).slice(0, 300);
  const out = level === 'error' ? console.error : console.log;
  out(`[FinHOT][market-scheduler] ${safe}`);
}

// ---------------------------------------------------------------------------
// Trigger：唯一的 Market Refresh 触发入口（Scheduler tick 与 Manual 都走这里）
// ---------------------------------------------------------------------------

/**
 * 触发一次 Market Refresh。
 *
 * §十五：已在运行 → { status:'SKIPPED', reason:'already_running' }，**不是** Provider failure。
 * §二十/§二十一：直接复用 refreshAndProjectMarket()（内部拿到 snapshot 即投影，不再回查 Repository）。
 * §二十二：本层不认识 groups/分组；只把 view 交给注入的 applyView 回调。
 *
 * @param {object} opts
 *   - force         true = Manual Trigger：绕过 enabled / due 判断，但**仍受同一把锁**约束（§七十）
 *   - trigger       透传给 refresh 的 trigger 标注（默认 manual/scheduler）
 *   - enabled / intervalMinutes / refreshOpts  覆盖
 * @returns {Promise<{status, reason, at, nextRefreshAt, snapshotId, status2?, view, applied, error}>}
 */
export async function triggerMarketRefresh(opts = {}) {
  const force = opts.force === true;
  const now = opts.now instanceof Date ? opts.now : new Date(state.clock.now());
  const nowIso = now.toISOString();

  const cur = readMarketSchedule();
  const enabled = force ? true : normalizeEnabled(opts.enabled ?? cur.enabled);
  const intervalMinutes = normalizeIntervalMinutes(opts.intervalMinutes ?? cur.intervalMinutes);

  if (enabled !== true) {
    return { status: MARKET_REFRESH_STATUS.SKIPPED, reason: MARKET_SKIP_REASON.DISABLED, at: nowIso, nextRefreshAt: cur.nextRefreshAt };
  }
  if (!force && !isMarketRefreshDue({ enabled, nextRefreshAt: cur.nextRefreshAt }, now)) {
    return { status: MARKET_REFRESH_STATUS.SKIPPED, reason: MARKET_SKIP_REASON.NOT_DUE, at: nowIso, nextRefreshAt: cur.nextRefreshAt };
  }
  if (!acquireMarketLock()) {
    return { status: MARKET_REFRESH_STATUS.SKIPPED, reason: MARKET_SKIP_REASON.ALREADY_RUNNING, at: nowIso, nextRefreshAt: cur.nextRefreshAt };
  }

  const nextAt = computeNextRefreshAt(nowIso, intervalMinutes, now); // 无论成败都推进一个周期
  try {
    const trigger = typeof opts.trigger === 'string' && opts.trigger.trim()
      ? opts.trigger.trim()
      : (force ? 'manual' : 'scheduler');
    const r = await state.deps.refresh({ trigger, ...state.refreshOpts, ...(opts.refreshOpts || {}) });

    if (!r || r.ok !== true) {
      const error = r?.error ?? 'unknown error';
      saveSchedule({
        lastRefreshAt: nowIso, nextRefreshAt: nextAt,
        lastStatus: MARKET_REFRESH_STATUS.FAILED, lastError: error,
        lastSnapshotId: null, lastApplied: false,
      });
      log(`market refresh failed: ${error}（保留旧 Market View，下一周期 ${nextAt} 重试）`, 'error');
      return {
        status: MARKET_REFRESH_STATUS.FAILED, reason: null, at: nowIso, nextRefreshAt: nextAt,
        snapshotId: null, view: null, applied: false, error,
      };
    }

    let applied = false;
    try {
      applied = typeof state.deps.applyView === 'function' ? !!state.deps.applyView(r.view, r) : false;
    } catch (e) {
      // applyView 失败不得让「已经成功的 Refresh」变成失败（Snapshot 已落库）
      log(`applyView 失败（Snapshot 已保存，不影响本次刷新结果）：${e?.message ?? String(e)}`, 'error');
    }
    saveSchedule({
      lastRefreshAt: nowIso, lastSuccessAt: nowIso, nextRefreshAt: nextAt,
      lastStatus: MARKET_REFRESH_STATUS.SUCCESS, lastError: null,
      lastSnapshotId: r.snapshotId ?? null, lastApplied: applied,
      refreshCount: cur.refreshCount + 1,
    });
    log(`market refresh success: snapshot=${r.snapshotId ?? '-'} status=${r.status ?? '-'} applied=${applied} next=${nextAt}`);
    return {
      status: MARKET_REFRESH_STATUS.SUCCESS, reason: null, at: nowIso, nextRefreshAt: nextAt,
      snapshotId: r.snapshotId ?? null, snapshotStatus: r.status ?? null, view: r.view ?? null, applied, error: null,
    };
  } catch (e) {
    const error = e?.message ?? String(e);
    saveSchedule({
      lastRefreshAt: nowIso, nextRefreshAt: nextAt,
      lastStatus: MARKET_REFRESH_STATUS.FAILED, lastError: error,
      lastSnapshotId: null, lastApplied: false,
    });
    log(`market refresh error: ${error}（保留旧 Market View，下一周期 ${nextAt} 重试）`, 'error');
    return {
      status: MARKET_REFRESH_STATUS.FAILED, reason: null, at: nowIso, nextRefreshAt: nextAt,
      snapshotId: null, view: null, applied: false, error,
    };
  } finally {
    releaseMarketLock(); // §十六：无论成败必须释放
  }
}

// ---------------------------------------------------------------------------
// Tick：到期才刷新，未到期只等下一次（不是 cron，也不是「tick 就刷新」）
// ---------------------------------------------------------------------------

export async function runMarketRefreshTick() {
  const now = new Date(state.clock.now());
  let result;
  try {
    result = await triggerMarketRefresh({ now });
  } catch (e) {
    // 兜底：trigger 内部已全包，这里只防注入依赖的同步异常打死定时器
    result = { status: MARKET_REFRESH_STATUS.FAILED, reason: null, at: now.toISOString(), error: e?.message ?? String(e) };
  }
  state.tickCount += 1;
  state.lastTickAt = now.toISOString();
  state.lastTick = result;
  if (state.running) arm();
  return result;
}

function arm() {
  if (!state.running) return;
  if (state.timer) { try { state.clock.clearTimeout(state.timer); } catch { /* ignore */ } }
  state.timer = state.clock.setTimeout(() => { runMarketRefreshTick(); }, state.tickMs);
}

// ---------------------------------------------------------------------------
// 启停（幂等；支持时钟/依赖注入，测试不依赖真实时间）
// ---------------------------------------------------------------------------

export function startMarketScheduler(opts = {}) {
  if (state.running) {
    return { started: false, reason: 'already_started', info: getMarketSchedulerInfo() };
  }
  if (opts.clock) state.clock = opts.clock;
  if (Number.isFinite(opts.tickMs)) state.tickMs = Math.max(1000, Math.floor(opts.tickMs));
  if (typeof opts.applyView === 'function') state.deps.applyView = opts.applyView;
  if (typeof opts.refresh === 'function') state.deps.refresh = opts.refresh;
  if (typeof opts.logger === 'function') state.logger = opts.logger;
  if (opts.refreshOpts && typeof opts.refreshOpts === 'object') {
    state.refreshOpts = { ...state.refreshOpts, ...opts.refreshOpts };
  }

  const now = new Date(state.clock.now());
  const cur = readMarketSchedule();
  // 配置优先级：显式入参 > 环境变量 > 已持久化 > 默认（§七：配置化，不硬编码在多处）
  const enabled = normalizeEnabled(opts.enabled ?? envEnabled() ?? cur.enabled);
  const intervalMinutes = normalizeIntervalMinutes(opts.intervalMinutes ?? envIntervalMinutes() ?? cur.intervalMinutes);
  // §28/§29：无 nextRefreshAt → 由 lastRefreshAt + interval 恢复；都没有 → now + interval
  // （启动**绝不**立即请求 Provider，Provider 不是 startup hard dependency，§二十七）
  // §55：由 disabled 重新开启 → **重新计算** nextRefreshAt，不补跑关闭期间的历史周期。
  const reEnabled = cur.enabled !== true && enabled === true;
  const nextRefreshAt = reEnabled
    ? new Date(now.getTime() + intervalMinutes * 60_000).toISOString()
    : (cur.nextRefreshAt || computeNextRefreshAt(cur.lastRefreshAt, intervalMinutes, now));
  saveSchedule({ enabled, intervalMinutes, nextRefreshAt });

  state.running = true;
  state.startedAt = now.toISOString();

  // 启动 tick（异步，不 await）：到期才刷新；未到期 → SKIPPED(not_due)。
  // tick 内部结束时会自行 arm()，故此处只在没有 pending tick 时才排定时器（避免双定时器）。
  let pending = null;
  if (opts.runImmediate !== false) pending = runMarketRefreshTick();
  if (!pending) arm();
  return { started: true, tickMs: state.tickMs, enabled, intervalMinutes, nextRefreshAt, pending, info: getMarketSchedulerInfo() };
}

export function stopMarketScheduler() {
  state.running = false;
  if (state.timer) { try { state.clock.clearTimeout(state.timer); } catch { /* ignore */ } state.timer = null; }
  // §56：不强杀正在跑的 Refresh；它跑完自行释放锁，此处只停止排程。
  return { running: false, inFlight: isMarketRefreshRunning() };
}

export function isMarketSchedulerRunning() { return state.running; }

export function getMarketSchedulerInfo() {
  const s = readMarketSchedule();
  return {
    running: state.running,
    inFlight: isMarketRefreshRunning(),
    tickMs: state.tickMs,
    startedAt: state.startedAt,
    tickCount: state.tickCount,
    lastTickAt: state.lastTickAt,
    lastTick: state.lastTick,
    enabled: s.enabled,
    intervalMinutes: s.intervalMinutes,
    nextRefreshAt: s.nextRefreshAt,
    lastRefreshAt: s.lastRefreshAt,
    lastSuccessAt: s.lastSuccessAt,
    lastStatus: s.lastStatus,
    lastError: s.lastError,
    lastSnapshotId: s.lastSnapshotId,
    lastApplied: s.lastApplied,
    refreshCount: s.refreshCount,
    // 明确标注锁能力边界：仅单进程内存锁（§十四）
    lockScope: 'single-process',
    multiInstanceLock: false,
  };
}

// 仅供测试：重置单例状态与注入（不修改其他模块）
export function _resetForTest(opts = {}) {
  stopMarketScheduler();
  marketRefreshLock = false;
  state.tickMs = opts.tickMs ?? DEFAULT_TICK_MS;
  state.clock = opts.clock ?? realClock;
  state.deps = {
    refresh: opts.refresh ?? ((o) => refreshAndProjectMarket(o)),
    applyView: opts.applyView ?? null,
  };
  state.refreshOpts = opts.refreshOpts ?? {};
  state.logger = opts.logger ?? null;
  state.startedAt = null;
  state.tickCount = 0;
  state.lastTickAt = null;
  state.lastTick = null;
}

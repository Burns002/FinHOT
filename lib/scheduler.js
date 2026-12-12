// ============================================================================
// FinHOT 调度层（Step 3 of MVP）—— 只负责“何时触发”，不执行任何任务逻辑
//
// 【职责边界】
// - 注册任务 / 计算下一次执行时间 / 定时触发 / 调用 tasks.runTask() / 更新调度状态 / 启停。
// - 绝不自行实现：buildDailyReport / runPipeline / dedup / 评分 / events / 采集 / 日报写入。
// - 绝不自行实现：任务锁、run_log、日报幂等（这些全部在 tasks.js + persist.js 内）。
// - 唯一执行入口：runTask('report')。scheduler 不得绕过 tasks.js。
//
// 【时区（用户硬性要求）】
// - “每天 08:00”严格解释为 Asia/Shanghai 08:00，使用 Intl 显式指定时区，
//   不依赖 Node 进程本地时区（不使用 new Date().setHours(8,0,0,0) 这类写法）。
// - task_state.nextRunAt / lastRunAt 持久化统一用 UTC ISO 字符串；
//   页面展示时再转换为北京时间（展示层职责，不在本文件）。
//
// 【启动恢复策略（明确要求，非隐式）】
// - 07:50 启动（未到今天 08:00）：不补跑，nextRunAt = 今天 08:00。
// - 08:30 启动 且 今天日报已存在：不补跑，nextRunAt = 明天 08:00。
// - 08:30 启动 且 今天日报不存在（错过 08:00 且未完成）：启动即【立即补跑一次】report，
//   但仍走 runTask('report') → persist.upsertDaily 的 date 幂等，当天日报永远只有一份。
// - 旧 RUNNING（崩溃遗留）不创建多个定时器：进程启动时 persist.initTaskState 已把
//   RUNNING→INTERRUPTED（见 persist.js）；scheduler 自身用 started 标志防重复注册。
//
// 【进程内锁】保持 Step 2 现状（单进程内存锁 + persist 状态），本步骤不升级为分布式锁。
// ============================================================================

import { runTask } from './tasks.js';
import * as persist from './persist.js';

// ---------------------------------------------------------------------------
// 时区工具：基于 Intl 显式 Asia/Shanghai，不依赖进程本地时区
// ---------------------------------------------------------------------------

// 上海（Asia/Shanghai）日历日 'YYYY-MM-DD'，使用 Intl 显式指定时区，
// 不依赖进程本地时区（修正：persist.shanghaiDate 的旧实现会受本地时区影响而错位）。
function shanghaiYMD(now) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const m = {};
  for (const p of parts) if (p.type !== 'literal') m[p.type] = p.value;
  return `${m.year}-${m.month}-${m.day}`;
}

// 计算某“墙钟时间（以该时区解释）”对应的真实 UTC 瞬间。
// 例：Shanghai 2026-09-29 08:00 → 对应的 UTC 瞬间（北京时间 +8，即 00:00Z）。
function wallClockToUtc(year, month, day, hh, mm, timeZone = 'Asia/Shanghai') {
  const wallAsUtc = Date.UTC(year, month - 1, day, hh, mm, 0); // 把墙钟当作 UTC 解释
  const off = tzOffsetMs(timeZone, new Date(wallAsUtc)); // 该时区相对 UTC 的偏移(ms)
  return new Date(wallAsUtc - off);
}

// 给定 UTC 瞬间 at，返回该时区相对 UTC 的偏移毫秒（墙钟 - 真实 UTC）。
function tzOffsetMs(timeZone, at) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(at);
  const m = {};
  for (const p of parts) if (p.type !== 'literal') m[p.type] = p.value;
  // Intl 个别实现午夜会返回 '24'，归一化
  let hour = +m.hour; if (hour === 24) hour = 0;
  const asUtc = Date.UTC(+m.year, +m.month - 1, +m.day, hour, +m.minute, +m.second);
  return asUtc - at.getTime();
}

// 计算下一次“每天 hour:minute（Asia/Shanghai）”的 UTC 瞬间。
// 若 now 已过今天的该时刻 → 返回明天；否则返回今天。
export function computeNextRun(now, { timeZone = 'Asia/Shanghai', hour = 8, minute = 0 } = {}) {
  const sd = shanghaiYMD(now); // 'YYYY-MM-DD'（上海日历日，Intl 显式时区，非本地）
  const [y, m, d] = sd.split('-').map(Number);
  const todaySlot = wallClockToUtc(y, m, d, hour, minute, timeZone);
  if (now.getTime() < todaySlot.getTime()) return todaySlot;
  return new Date(todaySlot.getTime() + 24 * 3600 * 1000); // +8 无夏令时，24h 后即为次日同时刻
}

// ---------------------------------------------------------------------------
// 启动计划（纯函数，不含定时器）：决定“是否立即补跑”与“nextRunAt”
// ---------------------------------------------------------------------------
export function planStartup(now) {
  const sd = shanghaiYMD(now);
  const [y, m, d] = sd.split('-').map(Number);
  const todaySlot = wallClockToUtc(y, m, d, 8, 0);
  const missed = now.getTime() > todaySlot.getTime(); // 今天的 08:00 是否已过
  // 今天的日报是否已生成（date 幂等键）。兼容 tasks.js 经 persist.shanghaiDate 写入的键，
  // 同时用本模块的 shanghaiYMD 兜底，避免旧实现的本地时区错位导致漏判。
  const done = !!persist.getDaily(sd) || !!persist.getDaily(persist.shanghaiDate(now));
  // 仅当“已错过 08:00 且 今天日报缺失”才立即补跑；其余情况只排下一次。
  const catchUp = missed && !done;
  return { catchUp, nextRunAtDate: computeNextRun(now) };
}

// ---------------------------------------------------------------------------
// 调度器状态（单例）：一个进程只应存在一个 scheduler 定时器
// ---------------------------------------------------------------------------

const realClock = {
  now: () => new Date(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

let clock = realClock;
let started = false;
let timer = null;

function arm(refNow) {
  if (!started) return;
  if (timer) clock.clearTimeout(timer);
  const next = refNow instanceof Date ? refNow : computeNextRun(refNow);
  persist.saveTaskState('report', { nextRunAt: next.toISOString() }); // 统一存 UTC
  const delay = Math.max(0, next.getTime() - clock.now().getTime());
  timer = clock.setTimeout(async () => {
    await trigger('report'); // 触发后由 trigger 的 finally 重新 arm
  }, delay);
  return next;
}

async function trigger(name) {
  try {
    await runTask(name); // 唯一执行入口：tasks.js（内部含锁/run_log/日报幂等）
  } catch (e) {
    // 调度器不得因任务失败而崩溃；失败已由 tasks/run_log 记录
  } finally {
    if (started) arm(computeNextRun(clock.now())); // 重新计算下一次 08:00（不把当前时刻当排程）
  }
}

export function startScheduler({ now, clock: c } = {}) {
  if (c) clock = c;
  if (started) return { started: false, reason: 'already_started' }; // 防止重复注册定时器
  started = true;
  const refNow = now ? new Date(now) : clock.now();
  const plan = planStartup(refNow);
  if (plan.catchUp) {
    // 立即补跑一次（仍走 runTask → upsertDaily 幂等，当天仅一份日报）
    persist.saveTaskState('report', { nextRunAt: plan.nextRunAtDate.toISOString() });
    const pending = trigger('report');
    return { started: true, catchUp: true, pending };
  }
  arm(plan.nextRunAtDate);
  return { started: true, catchUp: false };
}

export function stopScheduler() {
  started = false;
  if (timer) { clock.clearTimeout(timer); timer = null; }
}

export function isRunning() { return started; }

export function getSchedulerInfo() {
  const ts = persist.getTaskState('report') || {};
  return {
    running: started,
    schedule: ts.schedule || null,
    timezone: ts.timezone || null,
    nextRunAt: ts.nextRunAt || null,
    lastRunAt: ts.lastRunAt || null,
  };
}

// 仅供测试注入确定性时钟；不修改其他模块。
export function __setClock(c) { clock = c; }

// 仅供测试：重置调度器单例状态（started/timer），隔离用例。不修改其他模块。
export function _resetForTest() {
  started = false;
  if (timer) { try { clock.clearTimeout(timer); } catch {} timer = null; }
}

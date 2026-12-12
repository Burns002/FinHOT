// ============================================================================
// FinHOT Personal Digest Scheduler（Step 8.6.4）
//
// 【职责边界】
// - 只负责“何时触发 Personal Digest 生成”，不实现任何 Digest 生成/持久化逻辑。
// - 生成与持久化全部委托给：
//     · buildPersonalDigest()（lib/digest/builder.js）—— 纯函数，确定性
//     · repository.saveDigest()/getDigest()（lib/digest/repository.js）
//     · runPipeline()（lib/pipeline.js）—— 取得“本次执行时间”当天最新文章/事件
// - 时间计算【复用】lib/scheduler.js 导出的 computeNextRun（Asia/Shanghai，不依赖本地时区）。
// - 单进程内存锁 + 在途生成锁，与 lib/scheduler.js 同样的“不崩溃、幂等、启动补跑”语义。
//
// 【为什么是独立模块，而不是塞进 lib/scheduler.js】
// - lib/scheduler.js 是 **report 专用**：单例 + 单个 setTimeout 排「每天 08:00」。
//   本模块是 **digest 专用**：排「每天 08:05」，并自带“日报依赖 / 个性化缺失”的
//   业务约束（report 不存在这些约束）。两者职责不同，合并会污染 report 专用调度器。
// - 不修改 lib/scheduler.js / lib/tasks.js（审计已确认：新增独立 Digest Scheduler 即可完成目标）。
//
// 【时区（与 report 调度一致）】
// - 目标：Asia/Shanghai 每天 08:05。复用 computeNextRun（显式 Intl 时区，不依赖进程本地时区）。
// - digestId / date 由 persist.shanghaiDate(execTime) 计算，UTC 跨日不回退。
//
// 【启动与补跑策略（与 report 调度一致，且更保守）】
// - 07:5x 启动（未到今天 08:05）：不补跑，nextRunAt = 今天 08:05。
// - 08:10 启动 且 今天 Digest 已存在：不补跑，nextRunAt = 明天 08:05。
// - 08:10 启动 且 今天 Digest 缺失（错过 08:05 且未完成）：启动即【立即补跑一次】，
//   仍走 generateDigestForDate → 按 digestId 幂等覆盖，当天 Digest 永远只有一份。
// - 绝不“为了方便在启动时立即执行一次 Digest”（仅在“错过且缺失”时才补跑）。
// - 旧 RUNNING（崩溃遗留）不创建多个定时器：本模块用 started 标志防重复注册。
//
// 【日报依赖（§5）】
// - 当日日报（persist.getDaily(date)）必须存在才生成 Digest；
//   缺失 → 返回 DAILY_REPORT_NOT_FOUND，绝不读前一天日报冒充、绝不写伪成功。
// - 不依赖陈旧 currentState：runPipeline() 始终基于本次执行时间重新计算，得到当天最新数据。
//
// 【个性化缺失（§5.3）】
// - 当前无后端 watchlist（仅前端 localStorage）。默认 getWatchlist 返回 null →
//   Builder 返回 NO_PERSONALIZATION_DATA；本模块明确保留该状态，绝不伪装成个性化成功，
//   也绝不因为“无个性化”而丢弃一份已存在的真实个性化（SUCCESS）摘要。
//
// 【失败不覆盖有效摘要（§5.4 / §六）】
// - BUILD_ERROR / GENERATION_ERROR / SAVE_FAILED → 不写入，保留既有有效摘要。
// - 新生成 NO_PERSONALIZATION_DATA 且已存在 SUCCESS → 不覆盖（保留个性化成功）。
// - 新生成 SUCCESS → 始终覆盖（可把旧 NO_PERSONALIZATION_DATA 升级为个性化成功）。
// ============================================================================

import { computeNextRun } from '../scheduler.js';
import { shanghaiDate, getDaily, getTaskState, readStateJson } from '../persist.js';
import { runPipeline } from '../pipeline.js';
import { buildPersonalDigest, STATUS } from './builder.js';
import { saveDigest, getDigest } from './repository.js';
import {
  saveDigestRun, getRecentDigestRuns, getDigestRunsStoreHealth, markInterruptedRuns,
  makeRunId, TRIGGER, RUN_STATUS, DEFAULT_LIMIT, MAX_LIMIT,
} from './runs.js';

const DIGEST_HOUR = 8;
const DIGEST_MINUTE = 5;
const DIGEST_CRON = `${DIGEST_MINUTE} ${DIGEST_HOUR} * * *`;

// 日报依赖等待策略：Digest 到达执行时间时，若当日日报尚未持久化，
// 将按 intervalMs / maxAttempts 进行有限等待与重试；达到上限仍未出现则
// 返回 DAILY_REPORT_NOT_FOUND，不生成伪成功摘要，也不无限轮询。
//
// Step 8.6.10（验收实证）：原 interval=30s 的粒度太粗 —— 日报往往只晚几十毫秒落盘，
// Digest 却要白等一整个 30s 周期（阶段 B 实测 attempts=2 / waitMs=30000）。
// 现改为「细粒度探测 + 保留总预算」：每 2s 探测一次，最多 150 次，
// 总等待预算仍为 150 × 2s = 300s（5 分钟），与改造前完全一致，不允许无限等待。
const DAILY_WAIT_INTERVAL_MS = 2_000;
const DAILY_WAIT_MAX_ATTEMPTS = 150;
// 名义等待预算（= interval × attempts）。注意：waitForDaily 的实际最大睡眠为
// (maxAttempts-1) × interval = 298s（最后一次探测本身不睡眠），故该常量为名义上限，
// 实测略小 2s；此处【有意不改常量值】，以免影响既有默认行为与既有断言。
export const DAILY_WAIT_BUDGET_MS = DAILY_WAIT_INTERVAL_MS * DAILY_WAIT_MAX_ATTEMPTS; // 300_000
let defaultDailyWait = { maxAttempts: DAILY_WAIT_MAX_ATTEMPTS, intervalMs: DAILY_WAIT_INTERVAL_MS };

// Step 8.6.10-B2：当天有限重试策略（仅在当日日报等待超时后启用）
//
// 【为什么需要】原实现里，08:05 触发 → 等待 300s 仍未出现当日日报 → 直接 arm 到次日 08:05，
//   当天摘要永久缺失，只能靠进程重启的 planStartup 补跑一次。日报偶发延迟（管线重算慢、
//   上游 Provider 抖动、人工修复）都会导致「当天没有摘要」且无任何补救。
//
// 【参数与依据】
//   · 间隔分级：前 2 次 15 分钟，第 3 次起 60 分钟。
//     日报 08:00 触发、摘要 08:05 已等满 5 分钟；若仍超时，多数是「慢几分钟」→ 15 分钟快速补；
//     长尾是「人工修复后数小时」→ 60 分钟即可覆盖到午夜，又不会把运行记录刷爆（见 MAX_RUNS=200）。
//     若固定 60 分钟，「只晚 10 分钟」要等满 1 小时；若固定 30 分钟，覆盖全天需 31 次重试，
//     运行记录按 2 条/次计算可达 60+ 条/天，会挤掉更早的运行历史（MAX_RUNS=200）。
//   · 最晚允许【启动】时间：当天 23:50（Asia/Shanghai）。
//     与单次等待预算 300s 相加 = 23:55，仍早于「等待完成截止」23:59:59.999，留 4 分钟余量。
//   · 等待【完成】截止时间：当天 23:59:59.999。
//     单次等待预算被截断为 min(300s, 截止 - 本次执行时刻)，确保最后一次日报探测不跨到次日。
//     默认 08:05 触发时剩余约 16 小时，远大于 300s，故该截断在正常路径【不生效】，
//     仅在 23:50 之后仍启动（如手动调用）或注入更大预算时作为防御性约束。
//   · 最大重试次数：24（硬上限 / 保险丝）。正常情况下由 23:50 截止先触发（约 17 次），
//     该上限用于兜住时钟异常或被注入的异常参数，确保「绝不无限重试」。
const DAILY_RETRY_FAST_MS = 15 * 60 * 1000;   // 前 2 次重试间隔
const DAILY_RETRY_SLOW_MS = 60 * 60 * 1000;   // 第 3 次起重试间隔
const DAILY_RETRY_FAST_TIMES = 2;             // 使用快速间隔的次数
const DAILY_RETRY_MAX = 24;                   // 当天重试硬上限（保险丝）
const DAILY_RETRY_LATEST_HOUR = 23;           // 最晚允许启动重试（上海）
const DAILY_RETRY_LATEST_MINUTE = 50;
const DAILY_WAIT_DEADLINE_HOUR = 23;          // 等待完成截止（上海）
const DAILY_WAIT_DEADLINE_MINUTE = 59;
const DAILY_RETRY_WINDOW_HOUR = DAILY_RETRY_LATEST_HOUR; // 重试只能在 08:05–23:50 内启动

export const DAILY_RETRY_MAX_COUNT = DAILY_RETRY_MAX;
export const DAILY_RETRY_FAST_INTERVAL_MS = DAILY_RETRY_FAST_MS;
export const DAILY_RETRY_SLOW_INTERVAL_MS = DAILY_RETRY_SLOW_MS;

// 第 n 次重试（n 从 1 开始）应使用的间隔。
export function retryIntervalMs(n) {
  return n <= DAILY_RETRY_FAST_TIMES ? DAILY_RETRY_FAST_MS : DAILY_RETRY_SLOW_MS;
}

// 「今天 hour:minute（Asia/Shanghai）」对应的 UTC 瞬间 —— **无论该时刻是否已过**都返回今天的那一个。
// computeNextRun 返回的是「下一个 >= now 的该时刻」，若已过则给次日，需减 24h 回退到今天
// （与文件内 todaysSlot 同一策略；上海无夏令时，24h 即同日同时刻）。
function todaySlotAlways(now, hour, minute) {
  const cand = computeNextRun(now, { hour, minute });
  return shanghaiDate(cand) === shanghaiDate(now)
    ? cand
    : new Date(cand.getTime() - 24 * 3600 * 1000);
}

// 当前剩余可用的日报等待预算（毫秒）：不超过总预算，也不超过「当天等待完成截止」。
// 返回 { budgetMs, capped }：capped=true 表示被午夜截止截断（默认 08:05 触发时为 false）。
function remainingWaitBudgetMs(now) {
  const deadline = todaySlotAlways(now, DAILY_WAIT_DEADLINE_HOUR, DAILY_WAIT_DEADLINE_MINUTE);
  const remaining = deadline.getTime() + 59_999 - now.getTime(); // 23:59:00 + 59.999s = 23:59:59.999
  const budgetMs = Math.min(DAILY_WAIT_BUDGET_MS, Math.max(0, remaining));
  return { budgetMs, capped: budgetMs < DAILY_WAIT_BUDGET_MS };
}

// 由预算毫秒换算最大探测次数：保证最后一次探测落在截止之前
// （waitForDaily 的实际睡眠 = (maxAttempts-1) × intervalMs，故用 floor + 1）。
function attemptsForBudget(budgetMs, intervalMs) {
  const per = intervalMs > 0 ? intervalMs : 1;
  return Math.max(1, Math.floor(budgetMs / per) + 1);
}

/**
 * 决定「下一次该什么时候跑」——纯函数（无副作用），由 trigger() 的 finally 调用。
 *
 * @param {Date} now 本次决策时刻
 * @param {{reason?:string}|null} outcome 本次运行结果（runDigestNow 的返回值）
 * @param {{retryCount?:number, retryDate?:string|null}} state 当前重试计数（内存）
 * @returns {{mode:'daily'|'retry', nextRunAtDate:Date, retryCount:number, intervalMs?:number, reason:string}}
 *
 * 规则（Step 8.6.10-B2）：
 *   1) 只有 DAILY_REPORT_NOT_FOUND 才考虑当天重试；其它结果（含成功 / 无个性化 /
 *      BUILD_ERROR / SAVE_FAILED / DIGEST_STORE_UNAVAILABLE / WATCHLIST_UNAVAILABLE）一律排次日。
 *   2) 重试计数按【上海业务日】隔离：跨日自动归零，不影响次日 08:05 正常计划。
 *   3) 重试候选时刻必须同时满足：
 *        · now < 当天 23:50（最晚允许启动）；
 *        · candidate 仍属于同一上海业务日（不跨日执行）；
 *        · candidate >= 当天 08:05（只在「当天 08:05–23:50」窗口内执行）。
 *   4) 达到硬上限 DAILY_RETRY_MAX 后停止，排次日 08:05（绝不无限重试）。
 */
export function planNextRun(now, outcome, state = {}) {
  const date = shanghaiDate(now);
  const prevDate = state && typeof state.retryDate === 'string' ? state.retryDate : null;
  let count = prevDate === date && Number.isFinite(state?.retryCount) ? Number(state.retryCount) : 0;

  const dailyNext = computeNextRun(now, { hour: DIGEST_HOUR, minute: DIGEST_MINUTE });
  const base = { mode: 'daily', nextRunAtDate: dailyNext, retryCount: 0 };

  const retryable = !!outcome && outcome.reason === 'DAILY_REPORT_NOT_FOUND';
  if (!retryable || count >= DAILY_RETRY_MAX) {
    return { ...base, reason: retryable ? 'retry_budget_exhausted' : 'not_retryable_outcome' };
  }

  const latestStart = todaySlotAlways(now, DAILY_RETRY_LATEST_HOUR, DAILY_RETRY_LATEST_MINUTE);
  const firstSlot = todaySlotAlways(now, DIGEST_HOUR, DIGEST_MINUTE);
  if (now.getTime() >= latestStart.getTime()) {
    return { ...base, reason: 'past_latest_start' };
  }
  if (now.getTime() < firstSlot.getTime()) {
    // 当天 08:05 尚未到（例如午夜后启动补跑）：不属于当天重试窗口，排次日。
    return { ...base, reason: 'before_daily_slot' };
  }

  const intervalMs = retryIntervalMs(count + 1);
  const candidate = new Date(now.getTime() + intervalMs);
  // 执行时刻也必须落在当天且不晚于最晚允许启动时刻（防止 23:45 + 15min 落到 00:00 之后）。
  if (shanghaiDate(candidate) !== date) return { ...base, reason: 'would_cross_day' };
  if (candidate.getTime() > latestStart.getTime()) return { ...base, reason: 'past_latest_start' };

  return { mode: 'retry', nextRunAtDate: candidate, retryCount: count + 1, intervalMs, reason: 'daily_missing' };
}

// Step 8.6.10：摘要库文件名（与 lib/digest/repository.js 保持一致；该文件受保护不可改，
// 故在此以常量声明并只读探测，用于区分「当日无摘要」与「摘要库损坏不可读」）。
const DIGEST_STORE_FILE = 'personal_digests.json';

// ---------------------------------------------------------------------------
// 可注入依赖（默认走真实实现；测试可传入 deps 以模拟故障）
// ---------------------------------------------------------------------------
const defaultDeps = { runPipeline, buildPersonalDigest, saveDigest };

// ---------------------------------------------------------------------------
// 调度器状态（单例）：一个进程只应存在一个 digest 定时器
// ---------------------------------------------------------------------------
const realClock = {
  now: () => new Date(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

let clock = realClock;
let started = false;
let timer = null;
let generating = false;           // 在途生成锁（防止同一进程内定时/手动并发生成同一份）
let getWatchlist = null;           // 可选：后端 watchlist 提供方（当前项目无，默认 null）
let nextRunAtIso = null;
let lastRunAtIso = null;
let nextRunKind = null;             // Step 8.6.10-B2：'daily'（次日 08:05）| 'retry'（当天重试）

// Step 8.6.8：最近一次运行的内存镜像（重启即失；历史结果从 digest_runs.json 恢复）
let lastResult = null;             // 稳定结果码（SUCCESS / NO_PERSONALIZATION_DATA / DAILY_REPORT_NOT_FOUND / ...）
let lastError = null;              // 可诊断错误码（无堆栈、无路径）
let lastTrigger = null;            // SCHEDULED / STARTUP_CATCHUP / MANUAL
let lastRunId = null;
let lastDate = null;               // 最近一次运行的上海业务日期
let lastRunLogError = null;        // 运行记录【写入失败】的错误码（不因此中断摘要生成）
// Step 8.6.10-B2：当天重试计划（进程内存；重启归零，受 23:50 截止与硬上限约束，不宣称跨重启计数）
let retryDate = null;              // 当前重试计数所属的上海业务日（跨日自动失效）
let retryCount = 0;                // 当天已安排的重试次数
// Step 8.6.10：当前进程【在途】运行的 runId 集合 —— 启动恢复时据此排除自身，绝不误伤在途运行。
const inFlightRunIds = new Set();

// 上海（Asia/Shanghai）当天 08:05 对应的真实 UTC 瞬间。
// computeNextRun 给出“下一个 >= now 的 08:05”（今天或明天）；
// 用上海日历日判断 cand 是否落在“今天”，否则减 24h 得到今天 08:05（上海无夏令时）。
function todaysSlot(now) {
  const cand = computeNextRun(now, { hour: DIGEST_HOUR, minute: DIGEST_MINUTE });
  const dayMs = 24 * 3600 * 1000;
  return shanghaiDate(cand) === shanghaiDate(now) ? cand : new Date(cand.getTime() - dayMs);
}

function saveSchedulerState(nextIso, lastIso) {
  if (nextIso !== null && nextIso !== undefined) nextRunAtIso = nextIso;
  if (lastIso !== null && lastIso !== undefined) lastRunAtIso = lastIso;
}

// ---------------------------------------------------------------------------
// 启动计划（纯函数，不含定时器）：决定“是否立即补跑”与“nextRunAt”
// ---------------------------------------------------------------------------
export function planStartup(now) {
  const date = shanghaiDate(now);
  const slot = todaysSlot(now);
  const missed = now.getTime() > slot.getTime();            // 今天的 08:05 是否已过
  const done = !!getDigest(date);                           // 今天的 Digest 是否已生成
  const catchUp = missed && !done;                          // 仅“已错过 08:05 且 当天缺失”才补跑
  return { catchUp, date, nextRunAtDate: computeNextRun(now, { hour: DIGEST_HOUR, minute: DIGEST_MINUTE }) };
}

function arm(refNow, kind = 'daily') {
  if (!started) return;
  if (timer) clock.clearTimeout(timer);
  const next = refNow instanceof Date ? refNow : computeNextRun(refNow, { hour: DIGEST_HOUR, minute: DIGEST_MINUTE });
  saveSchedulerState(next.toISOString());
  nextRunKind = kind; // 'daily' | 'retry' —— 供状态查询区分「下次是正常计划」还是「当天重试」
  const delay = Math.max(0, next.getTime() - clock.now().getTime());
  timer = clock.setTimeout(async () => {
    await trigger(); // 触发后由 trigger 的 finally 重新 arm
  }, delay);
  return next;
}

// ---------------------------------------------------------------------------
// Step 8.6.10：判断 report 任务的 FAILED 是否是【本次等待期间新产生】的失败
// ---------------------------------------------------------------------------
// 背景：task_state.json 里的 FAILED 是**终态**，不会随新的一天自动清除；
// 直接看到 FAILED 就放弃等待，会把「昨天 / 上一次的失败」误判成「本次日报失败」。
//
// 判定证据（两条独立证据，满足其一即可；不依赖单一字段的字符串比较）：
//   ① 运行标识变化：cur.lastRunAt !== 基线 lastRunAt（且当前值非空）
//      —— 说明本次等待期间任务状态被重新写过；基线为空而当前有值同样算变化。
//   ② 失败计数增长：cur.failureCount 严格大于基线（基线缺失时要求 > 0）
//      —— lastRunAt 缺失 / 未变时的兜底证据（finishTask 每次失败都会 +1）。
//   ③ 时间校验：若 lastRunAt 可解析，必须不早于本次等待开始时刻，
//      否则即便 ①② 成立也视为「过期失败」，不提前退出。
//
// 【已知限制（不夸大）】若外部直接改写 task_state 为 FAILED 且既不更新 lastRunAt
// 也不增加 failureCount，则无法证明新鲜度 —— 此时按「不可证明」处理：继续等待到上限，
// 宁可多等，也绝不把过期失败当成本次执行失败。
function isFreshReportFailure(cur, baseline, waitStartMs) {
  if (!cur || cur.status !== 'FAILED') return false;
  const base = baseline || null;

  const curLast = typeof cur.lastRunAt === 'string' && cur.lastRunAt ? cur.lastRunAt : null;
  const baseLast = typeof base?.lastRunAt === 'string' && base.lastRunAt ? base.lastRunAt : null;
  const lastRunAtChanged = !!curLast && curLast !== baseLast;

  const curFails = Number.isFinite(Number(cur.failureCount)) ? Number(cur.failureCount) : null;
  const baseFails = Number.isFinite(Number(base?.failureCount)) ? Number(base.failureCount) : null;
  const failureCountGrew = curFails !== null && (baseFails === null ? curFails > 0 : curFails > baseFails);

  if (!(lastRunAtChanged || failureCountGrew)) return false;
  if (curLast) {
    const t = Date.parse(curLast);
    if (Number.isFinite(t) && Number.isFinite(waitStartMs) && t < waitStartMs) return false; // 过期失败
  }
  return true;
}

// ---------------------------------------------------------------------------
// 等待当日日报持久化（有限、可控；不阻塞主线程，可被配置覆盖）
// ---------------------------------------------------------------------------
// 返回 { daily, attempts, waitMs, elapsedMs, abortedBy? }：
//   attempts  = 实际探测次数（≤ maxAttempts）
//   waitMs    = 消耗掉的**配置等待预算**（intervalMs × 实际睡眠次数）
//   elapsedMs = **实测**等待耗时（毫秒；与配置预算分开记录，便于诊断）
//   abortedBy = 'REPORT_FAILED'（仅当确认是本次等待期间新产生的日报失败）
// 只探测 getDaily(date)：date 为上海业务日，绝不回退到前一天日报。
async function waitForDaily(date, opts = {}) {
  const { maxAttempts = DAILY_WAIT_MAX_ATTEMPTS, intervalMs = DAILY_WAIT_INTERVAL_MS, clock: waitClock = clock } = opts;
  const baseline = getTaskState('report') || null; // 本次等待开始时的任务状态基线
  const waitStartMs = Date.now();
  let attempts = 0;
  let waited = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    attempts = attempt + 1;
    const daily = getDaily(date);
    if (daily) return { daily, attempts, waitMs: waited, elapsedMs: Date.now() - waitStartMs };
    // 仅当日报任务在【本次等待期间】新失败才提前退出；过期 FAILED 继续等待。
    if (isFreshReportFailure(getTaskState('report'), baseline, waitStartMs)) {
      return { daily: null, attempts, waitMs: waited, elapsedMs: Date.now() - waitStartMs, abortedBy: 'REPORT_FAILED' };
    }
    if (attempt < maxAttempts - 1) {
      waited += intervalMs;
      await new Promise((r) => waitClock.setTimeout(r, intervalMs));
    }
  }
  return { daily: null, attempts, waitMs: waited, elapsedMs: Date.now() - waitStartMs };
}

// ---------------------------------------------------------------------------
// Step 8.6.8：运行记录写入（失败绝不影响摘要生成）
//
// - 同一 runId 覆盖写 → 「开始/结束」可关联到同一条记录；
// - ALREADY_RUNNING 等并发跳过使用**各自**的 runId，不会覆盖正在执行的那次记录；
// - 写入失败只记录 lastRunLogError，不向上抛、不改返回结果。
// ---------------------------------------------------------------------------
function recordRun(payload) {
  try {
    saveDigestRun(payload);
    lastRunLogError = null;
  } catch (e) {
    lastRunLogError = e?.message || String(e);
  } finally {
    // Step 8.6.10-B2：无论写入成功还是失败（含日志库损坏抛错），终态 runId 都必须脱离在途集合，
    // 否则在途集合只增不减，且下次启动的 markInterruptedRuns 会错误排除一个早已结束的 runId。
    // RUNNING 记录保持到被终态覆盖为止（不能提前移除，否则崩溃窗口失去保护）。
    if (payload?.status !== RUN_STATUS.RUNNING && payload?.runId) inFlightRunIds.delete(payload.runId);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Step 8.6.10：摘要库（personal_digests.json）健康探测 —— 只读，不写、不重建
// ---------------------------------------------------------------------------
// repository.getDigest() 在文件损坏时返回 null，与「当日确实没有摘要」不可区分。
// repository.js 受保护不可修改，故在调用层用 persist.readStateJson 判别：
//   corrupt  → 摘要库不可读（**绝不能**显示成「暂无摘要」，也绝不覆盖 / 重建该文件）
//   missing / empty / ok → 可用，此时 null 才表示「当日无摘要」
export function getDigestStoreHealth() {
  const r = readStateJson(DIGEST_STORE_FILE);
  return { available: r.status !== 'corrupt', corrupt: r.status === 'corrupt' }; // 不暴露文件路径
}

// ---------------------------------------------------------------------------
// Step 8.6.10：启动恢复 —— 上一进程遗留的 RUNNING 记录判为 INTERRUPTED
// ---------------------------------------------------------------------------
// 只处理 excludeRunIds（当前进程在途 runId）之外的 RUNNING 记录；
// 存储损坏时 markInterruptedRuns 抛错 → 只记 lastRunLogError，绝不静默重置、绝不覆盖文件。
function recoverInterruptedRuns() {
  try {
    return markInterruptedRuns({ excludeRunIds: [...inFlightRunIds] });
  } catch (e) {
    // 损坏 / 写入失败：只记录错误码，绝不静默重置、绝不覆盖文件
    lastRunLogError = e?.message || String(e);
    return 0;
  }
}

// 结果 → 运行记录状态（只做映射，不美化：失败就是失败）
function statusOfResult(r) {
  if (r?.ok) return r.status === STATUS.SUCCESS ? RUN_STATUS.SUCCESS : RUN_STATUS.NO_PERSONALIZATION_DATA;
  return r?.reason || RUN_STATUS.GENERATION_ERROR;
}

// ---------------------------------------------------------------------------
// 核心：为指定业务日期生成并保存 Digest（带在途锁 + 失败不覆盖有效摘要）
//
// 返回：
//   { ok:true, digest, saved, status }                      成功（SUCCESS 或 NO_PERSONALIZATION_DATA）
//   { ok:true, skippedOverwrite:true, reason:'KEEP_EXISTING_PERSONALIZED', digest }  新为无个性化但已存在个性化 → 保留
//   { ok:false, reason:'DAILY_REPORT_NOT_FOUND' }            当日日报缺失 / 等待超时
//   { ok:false, reason:'ALREADY_RUNNING' }                   在途生成中（并发防护；立即返回，不等待日报）
//   { ok:false, reason:'DIGEST_STORE_UNAVAILABLE' }          摘要库损坏（不生成、不覆盖、不重建）
//   { ok:false, reason:'WATCHLIST_UNAVAILABLE' }             读取后端 Watchlist 失败（有运行记录，不静默）
//   { ok:false, reason:'BUILD_ERROR' | 'GENERATION_ERROR' | 'SAVE_FAILED', ... }      失败（不写入）
//
// Step 8.6.10：每次运行先写 RUNNING（runId 相同），终态覆盖同一条；进程中途退出时
//   该 RUNNING 记录会在下次启动被判定为 INTERRUPTED（绝不误判为成功）。
// Step 8.6.10-B2：
//   · 在途锁【提前】到函数最前（写 RUNNING 之前）——同一进程的重复调用立即返回
//     ALREADY_RUNNING，不再空等整个日报等待窗口；锁用 try/finally 保证释放。
//   · watchlist 解析从 runDigestNow 移入此处（RUNNING 之后），读取失败时用同一 runId
//     落盘 WATCHLIST_UNAVAILABLE，而不是「没有任何记录地抛错」。
//   · 日报等待预算按「当天等待完成截止」截断，避免临近午夜启动后把等待拖到次日。
// ---------------------------------------------------------------------------
export async function generateDigestForDate(date, opts = {}) {
  const { now = new Date(), deps = defaultDeps } = opts;
  // watchlist：显式传入优先（含 null=无个性化）；否则由注入的 getWatchlist 提供方解析。
  const hasExplicitWatchlist = opts.watchlist !== undefined;
  const getWatchlistFn = typeof opts.getWatchlist === 'function' ? opts.getWatchlist : null;
  // Step 8.6.8：一次运行 = 一个 runId；开始与结束都写到同一条记录上。
  const runId = opts.runId || makeRunId();
  const trigger = opts.trigger || TRIGGER.SCHEDULED;
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const base = (extra = {}) => ({ runId, date, trigger, startedAt, ...extra });

  // 0) Step 8.6.10-B2：在途锁【最早】检查与置位。并发第二次调用在这里就直接返回，
  //    不进入日报等待（原实现位于 await waitForDaily 之后，会白等满 300s）。
  if (generating) {
    recordRun(base({
      status: RUN_STATUS.ALREADY_RUNNING,
      reason: RUN_STATUS.ALREADY_RUNNING,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - t0,
    }));
    return { ok: false, reason: 'ALREADY_RUNNING', runId };
  }
  generating = true;

  try {
    // 0.1) Step 8.6.10：运行【开始】即写 RUNNING 记录（在日报等待之前），使「生成中途进程退出」
    //     这类崩溃窗口可观测；终态用同一 runId 覆盖该记录。写入失败只记 lastRunLogError，
    //     绝不阻断摘要生成。
    inFlightRunIds.add(runId);
    recordRun(base({ status: RUN_STATUS.RUNNING, reason: RUN_STATUS.RUNNING }));

    // 0.2) Step 8.6.10-B2：解析后端 Watchlist（在 RUNNING 之后，失败可落盘）。
    let watchlist = null;
    if (hasExplicitWatchlist) {
      watchlist = opts.watchlist;
    } else if (getWatchlistFn) {
      try {
        watchlist = getWatchlistFn() || null;
      } catch (e) {
        // 明确失败状态 + 稳定错误码；不吞异常伪装成功，也不用未知异常冒充业务错误。
        recordRun(base({
          status: RUN_STATUS.WATCHLIST_UNAVAILABLE,
          reason: RUN_STATUS.WATCHLIST_UNAVAILABLE,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - t0,
          reportDate: null,
          error: 'watchlist_unavailable',
        }));
        return { ok: false, reason: RUN_STATUS.WATCHLIST_UNAVAILABLE, runId };
      }
    }

    // 0.3) Step 8.6.10：摘要库损坏 → 明确不可用。不等待、不生成、绝不覆盖或重建损坏文件。
    if (getDigestStoreHealth().corrupt) {
      recordRun(base({
        status: RUN_STATUS.DIGEST_STORE_UNAVAILABLE,
        reason: RUN_STATUS.DIGEST_STORE_UNAVAILABLE,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - t0,
        reportDate: null,
      }));
      return { ok: false, reason: RUN_STATUS.DIGEST_STORE_UNAVAILABLE, runId };
    }

    // 1) 当日日报必须存在且有效 —— 否则有限等待；达到上限仍未出现则明确返回，
    //    绝不伪造、不读前一天、不把失败当作当日永久完成。
    const waitOpts = { ...defaultDailyWait, ...(opts.dailyWait || {}) };
    // 1.1) Step 8.6.10-B2：等待预算按「当天等待完成截止」截断。
    //      仅当调用方【未显式指定】maxAttempts 时生效（测试注入保持原语义）。
    if (!(opts.dailyWait && Number.isFinite(Number(opts.dailyWait.maxAttempts)))) {
      const { budgetMs } = remainingWaitBudgetMs(now);
      waitOpts.maxAttempts = Math.min(waitOpts.maxAttempts, attemptsForBudget(budgetMs, waitOpts.intervalMs));
    }
    const w = await waitForDaily(date, waitOpts);
    const daily = w.daily;
    if (!daily) {
      recordRun(base({
        status: RUN_STATUS.DAILY_REPORT_NOT_FOUND,
        reason: RUN_STATUS.DAILY_REPORT_NOT_FOUND,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - t0,
        reportDate: null,
        attempts: w.attempts,
        waitMs: w.waitMs,
        elapsedMs: w.elapsedMs,
        // 仅当确认是「本次等待期间新产生」的日报失败才标注，过期 FAILED 不在此列
        error: w.abortedBy === 'REPORT_FAILED' ? 'REPORT_TASK_FAILED' : null,
      }));
      return { ok: false, reason: 'DAILY_REPORT_NOT_FOUND', runId };
    }

    // 2) 取得“本次执行时间”当天的【最新】文章与事件（runPipeline 始终基于 now 重新计算，
    //    不依赖陈旧的 currentState；read-only 重算，无网络写入）。
    const { state } = await deps.runPipeline();

    // 3) 调用 Builder（显式输入；不读 localStorage、不编造 watchlist）
    let digest;
    try {
      digest = deps.buildPersonalDigest({
        articles: state.allProcessed || [],
        events: state.events || [],
        reportRef: daily,
        watchlist,
        execTime: now,
      });
    } catch (e) {
      recordRun(base({
        status: RUN_STATUS.BUILD_ERROR,
        reason: RUN_STATUS.BUILD_ERROR,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - t0,
        reportDate: daily.date ?? null,
        attempts: w.attempts,
        waitMs: w.waitMs,
        elapsedMs: w.elapsedMs,
        error: e?.message || String(e),
      }));
      return { ok: false, reason: 'BUILD_ERROR', error: e?.message || String(e), runId };
    }

    // 4) 覆盖策略（§5.4 / §六）：NO_PERSONALIZATION_DATA 不得覆盖已有的 SUCCESS；
    //    SUCCESS 始终覆盖（可把旧 NO_PERSONALIZATION_DATA 升级为个性化成功）；
    //    失败（BUILD_ERROR / SAVE_FAILED 已在上面/后面返回）不写入，保留既有有效摘要。
    if (digest.status !== STATUS.SUCCESS) {
      const existing = getDigest(date);
      if (existing && existing.status === STATUS.SUCCESS) {
        recordRun(base({
          status: RUN_STATUS.NO_PERSONALIZATION_DATA,
          reason: 'KEEP_EXISTING_PERSONALIZED',
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - t0,
          reportDate: daily.date ?? null,
          attempts: w.attempts,
          waitMs: w.waitMs,
          elapsedMs: w.elapsedMs,
          digestId: existing.digestId ?? null,
          digestStatus: existing.status ?? null,
          preservedExistingSuccess: true,
        }));
        return { ok: true, skippedOverwrite: true, reason: 'KEEP_EXISTING_PERSONALIZED', digest: existing, runId };
      }
    }

    const saved = deps.saveDigest(digest);
    if (!saved.ok) {
      recordRun(base({
        status: RUN_STATUS.SAVE_FAILED,
        reason: RUN_STATUS.SAVE_FAILED,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - t0,
        reportDate: daily.date ?? null,
        attempts: w.attempts,
        waitMs: w.waitMs,
        elapsedMs: w.elapsedMs,
        digestId: digest.digestId ?? null,
        digestStatus: digest.status ?? null,
        error: saved.error || null,
      }));
      return { ok: false, reason: 'SAVE_FAILED', saved, runId };
    }
    recordRun(base({
      status: digest.status === STATUS.SUCCESS ? RUN_STATUS.SUCCESS : RUN_STATUS.NO_PERSONALIZATION_DATA,
      reason: digest.status === STATUS.SUCCESS ? RUN_STATUS.SUCCESS : RUN_STATUS.NO_PERSONALIZATION_DATA,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - t0,
      reportDate: daily.date ?? null,
      attempts: w.attempts,
      waitMs: w.waitMs,
      elapsedMs: w.elapsedMs,
      digestId: digest.digestId ?? null,
      digestStatus: digest.status ?? null,
      preservedExistingSuccess: false,
    }));
    return { ok: true, digest, saved, status: digest.status, runId };
  } catch (e) {
    // runPipeline 等异常：记录失败，不崩溃、不覆盖有效摘要
    recordRun(base({
      status: RUN_STATUS.GENERATION_ERROR,
      reason: RUN_STATUS.GENERATION_ERROR,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - t0,
      reportDate: daily?.date ?? null,
      attempts: w.attempts,
      waitMs: w.waitMs,
      elapsedMs: w.elapsedMs,
      error: e?.message || String(e),
    }));
    return { ok: false, reason: 'GENERATION_ERROR', error: e?.message || String(e), runId };
  } finally {
    generating = false;
  }
}

// 单次触发（定时与手动共用，共享在途锁）：用本次执行时间计算业务日期。
// Step 8.6.10-B2：watchlist 不再在这里解析（否则 getWatchlist() 抛错会在写 RUNNING 之前中断，
// 导致该次运行完全无记录）；改为把提供方函数传给 generateDigestForDate，在 RUNNING 之后解析。
export async function runDigestNow(opts = {}) {
  const now = opts.now || clock.now();
  const date = shanghaiDate(now);
  const trigger = opts.trigger || TRIGGER.SCHEDULED;
  const getWatchlistFn = opts.watchlist === undefined && typeof getWatchlist === 'function'
    ? getWatchlist
    : undefined;
  const r = await generateDigestForDate(date, {
    watchlist: opts.watchlist, now, deps: opts.deps, dailyWait: opts.dailyWait, trigger,
    getWatchlist: getWatchlistFn,
  });
  // Step 8.6.8：内存镜像（重启即失；历史结果从 digest_runs.json 恢复）
  lastResult = statusOfResult(r);
  lastError = r.ok ? null : (r.reason || null);
  lastTrigger = trigger;
  lastRunId = r.runId || null;
  lastDate = date;
  if (r.ok || r.reason === 'KEEP_EXISTING_PERSONALIZED') {
    saveSchedulerState(null, now.toISOString());
  }
  return r;
}

async function trigger(triggerType = TRIGGER.SCHEDULED) {
  let outcome = null;
  try {
    // 定时触发：watchlist 由模块级 getWatchlist 提供（默认 null）
    outcome = await runDigestNow({ trigger: triggerType });
  } catch {
    // 调度器不得因任务失败而崩溃；结果未知时不安排当天重试（宁可保守）
    outcome = null;
  } finally {
    if (started) {
      // Step 8.6.10-B2：按本次结果决定「当天有限重试」还是「次日 08:05」。
      const now = clock.now();
      const plan = planNextRun(now, outcome, { retryCount, retryDate });
      retryDate = shanghaiDate(now);
      retryCount = plan.retryCount;
      arm(plan.nextRunAtDate, plan.mode);
    }
  }
}

export function startDigestScheduler({ now, clock: c, getWatchlist: gw, dailyWait } = {}) {
  if (c) clock = c;
  if (typeof gw === 'function') getWatchlist = gw;
  if (dailyWait) defaultDailyWait = { ...defaultDailyWait, ...dailyWait };
  if (started) return { started: false, reason: 'already_started' }; // 防止重复注册定时器
  started = true;
  // Step 8.6.10：启动即把【上一进程遗留】的 RUNNING 记录判为 INTERRUPTED（排除本进程在途运行）。
  // 此时尚无任何本进程运行被触发，故只可能命中遗留记录；失败只记 lastRunLogError，不阻断启动。
  const interrupted = recoverInterruptedRuns();
  const refNow = now ? new Date(now) : clock.now();
  const plan = planStartup(refNow);
  if (plan.catchUp) {
    // 立即补跑一次（仍走 generateDigestForDate → 按 digestId 幂等覆盖，当天仅一份）
    saveSchedulerState(plan.nextRunAtDate.toISOString());
    const pending = trigger(TRIGGER.STARTUP_CATCHUP);
    return { started: true, catchUp: true, interrupted, pending };
  }
  arm(plan.nextRunAtDate, 'daily');
  return { started: true, catchUp: false, interrupted };
}

export function stopDigestScheduler() {
  started = false;
  generating = false;
  if (timer) { clock.clearTimeout(timer); timer = null; }
}

export function isDigestRunning() { return started; }

/**
 * 调度器【内存】状态（重启即失；历史结果由 getDigestStatus 从 digest_runs.json 恢复）。
 *
 * Step 8.6.8 新增字段（全部为真实内存值，不做推断、不伪造）：
 *   isRunning   —— 在途生成锁（generating），真实反映「此刻是否正在生成」
 *   lastResult  —— 最近一次运行的稳定结果码
 *   lastError   —— 最近一次失败的可诊断错误码（无堆栈 / 无路径）
 *   lastTrigger —— SCHEDULED / STARTUP_CATCHUP / MANUAL
 *   lastRunId   —— 最近一次运行的 runId
 *   lastDate    —— 最近一次运行的上海业务日期
 * Step 8.6.10-B2 新增字段：
 *   nextRunKind —— 'daily' | 'retry'（下次执行是正常计划还是当天重试）
 *   retryCount  —— 当天已安排的重试次数（内存；重启归零，受 23:50 截止与硬上限约束）
 *   retryDate   —— 上述计数所属的上海业务日
 */
export function getDigestSchedulerInfo() {
  return {
    running: started,
    schedule: DIGEST_CRON,
    timezone: 'Asia/Shanghai',
    nextRunAt: nextRunAtIso,
    lastRunAt: lastRunAtIso,
    isRunning: generating,
    lastResult,
    lastError,
    lastTrigger,
    lastRunId,
    lastDate,
    lastRunLogError,
    nextRunKind,
    retryCount,
    retryDate,
  };
}

/**
 * 装配 Digest Admin 状态（**只读**：不触发生成、不触发 AI、不请求 Provider）。
 *
 * 【内存 vs 持久化】明确区分：
 *   - scheduler.* 全部来自内存，未启动时 running=false、nextRunAt=null（绝不伪装已启动）；
 *   - lastRun   来自 digest_runs.json；lastRunSource 标明 'memory'（与内存镜像同一 runId）
 *     或 'persisted'（重启后恢复的历史结果）——重启后【不会】宣称调度器仍在运行；
 *   - isRunning 只取内存生成锁，绝不把历史成功记录当作「正在运行」。
 *
 * 【存储损坏】runs 返回 **null**（不是 []），表达「历史不可用」；
 *   store.corrupt = true，HTTP 层据此返回明确 500，而不是假装空历史。
 *
 * 【摘要库损坏】（Step 8.6.10）digestStore.corrupt = true 且 latestDigest = null：
 *   与「当日确实没有摘要」明确区分（后者 digestStore.available=true）；
 *   损坏库**不会**被读取为「无摘要」，也不会被覆盖或自动重建。
 */
export async function getDigestStatus(opts = {}) {
  const limit = typeof opts?.limit === 'number' || typeof opts?.limit === 'string'
    ? Number(opts.limit)
    : DEFAULT_LIMIT;
  const scheduler = getDigestSchedulerInfo();
  const store = getDigestRunsStoreHealth();

  let runs = null;
  let lastRun = null;
  if (store.available) {
    runs = getRecentDigestRuns({ limit });
    lastRun = runs[0] || null;
  }

  const date = shanghaiDate(new Date());
  // Step 8.6.10：区分「当日无摘要」与「摘要库损坏不可读」——损坏时 latestDigest=null，
  // 但 digestStore.corrupt=true，前端必须显示「存储不可用」而不是「暂无摘要」。
  const digestStore = getDigestStoreHealth();
  const latest = digestStore.corrupt ? null : getDigest(date);

  return {
    scheduler,
    lastRun,
    lastRunSource: !lastRun ? 'none' : (lastRun.runId && lastRun.runId === scheduler.lastRunId ? 'memory' : 'persisted'),
    latestDigest: latest
      ? {
          digestId: latest.digestId ?? null,
          date: latest.date ?? null,
          status: latest.status ?? null,
          generatedAt: latest.generatedAt ?? null,
          stats: latest.stats ?? null,
        }
      : null,
    digestStore: { available: digestStore.available, corrupt: digestStore.corrupt },
    runs,
    store: { available: store.available, corrupt: store.corrupt, maxRuns: store.maxRuns },
    limits: { default: DEFAULT_LIMIT, max: MAX_LIMIT },
    generatedAt: new Date().toISOString(),
  };
}

// 仅供测试注入确定性时钟；不修改其他模块。
export function __setClock(c) { clock = c; }

// 仅供测试：重置调度器单例状态（started/timer/generating/状态），隔离用例。不修改其他模块。
export function _resetForTest() {
  started = false;
  generating = false;
  inFlightRunIds.clear();
  getWatchlist = null; // 避免上一用例注入的 getWatchlist 残留影响后续用例
  if (timer) { try { clock.clearTimeout(timer); } catch {} timer = null; }
  nextRunAtIso = null;
  lastRunAtIso = null;
  nextRunKind = null;
  retryCount = 0;
  retryDate = null;
  lastResult = null;
  lastError = null;
  lastTrigger = null;
  lastRunId = null;
  lastDate = null;
  lastRunLogError = null;
  defaultDailyWait = { maxAttempts: DAILY_WAIT_MAX_ATTEMPTS, intervalMs: DAILY_WAIT_INTERVAL_MS };
}

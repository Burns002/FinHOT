// ============================================================================
// Step 7-C3.2：规则型自适应采集间隔（纯函数，零依赖）
//
// 【设计约束（已拍板，不重新设计）】
//   1. sources.json 的 intervalMinutes 永远是人工 Base Interval；本模块只读不写、绝不修改它。
//   2. adaptive interval 只在计算 nextFetchAt 时使用；不新增持久化字段。
//   3. retryAt 失败退避机制完全独立；本模块不读不写 retryAt。
//   4. okRuns < 3 时直接使用 Base Interval（尊重人工配置，不钳制）。
//   5. 只有 fetch_runs 中 status === 'ok' 的记录计入成功样本。
//   6. 历史窗口固定为最近 7 天。
//   7. 第一版只用 newCount（新增数量）+ 成功记录；不使用抓取耗时。
//   8. minInterval = 15，maxInterval = 180（可经 opts 覆盖，默认即此）。
//
// 【自适应桶】（按最近 7 天 newCount 计算 newItemsPerDay）
//   >= 10 条/天 → Base × 0.5
//   >= 3 条/天  → Base × 1
//   >= 0.5 条/天 → Base × 2
//   < 0.5 条/天 → Base × 4
//   分桶结果统一 clamp 到 15 <= adaptive <= 180；
//   <3 次成功的直通 base 不钳制（尊重人工 intervalMinutes，符合约束 1/4）。
//
// 【可测试性】now 可经 opts.now 注入（Date / ISO 字符串 / 时间戳），
//   不依赖真实系统日期，避免测试耦合。
// ============================================================================

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WINDOW_MS = 7 * DAY_MS;
const DEFAULT_MIN = 15;
const DEFAULT_MAX = 180;

// 将任意分钟数钳制为 [min, max] 内的整数；非有限值回落到 min。
export function clampInterval(minutes, min, max) {
  const m = Math.round(Number(minutes));
  if (!Number.isFinite(m)) return min;
  return Math.min(max, Math.max(min, m));
}

// 最近窗口内成功样本的新增总量 / 天数 → 日均新增条数。
export function activeNewPerDay(okRuns, windowMs) {
  const total = okRuns.reduce((s, r) => s + (Number(r && r.newCount) || 0), 0);
  return total / (windowMs / DAY_MS);
}

// 日均新增 → 桶系数（离散取值，避免逐次微调产生的调度抖动）。
export function adaptiveFactor(newPerDay) {
  if (newPerDay >= 10) return 0.5; // 非常活跃 → 缩短
  if (newPerDay >= 3) return 1;    // 正常
  if (newPerDay >= 0.5) return 2;  // 低频
  return 4;                        // 长期无更新 → 拉长
}

// 主入口：计算某 source 的下一次自适应间隔（分钟，整数）。
//   source: { intervalMinutes }（其余字段忽略，且不修改 source）
//   runs:   fetch_runs 数组（{ sourceId, status, newCount, startedAt, ... }）
//   opts:   { now, windowMs, minInterval, maxInterval }
export function computeAdaptiveInterval(source, runs, opts = {}) {
  const base = Number(source && source.intervalMinutes) || 60;
  const minI = opts.minInterval != null ? Number(opts.minInterval) : DEFAULT_MIN;
  const maxI = opts.maxInterval != null ? Number(opts.maxInterval) : DEFAULT_MAX;
  const windowMs = opts.windowMs != null ? Number(opts.windowMs) : DEFAULT_WINDOW_MS;

  // 日期计算显式、可注入（now），不依赖真实系统日期。
  const now = opts.now != null
    ? (opts.now instanceof Date ? opts.now.getTime()
      : (typeof opts.now === 'number' ? opts.now : Date.parse(opts.now)))
    : Date.now();

  const runsArr = Array.isArray(runs) ? runs : [];
  // 仅 status==='ok' 且落在窗口内的计入成功样本；FAILED 不计入、窗口外不参与。
  const okRuns = runsArr.filter((r) => {
    if (!r || r.status !== 'ok') return false;
    const t = Date.parse(r.startedAt);
    if (!Number.isFinite(t)) return false;
    return (now - t) <= windowMs;
  });

  // 约束 4/5：成功样本 < 3 → 直接使用 Base Interval（不钳制，尊重人工配置）。
  if (okRuns.length < 3) return base;

  const newPerDay = activeNewPerDay(okRuns, windowMs);
  const factor = adaptiveFactor(newPerDay);
  return clampInterval(base * factor, minI, maxI);
}

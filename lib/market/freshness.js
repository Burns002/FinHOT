// ============================================================================
// Step 8.5.11 — Market Freshness Policy（Quote 级「数据新鲜度」判定，纯函数层）
//
// 【本层回答的唯一问题】
//   这条 Quote 的**数据**够不够新？
//
// 【本层不回答的问题】（必须严格分开，8.5.11 §6/§7）
//   - Provider 请求成功了吗？      → FetchRun.status（refresh.js deriveRunStatus）
//   - 这条 Quote 本次取到值了吗？  → quote.status（FRESH=本次取到 / STALE=Last Known 回退）
//   - 什么时候再去抓一次？        → lib/market/scheduler.js（15 分钟 = 刷新频率，**不是**阈值）
//
//   因此「Provider SUCCESS + quote.status=FRESH + freshness=STALE」是**合法且常见**的组合：
//   Provider 成功返回了 6 天前的 ECB 参考日，请求没错，但数据确实旧。
//
// 【为什么 freshness 不能等于 quote.status】
//   quote.status 是 **availability**（值从哪来），freshness 是 **data age**（数据有多新）。
//   8.5.11 §7 允许保持现有 status 字段不拆，但语义必须钉死：
//     status    = FRESH（本次 Provider 取到）/ STALE（Last Known 回退）/ UNAVAILABLE（无值）
//     freshness = FRESH（业务时间在窗口内）/ STALE（超出窗口）/ UNKNOWN（无法判断）
//
// 【铁律】（8.5.11 §2，沿用 8.5.10）
//   - 不修改任何 quote.timestamp / timestampKind（8.5.10 语义原样保留）
//   - 绝不用 Date.now() 冒充业务时间；now 只能作为「判定参照时刻」由调用方注入
//   - timestampKind ≠ provider 的时间**不参与**年龄判断（§8/§10）→ 一律 UNKNOWN
//     理由：unknown（东财无可靠业务时间）/ fetched（只有抓取时间）都无法证明市场数据多新，
//           宁可 UNKNOWN，也不能把「刚抓到的旧数据」说成新的。
//   - 不引入交易日历（§12）：周末/节假日导致的「看起来很旧」会在报告里记为已知限制，
//     绝不实现开闭市 / 夏令时 / 节假日表。
//
// 【Freshness Window 不是全局常量】（§11）
//   按「源方真实更新频率」分两档（见下方 FRESHNESS_WINDOW_MS 的取值依据）：
//     intraday 高频/盘中（股票、指数）        24h
//     daily    日频参考（ECB 参考日、CFETS 中间价） 96h
//   15 分钟 Scheduler 周期**绝不**出现在本文件。
//
// 【硬边界】
//   - 纯函数：不做 I/O、不读 Repository、不调 Provider、不取时钟（now 由调用方注入）
//   - 不 import repository / refresh / scheduler / admin（无循环依赖，本层是叶子）
//   - 只 import normalize.js 的 quoteTimestampKind / TIMESTAMP_KIND（唯一时间口径来源）
// ============================================================================

import { quoteTimestampKind, parseProviderTimestamp, TIMESTAMP_KIND } from './normalize.js';

// ---------------------------------------------------------------------------
// 枚举（与 8.5.10 的 TIMESTAMP_KIND 并列，不是它的替代品）
// ---------------------------------------------------------------------------

/** Quote 级新鲜度。UNKNOWN ≠ STALE：没有可靠业务时间时，不得凭空判定陈旧。 */
export const FRESHNESS_STATUS = Object.freeze({
  FRESH: 'FRESH',     // 有 provider 业务时间，且在窗口内
  STALE: 'STALE',     // 有 provider 业务时间，但已超出该档位窗口
  UNKNOWN: 'UNKNOWN', // 无法判断（无业务时间 / 时间为 fetched 口径 / 无适用档位）
});

/** 新鲜度档位 = 源方的「正常更新频率档」，不是资产类别标签。 */
export const FRESHNESS_TIER = Object.freeze({
  INTRADAY: 'intraday', // 高频 / 盘中
  DAILY: 'daily',       // 日频参考
});

/**
 * 各档位允许的最大数据年龄（窗口）。取值依据（审计结论，非拍脑袋）：
 *
 *   intraday = 24h  股票 / 指数：覆盖「相邻两个常规交易时段」的常态间隔
 *                   —— 美股收盘→次日开盘约 9.5h，A股收盘→次日开盘约 18h。
 *                   超过 24h 意味着至少错过一个完整交易时段 → 判 STALE。
 *
 *   daily    = 96h  ECB 参考日 / CFETS 中间价：源方**每工作日**只更新一次，
 *                   最长常规间隔是「周五 → 周一」= 72h，
 *                   96h 给出 1 天冗余，避免周末刚过就被误判陈旧；
 *                   超过 96h 说明源方已连续多日未更新 → 判 STALE。
 *
 * ⚠️ 已知限制（§12 无交易日历）：长假（春节 / 圣诞）期间的日频数据可能超过 96h，
 *    届时会被判 STALE（保守方向：宁可提醒「数据旧」，不可假装新鲜）。
 */
export const FRESHNESS_WINDOW_MS = Object.freeze({
  [FRESHNESS_TIER.INTRADAY]: 24 * 60 * 60 * 1000,
  [FRESHNESS_TIER.DAILY]: 96 * 60 * 60 * 1000,
});

/** 判定理由（可观测：Admin / 测试据此知道「为什么是这个结论」）。 */
export const FRESHNESS_REASON = Object.freeze({
  WITHIN_WINDOW: 'within_window',           // provider 时间，窗口内
  BEYOND_WINDOW: 'beyond_window',           // provider 时间，超窗口
  NO_BUSINESS_TIMESTAMP: 'no_business_timestamp', // 无 timestamp（东财等）
  NON_BUSINESS_KIND: 'non_business_kind',   // 有 timestamp 但口径 = fetched
  UNPARSEABLE_TIMESTAMP: 'unparseable_timestamp', // timestamp 存在但无法解析
  FUTURE_TIMESTAMP: 'future_timestamp',     // 业务时间晚于参照时刻（异常，不猜）
  NO_POLICY_TIER: 'no_policy_tier',         // 没有适用的档位
  NO_REFERENCE_NOW: 'no_reference_now',     // 缺参照时刻
  NOT_A_QUOTE: 'not_a_quote',               // 非对象 / null
});

// ---------------------------------------------------------------------------
// 档位解析（§5：按 provider 优先，其次 assetType）
// ---------------------------------------------------------------------------

// Provider → 档位（**源方更新频率**是唯一依据，与 providerSymbol / provenance.ref 无关）
export const FRESHNESS_TIER_BY_PROVIDER = Object.freeze({
  eastmoney: FRESHNESS_TIER.INTRADAY, // 证券行情（盘中高频；当前无业务时间 → 恒 UNKNOWN）
  cfets: FRESHNESS_TIER.DAILY,        // 人民币汇率中间价：日频
  ecb: FRESHNESS_TIER.DAILY,          // 欧元参考汇率：日频参考日
});

// Provider 未登记时的兜底：按资产类别（与 GROUP_META 同源语义，不另立分类体系）
export const FRESHNESS_TIER_BY_ASSET_TYPE = Object.freeze({
  index: FRESHNESS_TIER.INTRADAY,
  stock: FRESHNESS_TIER.INTRADAY,
  fx: FRESHNESS_TIER.DAILY,
  commodity: FRESHNESS_TIER.DAILY,
});

function cleanStr(v) {
  return typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null;
}

/**
 * 解析该 Quote 适用的新鲜度档位（纯函数）。
 * @returns {{tier: string|null, windowMs: number|null, source: 'provider'|'assetType'|null}}
 *          tier=null 表示「无适用档位」→ 调用方应判 UNKNOWN（不猜窗口）。
 */
export function resolveFreshnessPolicy(quote) {
  if (!quote || typeof quote !== 'object' || Array.isArray(quote)) {
    return { tier: null, windowMs: null, source: null };
  }
  const provider = cleanStr(quote?.provenance?.provider);
  if (provider && Object.prototype.hasOwnProperty.call(FRESHNESS_TIER_BY_PROVIDER, provider)) {
    const tier = FRESHNESS_TIER_BY_PROVIDER[provider];
    return { tier, windowMs: FRESHNESS_WINDOW_MS[tier], source: 'provider' };
  }
  const assetType = cleanStr(quote?.assetType);
  if (assetType && Object.prototype.hasOwnProperty.call(FRESHNESS_TIER_BY_ASSET_TYPE, assetType)) {
    const tier = FRESHNESS_TIER_BY_ASSET_TYPE[assetType];
    return { tier, windowMs: FRESHNESS_WINDOW_MS[tier], source: 'assetType' };
  }
  return { tier: null, windowMs: null, source: null };
}

// ---------------------------------------------------------------------------
// 核心判定
// ---------------------------------------------------------------------------

// 时间 → epoch ms。字符串先按 ISO 解析；纯数字串（Unix epoch）交给 8.5.10 的统一严格解析器，
// 保证「同一份时间在 freshness 与时间语义层结论一致」；解析不出 → NaN（不猜、不回退当前时间）。
function toEpochMs(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && v.trim()) {
    const direct = Date.parse(v);
    if (Number.isFinite(direct)) return direct;
    const iso = parseProviderTimestamp(v);
    return iso === null ? NaN : Date.parse(iso);
  }
  return NaN;
}

/**
 * 单条 Quote 的新鲜度判定（纯函数；now 由调用方注入，本层不取时钟）。
 *
 * 判定顺序（§8/§9/§10）：
 *   1. 非对象                         → UNKNOWN / not_a_quote
 *   2. timestamp 缺失                 → UNKNOWN / no_business_timestamp
 *   3. timestamp 存在但不可解析       → UNKNOWN / unparseable_timestamp
 *   4. timestampKind ≠ provider       → UNKNOWN / non_business_kind（fetched 口径）
 *   5. 无适用档位                     → UNKNOWN / no_policy_tier
 *   6. 缺参照时刻 now                 → UNKNOWN / no_reference_now
 *   7. 业务时间晚于 now               → UNKNOWN / future_timestamp（不猜、不吸收）
 *   8. ageMs <= windowMs              → FRESH / within_window
 *   9. ageMs >  windowMs              → STALE / beyond_window
 *
 * @param {object} quote
 * @param {object} opts { now: string|number|Date } 判定参照时刻（一般是本次 fetchedAt）
 * @returns {{freshness: string, tier: string|null, windowMs: number|null,
 *            ageMs: number|null, reason: string}}
 */
export function evaluateQuoteFreshness(quote, opts = {}) {
  const unknown = (reason, tier = null, windowMs = null) => ({
    freshness: FRESHNESS_STATUS.UNKNOWN, tier, windowMs, ageMs: null, reason,
  });

  if (!quote || typeof quote !== 'object' || Array.isArray(quote)) {
    return unknown(FRESHNESS_REASON.NOT_A_QUOTE);
  }

  const rawTs = quote.timestamp;
  // 任何 number（含 NaN / Infinity）都视为「有值但需解析」，由 toEpochMs 判定是否可用
  const hasTs = typeof rawTs === 'string' ? rawTs.trim() !== '' : typeof rawTs === 'number';
  if (!hasTs) return unknown(FRESHNESS_REASON.NO_BUSINESS_TIMESTAMP);

  const tsMs = toEpochMs(rawTs);
  if (!Number.isFinite(tsMs)) return unknown(FRESHNESS_REASON.UNPARSEABLE_TIMESTAMP);

  // 只有 provider 口径才是真正的市场业务时间（§9）；fetched / unknown 一律不参与年龄判断
  const kind = quoteTimestampKind(quote);
  if (kind !== TIMESTAMP_KIND.PROVIDER) {
    const reason = kind === TIMESTAMP_KIND.FETCHED
      ? FRESHNESS_REASON.NON_BUSINESS_KIND
      : FRESHNESS_REASON.NO_BUSINESS_TIMESTAMP;
    return unknown(reason);
  }

  const policy = resolveFreshnessPolicy(quote);
  if (!policy.tier || !policy.windowMs) return unknown(FRESHNESS_REASON.NO_POLICY_TIER);

  const nowMs = toEpochMs(opts?.now ?? null);
  if (!Number.isFinite(nowMs)) return unknown(FRESHNESS_REASON.NO_REFERENCE_NOW, policy.tier, policy.windowMs);

  const ageMs = nowMs - tsMs;
  if (ageMs < 0) {
    return unknown(FRESHNESS_REASON.FUTURE_TIMESTAMP, policy.tier, policy.windowMs);
  }

  const freshness = ageMs <= policy.windowMs ? FRESHNESS_STATUS.FRESH : FRESHNESS_STATUS.STALE;
  return {
    freshness,
    tier: policy.tier,
    windowMs: policy.windowMs,
    ageMs,
    reason: freshness === FRESHNESS_STATUS.FRESH
      ? FRESHNESS_REASON.WITHIN_WINDOW
      : FRESHNESS_REASON.BEYOND_WINDOW,
  };
}

/**
 * 批量打标：给每条 Quote 追加 `freshness` 字段。
 * 【纯函数】不改原对象、不改 timestamp / timestampKind / status 任何既有字段。
 *
 * @param {Array} quotes
 * @param {object} opts { now }
 * @returns {Array} 新数组；非数组输入 → []
 */
export function annotateQuotesFreshness(quotes, opts = {}) {
  if (!Array.isArray(quotes)) return [];
  return quotes.map((q) => {
    if (!q || typeof q !== 'object' || Array.isArray(q)) return q;
    return { ...q, freshness: evaluateQuoteFreshness(q, opts).freshness };
  });
}

/**
 * 派生聚合（不落盘、不是新 Schema）：让 Admin / 测试一眼看到「几条新 / 几条旧 / 几条未知」。
 * 缺失 freshness 字段（历史 Snapshot）一律计入 unknown —— 不假装已判定。
 */
export function summarizeQuoteFreshness(quotes) {
  const list = Array.isArray(quotes) ? quotes.filter((q) => q && typeof q === 'object') : [];
  const count = (s) => list.filter((q) => q.freshness === s).length;
  const fresh = count(FRESHNESS_STATUS.FRESH);
  const stale = count(FRESHNESS_STATUS.STALE);
  return {
    total: list.length,
    fresh,
    stale,
    unknown: list.length - fresh - stale,
  };
}

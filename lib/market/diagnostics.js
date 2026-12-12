// ============================================================================
// Step 8.5.12 — Market Data Quality Diagnostics & Explainability（**纯派生**诊断层）
//
// 【本层回答的唯一问题】
//   这条 Quote 为什么是现在这个状态？它可信到什么程度？
//
// 【本层不回答的问题】（沿用 8.5.10 / 8.5.11 的严格分离）
//   - 什么时候去抓？      → lib/market/scheduler.js（15 分钟 = 刷新频率）
//   - Provider 请求成功了吗？ → FetchRun.status（refresh.js deriveRunStatus）
//   - 数据有多新？        → lib/market/freshness.js（本层**复用**它的结论，不重算策略）
//
// 【三个维度，绝不合并】
//   availability  值从哪来   CURRENT(本次取到) / LAST_KNOWN(历史回退) / UNAVAILABLE
//   freshness     数据有多新 FRESH / STALE / UNKNOWN
//   reasonCode    为什么     稳定机器可读码（本层唯一新增词表）
//   → 「Provider SUCCESS + availability=CURRENT + freshness=STALE」
//     必须解释为 **provider_data_stale**（源方成功但数据旧），
//     **绝不能**解释成 provider 失败。
//
// 【硬边界：能算就不存】（§8 / §10 / §11）
//   - 本层**不落盘**：诊断对象是读时派生的，Snapshot / FetchRun Schema **零修改**。
//   - 不新增 reasonText / ageMs / tier / reason 到持久化结构；文案由 reasonCode 派生。
//   - 不复制整份 Quote / Snapshot（§23）：只回引用级的身份 + 判定结论。
//   - 不读 HTTP response / XML / headers / 原始 payload（§6），
//     也**不 import 任何 Provider Adapter** —— 换 Provider 无需改本层。
//   - 不复制 provenance 成另一套字段（§7）：只取 provenance.provider 这一个身份字段。
//
// 【不变性】
//   - 纯函数：无 I/O、无 Repository、无 Scheduler、无 Date.now()（now 由调用方注入）
//   - 不修改传入的 quote / snapshot（只读；测试有 immutability 断言）
//   - 不改 8.5.10 时间语义：不写回 timestamp / timestampKind / snapshotUpdatedAt / fetchedAt
//   - 不改 8.5.11 Freshness Policy：窗口与档位仍由 freshness.js 独家决定，本层只消费
//
// 【依赖方向】diagnostics → { normalize.js, freshness.js }（叶子，无环）
// ============================================================================

import { quoteTimestampKind, TIMESTAMP_KIND } from './normalize.js';
import {
  FRESHNESS_STATUS,
  FRESHNESS_REASON,
  evaluateQuoteFreshness,
  resolveFreshnessPolicy,
} from './freshness.js';

// ---------------------------------------------------------------------------
// 词表（稳定 / 少量 / 可测试 / 无动态文本 / 无 URL / 无原始响应）
// ---------------------------------------------------------------------------

/**
 * 可用性（availability）：这个值**从哪来**。
 * ⚠️ 刻意不复用 FRESH / STALE 这两个已被 status 与 freshness 双重占用的词，
 *    避免「值从哪来」与「数据有多新」在诊断输出里再次混淆（§14）。
 */
export const AVAILABILITY = Object.freeze({
  CURRENT: 'CURRENT',         // 本次 Provider 取到（quote.status = FRESH）
  LAST_KNOWN: 'LAST_KNOWN',   // 历史 Snapshot 回退（quote.status = STALE）
  UNAVAILABLE: 'UNAVAILABLE', // 无值（既没取到、也没有 Last Known）
  UNKNOWN: 'UNKNOWN',         // 无 status 字段（manager 直出 / 极旧历史数据）
});

/**
 * 诊断结论码（reasonCode）。**唯一新增的稳定词表**，14 个。
 * 命名规则：<来源>_<时间判定>，让「哪一维出问题」一眼可见。
 *
 * 为什么细粒度如此划分：
 *   - provider_data_stale 与 provider 失败必须可分（§4.B / §5）
 *   - future_timestamp 与 no_business_timestamp 必须可分（§13）
 *   - last_known_* 三档保留「availability stale」与「data stale」同时存在的表达（§4.D）
 */
export const QUALITY_REASON = Object.freeze({
  // —— 本次取到（availability = CURRENT）——
  PROVIDER_FRESH: 'provider_fresh',                    // 取到 + 业务时间在窗口内
  PROVIDER_DATA_STALE: 'provider_data_stale',          // 取到 + 业务时间超窗口（**不是** Provider 失败）
  NO_BUSINESS_TIMESTAMP: 'no_business_timestamp',      // 取到 + 无可靠业务时间（Eastmoney）
  UNPARSEABLE_TIMESTAMP: 'unparseable_timestamp',      // 取到 + 时间存在但无法解析
  NON_BUSINESS_TIMESTAMP: 'non_business_timestamp',    // 取到 + 时间口径是 fetched（非业务时间）
  FUTURE_TIMESTAMP: 'future_timestamp',                // 业务时间晚于参照时刻（异常，不猜）
  NO_POLICY_TIER: 'no_policy_tier',                    // 无适用新鲜度档位
  NO_REFERENCE_TIME: 'no_reference_time',              // 未注入参照时刻，无法判定

  // —— 历史回退（availability = LAST_KNOWN）——
  LAST_KNOWN_FRESH: 'last_known_fresh',                // 回退值，但其业务时间仍在窗口内
  LAST_KNOWN_DATA_STALE: 'last_known_data_stale',      // 回退值 + 该值本身已超窗口（两维皆旧）
  LAST_KNOWN_UNKNOWN: 'last_known_unknown',            // 回退值 + 无法判断新旧

  // —— 其它 ——
  UNAVAILABLE: 'unavailable',                          // 无值可用
  NOT_A_QUOTE: 'not_a_quote',                          // 输入不是 Quote 对象

  // —— 静态回退（Step 8.5.17）——
  //   seed = data/market.json 静态历史数据：既不是 CURRENT（本次取到），
  //   也不是 FRESH（窗口内），必须显式表达为 fallback，绝不伪装成实时行情。
  SEED_STATIC: 'seed_static',
});

/** unavailable[] 条目的失败类型（从 manager 的 reason 归一，不落盘）。 */
export const UNAVAILABLE_KIND = Object.freeze({
  NO_PROVIDER: 'no_provider',           // 没有 Provider 认领该资产
  PROVIDER_ERROR: 'provider_error',     // Provider 请求/解析报错
  PROVIDER_NO_DATA: 'provider_no_data', // Provider 认领了但没返回该资产
  UNSPECIFIED: 'unspecified',           // 未知原因（不猜）
});

// 未注入 now 时：用 Snapshot 已落盘的 freshness（8.5.11 按 fetchedAt 打标）反推 reason，
// 保证「同一个结论」在有无参照时刻时都落在同一套 reasonCode 上。
const PERSISTED_REASON_BY_FRESHNESS = Object.freeze({
  [FRESHNESS_STATUS.FRESH]: FRESHNESS_REASON.WITHIN_WINDOW,
  [FRESHNESS_STATUS.STALE]: FRESHNESS_REASON.BEYOND_WINDOW,
  [FRESHNESS_STATUS.UNKNOWN]: FRESHNESS_REASON.NO_BUSINESS_TIMESTAMP,
});

// ---------------------------------------------------------------------------
// 人类可读文案（**Code 稳定，文案派生**；本函数不参与任何落盘路径）
// ---------------------------------------------------------------------------

export const QUALITY_REASON_TEXT = Object.freeze({
  [QUALITY_REASON.PROVIDER_FRESH]: '本次获取成功，数据在新鲜度窗口内',
  [QUALITY_REASON.PROVIDER_DATA_STALE]: '本次获取成功，但业务数据已超过新鲜度窗口（非 Provider 失败）',
  [QUALITY_REASON.NO_BUSINESS_TIMESTAMP]: '本次获取成功，但没有可靠业务时间，无法判断新旧',
  [QUALITY_REASON.UNPARSEABLE_TIMESTAMP]: '本次获取成功，但业务时间无法解析',
  [QUALITY_REASON.NON_BUSINESS_TIMESTAMP]: '本次获取成功，但时间口径是抓取时间，不能当作市场数据时间',
  [QUALITY_REASON.FUTURE_TIMESTAMP]: '业务时间晚于参照时刻，无法判断新旧',
  [QUALITY_REASON.NO_POLICY_TIER]: '没有适用的新鲜度档位，无法判断新旧',
  [QUALITY_REASON.NO_REFERENCE_TIME]: '缺少判定参照时刻，无法判断新旧',
  [QUALITY_REASON.LAST_KNOWN_FRESH]: '本次未取到，使用历史快照的值，且该值仍在新鲜度窗口内',
  [QUALITY_REASON.LAST_KNOWN_DATA_STALE]: '本次未取到，使用历史快照的值，且该值本身已超窗口',
  [QUALITY_REASON.LAST_KNOWN_UNKNOWN]: '本次未取到，使用历史快照的值，无法判断该值新旧',
  [QUALITY_REASON.UNAVAILABLE]: '既未取到，也没有可用的历史值',
  [QUALITY_REASON.NOT_A_QUOTE]: '输入不是合法的 Quote',
  [QUALITY_REASON.SEED_STATIC]: '静态历史回退数据，非实时行情',
});

/** reasonCode → 中文短句（未知 code → null，绝不返回动态文本）。 */
export function describeQualityReason(code) {
  if (typeof code !== 'string') return null;
  return QUALITY_REASON_TEXT[code] ?? null;
}

// ---------------------------------------------------------------------------
// 内部工具（纯函数）
// ---------------------------------------------------------------------------

function cleanStr(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function isFreshnessStatus(v) {
  return v === FRESHNESS_STATUS.FRESH || v === FRESHNESS_STATUS.STALE || v === FRESHNESS_STATUS.UNKNOWN;
}

function resolveAvailability(quote) {
  const status = cleanStr(quote?.status)?.toUpperCase() ?? null;
  if (status === 'FRESH') return AVAILABILITY.CURRENT;
  if (status === 'STALE') return AVAILABILITY.LAST_KNOWN;
  if (status === 'UNAVAILABLE') return AVAILABILITY.UNAVAILABLE;
  return AVAILABILITY.UNKNOWN;
}

// （availability, freshness 判定）→ reasonCode。唯一映射点，保证可测试。
function mapReasonCode(availability, evReason) {
  const lk = availability === AVAILABILITY.LAST_KNOWN;
  switch (evReason) {
    case FRESHNESS_REASON.WITHIN_WINDOW:
      return lk ? QUALITY_REASON.LAST_KNOWN_FRESH : QUALITY_REASON.PROVIDER_FRESH;
    case FRESHNESS_REASON.BEYOND_WINDOW:
      return lk ? QUALITY_REASON.LAST_KNOWN_DATA_STALE : QUALITY_REASON.PROVIDER_DATA_STALE;
    case FRESHNESS_REASON.NO_BUSINESS_TIMESTAMP:
      return lk ? QUALITY_REASON.LAST_KNOWN_UNKNOWN : QUALITY_REASON.NO_BUSINESS_TIMESTAMP;
    case FRESHNESS_REASON.UNPARSEABLE_TIMESTAMP:
      return lk ? QUALITY_REASON.LAST_KNOWN_UNKNOWN : QUALITY_REASON.UNPARSEABLE_TIMESTAMP;
    case FRESHNESS_REASON.NON_BUSINESS_KIND:
      return lk ? QUALITY_REASON.LAST_KNOWN_UNKNOWN : QUALITY_REASON.NON_BUSINESS_TIMESTAMP;
    case FRESHNESS_REASON.FUTURE_TIMESTAMP:
      return lk ? QUALITY_REASON.LAST_KNOWN_UNKNOWN : QUALITY_REASON.FUTURE_TIMESTAMP;
    case FRESHNESS_REASON.NO_POLICY_TIER:
      return lk ? QUALITY_REASON.LAST_KNOWN_UNKNOWN : QUALITY_REASON.NO_POLICY_TIER;
    case FRESHNESS_REASON.NOT_A_QUOTE:
      return QUALITY_REASON.NOT_A_QUOTE;
    case FRESHNESS_REASON.NO_REFERENCE_NOW:
    default:
      return lk ? QUALITY_REASON.LAST_KNOWN_UNKNOWN : QUALITY_REASON.NO_REFERENCE_TIME;
  }
}

function emptyDiagnostic(reasonCode) {
  return {
    assetId: null,
    availability: AVAILABILITY.UNKNOWN,
    available: false,
    freshness: FRESHNESS_STATUS.UNKNOWN,
    reasonCode,
    provider: null,
    timestampKind: TIMESTAMP_KIND.UNKNOWN,
    fromCurrentFetch: false,
    lastKnownFrom: null,
    timestamp: null,
    ageMs: null,
    tier: null,
    windowMs: null,
  };
}

// ---------------------------------------------------------------------------
// 核心：单条 Quote 诊断
// ---------------------------------------------------------------------------

/**
 * 解释一条 Quote 的数据质量（**纯派生**，不修改输入、不落盘）。
 *
 * @param {object} quote 标准化 quote（含 provenance / status / freshness / lastKnownFrom）
 * @param {object} [opts] { now } 判定参照时刻（一般是 Snapshot.fetchedAt）
 * @returns {{
 *   assetId: string|null,
 *   availability: 'CURRENT'|'LAST_KNOWN'|'UNAVAILABLE'|'UNKNOWN',
 *   available: boolean,
 *   freshness: 'FRESH'|'STALE'|'UNKNOWN',
 *   reasonCode: string,
 *   provider: string|null,
 *   timestampKind: 'provider'|'fetched'|'unknown',
 *   fromCurrentFetch: boolean,
 *   lastKnownFrom: string|null,
 *   timestamp: string|null,
 *   ageMs: number|null,
 *   tier: string|null,
 *   windowMs: number|null
 * }}
 */
export function explainQuoteQuality(quote, opts = {}) {
  if (!quote || typeof quote !== 'object' || Array.isArray(quote)) {
    return emptyDiagnostic(QUALITY_REASON.NOT_A_QUOTE);
  }

  const availability = resolveAvailability(quote);

  // 新鲜度：优先用本次注入的参照时刻现算（保证与 8.5.11 Policy 完全一致）；
  // 未注入 now 时退回 Snapshot 里已落盘的 freshness（不假装没判过）。
  const hasNow = opts?.now !== undefined && opts?.now !== null;
  const ev = evaluateQuoteFreshness(quote, { now: opts?.now });
  let eff = ev;
  if (!hasNow && isFreshnessStatus(quote.freshness)) {
    eff = { ...ev, freshness: quote.freshness, reason: PERSISTED_REASON_BY_FRESHNESS[quote.freshness] };
  }

  const policy = resolveFreshnessPolicy(quote);
  const kind = quoteTimestampKind(quote);

  return {
    assetId: cleanStr(quote.assetId),
    availability,
    available: availability === AVAILABILITY.CURRENT || availability === AVAILABILITY.LAST_KNOWN,
    freshness: eff.freshness,
    reasonCode: mapReasonCode(availability, eff.reason),
    // §7：只取 provider 这一身份字段，不复制 inputs / ref / method 等
    provider: cleanStr(quote?.provenance?.provider),
    timestampKind: kind,
    fromCurrentFetch: availability === AVAILABILITY.CURRENT,
    // §14：来源看 lastKnownFrom，新旧看 freshness —— 两者语义独立
    lastKnownFrom: availability === AVAILABILITY.LAST_KNOWN ? (cleanStr(quote.lastKnownFrom)) : null,
    timestamp: typeof quote.timestamp === 'string' ? quote.timestamp : null,
    // §11：ageMs 只在 provider 口径下存在（business age），读时派生、不落盘
    ageMs: Number.isFinite(eff.ageMs) ? eff.ageMs : null,
    tier: policy.tier,
    windowMs: policy.windowMs,
  };
}

// ---------------------------------------------------------------------------
// unavailable[] 条目诊断
// ---------------------------------------------------------------------------

/**
 * 归一 manager 的 unavailable reason → 稳定 kind（不含动态报错文本、不含 URL）。
 * 原因文本可能夹带 Provider 报错串 / URL，本层**绝不外传**（§17）。
 */
export function classifyUnavailableReason(reason) {
  const r = cleanStr(reason)?.toLowerCase() ?? null;
  if (!r) return UNAVAILABLE_KIND.UNSPECIFIED;
  if (r === 'no_provider') return UNAVAILABLE_KIND.NO_PROVIDER;
  if (r.startsWith('provider_error')) return UNAVAILABLE_KIND.PROVIDER_ERROR;
  if (r === 'provider_no_data') return UNAVAILABLE_KIND.PROVIDER_NO_DATA;
  return UNAVAILABLE_KIND.UNSPECIFIED;
}

/**
 * unavailable 条目 → 归属 Provider（**best-effort 派生，绝不猜**）。
 * manager 落盘的条目只有 {assetId, reason}，没有 provider —— 本层不新增落盘字段，
 * 而是用 stats.providers 精确反查：reason 形如 `provider_error:<msg>` 时，
 * 与 providers[k].error 全等匹配才认定；`provider_no_data` 无法唯一归属 → null。
 */
export function attributeUnavailableProvider(entry, providers) {
  const direct = cleanStr(entry?.provider);
  if (direct) return direct;
  if (!providers || typeof providers !== 'object') return null;

  const reason = cleanStr(entry?.reason) ?? '';
  const prefix = 'provider_error:';
  if (reason.toLowerCase().startsWith(prefix)) {
    const msg = reason.slice(prefix.length);
    for (const [name, p] of Object.entries(providers)) {
      if (p && typeof p === 'object' && p.error === msg) return name;
    }
  }
  return null;
}

/**
 * 解释一条 unavailable 条目（为什么这条资产没有值）。
 * @returns {{assetId, availability:'UNAVAILABLE', available:false, freshness:null,
 *            reasonCode:'unavailable', provider:string|null, unavailableKind:string}}
 */
export function explainUnavailable(entry, opts = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return {
      assetId: null,
      availability: AVAILABILITY.UNAVAILABLE,
      available: false,
      freshness: null,
      reasonCode: QUALITY_REASON.UNAVAILABLE,
      provider: null,
      unavailableKind: UNAVAILABLE_KIND.UNSPECIFIED,
    };
  }
  const providers = opts?.providers ?? null;
  return {
    assetId: cleanStr(entry.assetId),
    availability: AVAILABILITY.UNAVAILABLE,
    available: false,
    freshness: null, // 无值 → 不存在「数据新旧」这一维（§5：不可用 ≠ 陈旧）
    reasonCode: QUALITY_REASON.UNAVAILABLE,
    provider: attributeUnavailableProvider(entry, providers),
    unavailableKind: classifyUnavailableReason(entry.reason),
  };
}

// ---------------------------------------------------------------------------
// Snapshot 级派生统计（§15：只做聚合，绝不复制 Quote / Snapshot）
// ---------------------------------------------------------------------------

function countBy(list, key) {
  const out = {};
  for (const it of list) {
    const k = it?.[key];
    if (k === null || k === undefined) continue;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

/**
 * Snapshot 级**共同聚合**（Step 8.5.17：Admin 与 Daily Report 的唯一聚合来源）。
 *
 * 为什么要抽这一层：
 *   8.5.16 审计确认——Admin（summarizeSnapshotQuality）与 Daily Report
 *   （deriveMarketQuality）各自复制了一段等价的计数循环，且两侧 `unknown`
 *   一个指「新旧未知」、一个指「来源未知」。本函数把聚合收敛为**一处**，
 *   并把两个维度显式拆开：
 *     availability.unknown = 值从哪来未知
 *     freshness.unknown    = 数据有多新未知
 *   —— 禁止再让一个裸字段 `unknown` 同时代表两个维度。
 *
 * 【硬边界】
 *   - 纯函数：不访问 Repository、不取时钟（now 由调用方注入）、不修改入参。
 *   - 底层逐条规则仍然只来自 explainQuoteQuality / explainUnavailable。
 *
 * @param {Array} quotes          标准化 quotes
 * @param {Array} unavailableList Snapshot.unavailable
 * @param {object} [opts] { now, providers }
 * @returns {{total, available, unavailable,
 *            availability: {current,lastKnown,unavailable,unknown},
 *            freshness: {fresh,stale,unknown},
 *            reasons: Object<string,number>,
 *            unavailableKinds: Object<string,number>,
 *            diags: Array, unavailDiags: Array}}
 */
export function aggregateQuoteQuality(quotes, unavailableList, opts = {}) {
  const list = Array.isArray(quotes) ? quotes : [];
  const unavailList = Array.isArray(unavailableList) ? unavailableList : [];
  const now = opts?.now ?? null;
  const providers = opts?.providers ?? null;

  const diags = list.map((q) => explainQuoteQuality(q, { now }));
  const unavailDiags = unavailList.map((u) => explainUnavailable(u, { providers }));

  const availability = { current: 0, lastKnown: 0, unavailable: 0, unknown: 0 };
  const freshness = { fresh: 0, stale: 0, unknown: 0 };

  for (const d of diags) {
    if (d.availability === AVAILABILITY.CURRENT) availability.current++;
    else if (d.availability === AVAILABILITY.LAST_KNOWN) availability.lastKnown++;
    else if (d.availability === AVAILABILITY.UNAVAILABLE) availability.unavailable++;
    else availability.unknown++;

    if (d.freshness === FRESHNESS_STATUS.FRESH) freshness.fresh++;
    else if (d.freshness === FRESHNESS_STATUS.STALE) freshness.stale++;
    else if (d.freshness === FRESHNESS_STATUS.UNKNOWN) freshness.unknown++;
  }
  // unavailable[] 条目**没有**「新旧」这一维（§5：不可用 ≠ 陈旧），
  // 只计入 availability.unavailable，绝不计入 freshness。
  availability.unavailable += unavailDiags.length;

  return {
    total: list.length + unavailList.length,
    available: diags.filter((d) => d.available).length,
    unavailable: unavailDiags.length,
    availability,
    freshness,
    reasons: countBy(diags, 'reasonCode'),
    unavailableKinds: countBy(unavailDiags, 'unavailableKind'),
    // 逐条明细：供需要 per-quote 的消费方（Daily Report）复用，避免二次计算
    diags,
    unavailDiags,
  };
}

/**
 * 汇总一个 Snapshot 的数据质量（**读时派生**，不落盘）。
 *
 * 8.5.17：聚合改由 aggregateQuoteQuality() 统一产出，本函数只做 Admin 侧 projection。
 *
 * @param {object} snapshot
 * @param {object} [opts] { now } 参照时刻；缺省用 snapshot.fetchedAt
 * @returns {{total, available, unavailable, fresh, stale, unknown, freshnessUnknown,
 *            availability: {current, lastKnown, unavailable, unknown},
 *            freshness: {fresh, stale, unknown},
 *            reasons: Object<string, number>,
 *            unavailableKinds: Object<string, number>}}
 */
export function summarizeSnapshotQuality(snapshot, opts = {}) {
  const empty = {
    total: 0, available: 0, unavailable: 0, fresh: 0, stale: 0, unknown: 0,
    freshnessUnknown: 0,
    availability: { current: 0, lastKnown: 0, unavailable: 0, unknown: 0 },
    freshness: { fresh: 0, stale: 0, unknown: 0 },
    reasons: {},
    unavailableKinds: {},
  };
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return empty;

  const quotes = Array.isArray(snapshot.quotes) ? snapshot.quotes : [];
  const unavailableList = Array.isArray(snapshot.unavailable) ? snapshot.unavailable : [];
  const providers = snapshot?.stats?.providers ?? snapshot?.providers ?? null;

  const hasExplicitNow = opts?.now !== undefined && opts?.now !== null;
  const now = hasExplicitNow ? opts.now : (snapshot.fetchedAt ?? null);

  const agg = aggregateQuoteQuality(quotes, unavailableList, { now, providers });

  return {
    total: agg.total,
    available: agg.available,
    unavailable: agg.unavailable,
    fresh: agg.freshness.fresh,
    stale: agg.freshness.stale,
    // unknown 保留为 freshness.unknown 的兼容别名（旧消费方），
    // 显式命名以 freshnessUnknown 为准；availability.unknown 是另一个维度。
    unknown: agg.freshness.unknown,
    freshnessUnknown: agg.freshness.unknown,
    availability: agg.availability,
    freshness: agg.freshness,
    reasons: agg.reasons,
    unavailableKinds: agg.unavailableKinds,
  };
}

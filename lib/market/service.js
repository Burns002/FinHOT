// ============================================================================
// Step 8.5.7 — Production Market Wiring（**薄**生产接线层）
//
// 【职责】只做三件事，不多做一件：
//   1. 启动 / 重建时：Repository.getLatestSnapshot() → toLegacyMarketView() → Legacy View
//      （用 getLatestSnapshot 而非 getLastKnownSnapshot：启动是「恢复最近一次 Snapshot」，
//        不再重跑一遍逐 Quote fallback —— 那是 8.5.6 已经做过的事）
//   2. Repository 无 Snapshot：data/market.json 作为 Legacy Seed / Bootstrap
//   3. 显式 Refresh：refreshMarketSnapshot() → 直接用返回的 snapshot 投影（省一次 IO）
//
// 【唯一 Projection】
//   Snapshot → Legacy View 只有一条路径：legacy-view.js 的 toLegacyMarketView()。
//   本层不重新 mapping、不认识「A股/港股/美股」等分组名（分组事实来源仍是 GROUP_META）。
//
// 【硬边界】
//   - 不含 Provider 逻辑（抓取在 manager.js / refresh.js）
//   - 不含 Report / Scheduler / Pipeline / Server 逻辑（不 import 它们；无循环依赖）
//   - 不写 data/market.json（seed 只做 Bootstrap，Refresh 结果只进 Repository）
//   - 不反向写 Repository（Repository 的数据源只有 Market Refresh，绝不是 Legacy state）
//   - 启动路径**绝不**调用 Provider：Provider 不是 startup hard dependency（8.5.7 §十三）
//   - 不伪造时间：本层不取用任何时钟 API，updatedAt 一律来自 Snapshot（8.5.7 §二十五）
// ============================================================================

import { getLatestSnapshot } from './repository.js';
import { toLegacyMarketView, LEGACY_GROUP_ORDER } from './legacy-view.js';
import { refreshMarketSnapshot } from './refresh.js';
// Step 8.5.15：Daily Report Market provenance / quality（纯派生，复用 8.5.12 diagnostics）
// Step 8.5.17：聚合收敛到 aggregateQuoteQuality()，本文件不再自带计数循环。
import {
  aggregateQuoteQuality,
  AVAILABILITY,
  QUALITY_REASON,
} from './diagnostics.js';
import { FRESHNESS_STATUS } from './freshness.js';
import { TIMESTAMP_KIND } from './normalize.js';

/** Legacy View 的三种来源（可观测，便于诊断「当前页面看到的是快照还是 seed」）。 */
export const MARKET_VIEW_FROM = Object.freeze({
  REPOSITORY: 'repository',
  SEED: 'seed',
  EMPTY: 'empty',
});

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

// 安全空 View：reports.js 会 state.market.groups.map(...)，故 groups 必须是数组。
function emptyMarketView() {
  return { updatedAt: null, source: null, groups: [] };
}

// §49：Repository 读失败**不得**静默 catch{}，必须可诊断。
function logError(message, err, logger) {
  const detail = err?.message ?? String(err);
  const line = `[FinHOT][market] ${message}: ${detail}`;
  if (typeof logger === 'function') logger(line, err);
  else console.error(line);
}

// ---------------------------------------------------------------------------
// Seed（data/market.json）→ Legacy View
// ---------------------------------------------------------------------------

/**
 * data/market.json 本身就是 Legacy View，这里只做**结构兜底 + 分组顺序归一**：
 *   - 绝不伪造 snapshotId / fetchedAt / quote.timestamp（8.5.7 §二十八）
 *   - 绝不把它标成 FRESH：source 保持 seed 原值或 null
 *   - 分组顺序复用 LEGACY_GROUP_ORDER（与 toLegacyMarketView 同一事实来源），
 *     未登记的分组按原序排在后面 —— 保证「Group 顺序不变」。
 */
export function toSeedMarketView(seed) {
  if (!seed || typeof seed !== 'object' || Array.isArray(seed)) return emptyMarketView();
  const rawGroups = Array.isArray(seed.groups) ? seed.groups : [];

  const groups = [];
  for (const g of rawGroups) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) continue;
    const market = typeof g.market === 'string' ? g.market.trim() : '';
    if (!market) continue;
    const quotes = (Array.isArray(g.quotes) ? g.quotes : [])
      .filter((q) => q && typeof q === 'object' && !Array.isArray(q))
      .map((q) => ({
        name: typeof q.name === 'string' ? q.name : '',
        value: q.value === undefined ? null : q.value,
        change: q.change === undefined ? null : q.change,
        changePct: q.changePct === undefined ? null : q.changePct,
      }));
    groups.push({ market, quotes });
  }

  const rank = (m) => {
    const i = LEGACY_GROUP_ORDER.indexOf(m);
    return i === -1 ? LEGACY_GROUP_ORDER.length : i;
  };
  // 稳定排序：已登记分组按 LEGACY_GROUP_ORDER，其余保持原序排在末尾
  groups.sort((a, b) => rank(a.market) - rank(b.market));

  return {
    updatedAt: seed.updatedAt ?? null,
    source: typeof seed.source === 'string' ? seed.source : null,
    groups,
  };
}

// ---------------------------------------------------------------------------
// Step 8.5.15 — Daily Report Market Quality（**纯派生**诊断层出口）
//
// 【职责】把「当前 Snapshot / Seed」翻译成 Daily Report 能诚实表达的**质量摘要**，
// 让日报知道它看到的行情是什么性质：
//   - snapshotStatus：FRESH / PARTIAL / STALE / UNAVAILABLE（来自 Snapshot.status）
//   - 每条 quote 的 availability（CURRENT / LAST_KNOWN / UNAVAILABLE / UNKNOWN）
//   - 每条 quote 的 freshness（FRESH / STALE / UNKNOWN）
//   - 是否有 Last Known 回退 / freshness 过期 / 缺失资产
//   - 业务数据时间（quote.timestamp / timestampKind / snapshotUpdatedAt）
//
// 【硬边界】
//   - 复用 8.5.12 diagnostics.js（explainQuoteQuality / explainUnavailable），
//     绝不重新实现一套平行判断逻辑；能纯派生就不落盘。
//   - 不引入 sensitive 字段：不回 providerSymbol / provenance.inputs / ref /
//     raw response / url / headers / token / 原始 provider error。
//   - 本文件不取用时钟 API：now 一律来自 Snapshot.fetchedAt（注入），绝不伪造市场时间。
//   - 不改传入的 snapshot / seed（只读）。
//   - 这是**独立的 quality 通道**，绝不把上述字段混进 view.groups。
// ---------------------------------------------------------------------------

function cleanName(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * 由标准 Market Snapshot 派生 Daily Report 用质量摘要（纯函数）。
 *
 * @param {object} snapshot  含 quotes[].{status,freshness,timestamp,timestampKind,lastKnownFrom,provenance}
 *                           + unavailable[] + status + fetchedAt + snapshotUpdatedAt
 * @param {object} [opts] { now } 新鲜度判定参照时刻（默认 Snapshot.fetchedAt；与 8.5.11 一致）
 * @returns {object} 见文件头质量摘要结构
 */
export function deriveMarketQuality(snapshot, opts = {}) {
  const now = opts?.now ?? (snapshot && typeof snapshot.fetchedAt === 'string' ? snapshot.fetchedAt : null);
  const quotes = Array.isArray(snapshot?.quotes) ? snapshot.quotes : [];
  const unavail = Array.isArray(snapshot?.unavailable) ? snapshot.unavailable : [];
  const providers = snapshot?.stats?.providers ?? snapshot?.providers ?? null;

  // Step 8.5.17：聚合统一来自 diagnostics.aggregateQuoteQuality()（唯一聚合来源）
  const agg = aggregateQuoteQuality(quotes, unavail, { now, providers });

  const quoteQ = agg.diags.map((d, i) => ({
    assetId: d.assetId,
    name: cleanName(quotes[i]?.name),
    availability: d.availability,          // CURRENT / LAST_KNOWN / UNAVAILABLE / UNKNOWN
    freshness: d.freshness,                // FRESH / STALE / UNKNOWN
    timestamp: d.timestamp,                // 真实业务时间（不伪造）
    timestampKind: d.timestampKind,        // provider / fetched / unknown
    lastKnownFrom: d.lastKnownFrom,        // 仅 LAST_KNOWN 时非空
    reasonCode: d.reasonCode,              // 诊断结论码（非动态文本）
  }));

  const unavailQ = agg.unavailDiags.map((d) => ({
    assetId: d.assetId,
    availability: d.availability,          // UNAVAILABLE
    reasonCode: d.reasonCode,              // 'unavailable'
    unavailableKind: d.unavailableKind,    // no_provider / provider_error / provider_no_data / unspecified
    provider: d.provider,                  // 仅 best-effort 归因，绝不回原始报错串
  }));

  // Step 8.5.17：显式拆开两个维度，禁止裸字段 unknown 一义两用。
  //   availabilityUnknown = 值从哪来未知
  //   freshnessUnknown    = 数据有多新未知
  const counts = {
    current: agg.availability.current,
    lastKnown: agg.availability.lastKnown,
    unavailable: agg.availability.unavailable,
    availabilityUnknown: agg.availability.unknown,
    fresh: agg.freshness.fresh,
    stale: agg.freshness.stale,
    freshnessUnknown: agg.freshness.unknown,
  };

  const quoteTimes = quoteQ.map((q) => q.timestamp).filter(Boolean);

  return {
    from: MARKET_VIEW_FROM.REPOSITORY,
    snapshotStatus: typeof snapshot?.status === 'string' ? snapshot.status : null,
    hasLastKnown: counts.lastKnown > 0,
    hasFreshnessStale: counts.stale > 0,
    hasUnavailable: unavailQ.length > 0,
    counts,
    quotes: quoteQ,
    unavailable: unavailQ,
    dataTimes: {
      snapshotUpdatedAt: snapshot?.snapshotUpdatedAt ?? snapshot?.updatedAt ?? null,
      fetchedAt: snapshot?.fetchedAt ?? null,   // 抓取时间，绝不冒充业务时间
      quoteTimes,
    },
  };
}

/**
 * 由 data/market.json Seed（或空）派生质量摘要：Seed 报价无 status / freshness，
 * 诚实表达为 UNKNOWN（静态历史数据，无法判断当前性与新旧）。
 *
 * @param {object} seedMarket  data/market.json 旧结构
 * @param {string} [from]      MARKET_VIEW_FROM 取值（seed / empty）
 * @returns {object} 与 deriveMarketQuality 同构，但 availability/freshness 全 UNKNOWN
 */
export function deriveSeedMarketQuality(seedMarket, from = MARKET_VIEW_FROM.SEED) {
  const seedView = toSeedMarketView(seedMarket);
  const quoteQ = [];
  for (const g of (seedView.groups || [])) {
    for (const q of (g.quotes || [])) {
      quoteQ.push({
        assetId: null,
        name: cleanName(q?.name),
        availability: AVAILABILITY.UNKNOWN,
        freshness: FRESHNESS_STATUS.UNKNOWN,
        timestamp: null,
        timestampKind: TIMESTAMP_KIND.UNKNOWN,
        lastKnownFrom: null,
        // Step 8.5.17：纳入正式 reason contract（QUALITY_REASON.SEED_STATIC），
        // 不再是 diagnostics 词表之外的裸字符串。
        reasonCode: QUALITY_REASON.SEED_STATIC,
      });
    }
  }
  return {
    from,
    snapshotStatus: null,
    hasLastKnown: false,
    hasFreshnessStale: false,
    hasUnavailable: false,
    counts: {
      current: 0, lastKnown: 0, unavailable: 0, availabilityUnknown: quoteQ.length,
      fresh: 0, stale: 0, freshnessUnknown: quoteQ.length,
    },
    quotes: quoteQ,
    unavailable: [],
    dataTimes: {
      snapshotUpdatedAt: seedView.updatedAt ?? null,
      fetchedAt: null,
      quoteTimes: [],
    },
  };
}

// ---------------------------------------------------------------------------
// 启动 / 重建：解析当前应该展示的 Legacy Market View
// ---------------------------------------------------------------------------

/**
 * 解析 Legacy Market View（**不**触发任何 Provider 抓取）。
 *
 * 优先级（8.5.7 §九）：
 *   1. Repository Latest Snapshot → toLegacyMarketView(snapshot)
 *   2. data/market.json seed      → toSeedMarketView(seed)
 *   3. empty / safe legacy state  → { updatedAt:null, source:null, groups:[] }
 *
 * @param {object|null} seedMarket  data/market.json 的旧结构（由调用方从 store 传入）
 * @param {object} [opts]
 *   - loadLatest              注入「读最新 Snapshot」实现（默认 Repository.getLatestSnapshot；仅测试/换实现用）
 *   - logger                  错误日志出口（默认 console.error）
 *   - throwOnRepositoryError  true → Repository 读异常直接抛出（供需要 fail-fast 的调用方）
 * @returns {Promise<{view: object, from: string, snapshotId: string|null, status: string|null, error?: string}>}
 */
export async function resolveMarketView(seedMarket, opts = {}) {
  const loadLatest = typeof opts.loadLatest === 'function' ? opts.loadLatest : getLatestSnapshot;
  const logger = opts.logger;

  let snapshot = null;
  try {
    snapshot = await loadLatest();
  } catch (e) {
    // §48/§49：读失败不拖垮启动，但必须可诊断（不静默吞掉）
    logError('读取 Market Snapshot 失败，本次沿用 seed/旧状态', e, logger);
    if (opts.throwOnRepositoryError === true) throw e;
    return {
      view: toSeedMarketView(seedMarket),
      from: MARKET_VIEW_FROM.SEED,
      snapshotId: null,
      status: null,
      quality: deriveSeedMarketQuality(seedMarket, MARKET_VIEW_FROM.SEED),
      error: e?.message ?? String(e),
    };
  }

  if (snapshot) {
    return {
      view: toLegacyMarketView(snapshot),
      from: MARKET_VIEW_FROM.REPOSITORY,
      snapshotId: snapshot.snapshotId ?? null,
      status: snapshot.status ?? null,
      quality: deriveMarketQuality(snapshot),
    };
  }

  const seedView = toSeedMarketView(seedMarket);
  const from = seedView.groups.length > 0 ? MARKET_VIEW_FROM.SEED : MARKET_VIEW_FROM.EMPTY;
  return {
    view: seedView,
    from,
    snapshotId: null,
    status: null,
    quality: deriveSeedMarketQuality(seedMarket, from),
  };
}

// ---------------------------------------------------------------------------
// 显式 Refresh：refreshMarketSnapshot() → 直接用返回的 snapshot 投影（省一次 IO）
// ---------------------------------------------------------------------------

/**
 * 执行一次 Market Refresh 并立即投影成 Legacy View。
 *
 * §19：使用 refresh 返回的 snapshot，**不**再回 Repository.getLatestSnapshot()。
 * §20：失败时 view=null（调用方据此保持旧 state.market），绝不返回空壳覆盖旧值。
 *
 * @returns {Promise<{ok: boolean, view: object|null, snapshotId, runId, status, snapshot, run, error?}>}
 */
export async function refreshAndProjectMarket(opts = {}) {
  try {
    const r = await refreshMarketSnapshot(opts);
    return {
      ok: true,
      view: toLegacyMarketView(r.snapshot),
      snapshotId: r.snapshotId ?? null,
      runId: r.runId ?? null,
      status: r.status ?? null,
      snapshot: r.snapshot ?? null,
      run: r.run ?? null,
    };
  } catch (e) {
    logError('Market Refresh 失败（保留旧 state.market）', e, opts.logger);
    return {
      ok: false,
      view: null,
      snapshotId: null,
      runId: null,
      status: null,
      error: e?.message ?? String(e),
    };
  }
}

// ---------------------------------------------------------------------------
// 运行时状态更新：只动 state.market 一个字段
// ---------------------------------------------------------------------------

/**
 * 把 Legacy View 写到运行时 state（8.5.7 §十二）。
 *   - 只写 state.market，不碰其它字段
 *   - view 为 null / 结构不合法 → **不改** state（Refresh 失败时保持 Last Good View）
 * @returns {boolean} 是否更新
 */
export function applyMarketView(state, view) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  if (!view || typeof view !== 'object' || Array.isArray(view)) return false;
  if (!Array.isArray(view.groups)) return false;
  state.market = view;
  return true;
}

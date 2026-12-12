// ============================================================================
// Step 8.5.6 — Market Refresh（Manager → 逐 Quote Last Known → Repository 编排层）
//
// 【职责】把一次「行情刷新」做成可观测、可持久化的完整动作，并升级为
// **逐 Quote Last Known 回退**（不再做整包 Snapshot 回退）：
//
//   Market Manager（抓取，永不抛网络异常）
//        ↓ 补齐 status / lifecycle / snapshotId / fetchedAt
//   Market Refresh（本文件：逐资产回退 + 决定 Snapshot 状态）
//        ↓
//   Repository（只保存，不决定状态）
//
// 【逐 Quote Last Known 核心算法】（8.5.6 §八/§二十一）
//   对每个「本次没取到 fresh quote」的期望资产：
//     - 有 Last Known（Repository 里该资产最近一次 FRESH/PARTIAL 有效 quote）→ STALE
//     - 无 Last Known → UNAVAILABLE（不生成虚假 Quote）
//   最终：Fresh + Stale + Unavailable → 一个 PARTIAL Snapshot。
//
// 【Snapshot 状态由谁决定】由本文件在回退完成后重新计算（8.5.6 §十八/§十九）：
//   FRESH       所有期望资产都有本次 Fresh Quote，且无 unavailable / 无 Provider 报错 / 无 stale
//   PARTIAL     ≥1 条本次 Fresh +（其余资产 stale 或 unavailable）
//   STALE       0 条本次 Fresh + ≥1 条 stale（只有旧数据，绝不因为「有 stale」就误判 PARTIAL）
//   UNAVAILABLE 0 条 Fresh + 0 条 stale（所有资产都不可用）
//
// 【时间语义】（8.5.6 §十三/十四/二十 + **8.5.10 订正**）
//   fetchedAt          = 本次 Refresh 执行时间（**一律当前**，含 STALE/UNAVAILABLE）
//   snapshotUpdatedAt  = **本 Snapshot 有效 Quote 的业务数据时间**（不再等于 fetchedAt）
//   updatedAt          = snapshotUpdatedAt 的顶层同构别名（供 Legacy View 读「数据时间」）
//   quote.timestamp    = 每条 quote 自己的真实数据时间（stale quote **绝不**刷新成当前时间）
//   ⚠️ fetchedAt（抓取时间）与 quote.timestamp / snapshotUpdatedAt（数据时间）严格分离：
//      「10:15 抓取到 09:00 的数据」必须能表达为 fetchedAt=10:15、snapshotUpdatedAt=09:00。
//
// 【8.5.10 snapshotUpdatedAt 计算口径】（deriveBusinessTimestamp）
//   Tier 1  有效 Quote 中 timestampKind=provider 的业务时间取**最大值**（多 Provider 时间不同时）
//   Tier 2  无 provider 时间时，才用 timestampKind=fetched 的时间取最大值
//   Tier 3  纯 STALE 时，用 Last Known 源快照的业务时间（fromSnapshotUpdatedAt）取最大值
//   Tier 4  以上皆无 → 退化到 fetchedAt（**仅兜底**，下游不得据此认定数据新鲜）
//   ⚠️ STALE quote 的 timestamp 原样保留，绝不因本次抓取而抬高；unavailable 不在 quotes 中，
//      天然不参与计算；15 分钟 Scheduler 周期**不是** freshness 阈值，本层不做时间新鲜度判定。
//
// 【8.5.11 两个维度必须分开】（quote.status vs quote.freshness）
//   quote.status    = **availability**：FRESH(本次 Provider 取到值) / STALE(Last Known 回退)
//   quote.freshness = **data age**：FRESH(业务时间在窗口内) / STALE(超窗口) / UNKNOWN(无法判断)
//   → 「Provider SUCCESS + status=FRESH + freshness=STALE」是合法组合（源方成功但数据旧），
//     本层**绝不**因为 freshness=STALE 就把 FetchRun / Snapshot 改成失败态。
//     打标只追加 freshness 字段，不改 timestamp / timestampKind / status / value 任何既有时序语义。
//     判定参照时刻 = 本次 fetchedAt（由调用方注入，本层不取 Date.now()）。
//
// 【生命周期】REQUESTED / FETCHING 属于 FetchRun 级的运行态（内存态，不落盘）；
//   落盘的 run 只记终态 SUCCESS / PARTIAL_SUCCESS / PROVIDER_FAILED（8.5.3 §13.1）。
//
// 【本阶段硬边界】
//   - **不接 Scheduler**（无 cron、无 15 分钟刷新、无交易时段、无自动重试）
//   - **不做 Projection**（Snapshot → 旧 groups 属 8.5.5-B 的 lib/market/legacy-view.js）
//   - **不改 reports.js / pipeline.js / tasks.js / server.js / store.js**
//   - 不调用 AI；自身不发起网络请求（网络只发生在 manager → providers/http.js）
// ============================================================================

import { fetchMarketSnapshot, SNAPSHOT_SOURCE } from './manager.js';
import { toIsoTimestamp, quoteTimestampKind, TIMESTAMP_KIND } from './normalize.js';
import { annotateQuotesFreshness } from './freshness.js';
import {
  saveSnapshot,
  saveFetchRun,
  getLastKnownQuotes,
  SNAPSHOT_STATUS,
  FETCH_RUN_STATUS,
} from './repository.js';

export { SNAPSHOT_STATUS, FETCH_RUN_STATUS };

// FetchRun 生命周期：REQUESTED / FETCHING 是运行态，终态由 deriveRunStatus 决定。
export const RUN_LIFECYCLE = Object.freeze({
  REQUESTED: 'REQUESTED',
  FETCHING: 'FETCHING',
});

export const DEFAULT_TRIGGER = 'manual';

/**
 * 由（回退后的）Snapshot 推导最终状态（纯函数，不碰存储）。
 * 回答 FRESH / PARTIAL / STALE / UNAVAILABLE 四态：
 *   - 逐 Quote 身份看 quote.status：STALE → stale；其余（FRESH / 无 status，兼容 manager 直出）→ fresh。
 *   - unavailable / Provider 报错 影响 PARTIAL 判定。
 */
export function deriveSnapshotStatus(snapshot) {
  const quotes = Array.isArray(snapshot?.quotes) ? snapshot.quotes : [];
  const fresh = quotes.filter((q) => q && q.status !== SNAPSHOT_STATUS.STALE).length;
  const stale = quotes.filter((q) => q && q.status === SNAPSHOT_STATUS.STALE).length;

  const unavailable = Array.isArray(snapshot?.unavailable)
    ? snapshot.unavailable.length
    : (Array.isArray(snapshot?.stats?.unavailable) ? snapshot.stats.unavailable.length : 0);

  const providers = snapshot?.stats?.providers ?? snapshot?.providers;
  const providerErrors = providers && typeof providers === 'object'
    ? Object.values(providers).filter((p) => p && p.error)
    : [];

  if (fresh > 0 && stale === 0 && unavailable === 0 && providerErrors.length === 0) {
    return SNAPSHOT_STATUS.FRESH;
  }
  if (fresh > 0) return SNAPSHOT_STATUS.PARTIAL;      // ≥1 fresh +（stale/unavailable/报错）
  if (stale > 0) return SNAPSHOT_STATUS.STALE;        // 0 fresh + 只有旧数据
  return SNAPSHOT_STATUS.UNAVAILABLE;                 // 0 fresh + 0 stale
}

/** 由本次抓取结果推导 FetchRun 终态（Provider 级：只看 Provider 报错与是否有产出）。 */
export function deriveRunStatus(snapshot) {
  const providers = snapshot?.stats?.providers;
  const entries = providers && typeof providers === 'object' ? Object.values(providers) : [];
  if (entries.length === 0) return FETCH_RUN_STATUS.PROVIDER_FAILED;

  const failed = entries.filter((p) => p && p.error).length;
  const quotedAny = entries.some((p) => p && Number(p.quoted) > 0);
  if (failed === 0) return FETCH_RUN_STATUS.SUCCESS;
  if (quotedAny) return FETCH_RUN_STATUS.PARTIAL_SUCCESS;
  return FETCH_RUN_STATUS.PROVIDER_FAILED;
}

/** 汇总 Provider 报错（用于 run.error 诊断；无错 → null）。 */
export function summarizeProviderErrors(snapshot) {
  const providers = snapshot?.stats?.providers;
  if (!providers || typeof providers !== 'object') return null;
  const parts = Object.entries(providers)
    .filter(([, p]) => p && p.error)
    .map(([name, p]) => `${name}:${p.error}`);
  return parts.length ? parts.join('; ') : null;
}

/**
 * 8.5.10：由本 Snapshot 的有效 Quote 推导「业务数据时间」（纯函数，不碰存储、不取时钟）。
 *
 * 优先级（§四十七 / §二十一）：
 *   Tier 1  timestampKind = provider 的 quote.timestamp 取最大值（真正的市场数据时间）
 *   Tier 2  无 provider 时间 → timestampKind = fetched 的 quote.timestamp 取最大值
 *   Tier 3  纯 STALE → 用 Last Known 源快照的业务时间（opts.staleSourceTimestamps）取最大值
 *   Tier 4  以上皆无 → opts.fetchedAt（兜底；此时不代表市场数据时间）
 *
 * 不做的事：
 *   - 不修改任何 quote.timestamp（STALE 原值原样保留）
 *   - 不把 unavailable（不在 quotes 中）计入
 *   - 不做「时间过旧 → STALE」的新鲜度判定（那是后续阶段，不是本层职责）
 *
 * @param {Array} quotes 本 Snapshot 的 quote 列表（fresh + stale）
 * @param {object} [opts] { staleSourceTimestamps?: string[], fetchedAt?: string|null }
 * @returns {string|null} UTC ISO 或 null
 */
export function deriveBusinessTimestamp(quotes, opts = {}) {
  const list = Array.isArray(quotes) ? quotes : [];
  const providerTimes = [];
  const fetchedTimes = [];

  for (const q of list) {
    if (!q || typeof q !== 'object') continue;
    const ms = typeof q.timestamp === 'string' ? Date.parse(q.timestamp) : NaN;
    if (!Number.isFinite(ms)) continue; // 无时间 / 非法时间 → 不参与任何层级
    const kind = quoteTimestampKind(q);
    if (kind === TIMESTAMP_KIND.PROVIDER) providerTimes.push(ms);
    else if (kind === TIMESTAMP_KIND.FETCHED) fetchedTimes.push(ms);
    // unknown（含「有 timestamp 但口径不明」）→ 一律排除，绝不拿去冒充业务时间
  }

  const maxOf = (arr) => new Date(Math.max(...arr)).toISOString();
  if (providerTimes.length > 0) return maxOf(providerTimes);

  if (fetchedTimes.length > 0) return maxOf(fetchedTimes);

  const stale = Array.isArray(opts.staleSourceTimestamps) ? opts.staleSourceTimestamps : [];
  const staleTimes = stale.map((t) => Date.parse(t)).filter(Number.isFinite);
  if (staleTimes.length > 0) return maxOf(staleTimes);

  return opts.fetchedAt ?? null;
}

// 本次抓取结果 → 待持久化的 Snapshot（补齐生命周期字段；业务字段原样透传）。
// fresh quote 打上 status=FRESH；unavailable 原样保留。status 由 deriveSnapshotStatus 另行判定。
function buildFreshPayload(snapshot, fetchedAt) {
  const stats = snapshot?.stats ?? {};
  const quotes = annotateQuotesFreshness(
    (Array.isArray(snapshot?.quotes) ? snapshot.quotes : [])
      .map((q) => ({ ...q, status: SNAPSHOT_STATUS.FRESH })),
    { now: fetchedAt },
  );
  // 8.5.10：业务时间 = 有效 quote 的业务时间最大值（不再是 manager 的抓取时间）
  const businessTime = deriveBusinessTimestamp(quotes, { fetchedAt });
  return {
    source: snapshot?.source ?? SNAPSHOT_SOURCE,
    fetchedAt,                        // 本次请求完成时刻（ingestion 时间）
    snapshotUpdatedAt: businessTime,  // 数据时间（可早于 fetchedAt）
    updatedAt: businessTime,          // 顶层同构别名，供 Legacy View 读「数据时间」
    quotes,
    providers: stats.providers ?? {},
    unavailable: Array.isArray(stats.unavailable) ? stats.unavailable : [],
    stats,
  };
}

// 逐 Quote 回退：把「本次没取到 fresh」的资产，逐个用 Last Known 填充为 STALE quote，
// 仍然没有 Last Known 的保持 unavailable。**不改任何 fresh quote / unavailable 原对象**。
async function buildPerQuotePayload(snapshot, fetchedAt) {
  const stats = snapshot?.stats ?? {};
  const rawUnavailable = Array.isArray(stats.unavailable) ? stats.unavailable : [];
  const freshQuotes = Array.isArray(snapshot?.quotes) ? snapshot.quotes : [];

  // 需要回退的资产身份（只认 assetId；providerSymbol / provenance 绝不参与）
  const failedIds = rawUnavailable
    .map((u) => (u && typeof u.assetId === 'string' && u.assetId.trim() ? u.assetId.trim() : null))
    .filter(Boolean);

  const lastKnown = await getLastKnownQuotes(failedIds);

  const staleQuotes = [];
  const remainingUnavailable = [];
  // Last Known 源快照的业务时间（Tier 3 用；与 quote.timestamp 是两回事，不可混为一谈）
  const staleSourceTimes = [];

  for (const u of rawUnavailable) {
    const id = u && typeof u.assetId === 'string' && u.assetId.trim() ? u.assetId.trim() : null;
    const lk = id ? lastKnown.get(id) : undefined;
    if (lk && lk.quote) {
      // 原值 + 原 timestamp + 原 provenance 全部保留；只追加「使用状态」字段（不改原始来源）
      staleQuotes.push({
        ...lk.quote,
        status: SNAPSHOT_STATUS.STALE,
        lastKnownFrom: lk.fromSnapshotId ?? null,
      });
      if (lk.fromSnapshotUpdatedAt) staleSourceTimes.push(lk.fromSnapshotUpdatedAt);
    } else {
      remainingUnavailable.push(u); // 无 Last Known → 保持 unavailable（不伪造 quote）
    }
  }

  const freshWithStatus = freshQuotes.map((q) => ({ ...q, status: SNAPSHOT_STATUS.FRESH }));
  // 8.5.11：新鲜度打标（fresh + stale 一视同仁；只追加 freshness，不改任何既有时间字段）。
  //        档位来自源方更新频率（intraday 24h / daily 96h），判定参照时刻 = 本次 fetchedAt；
  //        ⚠️ 15 分钟 Scheduler 周期不参与本判定（刷新频率 ≠ 新鲜度阈值）。
  const quotes = annotateQuotesFreshness([...freshWithStatus, ...staleQuotes], { now: fetchedAt });

  // 8.5.10：业务时间口径统一交给 deriveBusinessTimestamp（Tier1 provider → Tier2 fetched
  // → Tier3 Last Known 源快照 → Tier4 fetchedAt 兜底）。STALE quote 的原 timestamp 原样保留，
  // 绝不因本次抓取而抬高，也不参与「把旧数据说成新数据」。
  const businessTime = deriveBusinessTimestamp(quotes, { fetchedAt, staleSourceTimestamps: staleSourceTimes });

  return {
    source: snapshot?.source ?? SNAPSHOT_SOURCE,
    fetchedAt,                     // 本次 Refresh 执行时间（一律当前）
    snapshotUpdatedAt: businessTime,
    updatedAt: businessTime,
    quotes,
    providers: stats.providers ?? {},
    unavailable: remainingUnavailable,
    stats,
  };
}

/**
 * 执行一次 Market Refresh：抓取 → 逐 Quote Last Known 回退 → 定状态 → 落库 → 记 run。
 *
 * @param {object} opts
 *   - 透传给 manager：assets / providers / now / fetchImpl / signal / timeoutMs / retries / headers
 *   - trigger            'manual' | 'scheduler' …（默认 'manual'）
 *   - lastKnownFallback  是否做逐 Quote Last Known 回退（默认 true）
 * @returns {Promise<{snapshotId, isNew, runId, status, snapshot, run}>}
 */
export async function refreshMarketSnapshot(opts = {}) {
  const trigger = typeof opts.trigger === 'string' && opts.trigger.trim() ? opts.trigger.trim() : DEFAULT_TRIGGER;
  const startedAt = toIsoTimestamp(opts.now ?? new Date());

  // 1) 抓取（manager 内部逐 Provider 隔离，永不因网络抛异常）
  const snapshot = await fetchMarketSnapshot(opts);
  const finishedAt = toIsoTimestamp(new Date());
  const fetchedAt = toIsoTimestamp(opts.now ?? finishedAt);

  // 2) 逐 Quote Last Known 回退（本层负责；关闭时只做 fresh 组装）
  const payload = opts.lastKnownFallback !== false
    ? await buildPerQuotePayload(snapshot, fetchedAt)
    : buildFreshPayload(snapshot, fetchedAt);

  // 3) 定状态（回退完成后重新计算）
  payload.status = deriveSnapshotStatus(payload);

  // 4) 落库（snapshotId 由 Repository 生成，保证重启不重复）
  const { snapshotId, isNew } = await saveSnapshot(payload);

  // 5) 记一次 FetchRun（Provider 级诊断；反映「本次抓取」的原始结果，不掺入回退）
  const runStatus = deriveRunStatus(snapshot);
  const providerErrors = summarizeProviderErrors(snapshot);
  const stats = snapshot?.stats ?? {};
  const run = {
    snapshotId,
    provider: null,                       // 一次 refresh 覆盖多 Provider，明细见 providers
    providers: stats.providers ?? {},
    status: runStatus,
    trigger,
    startedAt,
    finishedAt,
    fetchedAt,
    requested: Number(stats.total ?? 0),
    quoted: Array.isArray(snapshot?.quotes) ? snapshot.quotes.length : 0,
    failed: Array.isArray(stats.unavailable) ? stats.unavailable.length : 0,
    unavailable: Array.isArray(stats.unavailable) ? stats.unavailable : [],
    durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
    error: providerErrors,
  };
  const runId = await saveFetchRun(run);

  return {
    snapshotId,
    isNew,
    runId,
    status: payload.status,
    // 生命周期轨迹（仅返回，不落盘）：REQUESTED → FETCHING → 终态
    lifecycle: [RUN_LIFECYCLE.REQUESTED, RUN_LIFECYCLE.FETCHING, runStatus],
    snapshot: { ...payload, snapshotId },
    run: { ...run, runId, lifecycle: [RUN_LIFECYCLE.REQUESTED, RUN_LIFECYCLE.FETCHING, runStatus] },
  };
}

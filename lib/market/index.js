// ============================================================================
// Step 8.2 — Market 模块公开出口（barrel）
//
// 仅聚合本地 Market Provider / Normalizer 的导出；不引入任何副作用、
// 不联网、不依赖 AI（不 import providers / editorial / persist）。
// ============================================================================

// Step 8.5.10：时间语义（Timestamp & Freshness）
export {
  TIMESTAMP_KIND,
  normalizeTimestampKind,
  isBusinessTimestampKind,
  quoteTimestampKind,
  parseProviderTimestamp,
} from './normalize.js';

// Step 8.5.10：Snapshot 业务时间推导（由有效 Quote 的业务时间决定，不再等于 fetchedAt）
export { deriveBusinessTimestamp } from './refresh.js';

export {
  GROUP_META,
  toFiniteNumber,
  toIsoTimestamp,
  normalizeQuote,
  normalizeSnapshot,
} from './normalize.js';

export {
  SEED_FILE,
  readSeedRaw,
  getMarketSnapshot,
  getQuote,
  listGroups,
} from './provider.js';

// Step 8.4.2：Snapshot → Asset Registry 对齐（最小 export 追加）
export { mapMarketSnapshotToAssets } from './asset-map.js';

// Step 8.4.3：Event × Market 汇合（最小 export 追加）
export { buildEventMarketLinks } from './event-market.js';

// Step 8.5.4：Market Snapshot Repository（持久化边界；业务层只依赖接口）
export {
  SNAPSHOT_FILE,
  FETCH_RUN_FILE,
  STORE_VERSION,
  SNAPSHOT_STATUS,
  FETCH_RUN_STATUS,
  saveSnapshot,
  getLatestSnapshot,
  getLastKnownSnapshot,
  getLastKnownQuote,
  getLastKnownQuotes,
  getSnapshotById,
  listRecentSnapshots,
  saveFetchRun,
  getRecentFetchRuns,
} from './repository.js';

// Step 8.5.13：Snapshot Identity / Dedup / History（业务指纹；纯函数，不落盘）
export {
  FINGERPRINT_VERSION,
  snapshotFingerprint,
} from './repository.js';

// Step 8.5.11：Quote 级新鲜度策略（与 availability / Provider 状态严格分离）
export {
  FRESHNESS_STATUS,
  FRESHNESS_TIER,
  FRESHNESS_WINDOW_MS,
  FRESHNESS_REASON,
  FRESHNESS_TIER_BY_PROVIDER,
  FRESHNESS_TIER_BY_ASSET_TYPE,
  resolveFreshnessPolicy,
  evaluateQuoteFreshness,
  annotateQuotesFreshness,
  summarizeQuoteFreshness,
} from './freshness.js';

// Step 8.5.12：数据质量诊断与可解释性（**读时派生**；不落盘、不改 Snapshot Schema）
export {
  AVAILABILITY,
  QUALITY_REASON,
  QUALITY_REASON_TEXT,
  UNAVAILABLE_KIND,
  describeQualityReason,
  explainQuoteQuality,
  explainUnavailable,
  classifyUnavailableReason,
  attributeUnavailableProvider,
  aggregateQuoteQuality,
  summarizeSnapshotQuality,
} from './diagnostics.js';

// Step 8.5.5-B：Legacy Market Projection（Snapshot → 旧 groups 视图；纯函数层）
export {
  LEGACY_GROUP_ORDER,
  LEGACY_GROUP_BY_ASSET,
  resolveLegacyGroup,
  toLegacyMarketView,
} from './legacy-view.js';

// Step 8.5.7：Production Market Wiring（薄接线层：Repository → Projection → Legacy View）
export {
  MARKET_VIEW_FROM,
  toSeedMarketView,
  resolveMarketView,
  refreshAndProjectMarket,
  applyMarketView,
  // Step 8.5.15：Daily Report Market Quality（纯派生；复用 8.5.12 diagnostics）
  deriveMarketQuality,
  deriveSeedMarketQuality,
} from './service.js';

// Step 8.5.9：Market Refresh Observability（只读状态装配；Admin GET 用）
export {
  DEFAULT_ADMIN_LIMIT,
  summarizeSnapshot,
  summarizeFetchRun,
  getMarketStoreHealth,
  getMarketAdminStatus,
} from './admin.js';

// Step 8.5.5-A：Market Refresh（Manager → Repository 编排；不接 Scheduler、不做 Projection）
export {
  RUN_LIFECYCLE,
  deriveSnapshotStatus,
  deriveRunStatus,
  summarizeProviderErrors,
  refreshMarketSnapshot,
} from './refresh.js';

// Step 8.5.8：Market Refresh Production Trigger & Scheduling（只做 Trigger；不碰数据语义）
export {
  MARKET_SCHEDULE_FILE,
  MARKET_REFRESH_STATUS,
  MARKET_SKIP_REASON,
  DEFAULT_INTERVAL_MINUTES,
  MIN_INTERVAL_MINUTES,
  MAX_INTERVAL_MINUTES,
  normalizeIntervalMinutes,
  normalizeEnabled,
  computeNextRefreshAt,
  isMarketRefreshDue,
  readMarketSchedule,
  triggerMarketRefresh,
  runMarketRefreshTick,
  startMarketScheduler,
  stopMarketScheduler,
  isMarketSchedulerRunning,
  isMarketRefreshRunning,
  getMarketSchedulerInfo,
} from './scheduler.js';

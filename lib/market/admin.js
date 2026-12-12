// ============================================================================
// Step 8.5.9 — Market Refresh Observability（**只读**状态装配层）
//
// 【唯一职责】回答「管理端能不能知道 Market Refresh 当前是什么状态」：
//   读 Scheduler 状态 + 读 Repository（latest snapshot / recent snapshots / recent fetch runs）
//   + 读存储健康（missing / empty / ok / corrupt）→ 装配成一个 Admin 视图。
//
// 【为什么单独一个文件，而不是塞进 server.js / service.js】
//   - §55：禁止把 Market 业务逻辑直接塞进 server.js（HTTP 层只做「调用 + 返回」）。
//   - service.js **不能** import scheduler.js：scheduler.js → service.js 已存在单向依赖
//     （Trigger → Refresh），反向 import 会形成循环依赖（8.5.7 §三十一）。
//   - 故 Admin 装配层作为**新的叶子模块**单向依赖 scheduler + repository，无环。
//
// 【硬边界】（8.5.9 §八/§九/§十）
//   - 只读：**绝不**触发 Provider 请求、**绝不**触发 Refresh、**绝不**触发 Pipeline / Report / AI
//   - 不 Projection：不 import legacy-view.js，不认识任何 Legacy 分组名
//   - 不改运行时 state.market
//   - 不写任何文件（连「修复 corrupt」都不做，只报告）
//   - 不含 Provider 抓取逻辑；不含调度语义（8.5.8 已 PASS，本层只读不调）
//   - 不新增 Snapshot / FetchRun Schema：只做**字段白名单摘要**，原对象一律不修改
//
// 【错误处理】（§三十七/§三十八/§三十九）
//   - Repository 读异常 → **向上抛**，由 HTTP 层返回 500；绝不静默 catch，
//     也绝不把「持久化损坏」伪装成「No Market Data」。
//   - corrupt（JSON 解析失败）→ 显式暴露 store.corrupt=true，不删除 / 不重建 / 不覆盖。
// ============================================================================

import * as persist from '../persist.js';
import { redactSecrets } from '../sources/redact.js';
import {
  SNAPSHOT_FILE,
  FETCH_RUN_FILE,
  SNAPSHOT_STATUS,
  getLatestSnapshot,
  listRecentSnapshots,
  getRecentFetchRuns,
} from './repository.js';
import { getMarketSchedulerInfo, isMarketRefreshRunning } from './scheduler.js';
import { summarizeQuoteFreshness } from './freshness.js';
// Step 8.5.12：质量诊断（**读时派生**，不落盘、不新增 Snapshot Schema）
import { summarizeSnapshotQuality } from './diagnostics.js';

/** Admin 默认只回看最近 5 条（§三十：不加载全部历史，不做分页）。 */
export const DEFAULT_ADMIN_LIMIT = 5;
export const MAX_ADMIN_LIMIT = 50;

function normalizeAdminLimit(v) {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_ADMIN_LIMIT;
  return Math.min(Math.floor(n), MAX_ADMIN_LIMIT);
}

// ---------------------------------------------------------------------------
// 脱敏（§十二/§四十三）
//   复用 Step 7-C1 的 redactSecrets（按 key 名 + 按值形态双判断），并补一层
//   「URL 查询参数里的凭证」清理 —— 报错串里可能夹带 ?api_key=xxx / token=xxx。
//   不输出：API key / Authorization / secret / 完整请求头 / 带凭证的 URL / Provider 原始 payload。
// ---------------------------------------------------------------------------

const SECRET_IN_URL = /([?&](?:key|api_?key|token|access_token|secret|password|sig)=)([^&\s"'#]*)/gi;

function scrubText(v) {
  if (typeof v !== 'string') return v;
  return v.replace(SECRET_IN_URL, (_m, head) => `${head}***`);
}

function safe(value) {
  return redactSecrets(scrubText(value));
}

// ---------------------------------------------------------------------------
// 摘要（只回 Admin 需要的字段；绝不修改原对象、绝不新增业务字段）
// ---------------------------------------------------------------------------

/**
 * Snapshot 摘要：以 8.5.9 §七 列出的字段为准，全部来自既有 Snapshot 字段；
 * 计数类为派生聚合（不落盘、不是新 Schema）。
 */
export function summarizeSnapshot(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  const quotes = Array.isArray(s.quotes) ? s.quotes : [];
  const countBy = (status) => quotes.filter((q) => q && q.status === status).length;
  return {
    snapshotId: s.snapshotId ?? null,
    status: s.status ?? null,
    source: s.source ?? null,
    fetchedAt: s.fetchedAt ?? null,
    snapshotUpdatedAt: s.snapshotUpdatedAt ?? null,
    updatedAt: s.updatedAt ?? null,
    // 派生聚合：让管理端能一眼看出「这条 Snapshot 是几条 fresh / 几条 stale」
    quoteCount: quotes.length,
    freshCount: countBy(SNAPSHOT_STATUS.FRESH),
    staleCount: countBy(SNAPSHOT_STATUS.STALE),
    unavailableCount: Array.isArray(s.unavailable) ? s.unavailable.length : 0,
    // 8.5.11：新鲜度聚合（与上面的 status 计数是**两个维度**，不可混读）
    //   freshCount/staleCount = 值从哪来（本次取到 / Last Known 回退）
    //   freshness.*           = 数据有多新（窗口内 / 超窗口 / 无法判断）
    //   历史 Snapshot 无 freshness 字段时一律计入 unknown，绝不假装已判定。
    freshness: summarizeQuoteFreshness(quotes),
    // 8.5.12：质量诊断摘要（**读时派生**，非新 Schema）。回答「为什么是这个状态」：
    //   只回 code 级分布（reasonCode / unavailableKind 计数），
    //   **不回** Quote 明细、不回 Provider 原始 reason 文本、不回原始响应（§16/§17）。
    quality: summarizeSnapshotQuality(s),
  };
}

/**
 * FetchRun 摘要：字段白名单（与 repository.RUN_FIELDS 同源语义）。
 * 不输出 url / headers / 原始 payload —— repository 落盘时就已排除，这里再脱敏一道。
 */
export function summarizeFetchRun(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  return {
    runId: r.runId ?? null,
    snapshotId: r.snapshotId ?? null,
    trigger: r.trigger ?? null,
    status: r.status ?? null,
    startedAt: r.startedAt ?? null,
    finishedAt: r.finishedAt ?? null,
    fetchedAt: r.fetchedAt ?? null,
    durationMs: r.durationMs ?? null,
    // 计数诊断（本次抓取，未掺入回退）
    requested: r.requested ?? null,
    quoted: r.quoted ?? null,
    failed: r.failed ?? null,
    dropped: r.dropped ?? null,
    unavailable: Array.isArray(r.unavailable) ? r.unavailable.length : null,
    // Provider 级结果摘要（§四十三：只暴露「谁成功/谁失败」，不暴露原始响应）
    providers: safe(r.providers ?? null),
    error: safe(r.error ?? null),
  };
}

// ---------------------------------------------------------------------------
// 存储健康（只报告，不修复）
// ---------------------------------------------------------------------------

/**
 * 直接读状态文件判健康（不经 Repository 业务 API）：
 * Repository 的读接口对 corrupt 是「静默返回空」的（防止清库），
 * 因此 corrupt 必须由本层显式探测并上报（§三十九）。
 */
export function getMarketStoreHealth() {
  const snap = persist.readStateJson(SNAPSHOT_FILE);
  const runs = persist.readStateJson(FETCH_RUN_FILE);
  const corrupt = snap.status === 'corrupt' || runs.status === 'corrupt';
  return {
    stateDir: persist.stateFilePath(SNAPSHOT_FILE),
    snapshot: { file: SNAPSHOT_FILE, status: snap.status },
    fetchRuns: { file: FETCH_RUN_FILE, status: runs.status },
    corrupt,
    // §三十九：明确声明「本层不会自动删除 / 重建 / 覆盖」
    autoRepair: false,
  };
}

// ---------------------------------------------------------------------------
// Admin 状态装配（主入口）
// ---------------------------------------------------------------------------

/**
 * 装配 Market Admin 状态（**只读**）。
 *
 * 依赖注入 seam（与 service.resolveMarketView 同构，便于测试且不改生产路径）：
 *   opts.loadLatest / opts.loadSnapshots / opts.loadRuns / opts.schedulerInfo
 *
 * @throws Repository 读异常（HTTP 层据此返回 500；绝不伪装成「无数据」）
 * @returns {Promise<{scheduler, snapshot, snapshots, fetchRuns, store, generatedAt?}>}
 */
export async function getMarketAdminStatus(opts = {}) {
  if (!opts || typeof opts !== 'object') opts = {};
  const limit = normalizeAdminLimit(opts.limit);

  const loadLatest = typeof opts.loadLatest === 'function' ? opts.loadLatest : getLatestSnapshot;
  const loadSnapshots = typeof opts.loadSnapshots === 'function' ? opts.loadSnapshots : listRecentSnapshots;
  const loadRuns = typeof opts.loadRuns === 'function' ? opts.loadRuns : getRecentFetchRuns;
  const schedulerInfo = typeof opts.schedulerInfo === 'function' ? opts.schedulerInfo : getMarketSchedulerInfo;

  // §二十八：Scheduler 状态**复用** getMarketSchedulerInfo()，不从内部变量重新推断
  const scheduler = schedulerInfo();

  // 存储健康先探：即使后续读取抛异常，调用方也能拿到 corrupt 线索
  const store = getMarketStoreHealth();

  // 任一读取异常都向上抛（§三十八）：绝不静默吞掉，也绝不 fallback 成「无行情数据」
  const latest = await loadLatest();
  const recent = await loadSnapshots({ limit });
  const runs = await loadRuns({ limit });

  return {
    scheduler,
    snapshot: summarizeSnapshot(latest),
    snapshots: (Array.isArray(recent) ? recent : []).map(summarizeSnapshot),
    fetchRuns: (Array.isArray(runs) ? runs : []).map(summarizeFetchRun),
    store,
  };
}

/** 便捷探测：当前是否正在刷新（HTTP 层无需自己维护状态）。 */
export function isMarketRefreshInFlight() {
  return isMarketRefreshRunning();
}

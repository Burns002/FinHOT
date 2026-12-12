// ============================================================================
// Step 8.5.4 — Market Snapshot Repository（持久化边界）
//
// 【职责】把「标准 Market Snapshot」与「Market Fetch Run」可靠、可恢复、可测试地
// 持久化，并提供 Last Known 读取。**只存、只读、不决定业务状态。**
//
// 【定位：未来 JSON → PostgreSQL 的唯一替换边界】
//   Market Manager ──► Repository Interface ──► JSON 实现（本文件）
//                                          └─► 未来 PostgreSQL 实现
//   业务层只依赖接口；JSON 实现内部【只调用 lib/persist.js】，绝不自行 fs。
//
// 【硬边界】
//   - 不 import lib/market/providers 目录下的任何 Adapter（存储与 Provider 解耦，
//     方向只能是 Manager → Repository）
//   - 不 import reports.js / tasks.js / scheduler.js / source-scheduler.js / server.js
//   - 不 import lib/providers.js（AI 层）；不调用 AI；不发起任何网络请求
//   - 不做 Projection（index→A股 等分组换算属于后续 toLegacyMarketView）
//   - 不改 Snapshot / Quote 的业务语义：不把 STALE/UNAVAILABLE 改成成功，
//     不填当前时间覆盖 fetchedAt / snapshotUpdatedAt / updatedAt / quote.timestamp
//
// 【Step 8.5.13 — Snapshot Identity / Dedup / History】
//   - identity = **业务指纹** snapshotFingerprint(snapshot)（纯函数：无 I/O / 无 Date.now /
//     无随机数 / 不依赖机器本地时区）
//   - **排除** fetchedAt / savedAt / snapshotId / stats / unavailable / freshness /
//     lastKnownFrom / provenance.{inputs,ref,method} / providerSymbol / 请求耗时 /
//     raw response / HTTP headers —— 这些是「执行信息」，不是「市场状态」
//   - 100 条上限的含义正式变为：**最近 100 个不同业务 Snapshot**（dedup 命中不消耗配额）
//   - 裁剪时做最小保护：若普通 slice(-100) 会删掉最近一个 primary（FRESH/PARTIAL），
//     则牺牲最旧一条把它留下（避免 Last Known 因裁剪消失）
//
// 【状态枚举】沿用 Step 8.5.3 §13 已确认的枚举，不另立第二套：
//   Snapshot 级  FRESH / PARTIAL / STALE / UNAVAILABLE（+ 生命周期 REQUESTED / FETCHING）
//   FetchRun 级  REQUESTED / FETCHING / SUCCESS / PARTIAL_SUCCESS / PROVIDER_FAILED
//   8.5.4 指令中出现的 SUCCESS / PROVIDER_FAILED / LAST_KNOWN 视为上述语义的兼容别名，
//   仅用于「识别输入」，不作为新枚举。
// ============================================================================

import crypto from 'node:crypto';
import { readStateJson, writeStateJson } from '../persist.js';

// 持久化文件名（落在 FINHOT_STATE_DIR / 默认 data/state/ 下）
export const SNAPSHOT_FILE = 'market_snapshot.json';
export const FETCH_RUN_FILE = 'market_fetch_runs.json';

export const STORE_VERSION = 1;
export const MAX_SNAPSHOTS = 100; // 保留上限（超出丢最旧），防止 JSON 无限膨胀
export const MAX_FETCH_RUNS = 200;
export const DEFAULT_LIMIT = 20;

// ---------------------------------------------------------------------------
// 状态枚举（只定义词表，不决定状态）
// ---------------------------------------------------------------------------

export const SNAPSHOT_STATUS = Object.freeze({
  REQUESTED: 'REQUESTED',
  FETCHING: 'FETCHING',
  FRESH: 'FRESH',
  PARTIAL: 'PARTIAL',
  STALE: 'STALE',
  UNAVAILABLE: 'UNAVAILABLE',
});

export const FETCH_RUN_STATUS = Object.freeze({
  REQUESTED: 'REQUESTED',
  FETCHING: 'FETCHING',
  SUCCESS: 'SUCCESS',
  PARTIAL_SUCCESS: 'PARTIAL_SUCCESS',
  PROVIDER_FAILED: 'PROVIDER_FAILED',
});

// Last Known 第一梯队：本次真正取到有效行情
const LAST_KNOWN_PRIMARY = new Set(['FRESH', 'PARTIAL', 'SUCCESS', 'PARTIAL_SUCCESS']);
// Last Known 第二梯队：沿用旧值（seed fallback / 合成 stale），仅在无第一梯队时启用
const LAST_KNOWN_FALLBACK = new Set(['STALE', 'LAST_KNOWN']);

// ---------------------------------------------------------------------------
// 内部工具（纯函数，无 I/O）
// ---------------------------------------------------------------------------

// 稳定唯一 ID：msnap-20261007T031500-<8hex> / mrun-...
// 不依赖内存计数器、不依赖进程启动次数；同一毫秒内靠随机后缀避免碰撞。
function makeId(prefix) {
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '');
  return `${prefix}-${ts}-${crypto.randomBytes(4).toString('hex')}`;
}

// 排序键：业务时间优先，缺失才逐级退化到写入时间。
// 注意：fetchedAt / snapshotUpdatedAt / updatedAt 都缺失时才用 savedAt（持久化层字段）。
function sortTimeMs(rec) {
  const raw = rec?.fetchedAt ?? rec?.snapshotUpdatedAt ?? rec?.updatedAt ?? rec?.savedAt;
  const v = typeof raw === 'string' || typeof raw === 'number' ? Date.parse(raw) : NaN;
  return Number.isFinite(v) ? v : 0;
}

// quote 的有效数值：null / 空串 / NaN / Infinity → null（**绝不把 null 当 0**）。
function quoteValue(q) {
  const v = q?.value;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// 是否存在「至少一条真正有价」的 quote —— Last Known 的内容底线。
function hasUsableQuotes(s) {
  return Array.isArray(s?.quotes) && s.quotes.some((q) => quoteValue(q) !== null);
}

function isPrimary(s) { return LAST_KNOWN_PRIMARY.has(s?.status) && hasUsableQuotes(s); }
function isFallback(s) { return LAST_KNOWN_FALLBACK.has(s?.status) && hasUsableQuotes(s); }

// 敏感信息脱敏：URL / 报错串里可能夹带的 key / token / secret 查询参数。
const SENSITIVE_PARAM = /([?&](?:key|api_?key|token|access_token|secret|password)=)([^&\s"'#]*)/gi;
function scrub(v) {
  if (typeof v === 'string') return v.replace(SENSITIVE_PARAM, (_m, head) => `${head}***`);
  if (Array.isArray(v)) return v.map(scrub);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = scrub(val);
    return out;
  }
  return v;
}

// Fetch Run 白名单字段：不在名单里的一律不落盘（url / headers / key 天然被排除）。
const RUN_FIELDS = [
  'snapshotId', 'provider', 'providers', 'status', 'trigger',
  'startedAt', 'finishedAt', 'fetchedAt', 'snapshotUpdatedAt',
  'requested', 'quoted', 'failed', 'dropped', 'unavailable',
  'durationMs', 'retries', 'error', 'errorKind', 'httpStatus', 'attemptedProviders',
];

function normalizeLimit(limit) {
  const n = typeof limit === 'number' ? limit : Number(limit);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(n), 1000);
}

// ---------------------------------------------------------------------------
// Snapshot Identity（Step 8.5.13）—— 业务指纹
//
// 【语义】fingerprint 表达「Market 业务状态」，**不是**「refresh 执行状态」。
//   相同业务状态 → 相同 fingerprint（幂等去重）；业务状态变了 → 不同 fingerprint（新 Snapshot）。
//
// 【进入 fingerprint 的业务字段】
//   Snapshot：status（FRESH/PARTIAL/STALE/UNAVAILABLE；见下方注释说明为何保留）
//   Quote：   assetId(=identity) / value / change / changePct / timestamp /
//             timestampKind / status / provenance.provider
//
// 【明确排除】
//   fetchedAt / savedAt            —— 抓取与落盘时间，每次 refresh 必变，是重复 Snapshot 的唯一来源
//   snapshotId                     —— 自身不能参与自身 identity
//   snapshotUpdatedAt / updatedAt  —— 由 quote 业务时间推导的聚合字段（§五：不制造重复差异）
//   stats / unavailable            —— 执行诊断信息（Provider 失败由 FetchRun 记录，两者必须分离）
//   freshness                      —— 8.5.11 派生判定，会随 fetchedAt 漂移
//   lastKnownFrom                  —— 「值来自哪个 Snapshot」，不是市场状态
//   provenance.inputs/ref/method   —— 取数方式，不影响市场状态
//   providerSymbol / 耗时 / raw response / headers —— 执行细节
// ---------------------------------------------------------------------------

export const FINGERPRINT_VERSION = 1;

// 只认「显式带时区」的 ISO-8601（Z 或 ±HH:MM）。
// 无时区的串（如 2008/06/12 16:44）**绝不**交给 Date.parse —— 那会按机器本地时区解释，
// 导致同一份数据在不同机器上产生不同 identity。
const ISO_WITH_TZ = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

const FP_NULL = '~'; // null / undefined / 空串 / 非法值的稳定占位

function fpScalar(v) {
  if (v === null || v === undefined) return FP_NULL;
  if (typeof v === 'string') { const t = v.trim(); return t === '' ? FP_NULL : t; }
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : FP_NULL;
  if (typeof v === 'boolean') return String(v);
  return FP_NULL;
}

// 数值归一化：239.24 与 '239.24' 视为同一业务值；null / 空串 / NaN / Infinity 一律 → '~'。
function fpNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : FP_NULL;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? String(n) : FP_NULL;
  }
  return FP_NULL;
}

// 时间归一化：带时区 ISO / epoch 数字 → epoch ms 字符串；其它一律原样（不按本地时区解释）。
function fpTime(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : FP_NULL;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return FP_NULL;
    if (ISO_WITH_TZ.test(t)) {
      const ms = Date.parse(t);
      return Number.isFinite(ms) ? String(ms) : FP_NULL;
    }
    return t;
  }
  return FP_NULL;
}

function quoteFingerprintRow(q) {
  return [
    fpScalar(quoteIdentity(q)),                                  // 资产身份（assetId → symbol）
    fpNumber(q?.value),
    fpNumber(q?.change),
    fpNumber(q?.changePct),
    fpTime(q?.timestamp),                                        // Quote 业务时间（不是 fetchedAt）
    fpScalar(q?.timestampKind ?? q?.provenance?.timestampKind),  // 时间来源语义
    fpScalar(q?.status),                                         // 本次取到 / 历史回退
    fpScalar(q?.provenance?.provider),                           // 只取 provider 一个身份字段
  ].join('|');
}

/**
 * Snapshot 业务指纹（纯函数：不修改输入、不读文件、不读时钟、不依赖机器时区、无随机数）。
 *
 * Quote 按资产身份稳定排序 → **不依赖原始数组顺序**。
 *
 * 关于 snapshot.status 为何保留（Step 8.5.13 §四 验证结论）：
 *   FRESH → STALE → STALE → STALE 并不会持续产生新 Snapshot——
 *   只有「本次取到」变成「历史回退」的那一次转型会产生 1 条新记录，
 *   之后 quote.status 稳定为 STALE、值与业务时间不变 → 全部 dedup。
 *   而 FRESH / PARTIAL / STALE 之间的区别是**真实的业务状态变化**，必须被识别。
 *
 * @param {object} snapshot
 * @returns {string} 稳定 hex 指纹
 */
export function snapshotFingerprint(snapshot) {
  const quotes = Array.isArray(snapshot?.quotes)
    ? snapshot.quotes.filter((q) => q && typeof q === 'object' && !Array.isArray(q))
    : [];
  const rows = quotes.map((q) => ({ id: fpScalar(quoteIdentity(q)), row: quoteFingerprintRow(q) }));
  rows.sort((a, b) => (
    a.id < b.id ? -1 : a.id > b.id ? 1 : (a.row < b.row ? -1 : a.row > b.row ? 1 : 0)
  ));
  const body = rows.map((r) => r.row).join('\n');
  return crypto.createHash('sha256')
    .update(`v${FINGERPRINT_VERSION}\n${fpScalar(snapshot?.status)}\n${body}`)
    .digest('hex');
}

// 在已有 Snapshot 中找同指纹的一条（有多条时取时间最近的一条，保证 latest 语义稳定）。
// 指纹**不落盘**：每次读时现算（Snapshot Schema 零改动，n ≤ 100，开销可忽略）。
function findSnapshotByFingerprint(items, fp) {
  let hit = null;
  for (const s of items) {
    if (!s || typeof s !== 'object') continue;
    if (snapshotFingerprint(s) !== fp) continue;
    if (hit === null || sortTimeMs(s) >= sortTimeMs(hit)) hit = s;
  }
  return hit;
}

// ---------------------------------------------------------------------------
// 存储读写（唯一 fs 出口：lib/persist.js）
// ---------------------------------------------------------------------------

// 读：missing / empty 视为空库（可安全初始化）；corrupt **不得**被当成空库覆盖。
function loadItems(file) {
  const r = readStateJson(file);
  if (r.status === 'corrupt') return { status: 'corrupt', items: [] };
  const items = Array.isArray(r.data?.items) ? r.data.items : [];
  return { status: r.status, items: items.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) };
}

function saveItems(file, items) {
  writeStateJson(file, { version: STORE_VERSION, items });
}

function assertNotCorrupt(status, file) {
  if (status === 'corrupt') {
    // 显式失败：宁可让刷新任务报错，也不能静默把损坏的历史行情清成空库。
    throw new Error(`MARKET_STORE_CORRUPT: ${file}`);
  }
}

function storeWithCap(file, items, cap) {
  items.sort((a, b) => sortTimeMs(a) - sortTimeMs(b)); // 升序：旧 → 新
  const kept = items.length > cap ? items.slice(items.length - cap) : items;
  saveItems(file, kept);
}

/**
 * Snapshot history 裁剪（8.5.13）：按时间升序丢最旧，保留最近 MAX_SNAPSHOTS 条。
 *
 * 【primary 最小保护】若普通裁剪会把「最近一个 primary」删掉（即 kept 里没有任何
 * FRESH/PARTIAL），就牺牲 kept 中最旧的一条，把它换回最近那个 primary —— 保证
 * Last Known 不会因为 trimming 而凭空消失。仅此一处，不做分层 / 不做第二套文件。
 */
function trimSnapshots(items) {
  items.sort((a, b) => sortTimeMs(a) - sortTimeMs(b)); // 升序：旧 → 新
  if (items.length <= MAX_SNAPSHOTS) return items;
  const start = items.length - MAX_SNAPSHOTS;
  const kept = items.slice(start);
  if (!kept.some(isPrimary)) {
    for (let i = start - 1; i >= 0; i--) {
      if (isPrimary(items[i])) {
        // 用该 primary 顶掉 kept 中最旧的一条（保持 cap 不变、顺序仍为升序）
        return [items[i], ...items.slice(start + 1)];
      }
    }
  }
  return kept;
}

function storeSnapshots(items) {
  saveItems(SNAPSHOT_FILE, trimSnapshots(items));
}

// ---------------------------------------------------------------------------
// Snapshot API
// ---------------------------------------------------------------------------

/**
 * 保存 Snapshot（8.5.13：Snapshot Identity + Dedup）。
 *
 * 执行顺序（严格）：
 *   1. 校验入参
 *   2. **显式 snapshotId 优先**：走既有 overwrite 语义（同 Id 覆盖同一条），
 *      绝不让 fingerprint 把「同一条记录」误判成另一条
 *   3. 无显式 Id → 计算业务指纹并查找已有 Snapshot
 *      - 命中 → 返回既有 snapshotId，isNew=false，**不新增 history、不改动已有记录**
 *        （不更新 fetchedAt / savedAt / snapshotUpdatedAt / updatedAt，不新增 lastSeenAt）
 *      - 未命中 → 生成新 snapshotId、保存、执行 retention，isNew=true
 *
 * @returns {Promise<{snapshotId: string, isNew: boolean}>} isNew = 是否产生新的**业务** Snapshot
 */
export async function saveSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new TypeError('saveSnapshot requires a snapshot object');
  }
  const { status, items } = loadItems(SNAPSHOT_FILE);
  assertNotCorrupt(status, SNAPSHOT_FILE);

  const providedId = typeof snapshot.snapshotId === 'string' && snapshot.snapshotId.trim()
    ? snapshot.snapshotId.trim()
    : null;

  // 只追加持久化层字段（snapshotId / savedAt）；业务字段原样透传，一个不改。
  if (providedId) {
    const record = { ...snapshot, snapshotId: providedId, savedAt: new Date().toISOString() };
    const idx = items.findIndex((x) => x.snapshotId === providedId);
    const isNew = idx === -1;
    if (isNew) items.push(record); else items[idx] = record;
    storeSnapshots(items);
    return { snapshotId: providedId, isNew };
  }

  const fp = snapshotFingerprint(snapshot);
  const existing = findSnapshotByFingerprint(items, fp);
  if (existing) return { snapshotId: existing.snapshotId ?? null, isNew: false };

  const snapshotId = makeId('msnap');
  const record = { ...snapshot, snapshotId, savedAt: new Date().toISOString() };
  items.push(record);
  storeSnapshots(items);
  return { snapshotId, isNew: true };
}

/** 最新保存的「有效」Snapshot（有可用市场数据）；不存在 → null。**不**触发任何 Provider。 */
export async function getLatestSnapshot() {
  const { items } = loadItems(SNAPSHOT_FILE);
  const usable = items.filter((s) => isPrimary(s) || isFallback(s));
  if (!usable.length) return null;
  usable.sort((a, b) => sortTimeMs(a) - sortTimeMs(b));
  return usable[usable.length - 1];
}

/**
 * Last Known Snapshot：优先返回最近一次【真正取到有效行情】的 Snapshot；
 * 只有在没有 FIRST 梯队时才退到 STALE / LAST_KNOWN（seed fallback）。
 * 无论如何都保留原始 quote.timestamp，绝不刷新成当前时间。
 */
export async function getLastKnownSnapshot() {
  const { items } = loadItems(SNAPSHOT_FILE);
  const desc = [...items].sort((a, b) => sortTimeMs(b) - sortTimeMs(a));
  return desc.find(isPrimary) ?? desc.find(isFallback) ?? null;
}

/** 按 snapshotId 精确匹配；不存在 → null。**不**做模糊匹配、**不**调用 Provider。 */
export async function getSnapshotById(snapshotId) {
  if (typeof snapshotId !== 'string' || !snapshotId.trim()) return null;
  const { items } = loadItems(SNAPSHOT_FILE);
  return items.find((x) => x.snapshotId === snapshotId.trim()) ?? null;
}

/** 按时间倒序（最新在前）列出 Snapshot；limit 非法 → 退默认值，不崩。 */
export async function listRecentSnapshots(opts = {}) {
  const limit = normalizeLimit(opts?.limit);
  const { items } = loadItems(SNAPSHOT_FILE);
  const desc = [...items].sort((a, b) => sortTimeMs(b) - sortTimeMs(a));
  return desc.slice(0, limit);
}

// ---------------------------------------------------------------------------
// 逐 Quote Last Known（8.5.6）
// ---------------------------------------------------------------------------

// 资产身份：优先 assetId，退化到非空 symbol（两者都与 providerSymbol / provenance 无关）。
function quoteIdentity(q) {
  const id = q?.assetId;
  if (typeof id === 'string' && id.trim()) return id.trim();
  const sym = q?.symbol;
  if (typeof sym === 'string' && sym.trim()) return sym.trim();
  return null;
}

/**
 * 批量查询「逐资产 Last Known Quote」。
 *
 * 语义（对齐 8.5.6 §九/§十二/§二十八/§二十九）：
 *   - **只扫 primary（FRESH / PARTIAL）Snapshot**，绝不扫 STALE / LAST_KNOWN，
 *     从而从根上阻止 stale chain（Day3 的 fallback 仍指向 Day1 的 FRESH，而非 Day2 的 STALE）。
 *   - 每个资产取「最近一次真正取得有效行情」的 quote（按业务时间倒序，先命中的即最新）。
 *   - 合法条件：value !== null（quoteValue 兜底）。
 *
 * @param {string[]} assetIds
 * @returns {Promise<Map<string, {quote: object, fromSnapshotId: string|null, fromSnapshotUpdatedAt: string|null}>>}
 */
export async function getLastKnownQuotes(assetIds) {
  const { items } = loadItems(SNAPSHOT_FILE);
  // primary 优先 + 业务时间倒序（最新在前）；STALE/LAST_KNOWN 被 isPrimary 天然排除。
  const primary = items.filter(isPrimary).sort((a, b) => sortTimeMs(b) - sortTimeMs(a));
  const wanted = Array.isArray(assetIds)
    ? assetIds.filter((id) => typeof id === 'string' && id.trim())
    : [];
  const out = new Map();
  for (const id of wanted) {
    for (const snap of primary) {
      const q = (Array.isArray(snap.quotes) ? snap.quotes : [])
        .find((qq) => qq && quoteIdentity(qq) === id && quoteValue(qq) !== null);
      if (q) {
        out.set(id, {
          quote: q,
          fromSnapshotId: snap.snapshotId ?? null,
          fromSnapshotUpdatedAt: snap.snapshotUpdatedAt ?? snap.updatedAt ?? null,
        });
        break;
      }
    }
  }
  return out;
}

/** 单资产版：见 getLastKnownQuotes。未命中 → null。 */
export async function getLastKnownQuote(assetId) {
  const found = await getLastKnownQuotes([assetId]);
  return found.get(assetId) ?? null;
}

// ---------------------------------------------------------------------------
// Fetch Run API
// ---------------------------------------------------------------------------

/**
 * 保存一次 Market Fetch 运行记录（Provider 级诊断）。白名单字段 + 敏感参数脱敏。
 * @returns {Promise<string>} runId（传入则用传入值，保证「不重复生成相同 runId」）
 */
export async function saveFetchRun(run) {
  if (!run || typeof run !== 'object' || Array.isArray(run)) {
    throw new TypeError('saveFetchRun requires a run object');
  }
  const { status, items } = loadItems(FETCH_RUN_FILE);
  assertNotCorrupt(status, FETCH_RUN_FILE);

  const runId = typeof run.runId === 'string' && run.runId.trim() ? run.runId.trim() : makeId('mrun');
  const record = { runId, savedAt: new Date().toISOString() };
  for (const k of RUN_FIELDS) if (run[k] !== undefined) record[k] = scrub(run[k]);

  const idx = items.findIndex((x) => x.runId === runId);
  if (idx === -1) items.push(record); else items[idx] = record;

  storeWithCap(FETCH_RUN_FILE, items, MAX_FETCH_RUNS);
  return runId;
}

/** 按时间倒序列出 Fetch Run；支持 status 过滤与 limit（非法 → 默认值）。 */
export async function getRecentFetchRuns(opts = {}) {
  const limit = normalizeLimit(opts?.limit);
  const { items } = loadItems(FETCH_RUN_FILE);
  let rows = [...items].sort((a, b) => sortTimeMs(b) - sortTimeMs(a));
  if (typeof opts?.status === 'string' && opts.status.trim()) {
    const want = opts.status.trim();
    rows = rows.filter((r) => r.status === want);
  }
  return rows.slice(0, limit);
}

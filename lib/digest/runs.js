// ============================================================================
// FinHOT Personal Digest 运行记录 Repository（Step 8.6.8）
//
// 【职责边界】
// - 只负责 Digest **运行记录** 的保存 / 读取 / 裁剪 / 查询；不参与任何生成或调度决策。
// - 复用 persist.js 的通用原语（readStateJson / writeStateJson），【不修改】persist.js，
//   不新增数据库 / Redis / 消息队列 / 第三方依赖。
// - 同样受 FINHOT_STATE_DIR 隔离约束（与项目其他状态文件一致）。
//
// 【为什么不用 persist.appendRunLog（既有通用 run_log.jsonl）】
// - 字段不匹配：run_log 只有 taskId/taskName/startedAt/finishedAt/duration/status/计数，
//   没有 runId / trigger / 上海业务日期 date / reportDate / attempts / digestId /
//   preservedExistingSuccess —— 无法表达「日报等待了几次」「保留了已有成功摘要」等语义。
// - 日期语义错误：getRunLog 的 date 过滤是 `startedAt.slice(0,10)`（**UTC** 日期），
//   与本项目的「Asia/Shanghai 业务日期」跨日边界不一致（UTC 16:00 之后会错挂一天）。
// - 命名空间污染：run_log 是管线任务级日志（ingest/process/report…），把 Digest 的
//   独立触发链路塞进去会让「日报运行」与「摘要运行」互相干扰。
// 因此新增 Digest 专用运行记录文件（与 Market 的 market_fetch_runs.json 同构）。
//
// 【保留与损坏策略（沿用 Market Repository 惯例）】
// - 存储：digest_runs.json = { version, items: [] }，按 startedAt 升序保存。
// - 上限 MAX_RUNS = 200：超出丢最旧（**只清运行记录**，绝不触碰 daily_history /
//   personal_digests / watchlist 等业务数据）。
// - 损坏（corrupt）：readStateJson 返回 'corrupt' → 【抛错】，绝不静默重置成空库，
//   也绝不覆盖；由调用方（HTTP 层）转成明确 500。
// - 敏感信息：只落白名单字段 + 对字符串做 key/token/secret 脱敏；不落堆栈、不落文件路径。
// ============================================================================

import crypto from 'node:crypto';
import { readStateJson, writeStateJson } from '../persist.js';

export const RUN_FILE = 'digest_runs.json';

export const STORE_VERSION = 1;
export const MAX_RUNS = 200;      // 保留上限（超出丢最旧），防止 JSON 无限膨胀
export const DEFAULT_LIMIT = 20;  // 默认返回条数
export const MAX_LIMIT = 100;     // 单次查询硬上限（防止一次拉爆）

// ---------------------------------------------------------------------------
// 词表（只定义词表，不决定状态）
// ---------------------------------------------------------------------------

/** 触发来源。MANUAL 仅由显式调用方传入（本阶段不提供 HTTP 手动触发端点）。 */
export const TRIGGER = Object.freeze({
  SCHEDULED: 'SCHEDULED',
  STARTUP_CATCHUP: 'STARTUP_CATCHUP',
  MANUAL: 'MANUAL',
});

/**
 * 运行记录状态 —— 直接沿用 lib/digest/scheduler.js 已确认的结果契约，不另立第二套：
 *   SUCCESS                 摘要生成并保存成功（含真实个性化）
 *   NO_PERSONALIZATION_DATA 生成完成但无真实关注数据（含「保留已有成功摘要」）
 *   DAILY_REPORT_NOT_FOUND  当日日报缺失 / 等待超时
 *   ALREADY_RUNNING         在途生成中（并发防护；不覆盖正在执行的那次记录）
 *   BUILD_ERROR             Builder 抛错
 *   SAVE_FAILED             Repository 保存失败
 *   DIGEST_STORE_UNAVAILABLE 摘要库损坏（不可读 / 不可写，绝不覆盖重建；Step 8.6.10）
 *   WATCHLIST_UNAVAILABLE   读取后端 Watchlist 失败（Step 8.6.10-B2：不再无记录崩溃）
 *   GENERATION_ERROR        Pipeline 等其它异常
 *   RUNNING                 运行已开始、尚无终态（Step 8.6.10：崩溃窗口可观测）
 *   INTERRUPTED             上次运行遗留 RUNNING、进程重启后判定为异常中断（绝非成功）
 */
export const RUN_STATUS = Object.freeze({
  SUCCESS: 'SUCCESS',
  NO_PERSONALIZATION_DATA: 'NO_PERSONALIZATION_DATA',
  DAILY_REPORT_NOT_FOUND: 'DAILY_REPORT_NOT_FOUND',
  ALREADY_RUNNING: 'ALREADY_RUNNING',
  BUILD_ERROR: 'BUILD_ERROR',
  SAVE_FAILED: 'SAVE_FAILED',
  DIGEST_STORE_UNAVAILABLE: 'DIGEST_STORE_UNAVAILABLE',
  WATCHLIST_UNAVAILABLE: 'WATCHLIST_UNAVAILABLE',
  GENERATION_ERROR: 'GENERATION_ERROR',
  RUNNING: 'RUNNING',
  INTERRUPTED: 'INTERRUPTED',
});

// 落盘白名单：不在名单里的字段一律不写（天然排除堆栈 / 内部对象 / 环境变量）。
// Step 8.6.10：elapsedMs = 日报等待【实测】耗时，与 waitMs（配置等待预算累计）分开记录。
const RUN_FIELDS = [
  'runId', 'date', 'trigger', 'status', 'reason',
  'startedAt', 'finishedAt', 'durationMs',
  'reportDate', 'attempts', 'waitMs', 'elapsedMs',
  'digestId', 'digestStatus', 'preservedExistingSuccess',
  'error',
];

// ---------------------------------------------------------------------------
// 内部工具（纯函数 / 同步 fs，与 persist 原语一致）
// ---------------------------------------------------------------------------

// 稳定唯一 ID：drun-<UTC 紧凑时间>-<8hex>。不依赖内存计数器，同毫秒靠随机后缀避免碰撞。
export function makeRunId() {
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '');
  return `drun-${ts}-${crypto.randomBytes(4).toString('hex')}`;
}

// 排序键：业务开始时间优先，缺失才退化到结束时间 / 写入时间。
function sortTimeMs(rec) {
  const raw = rec?.startedAt ?? rec?.finishedAt ?? rec?.savedAt;
  const v = typeof raw === 'string' || typeof raw === 'number' ? Date.parse(raw) : NaN;
  return Number.isFinite(v) ? v : 0;
}

// 敏感参数脱敏：URL / 报错串里可能夹带的 key / token / secret 查询参数。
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

function loadItems() {
  const r = readStateJson(RUN_FILE);
  if (r.status === 'corrupt') return { status: 'corrupt', items: [] };
  const items = Array.isArray(r.data?.items) ? r.data.items : [];
  return { status: r.status, items: items.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) };
}

function saveItems(items) {
  writeStateJson(RUN_FILE, { version: STORE_VERSION, items });
}

// 损坏文件：显式失败。宁可让状态查询报错，也不能静默把历史运行记录清成空库。
function assertNotCorrupt(status) {
  if (status === 'corrupt') throw new Error('DIGEST_RUN_STORE_CORRUPT');
}

function storeWithCap(items) {
  const asc = [...items].sort((a, b) => sortTimeMs(a) - sortTimeMs(b)); // 升序：旧 → 新
  saveItems(asc.length > MAX_RUNS ? asc.slice(asc.length - MAX_RUNS) : asc);
}

function normalizeLimit(limit) {
  if (limit === undefined || limit === null || limit === '') return DEFAULT_LIMIT;
  const n = typeof limit === 'number' ? limit : Number(limit);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

// ---------------------------------------------------------------------------
// 公开 API
// ---------------------------------------------------------------------------

/**
 * 保存（upsert）一条 Digest 运行记录。
 *
 * 幂等：同一 runId 重复写入 = 覆盖同一条，【不会】产生第二条逻辑记录；
 * 因此「开始」与「结束」可通过同一个 runId 关联，而 ALREADY_RUNNING 等并发跳过
 * 使用**各自的 runId**，绝不会覆盖正在执行的那次记录。
 *
 * @param {object} run 运行记录（只取白名单字段）
 * @returns {string} runId
 * @throws {TypeError} 入参非法
 * @throws {Error} DIGEST_RUN_STORE_CORRUPT（损坏时不写入、不静默重置）
 */
export function saveDigestRun(run) {
  if (!run || typeof run !== 'object' || Array.isArray(run)) {
    throw new TypeError('saveDigestRun requires a run object');
  }
  const { status, items } = loadItems();
  assertNotCorrupt(status);

  const runId = typeof run.runId === 'string' && run.runId.trim() ? run.runId.trim() : makeRunId();
  const record = { runId, savedAt: new Date().toISOString() };
  for (const k of RUN_FIELDS) if (run[k] !== undefined) record[k] = scrub(run[k]);

  const idx = items.findIndex((x) => x.runId === runId);
  if (idx === -1) items.push(record); else items[idx] = record;

  storeWithCap(items);
  return runId;
}

/**
 * 按时间**倒序**（最新在前）列出运行记录。
 * @param {{limit?:number,date?:string,status?:string,trigger?:string}} [opts]
 *   date 按「上海业务日期」字段过滤（不是 UTC 切片，避免跨日错挂）。
 * @throws {Error} DIGEST_RUN_STORE_CORRUPT
 */
export function getRecentDigestRuns(opts = {}) {
  const { items, status } = loadItems();
  assertNotCorrupt(status);

  const limit = normalizeLimit(opts?.limit);
  // 先按时间【升序】稳定排序（V8 sort 稳定 → 同刻记录保持写入顺序），再反转得到倒序：
  // 这样 startedAt 完全相同（同一毫秒内多次运行）时，「后写入」的一定排在前面，
  // 最近一条的语义不依赖排序算法的偶然性。
  let rows = [...items].sort((a, b) => sortTimeMs(a) - sortTimeMs(b)).reverse();
  if (typeof opts?.date === 'string' && opts.date) rows = rows.filter((r) => r.date === opts.date);
  if (typeof opts?.status === 'string' && opts.status) rows = rows.filter((r) => r.status === opts.status);
  if (typeof opts?.trigger === 'string' && opts.trigger) rows = rows.filter((r) => r.trigger === opts.trigger);
  return rows.slice(0, limit);
}

/** 最近一条运行记录（无则 null）。用于「重启后从持久化恢复历史结果」。 */
export function getLatestDigestRun() {
  return getRecentDigestRuns({ limit: 1 })[0] || null;
}

/**
 * Step 8.6.10：把「没有终态的 RUNNING 记录」判定为 INTERRUPTED（异常中断）。
 *
 * 【语义】只处理**上一次进程**遗留的记录：调用方必须传入 `excludeRunIds`
 * （当前进程正在执行的 runId），绝不把在途运行误判为中断，也绝不当作成功。
 * 【范围】仅把 status === RUNNING 的记录改为 INTERRUPTED：保留原 runId / date /
 *   trigger / startedAt，补写 finishedAt 与可计算的 durationMs。
 * 【损坏】存储损坏时抛 DIGEST_RUN_STORE_CORRUPT：**不静默重置、不覆盖文件**。
 * 【返回】被改写的条数（0 表示无需写盘，此时不会触碰文件）。
 *
 * @param {{nowIso?:string, excludeRunIds?:string[]}} [opts]
 * @returns {number}
 * @throws {Error} DIGEST_RUN_STORE_CORRUPT
 */
export function markInterruptedRuns(opts = {}) {
  const { status, items } = loadItems();
  assertNotCorrupt(status);

  const exclude = Array.isArray(opts?.excludeRunIds) ? opts.excludeRunIds : [];
  const finishedAt = typeof opts?.nowIso === 'string' && opts.nowIso ? opts.nowIso : new Date().toISOString();
  const finMs = Date.parse(finishedAt);

  let changed = 0;
  for (const it of items) {
    if (!it || it.status !== RUN_STATUS.RUNNING) continue;
    if (exclude.includes(it.runId)) continue; // 当前进程在途运行：不得误伤
    it.status = RUN_STATUS.INTERRUPTED;
    it.reason = RUN_STATUS.INTERRUPTED;
    it.finishedAt = finishedAt;
    const stMs = Date.parse(it.startedAt);
    if (Number.isFinite(stMs) && Number.isFinite(finMs)) it.durationMs = Math.max(0, finMs - stMs);
    changed++;
  }
  if (changed > 0) storeWithCap(items); // 无需变更时绝不写盘
  return changed;
}

/** 存储健康探测（只读；不抛错）。corrupt 时 HTTP 层应返回明确错误，而非空历史。 */
export function getDigestRunsStoreHealth() {
  const { status } = loadItems();
  return {
    available: status !== 'corrupt',
    corrupt: status === 'corrupt',
    file: RUN_FILE,
    maxRuns: MAX_RUNS,
  };
}

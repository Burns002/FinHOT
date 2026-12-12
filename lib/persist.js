// ============================================================================
// FinHOT 持久化层（单一存储边界）—— Step 1 of MVP
//
// 【重要边界声明】
// 1. 本文件是 MVP 的唯一存储边界。业务层（scheduler / tasks / reports / runlog）
//    只能调用本模块导出的接口，禁止直接 fs 读写 data/state/ 下的状态文件。
//    —— 临时实现，不应形成业务层对存储引擎（文件 / SQLite / PostgreSQL）的强耦合。
// 2. 当前介质为 fs-JSON（零依赖、本环境可跑）。最终落地目标是 AIHOT 的
//    PostgreSQL 17 + pg-boss；届时只改本文件内部实现，业务层零改动。
// 3. 任务锁（acquireLock）当前是【单进程内存锁 + persist 状态】，仅能避免
//    同一进程内的并发重复执行。它不是分布式锁，不能解决多实例 / 多进程竞争。
//    迁移 Postgres + pg-boss 后，应使用数据库 advisory lock / 队列自身的去重机制。
// 4. 重启恢复：initTaskState() 在加载时会把任何遗留的 RUNNING 状态改写为
//    INTERRUPTED，避免崩溃后任务永久卡在 RUNNING（且不会因此产生第二份正式日报）。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 默认 data/state；测试/部署可用 FINHOT_STATE_DIR 覆盖（隔离，不影响默认行为）。
const STATE_DIR = process.env.FINHOT_STATE_DIR
  ? path.resolve(process.env.FINHOT_STATE_DIR)
  : path.resolve(__dirname, '..', 'data', 'state');
const TASK_STATE_FILE = path.join(STATE_DIR, 'task_state.json');
const RUN_LOG_FILE = path.join(STATE_DIR, 'run_log.jsonl');
const DAILY_FILE = path.join(STATE_DIR, 'daily_history.json');
// Step 7-B1：采集层新增三态（仍经本文件单一存储边界）
const SOURCE_STATE_FILE = path.join(STATE_DIR, 'source_state.json');
const FETCH_RUN_FILE = path.join(STATE_DIR, 'fetch_runs.jsonl');
const COLLECTED_FILE = path.join(STATE_DIR, 'collected.json');

// 细粒度任务（对齐规格第四章 + 用户修正 #1）：每个任务内部调用现有 pipeline 函数，
// 不重写算法。pipeline 为组合任务（必要时整体重跑）。report 默认 08:00(Asia/Shanghai)。
export const TASK_NAMES = ['ingest', 'process', 'aiScreen', 'score', 'editorial', 'events', 'report', 'pipeline'];

const STATUS = {
  IDLE: 'IDLE',
  RUNNING: 'RUNNING',
  SUCCESS: 'SUCCESS',
  FAILED: 'FAILED',
  PAUSED: 'PAUSED',
  INTERRUPTED: 'INTERRUPTED', // 崩溃重启后由 RUNNING 转入，允许安全重跑
};

function ensureDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

// 上海（Asia/Shanghai）日历日，用于日报 date 键。数据库统一存 UTC；展示层再转。
//
// 【Step 3.5 修复】此前实现为：
//   new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Shanghai' })).toISOString().slice(0,10)
// 这是【错误的】：toLocaleString 只产出“上海墙钟字符串”，但随后 new Date(string)
// 会把该字符串当成“进程本地时区”解析，再 toISOString 转回 UTC——结果依赖机器本地时区。
// 在 TZ=Asia/Shanghai 环境下，凌晨 00:00–07:59 的瞬间会被错误地回退一天
// （例：2026-09-28T23:50:00Z = 北京 09-29 07:50，旧实现返回 2026-09-28）。
//
// 正确做法：直接用 Intl 的显式 timeZone 选项把“时区”从“机器本地”解耦，
// 取出年/月/日字段拼成 YYYY-MM-DD，全程不经过 new Date 本地解析。
// 这样无论进程运行在 UTC / Tokyo / New York / Shanghai，同一 UTC 瞬间都返回同一上海日历日。
export function shanghaiDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// ---------------------------------------------------------------------------
// task_state
// ---------------------------------------------------------------------------

export function initTaskState() {
  ensureDir();
  let state = {};
  if (fs.existsSync(TASK_STATE_FILE)) {
    try { state = JSON.parse(fs.readFileSync(TASK_STATE_FILE, 'utf-8')); } catch { state = {}; }
  }
  // 重启恢复（修正 #3）：遗留 RUNNING → INTERRUPTED，且不触发任何推送/日报写入。
  for (const name of Object.keys(state)) {
    if (state[name] && state[name].status === STATUS.RUNNING) {
      state[name] = {
        ...state[name],
        status: STATUS.INTERRUPTED,
        errorMessage: state[name].errorMessage || 'interrupted by restart',
        lastInterruptedAt: new Date().toISOString(),
      };
    }
  }
  // 补齐缺失任务定义（保留已有配置，如 schedule/enabled 修改）
  for (const name of TASK_NAMES) {
    if (!state[name]) {
      state[name] = {
        name,
        enabled: true,
        schedule: name === 'report' ? '0 8 * * *' : '', // report 默认北京时间 08:00
        timezone: 'Asia/Shanghai',
        status: STATUS.IDLE,
        lastRunAt: null,
        nextRunAt: null,
        duration: 0,
        successCount: 0,
        failureCount: 0,
        retryCount: 0,
        errorMessage: null,
      };
    }
  }
  fs.writeFileSync(TASK_STATE_FILE, JSON.stringify(state, null, 2));
  return state;
}

export function getTaskState(name) {
  const state = loadTaskState();
  return state[name] || null;
}

export function getAllTaskStates() {
  return loadTaskState();
}

export function saveTaskState(name, patch) {
  const state = loadTaskState();
  state[name] = { ...(state[name] || { name }), ...patch, name };
  fs.writeFileSync(TASK_STATE_FILE, JSON.stringify(state, null, 2));
  return state[name];
}

function loadTaskState() {
  if (!fs.existsSync(TASK_STATE_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(TASK_STATE_FILE, 'utf-8')); } catch { return {}; }
}

// 单进程任务锁（修正 #2）：若已在 RUNNING 直接拒绝重入。
// 返回 true 表示成功取到锁（并置 RUNNING）；false 表示已有任务在跑（跳过）。
export function acquireLock(name) {
  const cur = getTaskState(name);
  if (cur && cur.status === STATUS.RUNNING) return false;
  saveTaskState(name, {
    status: STATUS.RUNNING,
    lastRunAt: new Date().toISOString(),
    errorMessage: null,
  });
  return true;
}

// 任务结束：写入终态（SUCCESS/FAILED/INTERRUPTED）并更新计数。
export function finishTask(name, { status, errorMessage = null, duration = 0, retry = false } = {}) {
  const cur = getTaskState(name) || { name, successCount: 0, failureCount: 0, retryCount: 0 };
  const patch = {
    status,
    duration,
    errorMessage,
    lastRunAt: new Date().toISOString(),
  };
  if (status === STATUS.SUCCESS) patch.successCount = (cur.successCount || 0) + 1;
  if (status === STATUS.FAILED) patch.failureCount = (cur.failureCount || 0) + 1;
  if (retry) patch.retryCount = (cur.retryCount || 0) + 1;
  return saveTaskState(name, patch);
}

// ---------------------------------------------------------------------------
// run_log（追加式，可按时/任务/状态筛选）
// ---------------------------------------------------------------------------

export function appendRunLog(entry) {
  ensureDir();
  const rec = {
    taskId: entry.taskId,
    taskName: entry.taskName,
    startedAt: entry.startedAt || new Date().toISOString(),
    finishedAt: entry.finishedAt || new Date().toISOString(),
    duration: entry.duration || 0,
    status: entry.status || 'SUCCESS',
    processedCount: entry.processedCount || 0,
    successCount: entry.successCount || 0,
    failureCount: entry.failureCount || 0,
    errorMessage: entry.errorMessage || null,
  };
  fs.appendFileSync(RUN_LOG_FILE, JSON.stringify(rec) + '\n');
  return rec;
}

export function getRunLog(filter = {}) {
  if (!fs.existsSync(RUN_LOG_FILE)) return [];
  const lines = fs.readFileSync(RUN_LOG_FILE, 'utf-8').split('\n').filter(Boolean);
  let rows = lines.map((l) => JSON.parse(l));
  if (filter.task) rows = rows.filter((r) => r.taskId === filter.task || r.taskName === filter.task);
  if (filter.status) rows = rows.filter((r) => r.status === filter.status);
  if (filter.date) {
    const d = filter.date; // YYYY-MM-DD（Asia/Shanghai）
    rows = rows.filter((r) => (r.startedAt || '').slice(0, 10) === d);
  }
  if (filter.limit) rows = rows.slice(-filter.limit);
  return rows;
}

// ---------------------------------------------------------------------------
// daily_history：按 date 唯一覆盖写（幂等，绝不产生 daily1/2/3）
// ---------------------------------------------------------------------------

export function getDaily(date) {
  const all = loadDailies();
  return all[date] || null;
}

export function upsertDaily(record) {
  ensureDir();
  const all = loadDailies();
  const date = record.date;
  // 覆盖写：保留首次 createdAt，更新 updatedAt/sections/status
  const prev = all[date] || {};
  all[date] = {
    ...prev,
    date,
    title: record.title,
    summary: record.summary,
    sections: record.sections,
    status: record.status || 'OK',
    model: record.model || prev.model || null,
    duration: record.duration || prev.duration || 0,
    createdAt: prev.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(DAILY_FILE, JSON.stringify(all, null, 2));
  return all[date];
}

export function listDailies() {
  const all = loadDailies();
  return Object.values(all).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

function loadDailies() {
  if (!fs.existsSync(DAILY_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(DAILY_FILE, 'utf-8')); } catch { return {}; }
}

// ---------------------------------------------------------------------------
// collected store（真实采集文章持久化；identityKey 幂等 upsert）
// 与种子 data/articles.json 解耦：采集层只写这里，现有 ingest 后续阶段再读取。
// ---------------------------------------------------------------------------

function loadCollected() {
  if (!fs.existsSync(COLLECTED_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(COLLECTED_FILE, 'utf-8')); } catch { return {}; }
}

export function getCollectedCount() { return Object.keys(loadCollected()).length; }

export function listCollected() { return Object.values(loadCollected()); }

// 按 identityKey 幂等 upsert（第一层：URL/身份幂等）。
// contentHash 变化时就地更新（revision++），【不】新增第二篇独立文章（第二层：内容版本检测）。
export function upsertCollected(article) {
  ensureDir();
  const all = loadCollected();
  const key = article.identityKey;
  if (!key) throw new Error('upsertCollected requires identityKey');
  const prev = all[key];
  if (prev) {
    const changed = prev.contentHash !== article.contentHash;
    all[key] = {
      ...prev, ...article, identityKey: key, id: prev.id,
      revisions: (prev.revisions || 0) + (changed ? 1 : 0),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(COLLECTED_FILE, JSON.stringify(all, null, 2));
    return { isNew: false, changed, article: all[key] };
  }
  all[key] = {
    ...article, identityKey: key,
    revisions: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(COLLECTED_FILE, JSON.stringify(all, null, 2));
  return { isNew: true, changed: false, article: all[key] };
}

// ---------------------------------------------------------------------------
// source_state（每源采集状态；重启后保留，避免从 0 重抓 / 重复请求 / 重复入库）
// ---------------------------------------------------------------------------

function loadSourceState() {
  if (!fs.existsSync(SOURCE_STATE_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(SOURCE_STATE_FILE, 'utf-8')); } catch { return {}; }
}

export function getSourceState(id) { return loadSourceState()[id] || null; }
export function getAllSourceStates() { return loadSourceState(); }

export function saveSourceState(id, patch) {
  ensureDir();
  const all = loadSourceState();
  all[id] = { ...(all[id] || { id }), ...patch, id };
  fs.writeFileSync(SOURCE_STATE_FILE, JSON.stringify(all, null, 2));
  return all[id];
}

// ---------------------------------------------------------------------------
// fetch_runs（采集运行日志；与 tasks 的 run_log 区分：
//   run_log = 管线任务级；fetch_runs = 信源采集级）
// ---------------------------------------------------------------------------

export function appendFetchRun(entry) {
  ensureDir();
  const rec = {
    sourceId: entry.sourceId,
    startedAt: entry.startedAt || new Date().toISOString(),
    finishedAt: entry.finishedAt || new Date().toISOString(),
    status: entry.status || 'ok', // ok | failed
    foundCount: entry.foundCount || 0,
    newCount: entry.newCount || 0,
    error: entry.error || null,
    // Step 7-B4：触发来源。'manual' = 手动 API；'scheduler' = 自动调度 tick。
    // 沿用既有 fetch_runs.jsonl（不建第二套日志）；旧记录无该字段，读取时视为未标注。
    trigger: entry.trigger || 'manual',
  };
  fs.appendFileSync(FETCH_RUN_FILE, JSON.stringify(rec) + '\n');
  return rec;
}

export function getFetchRuns(filter = {}) {
  if (!fs.existsSync(FETCH_RUN_FILE)) return [];
  const lines = fs.readFileSync(FETCH_RUN_FILE, 'utf-8').split('\n').filter(Boolean);
  let rows = lines.map((l) => JSON.parse(l));
  if (filter.source) rows = rows.filter((r) => r.sourceId === filter.source);
  if (filter.status) rows = rows.filter((r) => r.status === filter.status);
  if (filter.limit) rows = rows.slice(-filter.limit);
  return rows;
}

// ---------------------------------------------------------------------------
// 通用状态 JSON 读写（Step 8.5.4：Market Snapshot Repository 需要）
//
// 【为什么加】Repository 要持久化「非固定文件名」的状态文档；本文件是项目唯一的
// 存储边界（业务层禁止直接 fs），故在此补两个最小原语，内部仍只走 fs。
// 【不改既有行为】既有函数签名与语义零改动，本段为纯新增。
// 【损坏语义】显式区分 missing / empty / ok / corrupt：
//   - missing（文件不存在）与 empty（空文件 / 纯空白）→ 可安全初始化；
//   - corrupt（JSON 解析失败）→ **不得**被当作空库覆盖，由调用方显式处理。
// ---------------------------------------------------------------------------

export function stateFilePath(name) {
  return path.join(STATE_DIR, name);
}

export function readStateJson(name) {
  const file = stateFilePath(name);
  if (!fs.existsSync(file)) return { status: 'missing', data: null };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch {
    return { status: 'corrupt', data: null };
  }
  if (!raw.trim()) return { status: 'empty', data: null };
  try {
    return { status: 'ok', data: JSON.parse(raw) };
  } catch {
    return { status: 'corrupt', data: null };
  }
}

export function writeStateJson(name, value) {
  ensureDir();
  fs.writeFileSync(stateFilePath(name), JSON.stringify(value, null, 2));
  return true;
}

// ---------------------------------------------------------------------------
// source lock（单进程锁，语义与 acquireLock 一致：仅在单进程内防重入）
// 与任务锁命名空间隔离，不污染 task_state / 自动化视图。
// ---------------------------------------------------------------------------

const sourceLocks = new Set();
export function acquireSourceLock(id) {
  if (sourceLocks.has(id)) return false;
  sourceLocks.add(id);
  return true;
}
export function releaseSourceLock(id) { sourceLocks.delete(id); }
// 只读探测（Step 7-C1）：该 source 当前是否在采集中被占用。
// 用于管理接口在修改 interval 时判断「此刻是否适合重算 nextFetchAt」，
// 不改锁语义、不加锁能力（仍为单进程内存锁）。
export function isSourceLocked(id) { return sourceLocks.has(id); }

export { STATUS };

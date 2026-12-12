// FinHOT 后端：零依赖 Node ESM HTTP 服务。
// 启动即跑管线（公开读取层），并接入自动化系统（Step 4）：persist + scheduler + tasks。
// 托管前端 SPA。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnv } from './lib/env.js';
loadDotEnv();
import { runPipeline, toArticleView } from './lib/pipeline.js';
import * as persist from './lib/persist.js';
import * as scheduler from './lib/scheduler.js';
import { runTask } from './lib/tasks.js';
import { loadData } from './lib/store.js';
import { collectSource, SUPPORTED_KINDS } from './lib/sources/collector.js';
import { startSourceScheduler, stopSourceScheduler, getSourceSchedulerInfo } from './lib/source-scheduler.js';
// Step 8.5.8：Market Refresh 生产触发器（只接线启停，不含任何调度/Provider/Legacy 逻辑）
import { startMarketScheduler, stopMarketScheduler, triggerMarketRefresh, getMarketSchedulerInfo } from './lib/market/scheduler.js';
// Step 8.6.4：Personal Digest Scheduler（每天 08:05 Asia/Shanghai；依赖当日日报，不伪装个性化）
import {
  startDigestScheduler, stopDigestScheduler, getDigestSchedulerInfo, getDigestStatus, runDigestNow,
} from './lib/digest/scheduler.js';
import { getDigest, listDigests } from './lib/digest/repository.js';
// Step 8.6.8：Digest 运行记录（只读查询；不触发生成、不触发 AI、不推送）
import { getRecentDigestRuns } from './lib/digest/runs.js';
// Step 8.6.7：后端 Watchlist（真实持久化关注列表；供 API 与 Digest 个性化使用）
import {
  readWatchlist,
  getWatchlist as loadBackendWatchlist,
  addEntity as addWatchEntity,
  removeEntity as removeWatchEntity,
  setWatchlist,
} from './lib/watchlist/repository.js';
import { applyMarketView, deriveMarketQuality } from './lib/market/service.js';
// Step 8.5.9：Market Refresh Observability（只读状态装配；不含业务规则）
import { getMarketAdminStatus } from './lib/market/admin.js';
import { getSourceDefinition, listSourceDefinitions, updateSourceDefinition, MANAGEABLE_FIELDS } from './lib/sources/registry.js';
import { redactSecrets } from './lib/sources/redact.js';
import { getLLMStatus } from './lib/providers.js';
import {
  getNotifyStatus, updateNotifyConfig, sendNotification, retryNotification,
  formatDailyReportMessage, formatPersonalDigestMessage, pushBreakingNews,
} from './lib/notify.js';
import { getAlertsSummary, evaluateAlerts, acknowledgeAlert } from './lib/alerts.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const PORT = process.env.PORT || 3000;
// 仅当以 `node server.js` 直接运行时才自动起服务（测试 import 时不触发监听/重建）。
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

let CACHE = null; // { state, ctx, stats }

async function rebuild() {
  const { state, ctx, stats } = await runPipeline();
  CACHE = { state, ctx, stats };
  console.log('[FinHOT] 管线完成：', JSON.stringify(stats));
}

// ============================================================================
// Step 4：自动化系统接线（server 层只做“初始化 + 暴露管理 API”，不实现调度逻辑）
//
// 启动序列：初始化 persist → 启动 scheduler（scheduler 内部会在需要时触发
// runTask('report')）。server 不直接调用 buildDailyReport / 锁 / run_log，
// 这些全部在 tasks.js + persist.js 内部完成（与 scheduler 同样的单向调用链）。
//
// 本文件【只接】：
//   - scheduler 状态 / start / stop
//   - report 手动触发（runTask('report')）
//   - task state / run log / daily history（只读展示）
// 本文件【不接】（后续阶段）：notification / market / digest / watchlist /
//   AI budget / alerts 独立系统 / PostgreSQL / pg-boss。
// ============================================================================

// 初始化持久化 + 启动调度器。幂等：initTaskState 重复调用安全。
export function startAutomation() {
  persist.initTaskState();        // 保障 task_state 存在（RUNNING→INTERRUPTED 已在 tasks 加载时做过）
  scheduler.startScheduler();     // 默认真实时钟；调度到每天 08:00 Asia/Shanghai
  // Step 7-B4：Source Scheduler 默认**不随 server 自动启动**。
  // 原因：data/sources.json 中 RSS 的 feedUrl 目前仍是占位符（外网不可达），自动启动会
  // 周期性产生失败记录。显式开启方式：设置 FINHOT_SOURCE_SCHEDULER=1，
  // 或调用 POST /api/admin/sources/scheduler/start。
  if (process.env.FINHOT_SOURCE_SCHEDULER === '1') {
    startSourceScheduler();
    console.log('[FinHOT] Source Scheduler 已启动（tick 60s）');
  }
  // Step 8.5.8：Market Refresh Scheduler（tick 60s + 每 15 分钟一次；**启动不立即请求 Provider**，
  // 首次刷新排在 now + interval，Provider 不是 startup hard dependency）。
  // 关闭方式：FINHOT_MARKET_SCHEDULER=0（或 FINHOT_MARKET_REFRESH_ENABLED=0）。
  if (process.env.FINHOT_MARKET_SCHEDULER !== '0') {
    startMarketScheduler({
      // 刷新成功后直接把最新 Legacy View 写入运行时 state.market（无需等下一次 rebuild）；
      // 失败时 service 返回 view=null → applyMarketView 不写入 → 保留 Last Good View。
      // Step 8.5.17：同步刷新 state.marketQuality —— 否则 HTTP 透出的 quality 会停留在
      // 上一次 pipeline 的结果，与新 view 不一致。r.snapshot 已由 refresh 返回，零额外 IO。
      applyView: (view, r) => {
        if (!CACHE) return false;
        const applied = applyMarketView(CACHE.state, view);
        if (applied && r && r.snapshot) CACHE.state.marketQuality = deriveMarketQuality(r.snapshot);
        return applied;
      },
    });
    console.log('[FinHOT] Market Scheduler 已启动（tick 60s / 15min）');
  }
  // Step 8.6.4：Personal Digest Scheduler（每天 08:05；依赖 08:00 日报）。启动即排程，错过且缺失才补跑。
  // Step 8.6.7：注入【后端】Watchlist 读取函数 —— 生产环境读取真实持久化关注列表，
  // 每次生成摘要时调用（不缓存），空列表仍返回 NO_PERSONALIZATION_DATA，绝不伪装个性化成功。
  startDigestScheduler({ getWatchlist: () => loadBackendWatchlist() });
  console.log('[FinHOT] Digest Scheduler 已启动（每天 08:05 Asia/Shanghai，已接入后端 Watchlist）');
  console.log('[FinHOT] 自动化已启动（scheduler 运行中）');
}

export function stopAutomation() {
  scheduler.stopScheduler();
  stopSourceScheduler();
  stopMarketScheduler(); // Step 8.5.8：停止排程；已在跑的 Refresh 会跑完并自行释放锁
  stopDigestScheduler();  // Step 8.6.4：停止 Digest 排程
  console.log('[FinHOT] 自动化已停止（scheduler 已停用）');
}

// 读取请求体（POST，可选 JSON），解析失败返回 {}。
function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

// 自动化管理 API 路由（Step 4 限定范围）。
async function automationRoutes(req, res, sub, url) {
  // GET /api/admin/automation —— scheduler 状态 + 全部 task 状态
  if (sub.length === 0 && req.method === 'GET') {
    return sendJSON(res, {
      scheduler: scheduler.getSchedulerInfo(),
      tasks: persist.getAllTaskStates(),
    });
  }
  // POST /api/admin/automation/start —— 启动 scheduler
  if (sub[0] === 'start' && req.method === 'POST') {
    startAutomation();
    return sendJSON(res, { ok: true, running: scheduler.isRunning(), scheduler: scheduler.getSchedulerInfo() });
  }
  // POST /api/admin/automation/stop —— 停止 scheduler
  if (sub[0] === 'stop' && req.method === 'POST') {
    stopAutomation();
    return sendJSON(res, { ok: true, running: scheduler.isRunning(), scheduler: scheduler.getSchedulerInfo() });
  }
  // POST /api/admin/automation/run/report —— 手动触发 runTask('report')
  if (sub[0] === 'run' && sub[1] === 'report' && req.method === 'POST') {
    const result = await runTask('report'); // 唯一执行入口：tasks.js（内部含锁/run_log/日报幂等）
    const date = persist.shanghaiDate();
    return sendJSON(res, { ...result, date, daily: persist.getDaily(date) });
  }
  // GET /api/admin/automation/runs —— 运行日志（可按 task/status/date/limit 过滤）
  if (sub[0] === 'runs' && req.method === 'GET') {
    const filter = {};
    if (url.searchParams.get('task')) filter.task = url.searchParams.get('task');
    if (url.searchParams.get('status')) filter.status = url.searchParams.get('status');
    if (url.searchParams.get('date')) filter.date = url.searchParams.get('date');
    if (url.searchParams.get('limit')) filter.limit = Number(url.searchParams.get('limit')) || undefined;
    return sendJSON(res, persist.getRunLog(filter));
  }
  // GET /api/admin/automation/daily —— 日报历史（?date= 取单日）
  if (sub[0] === 'daily' && req.method === 'GET') {
    const date = url.searchParams.get('date');
    return sendJSON(res, date ? (persist.getDaily(date) || null) : persist.listDailies());
  }
  return sendJSON(res, { error: 'unknown automation endpoint', path: sub.join('/'), method: req.method }, 404);
}

// Step 7-B1：手动触发单源采集（仅此一个采集端点，不做自动调度 / 后台 / 前端）
// Step 7-B2：支持的 kind 由 collector.SUPPORTED_KINDS 决定（目前 rss + json_list）。
// 范围：手动执行一个 source；不做 notification / WebSocket / market 等。
async function sourcesRoutes(req, res, sub, url) {
  // Step 7-B4：信源 + 采集运行状态视图。
  // 返回数组（与前端 admin 信源页现有期望一致；此前该路径会落到 404，属既有缺陷）。
  if (sub.length === 0 && req.method === 'GET') {
    let sources = [];
    try { sources = (await loadData()).sources; } catch { /* ignore */ }
    const counts = {};
    const sel = {};
    if (CACHE) {
      for (const a of CACHE.state.allProcessed) counts[a.sourceId] = (counts[a.sourceId] || 0) + 1;
      for (const a of CACHE.state.selected) sel[a.sourceId] = (sel[a.sourceId] || 0) + 1;
    }
    return sendJSON(res, sources.map((s) => {
      const st = persist.getSourceState(s.id) || {};
      // config 可能含凭证（headers/token），统一脱敏后再输出
      return {
        ...redactSecrets(s),
        enabled: s.enabled !== false,
        interval: s.intervalMinutes ?? null,
        health: st.health ?? null,
        failCount: st.failCount ?? 0,
        lastFetchAt: st.lastFetchAt ?? null,
        lastOkAt: st.lastOkAt ?? null,
        nextFetchAt: st.nextFetchAt ?? null,
        retryAt: st.retryAt ?? null,
        lastError: st.lastError ?? null,
        total: counts[s.id] || 0,
        selected: sel[s.id] || 0,
      };
    }));
  }
  // Step 7-B4：Source Scheduler 状态 / 启停（与 Report Scheduler 相互独立）
  if (sub[0] === 'scheduler') {
    if (sub.length === 1 && req.method === 'GET') return sendJSON(res, getSourceSchedulerInfo());
    if (sub[1] === 'start' && req.method === 'POST') {
      const r = startSourceScheduler();
      return sendJSON(res, { ...r, info: getSourceSchedulerInfo() }, r.started ? 200 : 409);
    }
    if (sub[1] === 'stop' && req.method === 'POST') {
      stopSourceScheduler();
      return sendJSON(res, { ok: true, info: getSourceSchedulerInfo() });
    }
    return sendJSON(res, { error: 'unknown sources scheduler endpoint', path: sub.join('/'), method: req.method }, 404);
  }
  // Step 7-C1：source detail = definition（脱敏）+ state（运行状态），两者分开返回
  if (sub.length === 1 && req.method === 'GET') {
    const id = sub[0];
    const def = getSourceDefinition(id);
    if (!def) return sendJSON(res, { error: 'source not found', sourceId: id }, 404);
    const st = persist.getSourceState(id) || null;
    return sendJSON(res, {
      id,
      definition: redactSecrets(def),
      state: st,
      manageable: MANAGEABLE_FIELDS,
    });
  }
  // Step 7-C1：管理更新（enabled / intervalMinutes）。不改运行状态，除非 interval 变化需要重算 nextFetchAt。
  if (sub.length === 2 && sub[1] === 'update' && req.method === 'POST') {
    const id = sub[0];
    const body = await readBody(req);
    // 非白名单字段（含 source 删除语义）一律明确拒绝并回报，不做静默忽略
    const unknown = Object.keys(body || {}).filter((k) => !MANAGEABLE_FIELDS.includes(k));
    if (unknown.length) {
      return sendJSON(res, { error: 'invalid field', rejected: unknown.map((k) => `${k} (not manageable)`), manageable: MANAGEABLE_FIELDS }, 400);
    }
    const patch = {};
    if ('enabled' in body) patch.enabled = body.enabled;
    if ('intervalMinutes' in body) patch.intervalMinutes = body.intervalMinutes;
    if (!Object.keys(patch).length) {
      return sendJSON(res, { error: 'no manageable field provided', manageable: MANAGEABLE_FIELDS }, 400);
    }
    const upd = updateSourceDefinition(id, patch);
    if (!upd) return sendJSON(res, { error: 'source not found', sourceId: id }, 404);
    if (upd.rejected.length) {
      return sendJSON(res, { error: 'invalid field', rejected: upd.rejected, manageable: MANAGEABLE_FIELDS }, 400);
    }
    // interval 变更 → 明确重算 nextFetchAt（不让它成为隐式副作用）。
    // 若该 source 此刻正在采集中，则不改动 nextFetchAt（避免与 collector 的写入竞争）。
    let nextFetchAt = null;
    let nextFetchAtAdjusted = false;
    if (typeof patch.intervalMinutes !== 'undefined') {
      if (!persist.isSourceLocked(id)) {
        nextFetchAt = new Date(Date.now() + patch.intervalMinutes * 60_000).toISOString();
        persist.saveSourceState(id, { nextFetchAt });
        nextFetchAtAdjusted = true;
      }
    }
    return sendJSON(res, {
      ok: true,
      sourceId: id,
      source: redactSecrets(upd.source),
      changed: upd.changed,
      nextFetchAt,
      nextFetchAtAdjusted,
    });
  }
  // Step 7-C1：fetch history —— 复用既有 fetch_runs.jsonl（不建第二套日志），最新在前
  if (sub.length === 2 && sub[1] === 'runs' && req.method === 'GET') {
    const id = sub[0];
    if (!getSourceDefinition(id)) return sendJSON(res, { error: 'source not found', sourceId: id }, 404);
    const limit = Number(url.searchParams.get('limit')) || 20;
    const rows = persist.getFetchRuns({ source: id, limit }).slice().reverse(); // newest first
    return sendJSON(res, { sourceId: id, total: rows.length, limit, items: rows });
  }
  if (sub.length >= 2 && sub[1] === 'collect' && req.method === 'POST') {
    const id = sub[0];
    let sources = [];
    try { sources = (await loadData()).sources; } catch { /* ignore */ }
    const src = sources.find((s) => s.id === id);
    if (!src) return sendJSON(res, { error: 'source not found', sourceId: id }, 404);
    if (src.enabled === false) return sendJSON(res, { error: 'source disabled', sourceId: id }, 409);
    if (!SUPPORTED_KINDS.includes(src.kind)) {
      return sendJSON(res, { error: 'unsupported source kind', kind: src.kind, sourceId: id }, 400);
    }
    const result = await collectSource(src);
    const code = result.ok ? 200 : (result.skipped ? 409 : 500);
    return sendJSON(res, result, code);
  }
  return sendJSON(res, { error: 'unknown sources endpoint', path: sub.join('/'), method: req.method }, 404);
}

// ============================================================================
// Step 8.5.9：Market Refresh Admin（只读状态 + 手动触发）
//
// HTTP 层只做「调用 + 返回」，**不**含任何 Provider / Repository / Projection 逻辑：
//   GET  /api/admin/market          → getMarketAdminStatus()（只读；不触发 Provider/Refresh）
//   POST /api/admin/market/refresh  → triggerMarketRefresh({ force:true })（同一把 Market Lock）
//
// 状态码沿用项目既有风格（sourcesRoutes 的 collect：ok→200 / skipped→409 / 失败→500）：
//   SUCCESS 200 · SKIPPED 409 · FAILED 500
// ============================================================================
async function marketRoutes(req, res, sub, url) {
  // GET /api/admin/market —— Scheduler 状态 + latest Snapshot + recent Snapshots / FetchRuns
  if (sub.length === 0 && req.method === 'GET') {
    try {
      const status = await getMarketAdminStatus({
        limit: Number(url.searchParams.get('limit')) || undefined,
      });
      return sendJSON(res, status);
    } catch (e) {
      // §三十七/§三十八：不静默吞掉，也不伪装成「No Market Data」→ 明确 500
      console.error('[FinHOT] market admin status 读取失败：', e?.message ?? String(e));
      return sendJSON(res, { error: 'market admin status unavailable', detail: String(e?.message ?? e) }, 500);
    }
  }
  // POST /api/admin/market/refresh —— 手动触发（force 绕过 enabled/due，但**仍受同一把锁**约束）
  if (sub[0] === 'refresh' && sub.length === 1 && req.method === 'POST') {
    const r = await triggerMarketRefresh({ force: true, trigger: 'admin' });
    const code = r.status === 'SUCCESS' ? 200 : (r.status === 'SKIPPED' ? 409 : 500);
    // 不回传 view / snapshot 大对象：管理端按 §二十六 重新 GET 一次即可
    return sendJSON(res, {
      status: r.status,
      reason: r.reason ?? null,
      at: r.at ?? null,
      nextRefreshAt: r.nextRefreshAt ?? null,
      snapshotId: r.snapshotId ?? null,
      snapshotStatus: r.snapshotStatus ?? null,
      applied: r.applied ?? false,
      error: r.error ?? null,
      scheduler: getMarketSchedulerInfo(),
    }, code);
  }
  return sendJSON(res, { error: 'unknown market endpoint', path: sub.join('/'), method: req.method }, 404);
}

// ============================================================================
// Step 8.6.7：Watchlist API（后端持久化关注列表）
//
// 路由（沿用项目 /api/<段> 风格；本工具为单用户本地个人工具，【无鉴权】，见最终报告安全边界）：
//   GET    /api/watchlist                 → 当前关注列表 { companies, industries, updatedAt }
//   POST   /api/watchlist                 → 整体覆盖 { companies:[id], industries:[id] }
//   POST   /api/watchlist/companies       → 添加公司 { id }
//   DELETE /api/watchlist/companies       → 删除公司 { id }
//   POST   /api/watchlist/industries      → 添加行业 { id }
//   DELETE /api/watchlist/industries      → 删除行业 { id }
//
// 【安全】错误响应只回传稳定错误码与 id，不回传文件路径 / 堆栈 / 环境变量。
// ============================================================================
async function watchlistRoutes(req, res, sub, q) {
  // 实体注册表（用于“实体是否存在”校验；不修改该数据）
  function knownIds() {
    const d = loadData();
    return {
      companies: (d.companies || []).map((c) => c.id),
      industries: (d.industries || []).map((i) => i.id),
    };
  }

  // GET /api/watchlist
  if (sub.length === 0 && req.method === 'GET') {
    const r = readWatchlist();
    if (!r.ok) return sendJSON(res, { error: 'watchlist_unavailable', reason: r.error }, 500);
    return sendJSON(res, r.data);
  }

  // POST /api/watchlist —— 整体覆盖（批量 / 迁移）
  if (sub.length === 0 && req.method === 'POST') {
    const body = await readBody(req);
    if (!body || typeof body !== 'object') return sendJSON(res, { error: 'invalid_body' }, 400);
    const companies = body.companies;
    const industries = body.industries;
    if (companies !== undefined && !Array.isArray(companies)) return sendJSON(res, { error: 'invalid_companies' }, 400);
    if (industries !== undefined && !Array.isArray(industries)) return sendJSON(res, { error: 'invalid_industries' }, 400);
    let pool;
    try { pool = knownIds(); } catch { return sendJSON(res, { error: 'entity_registry_unavailable' }, 500); }
    for (const id of companies || []) {
      if (typeof id !== 'string' || !id.trim()) return sendJSON(res, { error: 'invalid_id' }, 400);
      if (!pool.companies.includes(id)) return sendJSON(res, { error: 'unknown_entity', type: 'company', id }, 400);
    }
    for (const id of industries || []) {
      if (typeof id !== 'string' || !id.trim()) return sendJSON(res, { error: 'invalid_id' }, 400);
      if (!pool.industries.includes(id)) return sendJSON(res, { error: 'unknown_entity', type: 'industry', id }, 400);
    }
    const r = setWatchlist({ companies: companies || [], industries: industries || [] });
    if (!r.ok) return sendJSON(res, { error: 'watchlist_write_failed', reason: r.error }, 500);
    return sendJSON(res, { ok: true, watchlist: r.data });
  }

  // POST/DELETE /api/watchlist/:type
  if (sub.length === 1 && (req.method === 'POST' || req.method === 'DELETE')) {
    const type = sub[0];
    if (type !== 'companies' && type !== 'industries') {
      return sendJSON(res, { error: 'unknown watchlist endpoint', path: sub.join('/'), method: req.method }, 404);
    }
    const singular = type === 'companies' ? 'company' : 'industry';
    // id 来源：请求体 { id }（POST）或查询串 ?id=（DELETE 更常用，且避免部分客户端不发送 DELETE 体）
    const body = await readBody(req);
    const id = body?.id ?? (q && typeof q.get === 'function' ? q.get('id') : null);
    if (typeof id !== 'string' || !id.trim()) {
      return sendJSON(res, { error: 'invalid_id', message: 'id must be a non-empty string' }, 400);
    }
    let pool;
    try { pool = knownIds(); } catch { return sendJSON(res, { error: 'entity_registry_unavailable' }, 500); }
    if (!pool[type].includes(id)) {
      return sendJSON(res, { error: 'unknown_entity', type: singular, id }, 400);
    }
    const r = req.method === 'POST' ? addWatchEntity(type, id) : removeWatchEntity(type, id);
    if (!r.ok) {
      const code = r.error === 'invalid_id' || r.error === 'invalid_type' ? 400 : 500;
      return sendJSON(res, { error: 'watchlist_write_failed', reason: r.error }, code);
    }
    return sendJSON(res, {
      ok: true,
      type: singular,
      id,
      duplicate: !!r.duplicate,
      notFound: !!r.notFound,
      watchlist: r.data,
    });
  }

  return sendJSON(res, { error: 'unknown watchlist endpoint', path: sub.join('/'), method: req.method }, 404);
}

// ============================================================================
// Step 8.6.8：Personal Digest 运行状态（只读查询）
//
//   GET /api/admin/digest          → 调度状态 + 最近运行记录 + 当日摘要概览
//   GET /api/admin/digest/runs     → 最近运行记录（?limit=，非法 → 默认；上限 100）
//
// 【硬约束】
//   - 只读：绝不触发生成、不触发 AI、不请求 Provider、不发送任何通知；
//   - 存储损坏时返回明确 500（runs=null 而非 []），绝不假装「空历史」；
//   - 错误响应只回传稳定错误码，不含文件路径 / 堆栈 / 环境变量。
// ============================================================================
async function digestRoutes(req, res, sub, url) {
  // GET /api/admin/digest —— 状态装配（内部已处理 corrupt：runs=null + store.corrupt）
  if (sub.length === 0 && req.method === 'GET') {
    try {
      const limitParam = url.searchParams.get('limit');
      const status = await getDigestStatus({ limit: limitParam === null ? undefined : limitParam });
      return sendJSON(res, status);
    } catch (e) {
      console.error('[FinHOT] digest admin status 读取失败：', e?.message ?? String(e));
      return sendJSON(res, { error: 'digest_status_unavailable', reason: String(e?.message ?? e) }, 500);
    }
  }
  // GET /api/admin/digest/runs —— 历史查询（限量）
  if (sub[0] === 'runs' && req.method === 'GET') {
    try {
      const raw = url.searchParams.get('limit');
      const rows = getRecentDigestRuns({ limit: raw === null || raw === '' ? undefined : raw });
      return sendJSON(res, { total: rows.length, items: rows });
    } catch (e) {
      // 存储不可用 → 明确错误，绝不返回空数组冒充「无历史」
      console.error('[FinHOT] digest runs 读取失败：', e?.message ?? String(e));
      return sendJSON(res, { error: 'digest_run_store_unavailable', reason: String(e?.message ?? e) }, 500);
    }
  }
  return sendJSON(res, { error: 'unknown digest endpoint', path: sub.join('/'), method: req.method }, 404);
}

// ============================================================================
// 统一推送（Notification）与失败告警（Alerts）管理路由
// ============================================================================
async function notifyRoutes(req, res, sub, url) {
  if (sub.length === 0 && req.method === 'GET') {
    const limit = url.searchParams.get('limit');
    return sendJSON(res, getNotifyStatus({ limit: limit ? Number(limit) : 20 }));
  }
  if (sub[0] === 'config' && req.method === 'POST') {
    const body = await readBody(req);
    const next = updateNotifyConfig(body);
    return sendJSON(res, { ok: true, config: next });
  }
  if (sub[0] === 'test' && req.method === 'POST') {
    const body = await readBody(req);
    const r = await sendNotification({
      kind: 'test',
      title: body.title || 'FinHOT 推送通道测试',
      body: body.body || `测试时间：${new Date().toISOString()}`,
      channels: Array.isArray(body.channels) ? body.channels : null,
    });
    return sendJSON(res, r);
  }
  if (sub[0] === 'push' && sub[1] === 'daily' && req.method === 'POST') {
    const today = persist.shanghaiDate();
    let daily = persist.getDaily(today);
    if (!daily) {
      await runTask('report');
      daily = persist.getDaily(today);
    }
    const msg = formatDailyReportMessage(daily);
    if (!msg) return sendJSON(res, { ok: false, error: 'daily_report_unavailable' }, 409);
    const r = await sendNotification({ kind: 'daily_report', ...msg });
    return sendJSON(res, r);
  }
  if (sub[0] === 'push' && sub[1] === 'digest' && req.method === 'POST') {
    const today = persist.shanghaiDate();
    const digest = getDigest(today);
    const msg = formatPersonalDigestMessage(digest);
    if (!msg) return sendJSON(res, { ok: false, error: 'personal_digest_unavailable' }, 409);
    const r = await sendNotification({ kind: 'personal_digest', ...msg });
    return sendJSON(res, r);
  }
  if (sub[0] === 'push' && sub[1] === 'breaking' && req.method === 'POST') {
    if (!CACHE) await rebuild();
    const r = await pushBreakingNews(CACHE.state.events || []);
    return sendJSON(res, r);
  }
  if (sub[0] === 'retry' && sub[1] && req.method === 'POST') {
    const r = await retryNotification(sub[1]);
    return sendJSON(res, r, r.error === 'notify_run_not_found' ? 404 : 200);
  }
  return sendJSON(res, { error: 'unknown notify endpoint', path: sub.join('/'), method: req.method }, 404);
}

async function alertRoutes(req, res, sub, url) {
  if (sub.length === 0 && req.method === 'GET') {
    const limit = url.searchParams.get('limit');
    return sendJSON(res, getAlertsSummary({ limit: limit ? Number(limit) : 20 }));
  }
  if (sub[0] === 'evaluate' && req.method === 'POST') {
    const body = await readBody(req);
    const r = await evaluateAlerts({ notify: body.notify !== false });
    return sendJSON(res, { ok: true, ...r });
  }
  if (sub.length === 2 && sub[1] === 'ack' && req.method === 'POST') {
    const r = acknowledgeAlert(sub[0]);
    return sendJSON(res, r, r.ok ? 200 : 404);
  }
  return sendJSON(res, { error: 'unknown alerts endpoint', path: sub.join('/'), method: req.method }, 404);
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png',
};

function sendJSON(res, obj, code = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  let fp = path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname);
  fp = path.normalize(fp);
  if (!fp.startsWith(PUBLIC)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(fp, (err, data) => {
    if (err) {
      // SPA 回退到 index.html
      fs.readFile(path.join(PUBLIC, 'index.html'), (e2, d2) => {
        if (e2) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(200, { 'Content-Type': MIME['.html'] });
        res.end(d2);
      });
      return;
    }
    const ext = path.extname(fp);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

async function apiRoutes(req, res, parts) {
  const { state } = CACHE;
  const q = new URL(req.url, 'http://localhost').searchParams;

  // Step 8.6.7：Watchlist（后端持久化关注列表；不依赖 CACHE，不触发整条管线）
  if (parts[0] === 'watchlist') return await watchlistRoutes(req, res, parts.slice(1), q);

  // 站点 + 统计
  if (parts[0] === 'site') return sendJSON(res, { site: state.site, stats: CACHE.stats, features: state.features, llmEnabled: state.llmEnabled });

  // 首页聚合
  if (parts[0] === 'home') {
    const hotEvents = state.events.slice(0, 8);
    const latest = state.selected.slice().sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt)).slice(0, 12).map(toArticleView);
    const industryHot = state.industries.map((ind) => {
      const v = state.industryViews[ind.id];
      return { id: ind.id, name: ind.name, hotness: v.hotness, eventCount: v.events.length };
    }).sort((a, b) => b.hotness - a.hotness);
    // Step 8.5.17：加法追加 marketQuality；既有 home 字段（market/daily/...）全部保留
    return sendJSON(res, { market: state.market, marketQuality: state.marketQuality ?? null, hotEvents, latest, daily: state.daily, industryHot, calendar: state.calendar.slice(0, 5) });
  }

  // 资讯列表（分类 + 搜索）
  if (parts[0] === 'news') {
    let list = state.selected;
    const cat = q.get('category');
    if (cat && cat !== 'all') list = list.filter((a) => a._category === cat);
    const kw = (q.get('q') || '').toLowerCase();
    if (kw) list = list.filter((a) => (a.title + a.content + (a._summary?.whatHappened || '')).toLowerCase().includes(kw));
    list = list.sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
    return sendJSON(res, { total: list.length, items: list.map(toArticleView), categories: state.taxonomy.CATEGORIES });
  }

  // 行情
  // Step 8.5.17：加法追加 marketQuality —— Legacy View（updatedAt/source/groups）结构完全不变，
  // 只多一个独立字段；数据源是内存里的 state.marketQuality，无额外 IO、无新 Repository API。
  if (parts[0] === 'market') {
    const legacyView = state.market && typeof state.market === 'object' ? state.market : {};
    return sendJSON(res, { ...legacyView, marketQuality: state.marketQuality ?? null });
  }

  // 事件
  if (parts[0] === 'events') {
    if (parts[1]) {
      const ev = state.events.find((e) => e.id === parts[1]);
      return ev ? sendJSON(res, ev) : sendJSON(res, { error: 'not found' }, 404);
    }
    return sendJSON(res, { total: state.events.length, items: state.events });
  }

  // 公司
  if (parts[0] === 'companies') {
    if (parts[1]) {
      const v = state.companyViews[parts[1]];
      return v ? sendJSON(res, v) : sendJSON(res, { error: 'not found' }, 404);
    }
    return sendJSON(res, { items: state.companies.map((c) => ({ id: c.id, name: c.name, ticker: c.ticker, exchange: c.exchange, industry: c.industry })) });
  }

  // 行业
  if (parts[0] === 'industries') {
    if (parts[1]) {
      const v = state.industryViews[parts[1]];
      return v ? sendJSON(res, v) : sendJSON(res, { error: 'not found' }, 404);
    }
    return sendJSON(res, { items: state.industries.map((i) => ({ id: i.id, name: i.name, hotness: state.industryViews[i.id].hotness })) });
  }

  // 搜索：公司 / 事件 / 资讯
  if (parts[0] === 'search') {
    const kw = (q.get('q') || '').trim();
    if (!kw) return sendJSON(res, { companies: [], events: [], articles: [] });
    const lk = kw.toLowerCase();
    const companies = state.companies.filter((c) => (c.name + c.ticker + (c.aliases || []).join('')).toLowerCase().includes(lk)).slice(0, 6);
    const events = state.events.filter((e) => e.title.toLowerCase().includes(lk)).slice(0, 6);
    const articles = state.selected.filter((a) => (a.title + (a._summary?.whatHappened || '')).toLowerCase().includes(lk)).slice(0, 8).map(toArticleView);
    return sendJSON(res, { companies, events, articles });
  }

  // 日历 / 财报
  if (parts[0] === 'calendar') return sendJSON(res, state.calendar);
  if (parts[0] === 'financials') return sendJSON(res, state.financials.map((f) => ({ ...f, company: state.companies.find((c) => c.id === f.companyId) })));

  // 后台
  if (parts[0] === 'admin') {
    if (parts[1] === 'sources') {
      const counts = {};
      for (const a of state.allProcessed) counts[a.sourceId] = (counts[a.sourceId] || 0) + 1;
      const sel = {};
      for (const a of state.selected) sel[a.sourceId] = (sel[a.sourceId] || 0) + 1;
      return sendJSON(res, state.sources.map((s) => ({ ...s, total: counts[s.id] || 0, selected: sel[s.id] || 0 })));
    }
    if (parts[1] === 'content') {
      return sendJSON(res, {
        total: state.allProcessed.length,
        items: state.allProcessed.map((a) => ({
          id: a.id, title: a.title, sourceName: a._sourceName, category: a._categoryLabel,
          selected: a._selected, score: a._score, threshold: a._threshold, tier: a._tier,
          itemType: a._itemType, publishedAt: a.publishedAt, participationMode: a._participationMode,
        })),
      });
    }
    if (parts[1] === 'events') {
      return sendJSON(res, state.events.map((e) => ({
        id: e.id, title: e.title, hotness: e.hotness, sourceCount: e.sourceCount, memberCount: e.memberCount,
        sources: e.sourceNames, companies: e.companies.map((c) => c.name), industries: e.industries.map((i) => i.name),
      })));
    }
    if (parts[1] === 'scores') {
      return sendJSON(res, state.allProcessed.map((a) => ({
        id: a.id, title: a.title, sourceName: a._sourceName, score: a._score, threshold: a._threshold,
        selected: a._selected, breakdown: a._breakdown, itemType: a._itemType, marketImpact: a._marketImpact,
      })));
    }
  }

  return sendJSON(res, { error: 'unknown endpoint' }, 404);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    // Step 4：自动化管理 API 优先于公开读取层（不依赖 CACHE，避免触发整条管线）
    if (pathname.startsWith('/api/admin/automation')) {
      const sub = pathname.slice('/api/admin/automation'.length).replace(/^\//, '').split('/').filter(Boolean);
      return await automationRoutes(req, res, sub, url);
    }
    if (pathname.startsWith('/api/admin/sources')) {
      const sub = pathname.slice('/api/admin/sources'.length).replace(/^\//, '').split('/').filter(Boolean);
      return await sourcesRoutes(req, res, sub, url);
    }
    // Step 8.6.8：Digest 运行状态（只读查询）—— 不依赖 CACHE，绝不触发整条管线
    if (pathname.startsWith('/api/admin/digest')) {
      const sub = pathname.slice('/api/admin/digest'.length).replace(/^\//, '').split('/').filter(Boolean);
      return await digestRoutes(req, res, sub, url);
    }
    // Step 8.5.9：Market Admin（只读状态 / 手动刷新）—— 同样不依赖 CACHE，绝不触发整条管线
    if (pathname.startsWith('/api/admin/market')) {
      const sub = pathname.slice('/api/admin/market'.length).replace(/^\//, '').split('/').filter(Boolean);
      return await marketRoutes(req, res, sub, url);
    }
    if (pathname === '/api/admin/llm' && req.method === 'GET') {
      return sendJSON(res, getLLMStatus());
    }
    if (pathname.startsWith('/api/admin/notify')) {
      const sub = pathname.slice('/api/admin/notify'.length).replace(/^\//, '').split('/').filter(Boolean);
      return await notifyRoutes(req, res, sub, url);
    }
    if (pathname.startsWith('/api/admin/alerts')) {
      const sub = pathname.slice('/api/admin/alerts'.length).replace(/^\//, '').split('/').filter(Boolean);
      return await alertRoutes(req, res, sub, url);
    }
    // Step 8.6.7：Watchlist 不依赖 CACHE —— 置于 rebuild 之前，访问关注列表【不会】触发整条管线
    if (pathname.startsWith('/api/watchlist')) {
      const sub = pathname.slice('/api/watchlist'.length).replace(/^\//, '').split('/').filter(Boolean);
      return await watchlistRoutes(req, res, sub, url.searchParams);
    }
    // Personal Digest 读者侧查询与手动生成
    if (pathname === '/api/digest' && req.method === 'GET') {
      const date = url.searchParams.get('date');
      if (date) return sendJSON(res, { date, digest: getDigest(date) });
      const items = listDigests();
      return sendJSON(res, { today: persist.shanghaiDate(), latest: items[0] || null, items });
    }
    if (pathname === '/api/digest/generate' && req.method === 'POST') {
      const today = persist.shanghaiDate();
      if (!persist.getDaily(today)) await runTask('report');
      const r = await runDigestNow({ getWatchlist: () => loadBackendWatchlist(), trigger: 'manual' });
      const digest = getDigest(today);
      return sendJSON(res, { ok: !!r.ok, result: r, digest }, r.ok ? 200 : 200);
    }
    if (!CACHE) await rebuild();
    if (pathname.startsWith('/api/')) {
      const parts = pathname.replace('/api/', '').split('/').filter(Boolean);
      if (parts[0] === 'admin' && parts[1] === 'refresh' && req.method === 'POST') {
        await rebuild();
        return sendJSON(res, { ok: true, stats: CACHE.stats });
      }
      return apiRoutes(req, res, parts);
    }
    return serveStatic(req, res, pathname);
  } catch (e) {
    console.error(e);
    sendJSON(res, { error: String(e && e.message || e) }, 500);
  }
});

if (isMain) {
  rebuild().then(async () => {
    startAutomation(); // Step 4：初始化 persist + 启动 scheduler（必要时补跑 report）
    server.listen(PORT, () => console.log(`[FinHOT] 运行于 http://localhost:${PORT}`));
  });
}

export { server, readBody };

// ============================================================================
// FinHOT 任务框架（Step 2 of MVP）—— 细粒度任务拆分
//
// 【用户修正 #1】tasks.js 不重写任何已有算法，只把现有 pipeline 函数
// 封装为可独立调用的“阶段(stage)”。这样以后可以“只重跑评分 / 只重跑聚簇 /
// 只重新生成日报”，而不必重跑整条管线或重新采集。
//
// 阶段顺序（与规格链路一一对应）：
//   ingest → process → aiScreen → score → editorial → events → report
//   pipeline = 组合任务（必要时整体重跑）
//
// 【用户修正 #2】任务锁由 persist.acquireLock 提供，当前仅为【单进程内存锁 +
// persist 状态】，不是分布式锁。迁移 Postgres + pg-boss 后改用数据库锁/队列。
//
// 【用户修正 #3】崩溃后 RUNNING 由 persist.initTaskState 在进程启动时翻为
// INTERRUPTED；重跑不会重复推送、不会产生第二份正式日报（日报按 date 幂等覆盖）。
//
// 本文件不触碰 scheduler / server / 前端；仅为它们导出 runTask / getState 等接口。
// ============================================================================

import { loadData, loadIndustry } from './store.js';
import { deduplicate } from './dedup.js';
import { prefilter, classify, extractEntities, scoreArticle, summarize } from './editorial.js';
import { groupEvents } from './events.js';
import { buildDailyReport } from './reports.js';
import { isLLMEnabled, callLLM } from './providers.js';
import * as persist from './persist.js';
// Step 7-B3：ingest 的输入由「仅种子数据」改为「seed + collected store」（经适配层）。
// 只换输入源，不改动任何阶段算法。
import { loadPipelineArticles } from './sources/pipeline-input.js';
// Step 8.5.7：state.market 改为「Repository Latest Snapshot → toLegacyMarketView()」（无 Snapshot 用 seed）。
// 与 pipeline.js 走同一个接线函数，保证日报与公开读取层看到同一份 Legacy Market View。
import { resolveMarketView } from './market/service.js';

// 阶段顺序（含组合任务 pipeline）
export const STAGE_ORDER = ['ingest', 'process', 'aiScreen', 'score', 'editorial', 'events', 'report'];

// 模块加载即执行一次“重启恢复”：把遗留 RUNNING 翻为 INTERRUPTED（见 persist 注释）。
persist.initTaskState();

// 跨任务调用的内存态管线状态（MVP：进程内缓存；重启会丢失中间态，
// 但正式日报已持久化到 daily_history，符合 Step 2 范围）。
let currentState = null;

export function getState() { return currentState; }
export function resetState() { currentState = null; }

// ---------------------------------------------------------------------------
// 阶段 runner：每个只调用现有函数，不重写算法
// ---------------------------------------------------------------------------

function buildCtx(data, ind) {
  const sourceMap = {};
  for (const s of data.sources) {
    sourceMap[s.id] = { ...s, tier: s.tier, firstParty: !!s.firstParty, participationMode: s.participationMode || 'editorial' };
  }
  return {
    sourceMap,
    taxonomy: { ...ind.taxonomy, _companies: data.companies },
    topics: ind.topics,
    selection: ind.selection,
    features: ind.features,
    prompts: ind.prompts,
    companies: data.companies,
    industries: data.industries,
    now: new Date(),
    llm: isLLMEnabled() ? (sys, user) => callLLM(sys, user, { json: true }) : null,
  };
}

// Step 8.5.7：market 需读 Repository（async），故本阶段函数改为 async。
// runStage 内本就是 `await r(state)`，调用语义不变。
async function stageIngest(state) {
  const data = loadData();
  const ind = loadIndustry();
  const ctx = buildCtx(data, ind);
  // Step 7-B3：seed（data/articles.json）+ collected（B1/B2 采集落库）合并为管线输入
  const ingestion = loadPipelineArticles();
  state.rawArticles = ingestion.articles;
  state.ingestion = {
    seed: ingestion.seedCount,
    collected: ingestion.collectedCount,
    collectedTotal: ingestion.collectedTotal,
    skipped: ingestion.skipped,
  };
  state.sources = data.sources;
  // Step 8.5.7 / 8.5.15：与 pipeline.js 同一接线（Snapshot → Legacy View + Market Quality）
  const marketView = await resolveMarketView(data.market);
  state.market = marketView.view;
  state.marketQuality = marketView.quality;
  state.calendar = data.calendar;
  state.financials = data.financials;
  state.companies = data.companies;
  state.industries = data.industries;
  state.site = ind.site;
  state.taxonomy = ind.taxonomy;
  state.topics = ind.topics;
  state.features = ind.features;
  state.ctx = ctx;
  state.now = ctx.now;
  state.llmEnabled = isLLMEnabled();
}

function stageProcess(state) {
  const { items, dropped } = deduplicate(state.rawArticles || []);
  state.articles = items;
  state.dropped = dropped;
}

function stageAiScreen(state) {
  const ctx = state.ctx;
  const passed = [];
  for (const art of state.articles || []) {
    const pf = prefilter(art, ctx);
    art._prefilter = pf;
    if (pf.pass) passed.push(art);
  }
  state.screened = passed;
}

function stageScore(state) {
  const ctx = state.ctx;
  for (const art of state.screened || []) {
    const cls = classify(art, ctx.taxonomy);
    const ent = extractEntities(art, ctx);
    const sc = scoreArticle(art, ctx);
    art._category = cls.category;
    art._categoryLabel = cls.categoryLabel;
    art._companies = ent.companies;
    art._industries = ent.industries;
    art._assets = ent.assets;
    art._score = sc.score;
    art._selected = sc.selected;
    art._threshold = sc.threshold;
    art._tier = sc.tier;
    art._itemType = sc.itemType;
    art._marketImpact = sc.marketImpact;
    art._breakdown = sc.breakdown;
    art._sourceName = ctx.sourceMap[art.sourceId]?.name || art.sourceId;
    art._participationMode = ctx.sourceMap[art.sourceId]?.participationMode;
  }
  state.scored = state.screened;
}

async function stageEditorial(state) {
  const ctx = state.ctx;
  for (const art of state.scored || []) {
    art._summary = await summarize(art, ctx);
  }
  state.allProcessed = state.scored;
  state.selected = (state.scored || []).filter((a) => a._selected);
}

function stageEvents(state) {
  const events = groupEvents(state.allProcessed || [], state.ctx);
  events.sort((a, b) => b.hotness - a.hotness);
  state.events = events;
}

function stageReport(state) {
  // Step 8.6.2：每次执行 report 时，业务日期（及日报内部时间语义）必须基于
  // 「本次 report 执行时间」重新计算，不能复用上一次 pipeline / 上一次 task 写入
  // currentState 的 state.now（长驻进程下会错挂到前一天）。
  // 只刷新时间，不重跑 ingest / 不改变其他 task 生命周期。
  const now = new Date();
  state.now = now;
  if (state.ctx) state.ctx.now = now;
  const ctx = state.ctx;
  const reportState = {
    events: state.events,
    market: state.market,
    // Step 8.5.15：把 Market Quality 透传给 buildDailyReport（日报诚实表达数据性质）
    marketQuality: state.marketQuality,
    selected: state.selected,
    industries: state.industries,
    calendar: state.calendar,
  };
  const daily = buildDailyReport(reportState, ctx);
  const date = persist.shanghaiDate(state.now);
  daily.date = date; // 统一用上海日历日作为日报键
  const record = {
    date,
    title: `FinHOT 财经日报 · ${date}`,
    summary: `今日 ${daily.top5.length} 件热点，${(state.events || []).length} 个金融事件`,
    sections: daily,
    status: 'OK',
  };
  persist.upsertDaily(record); // 按 date 幂等覆盖，绝不产生 daily1/2/3
  state.daily = daily;
  state.dailyDate = date;
}

const RUNNERS = {
  ingest: stageIngest,
  process: stageProcess,
  aiScreen: stageAiScreen,
  score: stageScore,
  editorial: stageEditorial,
  events: stageEvents,
  report: stageReport,
};

function markDone(state, name) {
  state._done = state._done || {};
  state._done[name] = true;
}

async function runStage(name, state) {
  const r = RUNNERS[name];
  if (r) await r(state);
  markDone(state, name);
}

function freshState() { return { _done: {} }; }

// 确保 target 之前的所有阶段已完成（只补跑缺失的，已完成的复用 —— 不会重新采集）
async function ensureUpstream(target, state) {
  const ti = STAGE_ORDER.indexOf(target);
  for (let i = 0; i < ti; i++) {
    const s = STAGE_ORDER[i];
    if (!state._done?.[s]) await runStage(s, state);
  }
}

// 从 target 起（含）重跑 target 及所有下游阶段，保证状态一致
async function runFrom(target, state) {
  const ti = STAGE_ORDER.indexOf(target);
  for (let i = ti; i < STAGE_ORDER.length; i++) await runStage(STAGE_ORDER[i], state);
}

async function execute(name, state) {
  if (name === 'pipeline') {
    const s = freshState();
    for (const st of STAGE_ORDER) await runStage(st, s);
    return s;
  }
  if (!STAGE_ORDER.includes(name)) throw new Error(`unknown task: ${name}`);
  if (!state) {
    // 无任何缓存态：先自动构建上游基态（仅采集一次），再跑目标 + 下游
    state = freshState();
    await runStage('ingest', state);
  }
  await ensureUpstream(name, state);
  await runFrom(name, state);
  return state;
}

function countProcessed(name, s) {
  switch (name) {
    case 'ingest': return s.rawArticles?.length || 0;
    case 'process': return s.articles?.length || 0;
    case 'aiScreen': return s.screened?.length || 0;
    case 'score': return s.scored?.length || 0;
    case 'editorial': return s.allProcessed?.length || 0;
    case 'events': return s.events?.length || 0;
    case 'report': return s.events?.length || 0;
    case 'pipeline': return s.rawArticles?.length || 0;
    default: return 0;
  }
}

function snapshotStats(s) {
  return {
    raw: s.rawArticles?.length || 0,
    // Step 7-B3：暴露 ingest 输入构成，便于诊断 seed / collected 占比
    seed: s.ingestion?.seed ?? null,
    collected: s.ingestion?.collected ?? null,
    afterDedup: s.articles?.length || 0,
    dropped: s.dropped || 0,
    screened: s.screened?.length || 0,
    scored: s.scored?.length || 0,
    selected: s.selected?.length || 0,
    events: s.events?.length || 0,
    dailyDate: s.dailyDate || null,
  };
}

// ---------------------------------------------------------------------------
// 对外任务入口：带单进程锁 + 运行日志 + 终态写入
// ---------------------------------------------------------------------------
export async function runTask(name, opts = {}) {
  // 注意：重启恢复（RUNNING→INTERRUPTED）只在模块加载时执行一次（见文件顶部），
  // 此处【不再】调用 initTaskState，否则会把“正在运行”的任务锁也清掉，破坏单进程锁。
  if (!persist.acquireLock(name)) {
    // 单进程锁：已在运行则跳过，不重复执行
    return { ok: false, skipped: true, reason: '任务已在运行（单进程锁）', task: name };
  }
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  persist.appendRunLog({ taskId: name, taskName: name, startedAt, status: 'RUNNING' });
  try {
    const s = await execute(name, currentState);
    currentState = s;
    const duration = Date.now() - t0;
    const processedCount = countProcessed(name, s);
    persist.finishTask(name, { status: 'SUCCESS', duration, retry: !!opts.retry });
    persist.appendRunLog({
      taskId: name, taskName: name, startedAt, finishedAt: new Date().toISOString(),
      duration, status: 'SUCCESS', processedCount, successCount: processedCount,
    });
    return { ok: true, task: name, duration, stats: snapshotStats(s) };
  } catch (err) {
    const duration = Date.now() - t0;
    const errorMessage = err?.message || String(err);
    persist.finishTask(name, { status: 'FAILED', errorMessage, duration });
    persist.appendRunLog({
      taskId: name, taskName: name, startedAt, finishedAt: new Date().toISOString(),
      duration, status: 'FAILED', errorMessage,
    });
    return { ok: false, task: name, error: errorMessage };
  }
}

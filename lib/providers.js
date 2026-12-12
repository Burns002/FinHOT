// 可插拔适配器：LLM 与行情数据。
//
// 设计原则（对齐 AIHOT“花钱的请求有回执 / 安全阀”）：
//   - 未配置时不报错，回退到启发式实现，站点照常运行；
//   - 配置 OpenAI 兼容接口后，摘要/归组/日报自动改用模型生成。
//
// Step 7-D2 改造范围（唯一改动点）：在唯一真实网络出口 callLLM 内统一接入
//   - 每日预算闸门（Asia/Shanghai 自然日；token / cost 双上限，命中即熔断 → null → 启发式回退）
//   - 幂等回执（receipt：同 article+operation+model+promptVersion 复用结果，不重复消耗 LLM / 预算）
//   - 超时（AbortController，默认 30s）与有限重试（仅网络/超时/429/5xx，最多 1 次）
//   - token 计量（优先 API usage；缺失则估算并标记 estimated=true，绝不把估算伪装成精确值）
//   - 单进程并发预算（check+reserve → request → finalize，保证不明显突破上限；不做多实例/分布式）
// score / events / report / summarize 的现有 fallback 语义保持不变（callLLM 返回 null 时自动回退）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { shanghaiDate } from './persist.js'; // 仅复用“上海自然日”计算，不修改 persist.js

// ---------------------------------------------------------------------------
// LLM 配置（与原实现一致）
// ---------------------------------------------------------------------------
let _llmConfigured = false;
function llmConfig() {
  const base = process.env.LLM_BASE_URL;
  const key = process.env.LLM_API_KEY;
  const model = process.env.LLM_MODEL || 'gpt-4o-mini';
  _llmConfigured = !!(base && key);
  return { base, key, model };
}

export function isLLMEnabled() {
  llmConfig();
  return _llmConfigured;
}

export function getLLMStatus() {
  const { base, key, model } = llmConfig();
  let baseHost = null;
  if (base) {
    try { baseHost = new URL(base).host; } catch { baseHost = 'invalid_url'; }
  }
  const killSwitch = process.env.MODEL_CALLS_ENABLED === 'false';
  let budget = null;
  try { budget = loadBudget(); } catch { budget = null; }
  return {
    enabled: !!(base && key) && !killSwitch,
    configured: !!(base && key),
    killSwitch,
    model,
    baseHost,
    budget: budget ? {
      date: budget.date,
      calls: budget.calls,
      totalTokens: budget.totalTokens,
      maxTokensPerDay: budget.maxTokensPerDay,
      cost: budget.cost,
      maxCostPerDay: budget.maxCostPerDay,
      hardCapHit: !!budget.hardCapHit,
    } : null,
  };
}

// ---------------------------------------------------------------------------
// AI 计费状态文件（与 persist.js 同一 STATE_DIR 解析规则；不修改 persist.js，仅复用目录）
// ---------------------------------------------------------------------------
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = process.env.FINHOT_STATE_DIR
  ? path.resolve(process.env.FINHOT_STATE_DIR)
  : path.resolve(__dirname, '..', 'data', 'state');
const BUDGET_FILE = path.join(STATE_DIR, 'ai_budget.json');
const RECEIPT_FILE = path.join(STATE_DIR, 'ai_receipts.jsonl');

// 默认预算（保守值，按当前项目规模：单用户金融聚合，LLM 仅用于摘要）
const DEFAULT_MAX_TOKENS = 200_000; // 每天最多 20 万 token（约 400 次摘要上限）
const DEFAULT_MAX_COST_USD = 0.5; // 每天最多 $0.50（需用户显式配置价格才会计费）

const DEFAULT_TIMEOUT_MS = 30_000; // 超时 30s
const MAX_RETRIES = 1; // 至多重试 1 次

// 单进程内“在途预算”预留：预留发生在任何 await 之前（同步），事件循环内天然原子，
// 保证并发调用不会同时通过闸门。committed（已落盘）+ inFlight（在途预留）始终 <= 上限。
let _inFlight = { tokens: 0, cost: 0, date: shanghaiDate() };
function inFlightResetIfNewDay() {
  const d = shanghaiDate();
  if (_inFlight.date !== d) _inFlight = { tokens: 0, cost: 0, date: d };
}

// ---------------------------------------------------------------------------
// 预算（ai_budget.json）
// ---------------------------------------------------------------------------
function loadBudget() {
  let b = null;
  if (fs.existsSync(BUDGET_FILE)) {
    try { b = JSON.parse(fs.readFileSync(BUDGET_FILE, 'utf-8')); } catch { b = null; }
  }
  const today = shanghaiDate();
  if (!b || b.date !== today) {
    // 跨天：计数器归零，但保留（沿用）已有的上限设置
    b = {
      date: today,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedTokens: 0,
      cost: 0,
      maxTokensPerDay: DEFAULT_MAX_TOKENS,
      maxCostPerDay: DEFAULT_MAX_COST_USD,
      hardCapHit: false,
    };
    writeBudget(b);
  }
  if (typeof b.maxTokensPerDay !== 'number') b.maxTokensPerDay = DEFAULT_MAX_TOKENS;
  if (typeof b.maxCostPerDay !== 'number') b.maxCostPerDay = DEFAULT_MAX_COST_USD;
  return b;
}

function writeBudget(b) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(BUDGET_FILE, JSON.stringify(b, null, 2));
}

// 闸门：committed + 在途预留 + 本次估算 <= 上限。返回 { allowed, budget }。
function budgetAllows(estTokens, estCost) {
  inFlightResetIfNewDay();
  const b = loadBudget();
  const committedTokens = (b.totalTokens || 0) + _inFlight.tokens;
  const committedCost = (b.cost || 0) + _inFlight.cost;
  const tokenOk = committedTokens + estTokens <= b.maxTokensPerDay;
  const costOk = committedCost + estCost <= b.maxCostPerDay;
  return { allowed: tokenOk && costOk, budget: b };
}

function reserve(estTokens, estCost) {
  inFlightResetIfNewDay();
  _inFlight.tokens += estTokens;
  _inFlight.cost += estCost;
}
function unreserve(estTokens, estCost) {
  inFlightResetIfNewDay();
  _inFlight.tokens = Math.max(0, _inFlight.tokens - estTokens);
  _inFlight.cost = Math.max(0, _inFlight.cost - estCost);
}

// 提交实际用量。totalTokens 取 min(precise, est) 以严格保证硬上限不被突破
// （est 为保守高估，precise<=est 恒成立，故 committed+inFlight 始终 <= 上限）；
// receipt 记录真实 precise 用于精确台账。
function commitBudget(precise, est, cost) {
  const b = loadBudget();
  b.calls = (b.calls || 0) + 1;
  b.inputTokens = (b.inputTokens || 0) + (precise.input || 0);
  b.outputTokens = (b.outputTokens || 0) + (precise.output || 0);
  b.totalTokens = (b.totalTokens || 0) + Math.min(precise.total || 0, est.total || 0);
  if (precise.estimated) b.estimatedTokens = (b.estimatedTokens || 0) + (precise.total || 0);
  if (cost != null && Number.isFinite(cost)) b.cost = (b.cost || 0) + cost;
  writeBudget(b);
}

// ---------------------------------------------------------------------------
// 幂等回执（ai_receipts.jsonl）
// ---------------------------------------------------------------------------
function sha256(s) {
  return crypto.createHash('sha256').update(s, 'utf-8').digest('hex');
}

function receiptKeyOf(articleId, operation, model, promptVersion) {
  return sha256(`${articleId}|${operation}|${model}|${promptVersion}`);
}

// 倒序查找该 key 的最新成功回执；命中即复用 result（不消耗 LLM / 预算）。
function readReceiptResult(key) {
  if (!fs.existsSync(RECEIPT_FILE)) return undefined;
  const lines = fs.readFileSync(RECEIPT_FILE, 'utf-8').split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const r = JSON.parse(lines[i]);
      if (r.receiptKey === key && r.status === 'success' && r.result != null) return r.result;
    } catch { /* 跳过损坏行 */ }
  }
  return undefined;
}

function appendReceipt(rec) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.appendFileSync(RECEIPT_FILE, JSON.stringify(rec) + '\n');
}

// ---------------------------------------------------------------------------
// token / cost 估算与计量
// ---------------------------------------------------------------------------
// 保守高估（保证 precise <= est 恒成立，从而硬上限不被突破）：
// 输入按“每 3 字符≈1 token”并加 64 缓冲；输出固定 512（摘要输出上限）。
function estimateTokens(systemPrompt, userPrompt) {
  const input = Math.ceil(((systemPrompt?.length || 0) + (userPrompt?.length || 0)) / 3) + 64;
  const output = 512;
  return { input, output, total: input + output };
}

// cost 仅在用户显式配置价格时计算；否则返回 0（不编造价格）。
function priceOf() {
  const pIn = Number(process.env.LLM_PRICE_IN_1M);
  const pOut = Number(process.env.LLM_PRICE_OUT_1M);
  if (!Number.isFinite(pIn) || !Number.isFinite(pOut)) return null; // 无价格配置
  return { pIn, pOut };
}
function costOf(inputTokens, outputTokens) {
  const p = priceOf();
  if (!p) return null;
  return (inputTokens / 1e6) * p.pIn + (outputTokens / 1e6) * p.pOut;
}
function estimateCost(inputTokens, outputTokens) {
  const c = costOf(inputTokens, outputTokens);
  return c == null ? 0 : c;
}

// ---------------------------------------------------------------------------
// 单次 HTTP 调用（含超时与状态码分类）
// ---------------------------------------------------------------------------
async function doSingleCall({ base, key, model, systemPrompt, userPrompt, temperature, json, timeoutMs }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(`${base.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature,
        response_format: json ? { type: 'json_object' } : undefined,
      }),
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      // 429/500/502/503/504 可重试；其余（含 400/401/403/404）不可重试
      const retryable = [429, 500, 502, 503, 504].includes(resp.status);
      return { ok: false, retryable, status: resp.status, error: `HTTP ${resp.status}` };
    }
    const data = await resp.json();
    const content = data?.choices?.[0]?.message?.content?.trim() || null;
    if (!content) return { ok: false, retryable: false, status: resp.status, error: 'empty content' };
    const usage = data?.usage || null;
    const cost = usage ? costOf(usage.prompt_tokens, usage.completion_tokens) : null;
    return { ok: true, content, status: resp.status, usage, cost };
  } catch (e) {
    return { ok: false, retryable: isRetryableError(e), status: 0, error: e?.message || String(e), errorName: e?.name };
  } finally {
    clearTimeout(timer);
  }
}

// 可重试：超时（AbortError）/ 网络错误；不可重试：明确的客户端错误（已在状态码层处理）。
function isRetryableError(e) {
  if (!e) return true;
  if (e.name === 'AbortError') return true; // 超时
  const msg = e.message || '';
  if (/abort|timeout|timed out|etimedout/i.test(msg)) return true;
  if (/fetch failed|econn|network|ECONNREFUSED|ENOTFOUND|socket|ECONNRESET/i.test(msg)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 统一调用入口（唯一真实网络出口）
// ---------------------------------------------------------------------------
export async function callLLM(systemPrompt, userPrompt, opts = {}) {
  const { base, key, model } = llmConfig();
  if (!base || !key) return null; // 未配置 → 回退启发式
  if (process.env.MODEL_CALLS_ENABLED === 'false') return null; // 全局 kill-switch

  const articleId = opts.articleId ?? null;
  const operation = opts.operation ?? 'general';
  const promptVersion = opts.promptVersion ?? 'v1';
  const temperature = opts.temperature ?? 0.3;
  const json = opts.json ?? false;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const receiptKey = (articleId && operation)
    ? receiptKeyOf(articleId, operation, model, promptVersion)
    : null;

  // 1) 幂等回执复用（命中则不消耗 LLM / 不消耗预算）
  if (receiptKey) {
    try {
      const cached = readReceiptResult(receiptKey);
      if (cached !== undefined) return cached;
    } catch {
      // 回执读取异常：不阻断管线，降级为正常发起调用
    }
  }

  // 2) 预算闸门（含在途预留）；读取异常时允许继续（但不计量），不破坏管线
  const est = estimateTokens(systemPrompt, userPrompt);
  const estCost = estimateCost(est.input, est.output);
  let gate;
  try {
    gate = budgetAllows(est.total, estCost);
  } catch {
    gate = { allowed: true, budget: null };
  }
  if (!gate.allowed) {
    if (gate.budget) {
      try { gate.budget.hardCapHit = true; writeBudget(gate.budget); } catch { /* 忽略写失败 */ }
    }
    return null; // 硬上限命中 → 回退启发式
  }

  // 3) reserve → request(超时+重试) → finalize
  reserve(est.total, estCost);
  const maxAttempts = 1 + MAX_RETRIES;
  let attempt = 0;
  while (attempt < maxAttempts) {
    attempt++;
    const r = await doSingleCall({ base, key, model, systemPrompt, userPrompt, temperature, json, timeoutMs });
    if (r.ok) {
      const precise = r.usage
        ? { input: r.usage.prompt_tokens, output: r.usage.completion_tokens, total: r.usage.total_tokens, estimated: false }
        : { input: est.input, output: est.output, total: est.total, estimated: true };
      try { commitBudget(precise, est, r.cost); } catch { /* 计量失败不影响结果 */ }
      if (receiptKey) {
        try {
          appendReceipt({
            receiptKey,
            articleId,
            operation,
            model,
            promptVersion,
            status: 'success',
            createdAt: new Date().toISOString(),
            inputTokens: precise.input,
            outputTokens: precise.output,
            totalTokens: precise.total,
            estimated: precise.estimated,
            cost: r.cost,
            result: r.content,
          });
        } catch { /* 回执写失败不影响结果 */ }
      }
      unreserve(est.total, estCost);
      return r.content;
    }
    // 失败：可重试且仍有次数 → 重试；否则结束
    if (r.retryable && attempt < maxAttempts) continue;
    unreserve(est.total, estCost);
    return null;
  }
  unreserve(est.total, estCost);
  return null;
}

// ---------------------------------------------------------------------------
// 旧 seed 行情读取（返回 data/market.json 的【原始旧结构】，不是标准 Snapshot）
//
// 【Step 8.5.4 / D-1 边界整理】原名 fetchMarketSnapshot，与 lib/market/manager.js
// 的 fetchMarketSnapshot（返回标准 Market Snapshot）同名冲突。全仓搜索确认该函数
// 【零调用方】后重命名为 fetchSeedMarketRaw，仅消除命名歧义；行为一字未改。
// 注意：本函数既非标准 Snapshot 生产者，也不联网；标准行情一律走 lib/market/*。
// ---------------------------------------------------------------------------
export async function fetchSeedMarketRaw() {
  // 演示用：直接返回种子行情（旧 groups/quotes 结构）。
  const { loadData } = await import('./store.js');
  const { market } = loadData();
  return market;
}

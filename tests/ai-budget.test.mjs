// ============================================================================
// Step 7-D2 正式测试：AI 调用预算 / 幂等回执 / 超时 / 有限重试
// （tests/ai-budget.test.mjs）
//
// 覆盖用户验收清单 18 项：
//   1 首次调用产生 receipt           2 相同 receiptKey 复用（不重复 LLM）
//   3 更换 model 产生新 receipt      4 更换 promptVersion 产生新 receipt
//   5 budget token 上限 hard stop    6 budget cost 上限 hard stop
//   7 usage 正常解析                 8 usage 缺失 → estimated=true
//   9 timeout                       10 429 重试一次
//   11 500 重试一次                 12 401 不重试
//   13 重试后仍失败 → fallback        14 receipt 跨进程/重启复用
//   15 budget 跨进程/重启累计         16 并发预算不明显突破上限
//   17 fallback 不导致 pipeline 失败  18 生产数据零污染
//
// 【隔离】FINHOT_STATE_DIR=<tmp>；全局 fetch mock；不访问真实互联网；不修改生产数据。
// 【改造点】本测试验证的预算/回执/超时/重试全部收敛在 lib/providers.js 的 callLLM；
//          editorial.js 的 summarize 仅做最小改动（注入 articleId 形成幂等键）。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// --- 必须在 import providers.js 之前设置隔离目录（STATE_DIR 在模块加载时固化）---
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-d2-'));
process.env.FINHOT_STATE_DIR = TMP;
delete process.env.LLM_BASE_URL;
delete process.env.LLM_API_KEY;
delete process.env.LLM_MODEL;
delete process.env.MODEL_CALLS_ENABLED;
delete process.env.LLM_PRICE_IN_1M;
delete process.env.LLM_PRICE_OUT_1M;

const { callLLM, isLLMEnabled } = await import('../lib/providers.js');
const { summarize } = await import('../lib/editorial.js');

let pass = 0, fail = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log('  ·', t); }

// ---------------------------------------------------------------------------
// 生产数据污染基线（运行前快照 mtime）
// ---------------------------------------------------------------------------
const prodFiles = [
  path.join(ROOT, 'data', 'sources.json'),
  path.join(ROOT, 'data', 'state', 'daily_history.json'),
  path.join(ROOT, 'data', 'state', 'run_log.jsonl'),
  path.join(ROOT, 'data', 'state', 'task_state.json'),
];
const prodMtime = Object.fromEntries(prodFiles.map((f) => [f, fs.existsSync(f) ? fs.statSync(f).mtimeMs : null]));

// ---------------------------------------------------------------------------
// fetch mock
// ---------------------------------------------------------------------------
let _fetchCalls = 0;
let _fetchImpl = null;
function setFetch(impl) { _fetchCalls = 0; _fetchImpl = impl; globalThis.fetch = (...a) => { _fetchCalls++; return _fetchImpl(...a); }; }
function restoreFetch() { delete globalThis.fetch; }

const USAGE150 = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 };
function okResp(content, usage) {
  return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }], usage: usage || undefined }) };
}
function statusResp(status) { return { ok: false, status, json: async () => ({}) }; }
function abortError() { const e = new Error('The operation was aborted'); e.name = 'AbortError'; return e; }
function networkError() { return new Error('fetch failed'); }

// ---------------------------------------------------------------------------
// env / state helpers
// ---------------------------------------------------------------------------
function clearLLMEnv() {
  delete process.env.LLM_BASE_URL; delete process.env.LLM_API_KEY; delete process.env.LLM_MODEL;
  delete process.env.MODEL_CALLS_ENABLED; delete process.env.LLM_PRICE_IN_1M; delete process.env.LLM_PRICE_OUT_1M;
}
function enableLLM(model = 'gpt-4o-mini') {
  process.env.LLM_BASE_URL = 'http://mock.local';
  process.env.LLM_API_KEY = 'test-key';
  process.env.LLM_MODEL = model;
}
function resetAIState() {
  for (const f of ['ai_budget.json', 'ai_receipts.jsonl']) {
    const p = path.join(TMP, f); if (fs.existsSync(p)) fs.rmSync(p);
  }
}
function shanghaiToday() {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date());
  const g = {};
  for (const p of parts) g[p.type] = p.value;
  return `${g.year}-${g.month}-${g.day}`;
}
function seedBudget(over = {}) {
  fs.writeFileSync(path.join(TMP, 'ai_budget.json'), JSON.stringify({
    date: shanghaiToday(), calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedTokens: 0, cost: 0,
    maxTokensPerDay: over.maxTokensPerDay ?? 200000, maxCostPerDay: over.maxCostPerDay ?? 0.5, hardCapHit: false,
  }, null, 2));
}
function readBudget() {
  const f = path.join(TMP, 'ai_budget.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')) : null;
}
function readReceipts() {
  const f = path.join(TMP, 'ai_receipts.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// ===========================================================================
console.log(`ai-budget.test — 状态隔离：${TMP}`);
console.log('\n=== Step 7-D2 测试矩阵 ===');

// ---------------------------------------------------------------------------
section('[1] 基础：receipt 幂等');
{
  scenario('1 首次调用产生 receipt');
  clearLLMEnv(); enableLLM(); resetAIState();
  setFetch(() => Promise.resolve(okResp('{"whatHappened":"A"}', USAGE150)));
  const r = await callLLM('SYS', 'USR', { articleId: 'a1', operation: 'summarize', promptVersion: 'v1' });
  const recs = readReceipts();
  check('1 返回 LLM 内容', r === '{"whatHappened":"A"}', String(r));
  check('1 产生 1 条 receipt', recs.length === 1, String(recs.length));
  check('1 receipt 含 articleId/model/operation/promptVersion',
    recs[0]?.articleId === 'a1' && recs[0]?.model === 'gpt-4o-mini' && recs[0]?.operation === 'summarize' && recs[0]?.promptVersion === 'v1');
  check('1 receipt status=success 且 result 已记录', recs[0]?.status === 'success' && recs[0]?.result === '{"whatHappened":"A"}');
  check('1 receipt totalTokens 来自 usage（150）', recs[0]?.totalTokens === 150 && recs[0]?.estimated === false);
  check('1 预算 calls=1 / totalTokens=150', readBudget()?.calls === 1 && readBudget()?.totalTokens === 150);

  scenario('2 相同 receiptKey 第二次调用不触发 LLM');
  // 注意：同一 TMP，receipt 已存在 → 复用，不消耗预算
  const r2 = await callLLM('SYS', 'USR', { articleId: 'a1', operation: 'summarize', promptVersion: 'v1' });
  check('2 返回与首次相同的缓存结果', r2 === '{"whatHappened":"A"}', String(r2));
  check('2 未再次调用 fetch（fetchCalls 仍为 1）', _fetchCalls === 1, String(_fetchCalls));
  check('2 receipt 未新增', readReceipts().length === 1, String(readReceipts().length));
  check('2 预算未重复消耗（calls 仍为 1）', readBudget()?.calls === 1, String(readBudget()?.calls));

  scenario('3 更换 model 产生新 receipt');
  clearLLMEnv(); enableLLM('gpt-4o'); // 不同 model
  setFetch(() => Promise.resolve(okResp('{"whatHappened":"A"}', USAGE150))); // 重置本场景 fetch 计数
  const r3 = await callLLM('SYS', 'USR', { articleId: 'a1', operation: 'summarize', promptVersion: 'v1' });
  check('3 新 model 重新调用 LLM（本场景 1 次）', _fetchCalls === 1, String(_fetchCalls));
  check('3 新增 1 条 receipt（model=gpt-4o）', readReceipts().length === 2 && readReceipts().some((x) => x.model === 'gpt-4o'));
  check('3 预算 calls=2', readBudget()?.calls === 2, String(readBudget()?.calls));

  scenario('4 更换 promptVersion 产生新 receipt');
  clearLLMEnv(); enableLLM(); // 回到 gpt-4o-mini
  setFetch(() => Promise.resolve(okResp('{"whatHappened":"A"}', USAGE150))); // 重置本场景 fetch 计数
  const r4 = await callLLM('SYS', 'USR', { articleId: 'a1', operation: 'summarize', promptVersion: 'v2' });
  check('4 新 promptVersion 重新调用 LLM（本场景 1 次）', _fetchCalls === 1, String(_fetchCalls));
  check('4 新增 1 条 receipt（promptVersion=v2）', readReceipts().some((x) => x.promptVersion === 'v2'));
  check('4 旧 receipt 仍保留（共 3 条）', readReceipts().length === 3, String(readReceipts().length));
}

// ---------------------------------------------------------------------------
section('[2] 每日预算硬上限');
{
  scenario('5 budget token 上限触发 hard stop');
  clearLLMEnv(); enableLLM(); resetAIState();
  seedBudget({ maxTokensPerDay: 500 }); // est 约 676 > 500 → 直接拦截
  setFetch(() => Promise.resolve(okResp('{"x":1}', USAGE150)));
  const r = await callLLM('SYS', 'USR', { articleId: 't1', operation: 'summarize', promptVersion: 'v1' });
  check('5 返回 null（硬上限命中，回退 fallback）', r === null, String(r));
  check('5 未调用 fetch（fetchCalls=0）', _fetchCalls === 0, String(_fetchCalls));
  check('5 budget.hardCapHit=true', readBudget()?.hardCapHit === true);
  check('5 未产生 receipt（未真正调用）', readReceipts().length === 0, String(readReceipts().length));

  scenario('5b 预算允许时正常调用并计量');
  resetAIState(); seedBudget({ maxTokensPerDay: 200000 });
  const r5b = await callLLM('SYS', 'USR', { articleId: 't2', operation: 'summarize', promptVersion: 'v1' });
  check('5b 预算内正常返回', r5b === '{"x":1}', String(r5b));
  check('5b fetch 被调用 1 次', _fetchCalls === 1, String(_fetchCalls));

  scenario('6 budget cost 上限触发 hard stop（需用户显式配置价格）');
  clearLLMEnv(); enableLLM(); resetAIState();
  process.env.LLM_PRICE_IN_1M = '10'; process.env.LLM_PRICE_OUT_1M = '30'; // $10/$30 per 1M
  // 一次调用 usage 150 token（100 in/50 out）→ cost = 100/1e6*10 + 50/1e6*30 = 0.0025
  // 设 maxCostPerDay = 0.002 → 首次即超额
  seedBudget({ maxTokensPerDay: 200000, maxCostPerDay: 0.002 });
  setFetch(() => Promise.resolve(okResp('{"x":1}', USAGE150)));
  const r6 = await callLLM('SYS', 'USR', { articleId: 'c1', operation: 'summarize', promptVersion: 'v1' });
  check('6 成本超限返回 null', r6 === null, String(r6));
  check('6 未调用 fetch', _fetchCalls === 0, String(_fetchCalls));
  check('6 budget.hardCapHit=true', readBudget()?.hardCapHit === true);
  delete process.env.LLM_PRICE_IN_1M; delete process.env.LLM_PRICE_OUT_1M;
}

// ---------------------------------------------------------------------------
section('[3] token 计量');
{
  scenario('7 usage 正常解析');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp('{"y":2}', { prompt_tokens: 320, completion_tokens: 80, total_tokens: 400 })));
  await callLLM('SYS', 'USR', { articleId: 'u1', operation: 'summarize', promptVersion: 'v1' });
  const b = readBudget();
  check('7 input/output/total 来自 usage', b.inputTokens === 320 && b.outputTokens === 80 && b.totalTokens === 400, JSON.stringify(b));
  check('7 未计入 estimatedTokens（precise）', (b.estimatedTokens || 0) === 0, String(b.estimatedTokens));
  check('7 receipt estimated=false', readReceipts()[0]?.estimated === false);

  scenario('8 usage 缺失时 estimated=true');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp('{"z":3}'))); // 无 usage
  await callLLM('SYS', 'USR', { articleId: 'u2', operation: 'summarize', promptVersion: 'v1' });
  const b8 = readBudget();
  check('8 无 usage 时 totalTokens 由估算填充且 > 0', b8.totalTokens > 0, String(b8.totalTokens));
  check('8 计入 estimatedTokens', (b8.estimatedTokens || 0) > 0, String(b8.estimatedTokens));
  check('8 receipt estimated=true（明确标记，不伪装精确）', readReceipts()[0]?.estimated === true);
}

// ---------------------------------------------------------------------------
section('[4] 超时与重试');
{
  scenario('9 timeout（挂起 → AbortController 在 50ms 触发 → 重试一次 → 仍失败回退）');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  // 每次都挂起直到 signal abort（真实模拟服务端无响应）
  setFetch((url, opts) => new Promise((_, reject) => {
    const sig = opts?.signal;
    if (sig) sig.addEventListener('abort', () => reject(abortError()));
  }));
  const r9 = await callLLM('SYS', 'USR', { articleId: 'to1', operation: 'summarize', promptVersion: 'v1', timeoutMs: 50 });
  check('9 两次挂起均触发 abort → 重试 1 次 → 最终 null', r9 === null, String(r9));
  check('9 共发起 2 次请求（1 次 + 1 次重试）', _fetchCalls === 2, String(_fetchCalls));
  check('9 未产生 receipt（未成功）', readReceipts().length === 0, String(readReceipts().length));
  check('9 未消耗预算（calls=0）', readBudget()?.calls === 0, String(readBudget()?.calls));

  scenario('10 429 重试一次后成功');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  let n10 = 0;
  setFetch(() => { n10++; if (n10 === 1) return Promise.resolve(statusResp(429)); return Promise.resolve(okResp('{"ok":1}', USAGE150)); });
  const r10 = await callLLM('SYS', 'USR', { articleId: 'r1', operation: 'summarize', promptVersion: 'v1' });
  check('10 重试后返回成功内容', r10 === '{"ok":1}', String(r10));
  check('10 共发起 2 次请求', _fetchCalls === 2, String(_fetchCalls));
  check('10 产生 1 条成功 receipt', readReceipts().length === 1 && readReceipts()[0]?.status === 'success');

  scenario('11 500 重试一次后成功');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  let n11 = 0;
  setFetch(() => { n11++; if (n11 === 1) return Promise.resolve(statusResp(500)); return Promise.resolve(okResp('{"ok":2}', USAGE150)); });
  const r11 = await callLLM('SYS', 'USR', { articleId: 'r2', operation: 'summarize', promptVersion: 'v1' });
  check('11 重试后成功', r11 === '{"ok":2}', String(r11));
  check('11 共 2 次请求', _fetchCalls === 2, String(_fetchCalls));

  scenario('12 401 不重试');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(statusResp(401)));
  const r12 = await callLLM('SYS', 'USR', { articleId: 'r3', operation: 'summarize', promptVersion: 'v1' });
  check('12 401 立即返回 null', r12 === null, String(r12));
  check('12 仅 1 次请求（无重试）', _fetchCalls === 1, String(_fetchCalls));

  scenario('13 重试后仍失败 → fallback（不抛异常）');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(statusResp(500))); // 始终 500
  let threw = false; let r13;
  try { r13 = await callLLM('SYS', 'USR', { articleId: 'r4', operation: 'summarize', promptVersion: 'v1' }); } catch (e) { threw = true; }
  check('13 未抛异常', threw === false);
  check('13 返回 null（进入 fallback）', r13 === null, String(r13));
  check('13 共 2 次请求（1+1 重试）', _fetchCalls === 2, String(_fetchCalls));
}

// ---------------------------------------------------------------------------
section('[5] 跨进程 / 重启复用（文件持久化）');
{
  scenario('14 receipt 跨进程/重启后仍可复用');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp('{"persist":true}', USAGE150)));
  await callLLM('SYS', 'USR', { articleId: 'pr1', operation: 'summarize', promptVersion: 'v1' });
  // 模拟“重启”：重新动态 import 一份全新的 providers 模块（同 TMP，文件仍在）
  const fresh = await import(`${pathToFileURL(path.join(ROOT, 'lib', 'providers.js')).href}?restart=${Date.now()}`);
  _fetchCalls = 0; // 重置计数以观察“重启后”的 fetch 次数
  const r14 = await fresh.callLLM('SYS', 'USR', { articleId: 'pr1', operation: 'summarize', promptVersion: 'v1' });
  check('14 重启后复用缓存结果', r14 === '{"persist":true}', String(r14));
  check('14 重启后未发起新 fetch（fetchCalls=0）', _fetchCalls === 0, String(_fetchCalls));
  check('14 仍不重复消耗预算', readBudget()?.calls === 1, String(readBudget()?.calls));

  scenario('15 budget 跨进程/重启后继续累计（已接近上限则继续拦截）');
  clearLLMEnv(); enableLLM(); resetAIState();
  // 预置：已用 199900 token，上限 200000；本次 est≈676 会超限 → 拦截
  seedBudget({ maxTokensPerDay: 200000 });
  const b15 = readBudget(); b15.totalTokens = 199900; b15.calls = 10; fs.writeFileSync(path.join(TMP, 'ai_budget.json'), JSON.stringify(b15, null, 2));
  setFetch(() => Promise.resolve(okResp('{"x":1}', USAGE150)));
  const r15 = await callLLM('SYS', 'USR', { articleId: 'b15', operation: 'summarize', promptVersion: 'v1' });
  check('15 重启前已接近上限 → 拦截', r15 === null, String(r15));
  // 重启后再次尝试，仍应被同文件拦截
  const fresh15 = await import(`${pathToFileURL(path.join(ROOT, 'lib', 'providers.js')).href}?restart2=${Date.now()}`);
  _fetchCalls = 0;
  const r15b = await fresh15.callLLM('SYS', 'USR', { articleId: 'b15b', operation: 'summarize', promptVersion: 'v1' });
  check('15 重启后继续从文件累计 → 仍拦截', r15b === null, String(r15b));
  check('15 重启后仍未发起 fetch', _fetchCalls === 0, String(_fetchCalls));
  check('15 预算未因重启被重置（totalTokens 仍为 199900）', readBudget()?.totalTokens === 199900, String(readBudget()?.totalTokens));
}

// ---------------------------------------------------------------------------
section('[6] 并发预算');
{
  scenario('16 并发 Promise 下预算不会明显超限');
  clearLLMEnv(); enableLLM(); resetAIState();
  seedBudget({ maxTokensPerDay: 10000 }); // est≈676 → 约可并发录取 ~14 次（实际每次仅 150 token）
  setFetch(() => Promise.resolve(okResp('{"c":1}', USAGE150)));
  const N = 30;
  const results = await Promise.all(Array.from({ length: N }, (_, i) =>
    callLLM('SYS', 'USR', { articleId: `cc${i}`, operation: 'summarize', promptVersion: 'v1' })));
  const budget = readBudget();
  const successCount = results.filter((x) => x !== null).length;
  check('16 并发 30 次未全部成功（硬上限拦截了一部分）', successCount < N, `success=${successCount}/${N}`);
  check('16 实际消耗 token（totalTokens）<= 上限 10000（不突破）', budget.totalTokens <= 10000, String(budget.totalTokens));
  check('16 实际消耗明显小于“全部 30 次×150=4500 的直觉上限”或 <= 上限', budget.totalTokens <= 10000, String(budget.totalTokens));
  check('16 无单条越界；fetch 调用次数 = 成功次数（无重试放大）', _fetchCalls === successCount, `fetch=${_fetchCalls} success=${successCount}`);
  check('16 未突破上限（+一个 est 余量内）', budget.totalTokens <= 10000 + 676, String(budget.totalTokens));
}

// ---------------------------------------------------------------------------
section('[7] Fallback 与 editorial 集成');
{
  scenario('17 fallback 不导致 pipeline 失败（callLLM 失败返回 null 不抛）');
  clearLLMEnv(); enableLLM(); resetAIState();
  // 网络错误（可重试但两次都失败 → null）
  setFetch(() => Promise.reject(networkError()));
  let threw = false; let r;
  try { r = await callLLM('SYS', 'USR', { articleId: 'fb1', operation: 'summarize', promptVersion: 'v1' }); } catch { threw = true; }
  check('17 callLLM 失败不抛异常', threw === false);
  check('17 返回 null（调用方回退启发式）', r === null, String(r));

  scenario('17b summarize 集成：article 上下文注入 + LLM 成功 → _byLLM=true');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  // Step 7-D3：summarize 的结构化 schema 升级为 {title,summary,tags,keyFacts}（夹具随之更新，断言强度不变）
  setFetch(() => Promise.resolve(okResp('{"title":"AI标题","summary":"AI说","tags":["macro"],"keyFacts":["f"]}', USAGE150)));
  const ctx = {
    llm: true, // 仅作为启用闸门（summarize 内部改调 callLLM）
    prompts: { 'content-understanding': 'SYS' },
    sourceMap: { srcX: { name: 'SX' } },
    taxonomy: { _companies: [] }, companies: [], industries: [], now: new Date(),
  };
  const article = { id: 'int1', title: '测试标题', content: '正文', sourceId: 'srcX', publishedAt: new Date().toISOString() };
  const s = await summarize(article, ctx);
  check('17b summarize 返回 _byLLM=true', s._byLLM === true, JSON.stringify(s));
  check('17b 返回 AI 解读内容', s.whatHappened === 'AI说', JSON.stringify(s));
  check('17b receipt 记录了 articleId=int1（幂等键含 article.id）', readReceipts().some((x) => x.articleId === 'int1' && x.operation === 'summarize'));

  scenario('17c summarize 集成：预算耗尽 → _byLLM=false 且不抛（fallback）');
  clearLLMEnv(); enableLLM(); resetAIState();
  seedBudget({ maxTokensPerDay: 100 }); // 直接拦截
  setFetch(() => Promise.resolve(okResp('{"whatHappened":"X"}', USAGE150)));
  let threw17c = false; let s17c;
  try { s17c = await summarize(article, ctx); } catch { threw17c = true; }
  check('17c 未抛异常', threw17c === false);
  check('17c 回退为启发式 _byLLM=false', s17c._byLLM === false, JSON.stringify(s17c));
  check('17c 仍产出完整 summary（不缺失字段）', typeof s17c.whatHappened === 'string' && Array.isArray(s17c.facts), JSON.stringify(s17c));
  check('17c 未成功调用 fetch', _fetchCalls === 0, String(_fetchCalls));
}

// ---------------------------------------------------------------------------
section('[8] 生产数据污染检查');
{
  scenario('18 生产数据零污染');
  // 先确保隔离目录内生成了 ai_budget.json 与 ai_receipts.jsonl（一次成功调用）
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp('{"pollute":true}', USAGE150)));
  await callLLM('SYS', 'USR', { articleId: 'pollute18', operation: 'summarize', promptVersion: 'v1' });
  const ok = prodFiles.every((f) => {
    const now = fs.existsSync(f) ? fs.statSync(f).mtimeMs : null;
    return now === prodMtime[f];
  });
  check('18 data/sources.json 与 data/state/* 未被本测试修改', ok, JSON.stringify(prodFiles.map((f) => `${path.basename(f)}:${fs.existsSync(f) ? fs.statSync(f).mtimeMs : null} vs ${prodMtime[f]}`)));
  const aiFiles = fs.readdirSync(TMP).sort();
  check('18 本测试新增的 ai_budget.json / ai_receipts.jsonl 仅落在隔离目录', aiFiles.includes('ai_budget.json') && aiFiles.includes('ai_receipts.jsonl'), aiFiles.join(','));
  check('18 生产 data/state 未新增 ai_* 文件', !fs.existsSync(path.join(ROOT, 'data', 'state', 'ai_budget.json')) && !fs.existsSync(path.join(ROOT, 'data', 'state', 'ai_receipts.jsonl')));
}

function section(t) { console.log(`\n${t}`); }

restoreFetch();
console.log(`\n==== ai-budget.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

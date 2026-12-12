// ============================================================================
// Step 7-D3 正式测试：AI 内容结构化与摘要增强（tests/ai-editorial.test.mjs）
//
// 覆盖用户验收清单 A~E：
//   A 正常结构化输出（正常 JSON / ```json 包裹 / 前后无关文本）
//   B 字段校验（title/summary 缺失、tags/keyFacts 类型错误、空数组合法、全缺 → 整体回退）
//   C Fallback（未启用 / 返回 null / timeout / retry 后失败 / budget 超限 / JSON 无法解析）
//   D D2 集成（经 callLLM、receipt 幂等、model/promptVersion 变更重调、budget 累计、usage 传递）
//   E 内容约束（字段来自模型结构化结果、AI 失败不导致 pipeline 失败、启发式 fallback 保持）
//   F 生产数据零污染
//
// 【隔离】FINHOT_STATE_DIR=<tmp>；mock 全局 fetch；不访问真实互联网；不写任何真实 API key。
// 【约束】D3 不新增第二套 LLM 调用/预算/缓存：editorial 一律经 providers.callLLM（D2 控制层）。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// --- 必须在 import providers.js 之前设置隔离目录（STATE_DIR 在模块加载时固化）---
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-d3-'));
process.env.FINHOT_STATE_DIR = TMP;
for (const k of ['LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL', 'MODEL_CALLS_ENABLED', 'LLM_PRICE_IN_1M', 'LLM_PRICE_OUT_1M']) {
  delete process.env[k];
}

const { callLLM } = await import('../lib/providers.js');
const { summarize, parseStructured, EDITORIAL_PROMPT_VERSION } = await import('../lib/editorial.js');

let pass = 0, fail = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log('  ·', t); }
function section(t) { console.log(`\n${t}`); }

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

const USAGE = { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 };
function okResp(content, usage) { return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }], usage: usage || undefined }) }; }
function statusResp(status) { return { ok: false, status, json: async () => ({}) }; }
function abortError() { const e = new Error('The operation was aborted'); e.name = 'AbortError'; return e; }

// ---------------------------------------------------------------------------
// env / state helpers
// ---------------------------------------------------------------------------
function clearLLMEnv() {
  for (const k of ['LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL', 'MODEL_CALLS_ENABLED', 'LLM_PRICE_IN_1M', 'LLM_PRICE_OUT_1M']) delete process.env[k];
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
  const g = {};
  for (const p of new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())) g[p.type] = p.value;
  return `${g.year}-${g.month}-${g.day}`;
}
function seedBudget(over = {}) {
  fs.writeFileSync(path.join(TMP, 'ai_budget.json'), JSON.stringify({
    date: shanghaiToday(), calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedTokens: 0, cost: 0,
    maxTokensPerDay: over.maxTokensPerDay ?? 200000, maxCostPerDay: over.maxCostPerDay ?? 0.5, hardCapHit: false,
  }, null, 2));
}
function readBudget() { const f = path.join(TMP, 'ai_budget.json'); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')) : null; }
function readReceipts() {
  const f = path.join(TMP, 'ai_receipts.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// ---------------------------------------------------------------------------
// 文章 / ctx 构造
// ---------------------------------------------------------------------------
function makeArticle(over = {}) {
  return {
    id: 'art-1',
    title: '央行维持政策利率不变',
    content: '央行今日宣布维持政策利率不变。声明称将继续关注通胀和就业数据。',
    sourceId: 'srcX',
    publishedAt: new Date().toISOString(),
    ...over,
  };
}
function makeCtx(over = {}) {
  return {
    llm: true, // 启用闸门（summarize 内部经 callLLM）
    prompts: { 'content-understanding': 'SYS-PROMPT（金融行业 KnowHow）' },
    sourceMap: { srcX: { name: '测试信源', tier: 'A' } },
    taxonomy: { _companies: [] },
    companies: [],
    industries: [],
    selection: { tiers: { A: { weight: 0.9, threshold: 60 }, B: { weight: 0.5, threshold: 60 } } },
    now: new Date(),
    ...over,
  };
}

const GOOD = JSON.stringify({
  title: '央行维持政策利率不变',
  summary: '央行今日宣布维持政策利率不变，并称将继续关注通胀与就业数据。',
  tags: ['央行', '利率', '宏观经济'],
  keyFacts: ['央行维持政策利率不变', '声明称继续关注通胀和就业数据'],
});

// ===========================================================================
console.log(`ai-editorial.test — 状态隔离：${TMP}`);
console.log(`promptVersion = ${EDITORIAL_PROMPT_VERSION}`);
console.log('\n=== Step 7-D3 测试矩阵 ===');

// ---------------------------------------------------------------------------
section('[A] 正常结构化输出');
{
  scenario('A0 promptVersion 为版本化常量 editorial-structured-v1');
  check('A0 EDITORIAL_PROMPT_VERSION === editorial-structured-v1', EDITORIAL_PROMPT_VERSION === 'editorial-structured-v1', EDITORIAL_PROMPT_VERSION);

  scenario('A1 正常 JSON → 正确解析（parseStructured 直测）');
  const p1 = parseStructured(GOOD);
  check('A1 title/summary 解析正确', p1?.title === '央行维持政策利率不变' && typeof p1.summary === 'string');
  check('A1 tags/keyFacts 为数组', Array.isArray(p1.tags) && p1.tags.length === 3 && p1.keyFacts.length === 2);

  scenario('A2 ```json 代码块包裹 → 正确解析');
  const fenced = '```json\n' + GOOD + '\n```';
  const p2 = parseStructured(fenced);
  check('A2 代码块内 JSON 正确解析', p2?.title === '央行维持政策利率不变' && p2.keyFacts.length === 2);

  scenario('A3 JSON 前后少量无关文本 → 正确解析');
  const noisy = '好的，以下是结构化结果：\n' + GOOD + '\n以上。';
  const p3 = parseStructured(noisy);
  check('A3 前后无关文本被剥离', p3?.summary?.includes('政策利率不变') === true && p3.tags.length === 3);

  scenario('A4 summarize 端到端：AI 结构化 → 映射进 _summary');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp(GOOD, USAGE)));
  const s = await summarize(makeArticle(), makeCtx());
  check('A4 _byLLM=true', s._byLLM === true);
  check('A4 title 来自 AI', s.title === '央行维持政策利率不变', String(s.title));
  check('A4 whatHappened=AI summary', s.whatHappened === '央行今日宣布维持政策利率不变，并称将继续关注通胀与就业数据。', String(s.whatHappened));
  check('A4 domains=AI tags', JSON.stringify(s.domains) === JSON.stringify(['央行', '利率', '宏观经济']), JSON.stringify(s.domains));
  check('A4 facts=AI keyFacts', JSON.stringify(s.facts) === JSON.stringify(['央行维持政策利率不变', '声明称继续关注通胀和就业数据']), JSON.stringify(s.facts));
  check('A4 经 callLLM 发起了 2 次请求（D4 起 summarize 含 content+score 两次调用）', _fetchCalls === 2, String(_fetchCalls));
}

// ---------------------------------------------------------------------------
section('[B] 字段校验（字段级 fallback，不丢弃整条）');
{
  scenario('B1 title 缺失 → title 回退 null，其余字段保留');
  const b1 = parseStructured(JSON.stringify({ summary: '摘要内容', tags: ['央行'], keyFacts: ['事实'] }));
  check('B1 title 为 null', b1.title === null);
  check('B1 summary/tags/keyFacts 保留', b1.summary === '摘要内容' && b1.tags.length === 1 && b1.keyFacts.length === 1);

  scenario('B1b summarize：title 缺失时 _byLLM 仍为 true（其余有效）');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp(JSON.stringify({ summary: 'AI 摘要', tags: ['央行'], keyFacts: ['事实A'] }), USAGE)));
  const sb1 = await summarize(makeArticle({ id: 'b1' }), makeCtx());
  check('B1b _byLLM=true 且 title=null', sb1._byLLM === true && sb1.title === null, JSON.stringify({ t: sb1.title, b: sb1._byLLM }));
  check('B1b summary/tags/keyFacts 采用 AI 值', sb1.whatHappened === 'AI 摘要' && sb1.domains[0] === '央行' && sb1.facts[0] === '事实A');

  scenario('B2 summary 缺失 → whatHappened 回退启发式，title 保留');
  const b2 = parseStructured(JSON.stringify({ title: 'AI标题', tags: ['x'], keyFacts: ['y'] }));
  check('B2 summary 为 null', b2.summary === null);
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp(JSON.stringify({ title: 'AI标题', tags: ['x'], keyFacts: ['y'] }), USAGE)));
  const sb2 = await summarize(makeArticle({ id: 'b2' }), makeCtx());
  check('B2 title 采用 AI', sb2.title === 'AI标题');
  check('B2 whatHappened 回退启发式（非空字符串）', typeof sb2.whatHappened === 'string' && sb2.whatHappened.length > 0 && sb2.whatHappened !== undefined);
  check('B2 _byLLM=true', sb2._byLLM === true);

  scenario('B3 tags 类型错误（字符串而非数组）→ 回退启发式 tags');
  const b3 = parseStructured(JSON.stringify({ title: 'T', summary: 'S', tags: '不是数组', keyFacts: ['y'] }));
  check('B3 tags 判定为无效（null）', b3.tags === null);
  check('B3 keyFacts 仍有效', b3.keyFacts.length === 1);
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp(JSON.stringify({ title: 'T', summary: 'S', tags: '不是数组', keyFacts: ['y'] }), USAGE)));
  const sb3 = await summarize(makeArticle({ id: 'b3' }), makeCtx());
  check('B3 domains 回退为启发式数组', Array.isArray(sb3.domains) && sb3._byLLM === true);

  scenario('B4 keyFacts 类型错误（数字）→ 回退启发式 facts');
  const b4 = parseStructured(JSON.stringify({ title: 'T', summary: 'S', tags: ['x'], keyFacts: 123 }));
  check('B4 keyFacts 判定为无效（null）', b4.keyFacts === null);
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp(JSON.stringify({ title: 'T', summary: 'S', tags: ['x'], keyFacts: 123 }), USAGE)));
  const sb4 = await summarize(makeArticle({ id: 'b4' }), makeCtx());
  check('B4 facts 回退为启发式数组', Array.isArray(sb4.facts) && sb4.facts.length > 0, JSON.stringify(sb4.facts));

  scenario('B5 空数组合法（tags / keyFacts 显式为空）');
  const b5 = parseStructured(JSON.stringify({ title: 'T', summary: 'S', tags: [], keyFacts: [] }));
  check('B5 tags 为空数组（保留）', Array.isArray(b5.tags) && b5.tags.length === 0);
  check('B5 keyFacts 为空数组（保留）', Array.isArray(b5.keyFacts) && b5.keyFacts.length === 0);
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp(JSON.stringify({ title: 'T', summary: 'S', tags: [], keyFacts: [] }), USAGE)));
  const sb5 = await summarize(makeArticle({ id: 'b5' }), makeCtx());
  check('B5 domains 保留空数组', Array.isArray(sb5.domains) && sb5.domains.length === 0, JSON.stringify(sb5.domains));
  check('B5 facts 保留空数组', Array.isArray(sb5.facts) && sb5.facts.length === 0, JSON.stringify(sb5.facts));

  scenario('B6 四个字段全缺 → 整体不可用（parseStructured 返回 null）');
  check('B6 {} → null', parseStructured('{}') === null);
  check('B6 无关字段对象 → null', parseStructured(JSON.stringify({ foo: 'bar' })) === null);
}

// ---------------------------------------------------------------------------
section('[C] Fallback');
{
  scenario('C1 LLM 未启用（ctx.llm=null）→ 启发式，不发请求');
  clearLLMEnv(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp(GOOD, USAGE)));
  const c1 = await summarize(makeArticle({ id: 'c1' }), makeCtx({ llm: null }));
  check('C1 _byLLM=false', c1._byLLM === false);
  check('C1 未发请求', _fetchCalls === 0, String(_fetchCalls));
  check('C1 启发式字段完整', typeof c1.whatHappened === 'string' && Array.isArray(c1.facts));

  scenario('C2 LLM 返回 null（空内容）→ 启发式');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '' } }] }) }));
  const c2 = await summarize(makeArticle({ id: 'c2' }), makeCtx());
  check('C2 _byLLM=false', c2._byLLM === false);
  check('C2 未产生 receipt', readReceipts().length === 0);

  scenario('C3 timeout（以 AbortError 表示超时结果）→ 重试后仍失败 → 启发式，不抛');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  // 立即以 AbortError 拒绝（模拟超时结果）；真实 AbortController 计时见 ai-budget[9]（timeoutMs:50）
  setFetch(() => Promise.reject(abortError()));
  let threwC3 = false; let c3;
  try { c3 = await summarize(makeArticle({ id: 'c3' }), makeCtx()); } catch { threwC3 = true; }
  check('C3 不抛异常', threwC3 === false);
  check('C3 _byLLM=false', c3?._byLLM === false);
  check('C3 共 4 次请求（content+score 各 1+1 重试）', _fetchCalls === 4, String(_fetchCalls));

  scenario('C4 500 重试后仍失败 → 启发式');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(statusResp(500)));
  const c4 = await summarize(makeArticle({ id: 'c4' }), makeCtx());
  check('C4 _byLLM=false', c4._byLLM === false);
  check('C4 4 次请求（content+score 各 2）', _fetchCalls === 4, String(_fetchCalls));

  scenario('C5 budget 超限 → 硬熔断 → 启发式，不发请求');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget({ maxTokensPerDay: 10 });
  setFetch(() => Promise.resolve(okResp(GOOD, USAGE)));
  const c5 = await summarize(makeArticle({ id: 'c5' }), makeCtx());
  check('C5 _byLLM=false', c5._byLLM === false);
  check('C5 未发请求', _fetchCalls === 0, String(_fetchCalls));
  check('C5 hardCapHit=true', readBudget()?.hardCapHit === true);

  scenario('C6 JSON 完全无法解析 → 整体回退');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp('这不是 JSON，只是普通文本，没有任何对象', USAGE)));
  const c6 = await summarize(makeArticle({ id: 'c6' }), makeCtx());
  check('C6 _byLLM=false', c6._byLLM === false);
  check('C6 title=null（未采用坏数据）', c6.title === null);
  check('C6 whatHappened 为启发式', typeof c6.whatHappened === 'string' && c6.whatHappened.length > 0);
}

// ---------------------------------------------------------------------------
section('[D] D2 集成（receipt / budget / usage / model / promptVersion）');
{
  scenario('D1 正常调用经过 callLLM（1 次）+ receipt 写入');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp(GOOD, USAGE)));
  await summarize(makeArticle({ id: 'd1' }), makeCtx());
  const recs = readReceipts();
  check('D1 产生 2 条 receipt（summarize + score）', recs.length === 2, String(recs.length));
  check('D1 receipt.promptVersion=editorial-structured-v1', recs[0]?.promptVersion === 'editorial-structured-v1', String(recs[0]?.promptVersion));
  check('D1 receipt.articleId=d1 / operation=summarize', recs[0]?.articleId === 'd1' && recs[0]?.operation === 'summarize');
  check('D1 receipt.estimated=false（usage 来自 API）', recs[0]?.estimated === false);

  scenario('D2 相同 receiptKey 不重复调用 LLM（复用缓存）');
  const before = _fetchCalls;
  const s2 = await summarize(makeArticle({ id: 'd1' }), makeCtx());
  check('D2 未新增 fetch', _fetchCalls === before, `${_fetchCalls} vs ${before}`);
  check('D2 复用缓存结果（_byLLM=true 且内容一致）', s2._byLLM === true && s2.title === '央行维持政策利率不变');
  check('D2 receipt 未新增', readReceipts().length === 2, String(readReceipts().length));

  scenario('D3 更换 model → 产生新 receipt 并重新调用');
  clearLLMEnv(); enableLLM('gpt-4o');
  setFetch(() => Promise.resolve(okResp(GOOD, USAGE)));
  await summarize(makeArticle({ id: 'd1' }), makeCtx());
  check('D3 新 model 触发 2 次 fetch（content+score）', _fetchCalls === 2, String(_fetchCalls));
  check('D3 receipt 增至 4 条（含 gpt-4o）', readReceipts().length === 4 && readReceipts().some((r) => r.model === 'gpt-4o'));

  scenario('D3b 更换 promptVersion → 新 receiptKey 可重调（callLLM 直测）');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp('{"title":"T","summary":"S","tags": [],"keyFacts": []}', USAGE)));
  await callLLM('S', 'U', { articleId: 'pv', operation: 'summarize', promptVersion: 'editorial-structured-v1' });
  const after1 = _fetchCalls;
  await callLLM('S', 'U', { articleId: 'pv', operation: 'summarize', promptVersion: 'editorial-structured-v1' }); // 命中缓存
  check('D3b 同 promptVersion 命中缓存（不再 fetch）', _fetchCalls === after1, `${_fetchCalls} vs ${after1}`);
  await callLLM('S', 'U', { articleId: 'pv', operation: 'summarize', promptVersion: 'editorial-structured-v2' }); // 新版本
  check('D3b 新 promptVersion 触发新调用', _fetchCalls === after1 + 1, String(_fetchCalls));
  check('D3b receipt 含两个 promptVersion', new Set(readReceipts().map((r) => r.promptVersion)).size === 2);

  scenario('D4/D6 budget 正确累计 + usage 传递');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp(GOOD, { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 })));
  await summarize(makeArticle({ id: 'd4' }), makeCtx());
  const b = readBudget();
  check('D4 budget.calls=2（content+score）', b.calls === 2, String(b.calls));
  check('D6 input/output/total 来自 usage（两账合计）', b.inputTokens === 400 && b.outputTokens === 200 && b.totalTokens === 600, JSON.stringify(b));
  check('D5 receipt.totalTokens=300（usage 传递，首条为 summarize）', readReceipts()[0]?.totalTokens === 300, String(readReceipts()[0]?.totalTokens));
}

// ---------------------------------------------------------------------------
section('[E] 内容约束与兼容性');
{
  scenario('E1 title/summary/tags/keyFacts 均来自模型结构化结果');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  const AI = JSON.stringify({ title: 'AI生成标题', summary: 'AI生成摘要', tags: ['标签1', '标签2'], keyFacts: ['事实1', '事实2'] });
  setFetch(() => Promise.resolve(okResp(AI, USAGE)));
  const s = await summarize(makeArticle({ id: 'e1' }), makeCtx());
  check('E1 title 来自模型', s.title === 'AI生成标题');
  check('E1 summary 来自模型', s.whatHappened === 'AI生成摘要');
  check('E1 tags 来自模型', JSON.stringify(s.domains) === JSON.stringify(['标签1', '标签2']));
  check('E1 keyFacts 来自模型', JSON.stringify(s.facts) === JSON.stringify(['事实1', '事实2']));

  scenario('E2 AI 失败不导致 pipeline 失败（summarize 永不抛）');
  for (const impl of [
    () => Promise.resolve(statusResp(401)),
    () => Promise.reject(new Error('fetch failed')),
    () => Promise.resolve(okResp('坏数据', USAGE)),
  ]) {
    clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
    setFetch(impl);
    let threw = false;
    try { await summarize(makeArticle({ id: 'e2' }), makeCtx()); } catch { threw = true; }
    check('E2 summarize 不抛异常', threw === false);
  }

  scenario('E3 不破坏原有启发式 fallback（_byLLM=false 时字段完整）');
  clearLLMEnv(); resetAIState(); seedBudget();
  const heur = await summarize(makeArticle({ id: 'e3' }), makeCtx({ llm: null }));
  check('E3 _byLLM=false', heur._byLLM === false);
  check('E3 whatHappened 非空字符串', typeof heur.whatHappened === 'string' && heur.whatHappened.length > 0);
  check('E3 whyImportant 非空字符串', typeof heur.whyImportant === 'string' && heur.whyImportant.length > 0);
  check('E3 facts 为数组', Array.isArray(heur.facts));
  check('E3 domains 为数组', Array.isArray(heur.domains));
  check('E3 aiInterpretation 非空字符串', typeof heur.aiInterpretation === 'string' && heur.aiInterpretation.length > 0);
}

// ---------------------------------------------------------------------------
section('[F] 生产数据污染检查');
{
  scenario('F1 生产数据零污染');
  // 先确保隔离目录内生成了 ai_budget.json / ai_receipts.jsonl
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp(GOOD, USAGE)));
  await summarize(makeArticle({ id: 'pollute' }), makeCtx());
  const ok = prodFiles.every((f) => {
    const now = fs.existsSync(f) ? fs.statSync(f).mtimeMs : null;
    return now === prodMtime[f];
  });
  check('F1 data/sources.json 与 data/state/* 未被本测试修改', ok);
  const aiFiles = fs.readdirSync(TMP).sort();
  check('F1 ai_budget.json / ai_receipts.jsonl 仅落在隔离目录', aiFiles.includes('ai_budget.json') && aiFiles.includes('ai_receipts.jsonl'), aiFiles.join(','));
  check('F1 生产 data/state 未新增 ai_* 文件', !fs.existsSync(path.join(ROOT, 'data', 'state', 'ai_budget.json')) && !fs.existsSync(path.join(ROOT, 'data', 'state', 'ai_receipts.jsonl')));
}

restoreFetch();
console.log(`\n==== ai-editorial.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

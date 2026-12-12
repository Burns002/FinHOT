// ============================================================================
// Step 7-D4 正式测试：AI 双层评分系统（tests/ai-score.test.mjs）
//
// 覆盖用户验收清单 A~F：
//   A 正常评分（双层、总分由代码计算、confidence 保存、scoreSource/scoreVersion）
//   B 数值校验（小数 / 负数 / 超上限 / 字符串数字 / NaN / Infinity / 缺字段 / 多余字段 / 非法结构）
//   C JSON 解析（普通 / 前后文字 / ```json / 完全非法）
//   D Fallback（disabled / budget / timeout / retry 失败 / empty / parse 失败 / 字段非法）
//   E D2 集成（receipt 幂等 / model·promptVersion 变更 / usage·budget / 并发不破预算）
//   F 内容约束（prompt 硬约束 / AI 不直接决定总分 / 整体而非部分 fallback）
//   G 生产数据零污染
//
// 【隔离】FINHOT_STATE_DIR=<tmp>；mock 全局 fetch；不访问真实互联网；不写真实 key。
// 【约束】D4 无直接 fetch、无第二套预算：一律经 providers.callLLM（D2 控制层），独立 operation='score'。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-d4-'));
process.env.FINHOT_STATE_DIR = TMP;
for (const k of ['LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL', 'MODEL_CALLS_ENABLED', 'LLM_PRICE_IN_1M', 'LLM_PRICE_OUT_1M']) {
  delete process.env[k];
}

const { callLLM } = await import('../lib/providers.js');
const { summarize, parseScore, scoreArticleAI, SCORE_PROMPT_VERSION, EDITORIAL_PROMPT_VERSION } = await import('../lib/editorial.js');

let pass = 0, fail = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log('  ·', t); }
function section(t) { console.log(`\n${t}`); }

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
let _lastUser = '';
let _lastBody = null;
function setFetch(impl) {
  _fetchCalls = 0; _lastUser = ''; _lastBody = null;
  globalThis.fetch = (url, opts) => {
    _fetchCalls++;
    try { _lastBody = JSON.parse(opts.body); } catch { _lastBody = null; }
    const b = _lastBody;
    _lastUser = b?.messages?.find((m) => m.role === 'user')?.content || '';
    return impl(url, opts);
  };
}
function restoreFetch() { delete globalThis.fetch; }

const USAGE = { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 };
function okResp(content, usage) { return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }], usage: usage || undefined }) }; }
function statusResp(status) { return { ok: false, status, json: async () => ({}) }; }
function abortError() { const e = new Error('The operation was aborted'); e.name = 'AbortError'; return e; }

// ---------------------------------------------------------------------------
function clearLLMEnv() { for (const k of ['LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL', 'MODEL_CALLS_ENABLED', 'LLM_PRICE_IN_1M', 'LLM_PRICE_OUT_1M']) delete process.env[k]; }
function enableLLM(model = 'gpt-4o-mini') { process.env.LLM_BASE_URL = 'http://mock.local'; process.env.LLM_API_KEY = 'test-key'; process.env.LLM_MODEL = model; }
function resetAIState() { for (const f of ['ai_budget.json', 'ai_receipts.jsonl']) { const p = path.join(TMP, f); if (fs.existsSync(p)) fs.rmSync(p); } }
function shanghaiToday() { const g = {}; for (const p of new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())) g[p.type] = p.value; return `${g.year}-${g.month}-${g.day}`; }
function seedBudget(over = {}) {
  fs.writeFileSync(path.join(TMP, 'ai_budget.json'), JSON.stringify({
    date: shanghaiToday(), calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedTokens: 0, cost: 0,
    maxTokensPerDay: over.maxTokensPerDay ?? 200000, maxCostPerDay: over.maxCostPerDay ?? 0.5, hardCapHit: false,
  }, null, 2));
}
function readBudget() { const f = path.join(TMP, 'ai_budget.json'); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')) : null; }
function readReceipts() { const f = path.join(TMP, 'ai_receipts.jsonl'); if (!fs.existsSync(f)) return []; return fs.readFileSync(f, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); }

// ---------------------------------------------------------------------------
function makeArticle(over = {}) {
  return {
    id: 'art-1',
    title: '央行维持政策利率不变',
    content: '央行今日宣布维持政策利率不变。声明称将继续关注通胀和就业数据。',
    sourceId: 'srcX',
    publishedAt: new Date().toISOString(),
    _score: 55, // heuristic 主分数（fallback 时沿用）
    ...over,
  };
}
function makeCtx(over = {}) {
  return {
    llm: true,
    prompts: { 'content-understanding': 'SYS-PROMPT' },
    sourceMap: { srcX: { name: '测试信源', tier: 'A' } },
    taxonomy: { _companies: [] },
    companies: [], industries: [],
    selection: { tiers: { A: { weight: 0.9, threshold: 60 } } },
    now: new Date(),
    ...over,
  };
}

const CONTENT_JSON = JSON.stringify({ title: 'AI标题', summary: 'AI摘要', tags: ['央行'], keyFacts: ['事实'] });
const SCORE_JSON = JSON.stringify({
  contentScore: { relevance: 22, credibility: 23, specificity: 17, timeliness: 14, completeness: 12 }, // =88
  impactScore: { marketRelevance: 24, scope: 18, magnitude: 17, transmission: 18, uncertainty: 11 },  // =88
  confidence: 0.86,
});
// 按 prompt 内容区分 content / score 两次调用
function smartFetch(contentResp, scoreResp) {
  return (url, opts) => {
    const b = (() => { try { return JSON.parse(opts.body); } catch { return {}; } })();
    const u = b?.messages?.find((m) => m.role === 'user')?.content || '';
    return Promise.resolve(u.includes('contentScore') ? scoreResp : contentResp);
  };
}

// ===========================================================================
console.log(`ai-score.test — 状态隔离：${TMP}`);
console.log(`SCORE_PROMPT_VERSION = ${SCORE_PROMPT_VERSION}`);
console.log('\n=== Step 7-D4 测试矩阵 ===');

// ---------------------------------------------------------------------------
section('[A] 正常评分');
{
  scenario('A0 SCORE_PROMPT_VERSION 为版本化常量 editorial-score-v1');
  check('A0 SCORE_PROMPT_VERSION === editorial-score-v1', SCORE_PROMPT_VERSION === 'editorial-score-v1', SCORE_PROMPT_VERSION);
  check('A0 D3 与 D4 使用不同 promptVersion（互不污染 receipt）', SCORE_PROMPT_VERSION !== EDITORIAL_PROMPT_VERSION);

  scenario('A1 parseScore 正常双层评分 → 代码计算总分');
  const s1 = parseScore(SCORE_JSON);
  check('A1 contentScore=88（各维度求和）', s1?.contentScore === 88, JSON.stringify(s1));
  check('A1 impactScore=88', s1?.impactScore === 88);
  check('A1 finalScore=88（0.45×88+0.55×88）', s1?.finalScore === 88);
  check('A1 confidence=0.86 被保存', s1?.confidence === 0.86);

  scenario('A2 加权公式验证：content=100 / impact=0 → final=45');
  const w = parseScore(JSON.stringify({
    contentScore: { relevance: 25, credibility: 25, specificity: 20, timeliness: 15, completeness: 15 }, // 100
    impactScore: { marketRelevance: 0, scope: 0, magnitude: 0, transmission: 0, uncertainty: 0 },        // 0
    confidence: 1,
  }));
  check('A2 contentScore=100 / impactScore=0', w?.contentScore === 100 && w?.impactScore === 0);
  check('A2 finalScore=100×0.45=45', w?.finalScore === 45, String(w?.finalScore));

  scenario('A3 summarize 端到端：scoreSource=ai + scoreVersion 正确 + 写入 _summary');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(smartFetch(okResp(CONTENT_JSON, USAGE), okResp(SCORE_JSON, USAGE)));
  const sb = await summarize(makeArticle(), makeCtx());
  check('A3 scoreSource=ai', sb.scoreSource === 'ai', String(sb.scoreSource));
  check('A3 scoreVersion=editorial-score-v1', sb.scoreVersion === 'editorial-score-v1', String(sb.scoreVersion));
  check('A3 score=finalScore=88（覆盖 heuristic 55）', sb.score === 88, String(sb.score));
  check('A3 contentScore=88 / impactScore=88', sb.contentScore === 88 && sb.impactScore === 88);
  check('A3 scoreConfidence=0.86（保存但不参与总分）', sb.scoreConfidence === 0.86);
  check('A3 内容字段仍来自 D3（title/summary 并存）', sb._byLLM === true && sb.title === 'AI标题' && sb.whatHappened === 'AI摘要');
  check('A3 经两次调用（summarize + score）', _fetchCalls === 2, String(_fetchCalls));

  scenario('A4 scoreArticleAI 独立调用返回评分');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp(SCORE_JSON, USAGE)));
  const r4 = await scoreArticleAI(makeArticle({ id: 'a4' }), makeCtx());
  check('A4 返回 contentScore/impactScore/finalScore', r4?.contentScore === 88 && r4?.impactScore === 88 && r4?.finalScore === 88);
}

// ---------------------------------------------------------------------------
section('[B] 数值校验（任一非法 → 整组 fallback）');
{
  const mk = (cs, is) => JSON.stringify({ contentScore: cs, impactScore: is, confidence: 0.5 });
  const OK_C = { relevance: 20, credibility: 20, specificity: 15, timeliness: 10, completeness: 10 };
  const OK_I = { marketRelevance: 20, scope: 15, magnitude: 15, transmission: 15, uncertainty: 10 };

  scenario('B1 小数合法');
  check('B1 relevance=22.5 → contentScore=77.5', parseScore(mk({ ...OK_C, relevance: 22.5 }, OK_I))?.contentScore === 77.5, String(parseScore(mk({ ...OK_C, relevance: 22.5 }, OK_I))?.contentScore));

  scenario('B2 负数非法');
  check('B2 contentScore 含负值 → null', parseScore(mk({ ...OK_C, relevance: -1 }, OK_I)) === null);

  scenario('B3 超过最大值非法');
  check('B3 relevance=30（>25）→ null', parseScore(mk({ ...OK_C, relevance: 30 }, OK_I)) === null);

  scenario('B4 字符串数字非法');
  check('B4 relevance="22"（字符串）→ null', parseScore(mk({ ...OK_C, relevance: '22' }, OK_I)) === null);

  scenario('B5 NaN / Infinity 非法（JSON 字面量不可解析 → null）');
  check('B5 {"relevance":NaN} → null', parseScore('{"contentScore":{"relevance":NaN,"credibility":20,"specificity":15,"timeliness":10,"completeness":10},"impactScore":{"marketRelevance":20,"scope":15,"magnitude":15,"transmission":15,"uncertainty":10}}') === null);
  check('B5 {"relevance":Infinity} → null', parseScore('{"contentScore":{"relevance":Infinity,"credibility":20,"specificity":15,"timeliness":10,"completeness":10},"impactScore":{"marketRelevance":20,"scope":15,"magnitude":15,"transmission":15,"uncertainty":10}}') === null);

  scenario('B6 缺字段非法');
  check('B6 contentScore 缺 completeness → null', parseScore(mk({ relevance: 20, credibility: 20, specificity: 15, timeliness: 10 }, OK_I)) === null);
  check('B6 impactScore 缺 uncertainty → null', parseScore(mk(OK_C, { marketRelevance: 20, scope: 15, magnitude: 15, transmission: 15 })) === null);

  scenario('B7 多余字段被忽略（仍合法）');
  const ex = parseScore(JSON.stringify({ contentScore: { ...OK_C, extra: 999 }, impactScore: { ...OK_I, extra: 1 }, confidence: 0.5, note: 'x' }));
  check('B7 多余字段不影响结果', ex?.contentScore === 75 && ex?.impactScore === 75, JSON.stringify(ex));

  scenario('B8 结构非法');
  check('B8 contentScore 缺失 → null', parseScore(JSON.stringify({ impactScore: OK_I })) === null);
  check('B8 impactScore 缺失 → null', parseScore(JSON.stringify({ contentScore: OK_C })) === null);
  check('B8 contentScore 为数组 → null', parseScore(JSON.stringify({ contentScore: [], impactScore: OK_I })) === null);
  check('B8 顶层为数组 → null', parseScore(JSON.stringify([OK_C, OK_I])) === null);

  scenario('B9 confidence 非法时置 null，但不影响已合法维度的评分');
  const cBad = parseScore(JSON.stringify({ contentScore: OK_C, impactScore: OK_I, confidence: 2 }));
  check('B9 confidence=2 → 置 null', cBad?.confidence === null, String(cBad?.confidence));
  const cMiss = parseScore(JSON.stringify({ contentScore: OK_C, impactScore: OK_I }));
  check('B9 confidence 缺失 → null', cMiss?.confidence === null);
}

// ---------------------------------------------------------------------------
section('[C] JSON 解析');
{
  const OK_C = { relevance: 20, credibility: 20, specificity: 15, timeliness: 10, completeness: 10 };
  const OK_I = { marketRelevance: 20, scope: 15, magnitude: 15, transmission: 15, uncertainty: 10 };
  const base = JSON.stringify({ contentScore: OK_C, impactScore: OK_I, confidence: 0.5 });

  scenario('C1 普通 JSON → 正确解析');
  check('C1 正常解析', parseScore(base)?.finalScore === 75);

  scenario('C2 前后少量文字 → 正确解析');
  check('C2 剥离前后文字', parseScore('结果如下：\n' + base + '\n以上。')?.finalScore === 75);

  scenario('C3 ```json 代码块 → 正确解析');
  check('C3 代码块解析', parseScore('```json\n' + base + '\n```')?.finalScore === 75);

  scenario('C4 完全非法 JSON → null');
  check('C4 纯文本 → null', parseScore('这不是 JSON') === null);
  check('C4 空字符串 → null', parseScore('') === null);
  check('C4 null 输入 → null', parseScore(null) === null);
}

// ---------------------------------------------------------------------------
section('[D] Fallback（一律回退 heuristic，不拖垮 pipeline）');
{
  scenario('D1 LLM 未启用 → heuristic（score=article._score, source=heuristic）');
  clearLLMEnv(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(okResp(SCORE_JSON, USAGE)));
  const d1 = await summarize(makeArticle({ id: 'd1' }), makeCtx({ llm: null }));
  check('D1 scoreSource=heuristic', d1.scoreSource === 'heuristic', String(d1.scoreSource));
  check('D1 score=55（沿用启发式主分数）', d1.score === 55, String(d1.score));
  check('D1 scoreVersion=null', d1.scoreVersion === null);
  check('D1 未发请求', _fetchCalls === 0, String(_fetchCalls));

  scenario('D2 budget 超限 → heuristic');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget({ maxTokensPerDay: 10 });
  setFetch(() => Promise.resolve(okResp(SCORE_JSON, USAGE)));
  const d2 = await summarize(makeArticle({ id: 'd2' }), makeCtx());
  check('D2 scoreSource=heuristic', d2.scoreSource === 'heuristic');
  check('D2 score=55', d2.score === 55);
  check('D2 未发请求', _fetchCalls === 0, String(_fetchCalls));

  scenario('D3 timeout（AbortError）→ heuristic，不抛');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.reject(abortError()));
  let threw3 = false; let d3;
  try { d3 = await summarize(makeArticle({ id: 'd3' }), makeCtx()); } catch { threw3 = true; }
  check('D3 不抛异常', threw3 === false);
  check('D3 scoreSource=heuristic', d3?.scoreSource === 'heuristic');
  check('D3 4 次请求（content+score 各 1+1 重试）', _fetchCalls === 4, String(_fetchCalls));

  scenario('D4 500 重试失败 → heuristic');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve(statusResp(500)));
  const d4 = await summarize(makeArticle({ id: 'd4' }), makeCtx());
  check('D4 scoreSource=heuristic', d4.scoreSource === 'heuristic');
  check('D4 4 次请求', _fetchCalls === 4, String(_fetchCalls));

  scenario('D5 空响应 → heuristic');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(() => Promise.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '' } }] }) }));
  const d5 = await summarize(makeArticle({ id: 'd5' }), makeCtx());
  check('D5 scoreSource=heuristic', d5.scoreSource === 'heuristic');

  scenario('D6 JSON 无法解析 → heuristic');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(smartFetch(okResp(CONTENT_JSON, USAGE), okResp('不是 JSON', USAGE)));
  const d6 = await summarize(makeArticle({ id: 'd6' }), makeCtx());
  check('D6 scoreSource=heuristic', d6.scoreSource === 'heuristic');
  check('D6 score=55', d6.score === 55);

  scenario('D7 单个字段非法 → 整组回退（不做部分 AI + 部分 heuristic）');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  const bad = JSON.stringify({ contentScore: { relevance: 999, credibility: 20, specificity: 15, timeliness: 10, completeness: 10 }, impactScore: { marketRelevance: 20, scope: 15, magnitude: 15, transmission: 15, uncertainty: 10 } });
  setFetch(smartFetch(okResp(CONTENT_JSON, USAGE), okResp(bad, USAGE)));
  const d7 = await summarize(makeArticle({ id: 'd7' }), makeCtx());
  check('D7 scoreSource=heuristic（整组回退）', d7.scoreSource === 'heuristic', String(d7.scoreSource));
  check('D7 contentScore/impactScore 均为 null（不混合）', d7.contentScore === null && d7.impactScore === null);
  check('D7 score=55', d7.score === 55);
}

// ---------------------------------------------------------------------------
section('[E] D2 集成（receipt / budget / usage / 并发）');
{
  scenario('E1 receipt 命中不重复调用');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(smartFetch(okResp(CONTENT_JSON, USAGE), okResp(SCORE_JSON, USAGE)));
  await summarize(makeArticle({ id: 'e1' }), makeCtx());
  const after1 = _fetchCalls;
  await summarize(makeArticle({ id: 'e1' }), makeCtx());
  check('E1 第二次 summarize 未新增 fetch（内容+评分均命中 receipt）', _fetchCalls === after1, `${_fetchCalls} vs ${after1}`);
  check('E1 receipt 含 operation=score', readReceipts().some((r) => r.operation === 'score' && r.promptVersion === 'editorial-score-v1'));

  scenario('E2 model 变更 → score receipt 重新生成');
  clearLLMEnv(); enableLLM('gpt-4o'); resetAIState(); seedBudget();
  setFetch(smartFetch(okResp(CONTENT_JSON, USAGE), okResp(SCORE_JSON, USAGE)));
  await summarize(makeArticle({ id: 'e2' }), makeCtx());
  check('E2 新 model 触发 2 次 fetch', _fetchCalls === 2, String(_fetchCalls));
  check('E2 score receipt 记录 model=gpt-4o', readReceipts().some((r) => r.operation === 'score' && r.model === 'gpt-4o'));

  scenario('E3 usage / budget 正确记录（score 调用计入）');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(smartFetch(okResp(CONTENT_JSON, { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }), okResp(SCORE_JSON, { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 })));
  await summarize(makeArticle({ id: 'e3' }), makeCtx());
  const b = readBudget();
  check('E3 budget.calls=2', b.calls === 2, String(b.calls));
  check('E3 budget.totalTokens=450（150+300）', b.totalTokens === 450, String(b.totalTokens));
  check('E3 score receipt.totalTokens=300', readReceipts().find((r) => r.operation === 'score')?.totalTokens === 300);

  scenario('E4 并发 score 调用不突破预算上限');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget({ maxTokensPerDay: 8000 });
  setFetch(() => Promise.resolve(okResp(SCORE_JSON, { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 })));
  const N = 25;
  const results = await Promise.all(Array.from({ length: N }, (_, i) =>
    callLLM('S', 'U', { articleId: `cc${i}`, operation: 'score', promptVersion: SCORE_PROMPT_VERSION })));
  const budget = readBudget();
  const success = results.filter((x) => x !== null).length;
  check('E4 并发未全部成功（上限拦截了一部分）', success < N, `success=${success}/${N}`);
  check('E4 totalTokens <= 上限 8000（不突破）', budget.totalTokens <= 8000, String(budget.totalTokens));
  check('E4 fetch 次数 = 成功次数（无重试放大）', _fetchCalls === success, `fetch=${_fetchCalls} success=${success}`);
}

// ---------------------------------------------------------------------------
section('[F] 内容约束（AI 不决定总分 / 不做预测）');
{
  scenario('F1 score prompt 含硬约束（禁止预测涨跌 / 投资建议 / 补充事实）');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(smartFetch(okResp(CONTENT_JSON, USAGE), okResp(SCORE_JSON, USAGE)));
  await summarize(makeArticle({ id: 'f1' }), makeCtx());
  // 捕获最后一次（score）调用的 user prompt
  const scorePromptSeen = _lastUser;
  check('F1 prompt 含“预测未来市场涨跌”禁止项', scorePromptSeen.includes('预测未来市场涨跌'));
  check('F1 prompt 含“投资建议”禁止项', scorePromptSeen.includes('投资建议'));
  check('F1 prompt 含“不是预测市场涨跌概率”约束', scorePromptSeen.includes('不是“预测市场涨跌概率”'));
  check('F1 prompt 含“不得添加原文不存在的事实”', scorePromptSeen.includes('添加原文不存在的事实'));

  scenario('F2 AI 额外返回总分被忽略（总分必须由代码计算）');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  const withTotal = JSON.stringify({
    contentScore: { relevance: 10, credibility: 10, specificity: 10, timeliness: 10, completeness: 10 }, // 50
    impactScore: { marketRelevance: 10, scope: 10, magnitude: 10, transmission: 10, uncertainty: 10 },  // 50
    confidence: 0.5, score: 999, finalScore: 999, totalScore: 999,
  });
  const p = parseScore(withTotal);
  check('F2 忽略 AI 自报总分，代码按维度计算 finalScore=50', p?.finalScore === 50, JSON.stringify(p));

  scenario('F3 AI 失败不影响 D3 内容结果（内容与评分相互独立）');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(smartFetch(okResp(CONTENT_JSON, USAGE), okResp('坏数据', USAGE)));
  const f3 = await summarize(makeArticle({ id: 'f3' }), makeCtx());
  check('F3 内容仍 _byLLM=true', f3._byLLM === true);
  check('F3 评分回退 heuristic', f3.scoreSource === 'heuristic');
  check('F3 title/summary 保留', f3.title === 'AI标题' && f3.whatHappened === 'AI摘要');

  scenario('F4 summarize 永不抛异常（多种失败注入）');
  for (const impl of [
    () => Promise.resolve(statusResp(401)),
    () => Promise.reject(new Error('fetch failed')),
    () => Promise.resolve(okResp('非 JSON', USAGE)),
  ]) {
    clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
    setFetch(impl);
    let threw = false;
    try { await summarize(makeArticle({ id: 'f4' }), makeCtx()); } catch { threw = true; }
    check('F4 summarize 不抛异常', threw === false);
  }
}

// ---------------------------------------------------------------------------
section('[G] 生产数据污染检查');
{
  scenario('G1 生产数据零污染');
  clearLLMEnv(); enableLLM(); resetAIState(); seedBudget();
  setFetch(smartFetch(okResp(CONTENT_JSON, USAGE), okResp(SCORE_JSON, USAGE)));
  await summarize(makeArticle({ id: 'pollute' }), makeCtx());
  const ok = prodFiles.every((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : null) === prodMtime[f]);
  check('G1 data/sources.json 与 data/state/* 未被本测试修改', ok);
  const aiFiles = fs.readdirSync(TMP).sort();
  check('G1 ai_budget.json / ai_receipts.jsonl 仅落隔离目录', aiFiles.includes('ai_budget.json') && aiFiles.includes('ai_receipts.jsonl'), aiFiles.join(','));
  check('G1 生产 data/state 未新增 ai_* 文件', !fs.existsSync(path.join(ROOT, 'data', 'state', 'ai_budget.json')) && !fs.existsSync(path.join(ROOT, 'data', 'state', 'ai_receipts.jsonl')));
}

restoreFetch();
console.log(`\n==== ai-score.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

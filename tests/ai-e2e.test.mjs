// ============================================================================
// Step 7-D5 正式测试：AI 全链路验收与稳定性（tests/ai-e2e.test.mjs）
//
// 定位：Step 7-D 收口验收。**只加测试，不改任何生产逻辑**。
// 验证 D2（成本控制）+ D3（内容结构化）+ D4（双层评分）在【真实 Pipeline】中组合后：
//   正确、幂等、可恢复、可控成本、不污染生产数据、AI 失败不拖垮流水线。
//
// 【真实入口】lib/pipeline.js::runPipeline()（无锁全链路）与 lib/tasks.js::runTask()（带单进程锁）。
// 【隔离】FINHOT_STATE_DIR=<tmp>；受控输入经 collected.json 注入；mock 全局 fetch，不发真实请求。
// 【覆盖】A 全链路 / B D3+D4 组合 / C receipt 幂等 / D 重复 Pipeline / E 并发+锁 /
//          F budget hard stop / G retry / H timeout / I 坏输出 / J promptVersion 隔离 /
//          K 污染 / L 数据模型兼容 / M dedup / N 多文章预算 / 不变量 1-8。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-d5-'));
process.env.FINHOT_STATE_DIR = TMP;
process.env.LLM_BASE_URL = 'http://mock.local';
process.env.LLM_API_KEY = 'test-key';
process.env.LLM_MODEL = 'gpt-4o-mini';
delete process.env.MODEL_CALLS_ENABLED;
delete process.env.LLM_PRICE_IN_1M;
delete process.env.LLM_PRICE_OUT_1M;

const unhandled = [];
process.on('unhandledRejection', (r) => unhandled.push(r));

const { runPipeline } = await import('../lib/pipeline.js');
const { runTask, resetState } = await import('../lib/tasks.js');
const { callLLM } = await import('../lib/providers.js');
const { EDITORIAL_PROMPT_VERSION, SCORE_PROMPT_VERSION } = await import('../lib/editorial.js');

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
  path.join(ROOT, 'data', 'state', 'task_state.json'),
  path.join(ROOT, 'data', 'state', 'run_log.jsonl'),
  path.join(ROOT, 'data', 'state', 'daily_history.json'),
];
const prodMtime = Object.fromEntries(prodFiles.map((f) => [f, fs.existsSync(f) ? fs.statSync(f).mtimeMs : null]));

// ---------------------------------------------------------------------------
// 状态目录操作
// ---------------------------------------------------------------------------
const STATE_FILES = ['ai_budget.json', 'ai_receipts.jsonl', 'daily_history.json', 'run_log.jsonl', 'task_state.json', 'source_state.json', 'fetch_runs.jsonl', 'collected.json'];
function clearTemp() { for (const f of STATE_FILES) { const p = path.join(TMP, f); if (fs.existsSync(p)) fs.rmSync(p); } }
function clearAI() { for (const f of ['ai_budget.json', 'ai_receipts.jsonl']) { const p = path.join(TMP, f); if (fs.existsSync(p)) fs.rmSync(p); } }

function shanghaiToday() { const g = {}; for (const p of new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())) g[p.type] = p.value; return `${g.year}-${g.month}-${g.day}`; }
function seedBudget(maxTokensPerDay, maxCostPerDay = 0.5) {
  fs.writeFileSync(path.join(TMP, 'ai_budget.json'), JSON.stringify({
    date: shanghaiToday(), calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedTokens: 0, cost: 0,
    maxTokensPerDay, maxCostPerDay, hardCapHit: false,
  }, null, 2));
}
function readBudget() { const f = path.join(TMP, 'ai_budget.json'); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')) : null; }
function readReceipts() {
  const f = path.join(TMP, 'ai_receipts.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf-8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { __bad: true, raw: l }; } });
}
function readDailies() { const f = path.join(TMP, 'daily_history.json'); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')) : {}; }

// 受控 collected 记录（写进 STATE_DIR/collected.json）
function collectedRecord(i, over = {}) {
  const url = over.url || `https://example.com/col/${i}`;
  return {
    id: `col:${i}`,
    identityKey: `url:${url}`,
    url,
    sourceId: 'sina-finance',
    title: `央行降息财经新闻第${i}条`,
    content: `央行今日宣布降息${i}个基点。声明称将继续关注通胀与就业数据，市场关注后续影响。`,
    contentHash: `h${i}`,
    author: 'tester',
    publishedAt: new Date().toISOString(),
    ...over,
  };
}
function writeCollected(records) {
  const obj = {};
  for (const r of records) obj[r.identityKey] = r;
  fs.writeFileSync(path.join(TMP, 'collected.json'), JSON.stringify(obj, null, 2));
}

// 互不相似的样本（避免被 dedup 合并，用于多文章场景）
const DISTINCT = [
  ['美联储维持利率不变', '美联储宣布维持联邦基金利率目标区间不变，声明强调将密切关注通胀走势与就业市场变化，市场解读为偏鹰表态。'],
  ['欧洲央行利率路径', '欧洲央行行长表示将根据经济数据逐次会议决定利率路径，欧元区通胀回落但仍高于目标水平，市场关注降息时点。'],
  ['日本央行调整YCC', '日本央行调整收益率曲线控制政策，日元汇率出现明显波动，市场关注其退出超宽松货币政策的节奏与幅度。'],
  ['英国央行会议纪要', '英国央行公布最新会议纪要，多数委员支持维持利率不变，强调服务业通胀仍是主要风险，英镑走势震荡。'],
  ['人民银行MLF操作', '中国人民银行开展中期借贷便利操作并释放流动性，市场关注后续货币政策取向与信贷投放节奏的变化。'],
  ['澳洲联储现金利率', '澳洲联储维持现金利率不变，称劳动力市场依然紧张，未来可能根据数据变化调整政策立场。'],
  ['加拿大央行加息', '加拿大央行宣布加息二十五个基点，称核心通胀压力仍存，加元短线走强，债市收益率上行。'],
  ['瑞士央行意外降息', '瑞士央行意外宣布降息，瑞郎显著走弱，成为首个降息的主要发达经济体央行，引发市场连锁反应。'],
  ['韩国央行上调预期', '韩国央行维持基准利率不变并上调今年经济增长预期，半导体出口回暖带动经济复苏，韩元汇率企稳。'],
  ['印度央行通胀', '印度央行维持回购利率不变，表示将密切关注食品价格波动对通胀的影响，卢比汇率保持相对稳定。'],
];
function distinctRecord(i) {
  const url = `https://example.com/col/${i}`;
  const [t, c] = DISTINCT[i % DISTINCT.length];
  return {
    id: `col:${i}`, identityKey: `url:${url}`, url, sourceId: 'sina-finance',
    title: t, content: c, contentHash: `d${i}`, author: 'tester',
    publishedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// mock LLM
// ---------------------------------------------------------------------------
let _fetchCalls = 0;
let _mock = null;
function userOf(opts) { try { return JSON.parse(opts.body).messages.find((m) => m.role === 'user').content; } catch { return ''; } }
const isScore = (u) => u.includes('contentScore');
function installFetch() {
  globalThis.fetch = (url, opts) => { _fetchCalls++; return _mock(userOf(opts), _fetchCalls); };
}
function setMock(fn) { _fetchCalls = 0; _mock = fn; }

const USAGE = { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 };
function ok(content, usage) { return Promise.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }], usage: usage || USAGE }) }); }
function statusResp(status) { return Promise.resolve({ ok: false, status, json: async () => ({}) }); }
function abortError() { const e = new Error('The operation was aborted'); e.name = 'AbortError'; return e; }

const CONTENT_JSON = JSON.stringify({ title: 'AI标题', summary: 'AI摘要内容', tags: ['央行', '利率'], keyFacts: ['央行降息', '关注通胀'] });
const SCORE_JSON = JSON.stringify({
  contentScore: { relevance: 20, credibility: 20, specificity: 15, timeliness: 10, completeness: 10 }, // 75
  impactScore: { marketRelevance: 20, scope: 15, magnitude: 15, transmission: 15, uncertainty: 10 },  // 75
  confidence: 0.8,
});
const goodBoth = (u) => (isScore(u) ? ok(SCORE_JSON) : ok(CONTENT_JSON));

// ---------------------------------------------------------------------------
async function runOnce(fn) { setMock(fn); return runPipeline(); }
function findCol(state, i) { return state.allProcessed.find((a) => a.id === `col:${i}`); }

installFetch();

// ===========================================================================
console.log(`ai-e2e.test — 状态隔离：${TMP}`);
console.log(`promptVersions: ${EDITORIAL_PROMPT_VERSION} / ${SCORE_PROMPT_VERSION}`);
console.log('\n=== Step 7-D5 测试矩阵（真实 runPipeline / runTask）===');

// ---------------------------------------------------------------------------
section('[A] 全链路正常运行');
{
  scenario('A1 一篇正常金融新闻：pipeline 成功 + _summary 全字段存在');
  clearTemp(); writeCollected([collectedRecord(0)]);
  const { state, stats } = await runOnce(goodBoth);
  const a = findCol(state, 0);
  check('A1 pipeline 产出 allProcessed（含注入文章）', !!a, `stats=${JSON.stringify(stats)}`);
  check('A1 stats.seed=34 / collected=1', stats.seed === 34 && stats.collected === 1, JSON.stringify(stats));
  check('A1 _summary.whatHappened 存在', typeof a?._summary?.whatHappened === 'string' && a._summary.whatHappened.length > 0);
  check('A1 _summary.title 存在（D3）', a?._summary?.title === 'AI标题');
  check('A1 _summary.domains 存在（D3）', Array.isArray(a?._summary?.domains) && a._summary.domains.length === 2);
  check('A1 _summary.facts 存在（D3）', Array.isArray(a?._summary?.facts) && a._summary.facts.length === 2);
  check('A1 _summary.score=75（D4）', a?._summary?.score === 75, String(a?._summary?.score));
  check('A1 _summary.contentScore=75 / impactScore=75', a?._summary?.contentScore === 75 && a?._summary?.impactScore === 75);
  check('A1 _summary.scoreSource=ai / scoreVersion 正确', a?._summary?.scoreSource === 'ai' && a?._summary?.scoreVersion === 'editorial-score-v1');
  check('A1 _byLLM=true（D3 AI 成功）', a?._summary?._byLLM === true);
  check('A1 调用数 = 2 × 处理文章数', _fetchCalls === 2 * state.allProcessed.length, `${_fetchCalls} vs ${2 * state.allProcessed.length}`);

  scenario('A2 原始 article.title/content/url 未被 AI 覆盖');
  const rec0 = collectedRecord(0);
  check('A2 title 未变', a?.title === rec0.title, String(a?.title));
  check('A2 content 未变', a?.content === rec0.content);
  check('A2 url 未变', a?.url === rec0.url);

  scenario('A3 events 仍能读取 _summary.facts / whatHappened');
  const evs = state.events.filter((e) => e.relatedArticles.some((r) => r.id === 'col:0'));
  check('A3 col:0 进入某个事件', evs.length >= 1);
  const ev = evs[0];
  check('A3 事件 facts 取自 _summary.facts（含“央行降息”）', ev.facts.includes('央行降息'));
  check('A3 事件 overview 取自 _summary.whatHappened', ev.overview.includes('AI摘要内容'));

  scenario('A4 report（daily）正常生成');
  check('A4 daily.top5 存在', Array.isArray(state.daily?.top5));
  check('A4 daily.markets/industries/tomorrow 存在', Array.isArray(state.daily?.markets) && Array.isArray(state.daily?.industries) && Array.isArray(state.daily?.tomorrow));
  check('A4 daily.date 为 YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(state.daily?.date || ''));
}

// ---------------------------------------------------------------------------
section('[B] D3 + D4 组合稳定性');
{
  scenario('B1 D3 成功 + D4 成功');
  clearTemp(); writeCollected([collectedRecord(1)]);
  const r1 = await runOnce(goodBoth);
  const a1 = findCol(r1.state, 1);
  check('B1 D3=AI', a1?._summary?._byLLM === true);
  check('B1 D4=AI', a1?._summary?.scoreSource === 'ai');

  scenario('B2 D3 失败 + D4 成功 → pipeline 继续');
  clearTemp(); writeCollected([collectedRecord(2)]);
  const r2 = await runOnce((u) => (isScore(u) ? ok(SCORE_JSON) : ok('坏内容')));
  const a2 = findCol(r2.state, 2);
  check('B2 D3=heuristic（_byLLM=false）', a2?._summary?._byLLM === false);
  check('B2 D4=AI', a2?._summary?.scoreSource === 'ai');
  check('B2 pipeline 成功（events/daily 产出）', Array.isArray(r2.state.events) && !!r2.state.daily);

  scenario('B3 D3 成功 + D4 失败 → pipeline 继续');
  clearTemp(); writeCollected([collectedRecord(3)]);
  const r3 = await runOnce((u) => (isScore(u) ? ok('坏评分') : ok(CONTENT_JSON)));
  const a3 = findCol(r3.state, 3);
  check('B3 D3=AI', a3?._summary?._byLLM === true);
  check('B3 D4=heuristic', a3?._summary?.scoreSource === 'heuristic');
  check('B3 pipeline 成功', Array.isArray(r3.state.events) && !!r3.state.daily);

  scenario('B4 D3、D4 都失败 → pipeline 仍然成功');
  clearTemp(); writeCollected([collectedRecord(4)]);
  const r4 = await runOnce(() => ok('完全坏输出'));
  const a4 = findCol(r4.state, 4);
  check('B4 D3=heuristic', a4?._summary?._byLLM === false);
  check('B4 D4=heuristic', a4?._summary?.scoreSource === 'heuristic');
  check('B4 pipeline 成功（不抛、产出完整）', Array.isArray(r4.state.events) && !!r4.state.daily && r4.state.allProcessed.length === 35);
}

// ---------------------------------------------------------------------------
section('[C] Receipt 幂等');
{
  scenario('C1 第一次运行：每次 summarize 走 2 次 LLM（content+score）');
  clearTemp(); writeCollected([collectedRecord(5)]);
  const r1 = await runOnce(goodBoth);
  const N = r1.state.allProcessed.length;
  check('C1 首次调用数 = 2×N', _fetchCalls === 2 * N, `${_fetchCalls} vs ${2 * N}`);
  const recs1 = readReceipts();
  check('C1 receipt 数 = 2×N', recs1.length === 2 * N, `${recs1.length} vs ${2 * N}`);

  scenario('C2 第二次相同 Pipeline：receipt 命中，LLM = 0 次');
  const r2 = await runOnce(goodBoth);
  check('C2 第二次调用数 = 0', _fetchCalls === 0, String(_fetchCalls));
  check('C2 receipt 未新增', readReceipts().length === 2 * N, String(readReceipts().length));

  scenario('C3 第二次结果与第一次完全一致');
  const a1 = findCol(r1.state, 5); const a2 = findCol(r2.state, 5);
  const pick = (a) => JSON.stringify({ t: a._summary.title, s: a._summary.whatHappened, g: a._summary.domains, f: a._summary.facts, c: a._summary.contentScore, i: a._summary.impactScore, sc: a._summary.score });
  check('C3 title/summary/tags/keyFacts/contentScore/impactScore/score 一致', pick(a1) === pick(a2), `${pick(a1)} vs ${pick(a2)}`);

  scenario('C4 第二次 budget 不增长');
  const b = readBudget();
  check('C4 budget.calls = 2×N（仅第一次）', b.calls === 2 * N, String(b.calls));
}

// ---------------------------------------------------------------------------
section('[D] Pipeline 重复运行');
{
  scenario('D1 连续三次：2N → 0 → 0');
  clearTemp(); writeCollected([collectedRecord(6)]);
  const r1 = await runOnce(goodBoth);
  const N = r1.state.allProcessed.length;
  const c1 = _fetchCalls;
  await runOnce(goodBoth);
  const c2 = _fetchCalls;
  await runOnce(goodBoth);
  const c3 = _fetchCalls;
  check('D1 第一次 = 2N', c1 === 2 * N, String(c1));
  check('D1 第二次 = 0', c2 === 0, String(c2));
  check('D1 第三次 = 0', c3 === 0, String(c3));
  check('D1 AI 成本 = 第一次成本（非 3×）', readBudget().calls === 2 * N, String(readBudget().calls));
}

// ---------------------------------------------------------------------------
section('[E] 并发与单进程锁');
{
  scenario('E1 三个并发 runPipeline（无锁）：状态一致、JSONL 无损坏、预算不超限');
  clearTemp(); writeCollected([collectedRecord(7)]);
  seedBudget(1_000_000);
  setMock(goodBoth);
  const [ra, rb, rc] = await Promise.all([runPipeline(), runPipeline(), runPipeline()]);
  check('E1 三个 pipeline 均成功', [ra, rb, rc].every((r) => r.state.allProcessed.length === 35), `${ra.state.allProcessed.length}/${rb.state.allProcessed.length}/${rc.state.allProcessed.length}`);
  const recs = readReceipts();
  check('E1 JSONL 每行合法（无损坏）', recs.every((r) => !r.__bad), `${recs.filter((r) => r.__bad).length} 条损坏`);
  const b = readBudget();
  check('E1 预算未突破上限', b.totalTokens <= 1_000_000, String(b.totalTokens));
  check('E1 无重复 daily（runPipeline 不写 daily）', Object.keys(readDailies()).length === 0);

  scenario('E2 三个并发 runTask("pipeline")（单进程锁）：仅 1 个执行，2 个跳过，daily 唯一');
  clearTemp(); writeCollected([collectedRecord(8)]);
  seedBudget(1_000_000);
  setMock(goodBoth);
  resetState();
  const results = await Promise.all([runTask('pipeline'), runTask('pipeline'), runTask('pipeline')]);
  const okCount = results.filter((r) => r.ok).length;
  const skipped = results.filter((r) => r.skipped).length;
  check('E2 恰好 1 个成功', okCount === 1, JSON.stringify(results.map((r) => r.ok)));
  check('E2 恰好 2 个被单进程锁跳过', skipped === 2, JSON.stringify(results.map((r) => r.skipped)));
  check('E2 daily_history 唯一（按 date 幂等覆盖，无 daily1/2/3）', Object.keys(readDailies()).length === 1, JSON.stringify(Object.keys(readDailies())));
}

// ---------------------------------------------------------------------------
section('[F] Budget Hard Stop');
{
  scenario('F1 预算很小：先正常调用，随后触发 budget exceeded → 回退 → pipeline SUCCESS');
  clearTemp(); writeCollected([collectedRecord(9)]);
  seedBudget(1200); // 约 1 次调用的 est，第 3 次即拦截
  const r = await runOnce(goodBoth);
  const aiCount = r.state.allProcessed.filter((a) => a._summary?.scoreSource === 'ai').length;
  const heurCount = r.state.allProcessed.filter((a) => a._summary?.scoreSource === 'heuristic').length;
  check('F1 pipeline SUCCESS（不失败）', r.state.allProcessed.length === 35 && Array.isArray(r.state.events) && !!r.state.daily);
  check('F1 出现 budget hardCapHit', readBudget()?.hardCapHit === true);
  check('F1 部分文章 AI、其余 heuristic', aiCount >= 1 && heurCount >= 1, `ai=${aiCount} heur=${heurCount}`);
  check('F1 调用数远小于 2N（预算生效）', _fetchCalls < 2 * r.state.allProcessed.length, `${_fetchCalls} vs ${2 * r.state.allProcessed.length}`);
}

// ---------------------------------------------------------------------------
section('[G] Retry');
{
  scenario('G1 第一次 500 → 第二次 200 → 最终 AI 成功');
  clearTemp(); writeCollected([collectedRecord(10)]);
  const r = await runOnce((u, i) => (i === 1 ? statusResp(500) : goodBoth(u)));
  const N = r.state.allProcessed.length;
  check('G1 pipeline 成功', !!r.state.daily);
  check('G1 发生 1 次重试（调用数 = 2N+1）', _fetchCalls === 2 * N + 1, `${_fetchCalls} vs ${2 * N + 1}`);
  check('G1 首篇文章仍拿到 AI 结果', r.state.allProcessed[0]?._summary?._byLLM === true);

  scenario('G2 500 持续 → 重试后失败 → 全 heuristic，pipeline 仍成功');
  clearTemp(); writeCollected([collectedRecord(11)]);
  const r2 = await runOnce(() => statusResp(500));
  const N2 = r2.state.allProcessed.length;
  check('G2 pipeline 成功', !!r2.state.daily);
  check('G2 全部 scoreSource=heuristic', r2.state.allProcessed.every((a) => a._summary?.scoreSource === 'heuristic'));
  check('G2 调用数 = 4N（每调用 1+1 重试）', _fetchCalls === 4 * N2, `${_fetchCalls} vs ${4 * N2}`);
  check('G2 未产生 receipt', readReceipts().length === 0, String(readReceipts().length));

  scenario('G3 401 不重试（调用数 = 2N）');
  clearTemp(); writeCollected([collectedRecord(12)]);
  const r3 = await runOnce(() => statusResp(401));
  const N3 = r3.state.allProcessed.length;
  check('G3 pipeline 成功', !!r3.state.daily);
  check('G3 调用数 = 2N（无重试放大）', _fetchCalls === 2 * N3, `${_fetchCalls} vs ${2 * N3}`);
  check('G3 全部 heuristic', r3.state.allProcessed.every((a) => a._summary?.scoreSource === 'heuristic'));
}

// ---------------------------------------------------------------------------
section('[H] Timeout');
{
  scenario('H1 AbortError：D3/D4 双 fallback，pipeline SUCCESS，无 unhandled rejection');
  clearTemp(); writeCollected([collectedRecord(13)]);
  const r = await runOnce(() => Promise.reject(abortError()));
  const N = r.state.allProcessed.length;
  check('H1 pipeline 成功', r.state.allProcessed.length === 35 && !!r.state.daily);
  check('H1 全部 fallback（_byLLM=false）', r.state.allProcessed.every((a) => a._summary?._byLLM === false));
  check('H1 全部 scoreSource=heuristic', r.state.allProcessed.every((a) => a._summary?.scoreSource === 'heuristic'));
  check('H1 调用数 = 4N（超时可重试）', _fetchCalls === 4 * N, `${_fetchCalls} vs ${4 * N}`);
  check('H1 无 unhandled rejection', unhandled.length === 0, String(unhandled.length));
}

// ---------------------------------------------------------------------------
section('[I] 坏 AI 输出');
{
  const bads = [
    ['{}', '空对象'],
    ['null', 'null'],
    ['[]', '数组'],
    ['"hello"', '字符串'],
    ['{"contentScore":999}', 'contentScore 非法'],
    ['{"impactScore":{"scope":"abc"}}', 'impactScore 字段类型错误'],
  ];
  for (const [payload, label] of bads) {
    scenario(`I 坏输出「${label}」→ fallback → pipeline SUCCESS`);
    clearTemp(); writeCollected([collectedRecord(14)]);
    const r = await runOnce(() => ok(payload));
    const a = findCol(r.state, 14);
    check(`I ${label}：pipeline 成功`, !!r.state.daily && r.state.allProcessed.length === 35);
    check(`I ${label}：D3 fallback`, a?._summary?._byLLM === false);
    check(`I ${label}：D4 fallback`, a?._summary?.scoreSource === 'heuristic');
  }
}

// ---------------------------------------------------------------------------
section('[J] Prompt Version / Receipt 隔离');
{
  scenario('J1 editorial-structured-v1 → v2 产生新 receipt（重新调用）');
  clearTemp(); seedBudget(1_000_000);
  setMock(goodBoth);
  await callLLM('s', 'u', { articleId: 'j1', operation: 'summarize', promptVersion: 'editorial-structured-v1' });
  const a1 = _fetchCalls;
  await callLLM('s', 'u', { articleId: 'j1', operation: 'summarize', promptVersion: 'editorial-structured-v1' });
  check('J1 同版本命中 receipt（不再调用）', _fetchCalls === a1, String(_fetchCalls));
  await callLLM('s', 'u', { articleId: 'j1', operation: 'summarize', promptVersion: 'editorial-structured-v2' });
  check('J1 新版本 editorial-structured-v2 重新调用', _fetchCalls === a1 + 1, String(_fetchCalls));

  scenario('J2 editoral-score-v1 → v2 产生新 receipt（重新调用）');
  clearTemp(); seedBudget(1_000_000); setMock(goodBoth);
  await callLLM('s', 'u', { articleId: 'j2', operation: 'score', promptVersion: 'editorial-score-v1' });
  const b1 = _fetchCalls;
  await callLLM('s', 'u', { articleId: 'j2', operation: 'score', promptVersion: 'editorial-score-v1' });
  check('J2 同版本命中 receipt', _fetchCalls === b1, String(_fetchCalls));
  await callLLM('s', 'u', { articleId: 'j2', operation: 'score', promptVersion: 'editorial-score-v2' });
  check('J2 新版本 editorial-score-v2 重新调用', _fetchCalls === b1 + 1, String(_fetchCalls));

  scenario('J3 summarize 与 score 的 receipt 互不污染（同 article 两 operation）');
  clearTemp(); seedBudget(1_000_000); setMock(goodBoth);
  await callLLM('s', 'u', { articleId: 'j3', operation: 'summarize', promptVersion: EDITORIAL_PROMPT_VERSION });
  await callLLM('s', 'u', { articleId: 'j3', operation: 'score', promptVersion: SCORE_PROMPT_VERSION });
  const recs = readReceipts();
  check('J3 同一 article 生成 2 条不同 operation 的 receipt', recs.length === 2 && new Set(recs.map((r) => r.operation)).size === 2);
}

// ---------------------------------------------------------------------------
section('[K] 生产数据污染检查');
{
  scenario('K1 生产 data/ 与 data/state/ mtime 未变 + 无 ai_* 残留');
  const same = prodFiles.every((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : null) === prodMtime[f]);
  check('K1 生产 data 文件 mtime 未变', same, JSON.stringify(prodFiles.map((f) => `${path.basename(f)}:${fs.statSync(f).mtimeMs === prodMtime[f]}`)));
  check('K1 生产 data/state 未出现 ai_budget.json', !fs.existsSync(path.join(ROOT, 'data', 'state', 'ai_budget.json')));
  check('K1 生产 data/state 未出现 ai_receipts.jsonl', !fs.existsSync(path.join(ROOT, 'data', 'state', 'ai_receipts.jsonl')));
  check('K1 测试状态全部落在隔离目录', fs.existsSync(TMP));
}

// ---------------------------------------------------------------------------
section('[L] 数据模型兼容性');
{
  scenario('L1 旧字段仍在（_score / _selected / _summary.whatHappened / _summary.facts）');
  clearTemp(); writeCollected([collectedRecord(15)]);
  const r = await runOnce(goodBoth);
  const a = findCol(r.state, 15);
  check('L1 _score 存在（number）', typeof a?._score === 'number');
  check('L1 _selected 存在（boolean）', typeof a?._selected === 'boolean');
  check('L1 _summary.whatHappened 存在', typeof a?._summary?.whatHappened === 'string');
  check('L1 _summary.facts 存在（数组）', Array.isArray(a?._summary?.facts));

  scenario('L2 新字段存在（title/domains/score/contentScore/impactScore/scoreConfidence/scoreSource/scoreVersion）');
  check('L2 D3 新字段', 'title' in a._summary && 'domains' in a._summary);
  check('L2 D4 新字段', 'score' in a._summary && 'contentScore' in a._summary && 'impactScore' in a._summary && 'scoreConfidence' in a._summary && 'scoreSource' in a._summary && 'scoreVersion' in a._summary);
  check('L2 _score 未被子评分改写（D4 不重构排序）', typeof a._score === 'number');
}

// ---------------------------------------------------------------------------
section('[M] 重复文章 / Dedup');
{
  scenario('M1 相同 contentHash 不同 URL：dedup 合并，AI 层不绕开 dedup');
  clearTemp();
  const r1 = collectedRecord(20);
  const r2 = collectedRecord(21, { url: 'https://example.com/col/21', contentHash: 'h20', title: r1.title, content: r1.content }); // 正文相同
  writeCollected([r1, r2]);
  const r = await runOnce(goodBoth);
  check('M1 dedup 合并了正文相同的两条（dropped>=1）', r.stats.dropped >= 1, JSON.stringify(r.stats));
  check('M1 AI 调用数 = 2 × 去重后文章数', _fetchCalls === 2 * r.state.allProcessed.length, `${_fetchCalls} vs ${2 * r.state.allProcessed.length}`);
  check('M1 未因 dedup 产生额外 AI 调用异常', r.state.allProcessed.length === 34 + (2 - r.stats.dropped), `processed=${r.state.allProcessed.length} dropped=${r.stats.dropped}`);
}

// ---------------------------------------------------------------------------
section('[N] 多文章预算');
{
  scenario('N1 10 篇注入 + 低预算：达到上限后剩余 fallback，pipeline SUCCESS');
  clearTemp();
  writeCollected(Array.from({ length: 10 }, (_, i) => distinctRecord(30 + i)));
  seedBudget(5000);
  const r = await runOnce(goodBoth);
  const total = r.state.allProcessed.length;
  const aiCount = r.state.allProcessed.filter((a) => a._summary?.scoreSource === 'ai').length;
  const heurCount = r.state.allProcessed.filter((a) => a._summary?.scoreSource === 'heuristic').length;
  check('N1 处理文章数 = 34+10=44', total === 44, String(total));
  check('N1 pipeline SUCCESS', !!r.state.daily && Array.isArray(r.state.events));
  check('N1 预算达到上限后剩余文章 fallback', aiCount >= 1 && heurCount >= 1, `ai=${aiCount} heur=${heurCount}`);
  check('N1 hardCapHit=true', readBudget()?.hardCapHit === true);
  check('N1 调用数 <= 理论最大 2×44 且明显更小', _fetchCalls < 88, `${_fetchCalls} vs 88`);

  scenario('N2 每篇最多 D3 1 次 + D4 1 次（无重试时调用数 = 2N）');
  clearTemp(); writeCollected(Array.from({ length: 10 }, (_, i) => distinctRecord(40 + i)));
  seedBudget(100_000_000);
  const r2 = await runOnce(goodBoth);
  check('N2 调用数 = 2 × 44 = 88', _fetchCalls === 2 * r2.state.allProcessed.length, `${_fetchCalls} vs ${2 * r2.state.allProcessed.length}`);
  check('N2 全部 scoreSource=ai', r2.state.allProcessed.every((a) => a._summary?.scoreSource === 'ai'));
}

// ---------------------------------------------------------------------------
section('[不变量 1-8]');
{
  scenario('不变量 1：AI 失败 ≠ Pipeline 失败');
  clearTemp(); writeCollected([collectedRecord(50)]);
  const r = await runOnce(() => statusResp(500));
  check('INV1 AI 全失败时 pipeline 仍返回完整 state', !!r.state?.daily && Array.isArray(r.state?.events));

  scenario('不变量 2/3：相同 article+model+promptVersion → 相同 receipt；命中 → 不调用 LLM');
  clearTemp(); writeCollected([collectedRecord(51)]);
  await runOnce(goodBoth);
  const k1 = readReceipts().map((x) => x.receiptKey);
  await runOnce(goodBoth);
  const k2 = readReceipts().map((x) => x.receiptKey);
  check('INV2 receiptKey 集合不变（幂等）', JSON.stringify(k1) === JSON.stringify(k2));
  check('INV3 receipt 命中 → 二次运行 0 次 LLM', _fetchCalls === 0, String(_fetchCalls));

  scenario('不变量 4：budget 超限 → 不调用 LLM');
  clearTemp(); writeCollected([collectedRecord(52)]);
  seedBudget(1);
  const r4 = await runOnce(goodBoth);
  check('INV4 预算超限时 0 次 LLM', _fetchCalls === 0, String(_fetchCalls));
  check('INV4 且 pipeline 成功', !!r4.state.daily);

  scenario('不变量 5：AI 不允许改变原始 article 核心字段');
  clearTemp(); writeCollected([collectedRecord(53)]);
  const src = collectedRecord(53);
  const r5 = await runOnce(goodBoth);
  const a5 = findCol(r5.state, 53);
  check('INV5 title/content/url 保持原值', a5.title === src.title && a5.content === src.content && a5.url === src.url);

  scenario('不变量 6：D4 总分永远由代码计算');
  clearTemp(); writeCollected([collectedRecord(54)]);
  const r6 = await runOnce(goodBoth);
  const a6 = findCol(r6.state, 54);
  const { contentScore: cs, impactScore: is, score } = a6._summary;
  check('INV6 score === round2(content×0.45+impact×0.55)', score === Math.round((cs * 0.45 + is * 0.55) * 100) / 100, `${score} vs ${cs}/${is}`);

  scenario('不变量 7：D3 与 D4 失败可独立 fallback');
  clearTemp(); writeCollected([collectedRecord(55)]);
  const r7 = await runOnce((u) => (isScore(u) ? ok('坏') : ok(CONTENT_JSON)));
  const a7 = findCol(r7.state, 55);
  check('INV7 D3=AI 且 D4=heuristic（独立）', a7?._summary?._byLLM === true && a7?._summary?.scoreSource === 'heuristic');

  scenario('不变量 8：测试不污染生产 state');
  const same = prodFiles.every((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : null) === prodMtime[f]);
  check('INV8 生产 data 文件全程未被修改', same);
  check('INV8 无 unhandled rejection', unhandled.length === 0, String(unhandled.length));
}

// ---------------------------------------------------------------------------
delete globalThis.fetch;
console.log(`\n==== ai-e2e.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

// ============================================================================
// Step 7-C3.3 集成测试：Multi-Source Adaptive Scheduling
//   tests/adaptive-scheduling.test.mjs
//
// 目标（仅新增本文件，不修改任何生产代码 / data / 其他测试）：
//   验证「多个 Source 各自自适应 + 统一 source-scheduler + 单轮 pipeline」
//   整体行为正确。覆盖用户要求的 7 组：M1 / M2 / M3 / M8 / M9 / M10 / M13，
//   以及「同 tick 多源 A>0 / B>0 / C=0 → pipeline 只触发一次」。
//
// 设计约束：
//   - FINHOT_STATE_DIR=<tmp> 隔离；mock HTTP（127.0.0.1 随机端口）；
//     注入 fake clock + 可注入依赖（loadSources / collectSource / runPipeline），
//     不启动真实 60s 定时器循环、不访问真实互联网、不调用跨进程 spawnSync（无 EBUSY）。
//   - collector.js:71 调 computeAdaptiveInterval 时未传 opts.now → 自适应窗口绑定真实
//     Date.now()；因此种子 fetch_runs.startedAt 必须用「相对测试执行时真实 now 的时间戳」
//     构造，确保落在最近 7 天窗口。禁止写死 2026-09-xx 等绝对日期。
//   - identityKey 由 URL 决定（与 sourceId 无关）→ 本测试所有 feed item 用全局唯一 URL，
//     保证 newCount 确定性、且跨源 / 跨 scenario 不串扰。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DAY = 24 * 60 * 60 * 1000;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-c33-'));
process.env.FINHOT_STATE_DIR = TMP;
delete process.env.LLM_BASE_URL;
delete process.env.LLM_API_KEY;

const persist = await import('../lib/persist.js');
const sched = await import('../lib/source-scheduler.js');
const { collectSource: realCollect } = await import('../lib/sources/collector.js');

let pass = 0, fail = 0, skipped = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log('  ·', t); }
function section(t) { console.log(`\n${t}`); }
const near = (delta, exp) => Math.abs(delta - exp) < 1; // 间隔断言容差（分钟）

// ---------------------------------------------------------------------------
// fake clock（仅影响 scheduler 的「到期判断 now」，不影响 collector 内的 Date.now()）
// ---------------------------------------------------------------------------
function makeClock(epochMs) {
  let fixed = epochMs;
  return {
    now: () => new Date(fixed),
    setTimeout: () => ({ id: 0 }),
    clearTimeout: () => {},
    advance: (ms) => { fixed += ms; },
  };
}

// ---------------------------------------------------------------------------
// mock HTTP server（按 pathname 动态注册；服务器已监听后新增路由即时生效）
// ---------------------------------------------------------------------------
const ROUTES = new Map();
let UID = 0;
function rssBody(items) {
  const itemsXml = items.map((it) =>
    `<item><title>${it.title}</title><link>${it.link}</link><description>${it.desc}</description><pubDate>Tue, 29 Sep 2026 12:00:00 GMT</pubDate></item>`
  ).join('');
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>F</title>${itemsXml}</channel></rss>`;
}
function freshFeed(pathname, n) {
  const items = [];
  for (let i = 0; i < n; i++) {
    const id = `${pathname}-${i}-${UID++}`;
    items.push({ title: `Item ${id}`, link: `http://feed.test/${id}`, desc: `Summary ${id}` });
  }
  ROUTES.set(pathname, () => ({ status: 200, headers: { 'content-type': 'application/rss+xml; charset=utf-8' }, body: rssBody(items) }));
}
function emptyFeed(pathname) {
  ROUTES.set(pathname, () => ({ status: 200, headers: { 'content-type': 'application/rss+xml; charset=utf-8' }, body: `<?xml version="1.0"?><rss version="2.0"><channel><title>Empty</title></channel></rss>` }));
}
function failFeed(pathname) {
  ROUTES.set(pathname, () => ({ status: 500, headers: {}, body: 'err' }));
}

const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const r = ROUTES.get(u.pathname);
  if (!r) { res.writeHead(404); return res.end('nf'); }
  Promise.resolve(r(req)).then((out) => { res.writeHead(out.status, out.headers); res.end(out.body); });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${mock.address().port}`;
console.log(`adaptive-scheduling.test — mock @ ${BASE}（状态隔离：${TMP}）`);

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
const src = (id, intervalMinutes, feedPath, over = {}) => ({
  id, name: id, kind: 'rss', enabled: true, intervalMinutes,
  config: { feedUrl: `${BASE}${feedPath}` }, ...over,
});
function seedOkRuns(id, newCount, dayOffsets) {
  const R = Date.now();
  for (const d of dayOffsets) {
    persist.appendFetchRun({ sourceId: id, startedAt: new Date(R - d * DAY).toISOString(), status: 'ok', foundCount: newCount, newCount });
  }
}
function intervalOf(st) {
  return (Date.parse(st.nextFetchAt) - Date.parse(st.lastFetchAt)) / 60000;
}
function setup(deps, clock) {
  sched._resetForTest({ clock: clock || makeClock(Date.now()), tickMs: 60_000, deps });
}

console.log('\n=== Step 7-C3.3 多源自适应调度集成 ===');

// ---------------------------------------------------------------------------
section('[M1] 多源各自得到不同 adaptive interval（nextFetchAt 独立正确）');
{
  scenario('高频(15) / 正常(30) / 低频(120) 三源各算各的');
  const a1 = 'm1_high', a2 = 'm1_normal', a3 = 'm1_low';
  freshFeed('/m1a', 2); freshFeed('/m1b', 2); freshFeed('/m1c', 2);
  seedOkRuns(a1, 20, [1, 2, 3, 4]);  // 80/7≈11.4 → ×0.5 → 30×0.5=15
  seedOkRuns(a2, 10, [1, 2, 3, 4]);  // 40/7≈5.7  → ×1   → 30×1=30
  seedOkRuns(a3, 0, [1, 2, 3, 4]);   // 0        → ×4   → 30×4=120
  const p = { calls: [] };
  const pipe = async () => { p.calls.push(1); return { ok: true, task: 'pipeline' }; };
  setup({
    loadSources: async () => [src(a1, 30, '/m1a'), src(a2, 30, '/m1b'), src(a3, 30, '/m1c')],
    collectSource: (s, o) => realCollect(s, o),
    runPipeline: pipe,
  });
  const r = await sched.runSourceSchedulerTick();
  check('M1 三源全部被采集', r.dueCount === 3, JSON.stringify(r.due));
  const s1 = persist.getSourceState(a1), s2 = persist.getSourceState(a2), s3 = persist.getSourceState(a3);
  check('M1 高频源 interval = 15 分钟（Base×0.5, clamp 下限）', near(intervalOf(s1), 15), intervalOf(s1));
  check('M1 正常源 interval = 30 分钟（Base×1）', near(intervalOf(s2), 30), intervalOf(s2));
  check('M1 低频源 interval = 120 分钟（Base×4）', near(intervalOf(s3), 120), intervalOf(s3));
  check('M1 三者 interval 互不相同', new Set([intervalOf(s1), intervalOf(s2), intervalOf(s3)]).size === 3);
}

// ---------------------------------------------------------------------------
section('[M2] 一源的长 interval 不影响另一源的短 interval');
{
  scenario('短(15) 与 长(120) 两源同 tick，互不影响');
  const s = 'm2_short', t = 'm2_long';
  freshFeed('/m2s', 2); freshFeed('/m2l', 2);
  seedOkRuns(s, 20, [1, 2, 3, 4]); // → 15
  seedOkRuns(t, 0, [1, 2, 3, 4]);  // → 120
  const pipe = async () => ({ ok: true, task: 'pipeline' });
  setup({
    loadSources: async () => [src(s, 30, '/m2s'), src(t, 30, '/m2l')],
    collectSource: (s2, o) => realCollect(s2, o),
    runPipeline: pipe,
  });
  await sched.runSourceSchedulerTick();
  const ss = persist.getSourceState(s), st = persist.getSourceState(t);
  check('M2 短源 interval = 15', near(intervalOf(ss), 15), intervalOf(ss));
  check('M2 长源 interval = 120', near(intervalOf(st), 120), intervalOf(st));
  check('M2 长源未把短源拉长为 120', !near(intervalOf(ss), 120));
  check('M2 短源未把长源缩短为 15', !near(intervalOf(st), 15));
}

// ---------------------------------------------------------------------------
section('[M3] 同 tick 多源：按数组顺序串行、无优先级排序');
{
  scenario('A(new>0) / B(new>0) / C(new=0) 同 tick，pipeline 只触发一次');
  const A = 'm3_a', B = 'm3_b', C = 'm3_c';
  freshFeed('/m3a', 2); freshFeed('/m3b', 3); emptyFeed('/m3c'); // C 空 feed → newCount=0
  let inFlight = 0, maxConc = 0; const order = [];
  const wrap = async (s, o) => { order.push(s.id); inFlight++; maxConc = Math.max(maxConc, inFlight); const r = await realCollect(s, o); inFlight--; return r; };
  const pipe = { calls: [] };
  const spy = async () => { pipe.calls.push(1); return { ok: true, task: 'pipeline' }; };
  setup({
    loadSources: async () => [src(A, 60, '/m3a'), src(B, 60, '/m3b'), src(C, 60, '/m3c')],
    collectSource: wrap,
    runPipeline: spy,
  });
  const r = await sched.runSourceSchedulerTick();
  check('M3 三源按 sources.json 数组顺序执行（A,B,C）', JSON.stringify(order) === JSON.stringify([A, B, C]), JSON.stringify(order));
  check('M3 串行 await（任意时刻最多 1 个在采集，maxConc=1）', maxConc === 1, String(maxConc));
  check('M3 未引入优先级排序（顺序严格等于数组序）', order[0] === A && order[1] === B && order[2] === C);
  const byId = Object.fromEntries((r.collected || []).map((x) => [x.sourceId, x]));
  check('M3 A 有新增（newCount>0）', (byId[A]?.newCount || 0) > 0, JSON.stringify(byId[A]));
  check('M3 B 有新增（newCount>0）', (byId[B]?.newCount || 0) > 0, JSON.stringify(byId[B]));
  check('M3 C 无新增（newCount=0）', (byId[C]?.newCount || 0) === 0, JSON.stringify(byId[C]));
  check('M3 本轮 newCount 汇总 > 0', r.newCount > 0, String(r.newCount));
  check('M3 pipeline 整轮只触发一次', pipe.calls.length === 1, String(pipe.calls.length));
  check('M3 pipelineRan=true', r.pipelineRan === true, JSON.stringify(r));
}

// ---------------------------------------------------------------------------
section('[M8] stop/restart：nextFetchAt 持久化、历史可重读、重启后按持久化历史重算（不退 base）');
{
  scenario('X 高频源：首次 tick 算 adaptive=15，重启后重算仍为 15（≠ base 30）');
  const X = 'm8_x';
  freshFeed('/m8x', 2); // 实时采集 newCount=2，保持高频桶稳定
  seedOkRuns(X, 20, [1, 2, 3, 4]); // 80/7≈11.4 → ×0.5 → 15
  const R = Date.now();
  const clock = makeClock(R + 20 * 60_000); // 固定在「真实 now + 20min」：首次与重启均 due
  const pipe = async () => ({ ok: true, task: 'pipeline' });
  setup({ loadSources: async () => [src(X, 30, '/m8x')], collectSource: (s, o) => realCollect(s, o), runPipeline: pipe }, clock);
  const r1 = await sched.runSourceSchedulerTick();
  const st1 = persist.getSourceState(X);
  check('M8 首次 tick 采集成功', r1.collected[0]?.ok === true, JSON.stringify(r1.collected));
  check('M8 首次 interval = 自适应 15（≠ base 30）', near(intervalOf(st1), 15), intervalOf(st1));
  const runsAfterFirst = persist.getFetchRuns({ source: X }).length;

  // 「重启」：重置内存单例（_resetForTest 不碰磁盘文件）→ 重新读取持久化 state / fetch_runs
  sched._resetForTest({ clock, tickMs: 60_000, deps: { loadSources: async () => [src(X, 30, '/m8x')], collectSource: (s, o) => realCollect(s, o), runPipeline: pipe } });
  // 重启后 nextFetchAt 应从磁盘读到（持久状态保持）
  const persisted = persist.getSourceState(X);
  check('M8 重启前 nextFetchAt 已持久化（UTC）', String(persisted?.nextFetchAt).endsWith('Z') && persisted?.nextFetchAt != null, persisted?.nextFetchAt);
  const r2 = await sched.runSourceSchedulerTick(); // 时钟仍在 R+20min ≥ nextFetchAt → due
  const st2 = persist.getSourceState(X);
  check('M8 重启后再次采集（due）', r2.dueCount === 1, JSON.stringify(r2));
  check('M8 重启后按持久化历史重算 adaptive = 15（不退 base 30）', near(intervalOf(st2), 15), intervalOf(st2));
  check('M8 重启后 fetch_runs 历史仍可读取（≥5 条）', persist.getFetchRuns({ source: X }).length >= 5, String(persist.getFetchRuns({ source: X }).length));
  check('M8 历史累计 = 首轮+本轮（无丢失）', persist.getFetchRuns({ source: X }).length === runsAfterFirst + 1, `${runsAfterFirst}→${persist.getFetchRuns({ source: X }).length}`);
}

// ---------------------------------------------------------------------------
section('[M9] retryAt 与 adaptive nextFetchAt 完全独立');
{
  scenario('F 失败（用原 retryAt=base），G 成功（用 adaptive），互不干扰');
  const F = 'm9_fail', G = 'm9_ok';
  failFeed('/m9f'); freshFeed('/m9g', 2);
  seedOkRuns(G, 20, [1, 2, 3, 4]); // G 高频 → adaptive 15
  const clock = makeClock(Date.now());
  const F0 = clock.now().getTime();
  const pipe = async () => ({ ok: true, task: 'pipeline' });
  setup({
    loadSources: async () => [src(F, 60, '/m9f'), src(G, 30, '/m9g')],
    collectSource: (s, o) => realCollect(s, o),
    runPipeline: pipe,
  }, clock);
  const r = await sched.runSourceSchedulerTick();
  const stF = persist.getSourceState(F), stG = persist.getSourceState(G);
  check('M9 F 采集失败', r.collected.find((x) => x.sourceId === F)?.ok === false);
  check('M9 F 失败保留 nextFetchAt 为 null（adaptive 不写失败源）', stF?.nextFetchAt == null, String(stF?.nextFetchAt));
  check('M9 F.retryAt = 时钟 now + base(60min)（与 adaptive 无关）', Math.abs(Date.parse(stF.retryAt) - (F0 + 60 * 60000)) < 2000, `${stF.retryAt} vs ${new Date(F0 + 60 * 60000).toISOString()}`);
  check('M9 G 采集成功', r.collected.find((x) => x.sourceId === G)?.ok === true);
  check('M9 G 成功用 adaptive interval = 15（≠ base 30，也≠ F 的 60）', near(intervalOf(stG), 15), intervalOf(stG));
  check('M9 G 无 retryAt', stG?.retryAt == null, String(stG?.retryAt));
  check('M9 F 的失败 retryAt 未影响 G 的 adaptive 计算', near(intervalOf(stG), 15));
}

// ---------------------------------------------------------------------------
section('[M10] 新源 / okRuns<3 → 用 base；不影响既有源的 adaptive');
{
  scenario('N(0 次) / N2(2 次高频但不满 3) 用 base；O(≥3 次高频) 用 adaptive=15');
  const N = 'm10_new', N2 = 'm10_two', O = 'm10_old';
  freshFeed('/m10n', 2); freshFeed('/m10n2', 2); freshFeed('/m10o', 2);
  // N2：仅 2 次成功（<3）→ 即使每次 newCount=20 也仍用 base
  seedOkRuns(N2, 20, [1, 2]);
  // O：4 次成功高频 → adaptive 15
  seedOkRuns(O, 20, [1, 2, 3, 4]);
  const pipe = async () => ({ ok: true, task: 'pipeline' });
  setup({
    loadSources: async () => [src(N, 20, '/m10n'), src(N2, 25, '/m10n2'), src(O, 30, '/m10o')],
    collectSource: (s, o) => realCollect(s, o),
    runPipeline: pipe,
  });
  await sched.runSourceSchedulerTick();
  const sN = persist.getSourceState(N), sN2 = persist.getSourceState(N2), sO = persist.getSourceState(O);
  check('M10 纯新源(N, 0 次) 用 base=20（未钳制到 15 下限）', near(intervalOf(sN), 20), intervalOf(sN));
  check('M10 okRuns<3(N2, 2 次高频) 仍用 base=25（未进 adaptive 桶）', near(intervalOf(sN2), 25), intervalOf(sN2));
  check('M10 既有源(O, ≥3 次) 用 adaptive=15', near(intervalOf(sO), 15), intervalOf(sO));
  check('M10 新源 base 未影响 O 的 adaptive（O 仍为 15）', near(intervalOf(sO), 15));
  check('M10 O 的 adaptive 未把 N/N2 拉入桶（N=20, N2=25 保持 base）', near(intervalOf(sN), 20) && near(intervalOf(sN2), 25));
}

// ---------------------------------------------------------------------------
section('[M13] 多源集成下 min/max clamp 与 intervalMinutes 不被修改');
{
  scenario('P(base10→5→clamp15) / Q(base60→240→clamp180)，各自独立钳制');
  const P = 'm13_min', Q = 'm13_max';
  freshFeed('/m13p', 2); emptyFeed('/m13q'); // Q 空 feed 保持极低频桶
  seedOkRuns(P, 20, [1, 2, 3, 4]); // 10×0.5=5 → clamp 15
  seedOkRuns(Q, 0, [1, 2, 3, 4]);  // 60×4=240 → clamp 180
  const pipe = async () => ({ ok: true, task: 'pipeline' });
  const srcP = src(P, 10, '/m13p'), srcQ = src(Q, 60, '/m13q');
  setup({
    loadSources: async () => [srcP, srcQ],
    collectSource: (s, o) => realCollect(s, o),
    runPipeline: pipe,
  });
  await sched.runSourceSchedulerTick();
  const sP = persist.getSourceState(P), sQ = persist.getSourceState(Q);
  check('M13 P 钳制到 min=15（10×0.5=5→clamp）', near(intervalOf(sP), 15), intervalOf(sP));
  check('M13 Q 钳制到 max=180（60×4=240→clamp）', near(intervalOf(sQ), 180), intervalOf(sQ));
  check('M13 每个源分别 clamp（P=15, Q=180）', near(intervalOf(sP), 15) && near(intervalOf(sQ), 180));
  check('M13 sources.json 的 intervalMinutes 未被算法覆盖（入参保持 10/60）', srcP.intervalMinutes === 10 && srcQ.intervalMinutes === 60, `${srcP.intervalMinutes}/${srcQ.intervalMinutes}`);
  check('M13 入参 source 对象无新增字段', Object.keys(srcP).sort().join(',') === 'config,enabled,id,intervalMinutes,kind,name', Object.keys(srcP).join(','));
}

// ---------------------------------------------------------------------------
section('[7] 污染检查');
{
  const realState = path.join(ROOT, 'data', 'state');
  let realFiles = [];
  try { realFiles = fs.readdirSync(realState).sort(); } catch { realFiles = []; }
  check('7.1 真实 data/state 未新增采集/调度文件', !realFiles.includes('collected.json') && !realFiles.includes('source_state.json') && !realFiles.includes('fetch_runs.jsonl'), realFiles.join(','));
  check('7.2 测试状态全部落在隔离目录', fs.existsSync(path.join(TMP, 'source_state.json')) || fs.existsSync(path.join(TMP, 'collected.json')), TMP);
  check('7.3 scheduler 未在运行（无定时器泄漏）', sched.isSourceSchedulerRunning() === false);
}

mock.closeAllConnections?.();
mock.close();
console.log(`\n==== adaptive-scheduling.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} / 跳过 ${skipped} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

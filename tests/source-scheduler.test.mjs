// ============================================================================
// Step 7-B4 正式测试：Automatic Source Scheduler（tests/source-scheduler.test.mjs）
//
// 覆盖用户第十七节矩阵 26 项 + trigger 标注 + 真实 collector 集成组。
//
// 【隔离】FINHOT_STATE_DIR=<tmp>；本地 mock HTTP server（127.0.0.1 随机端口）；
//         注入 fake clock 与可注入依赖，**不在测试里真实等待 60s**；不访问真实互联网。
// 【锁语义】本测试只证明「单进程内同 source 不并发 / manual 与 scheduler 互斥」；
//          多实例锁未实现，标 SKIP，不伪造。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-b4-'));
process.env.FINHOT_STATE_DIR = TMP;
delete process.env.LLM_BASE_URL;
delete process.env.LLM_API_KEY;

const persist = await import('../lib/persist.js');
const sched = await import('../lib/source-scheduler.js');
const { collectSource: realCollect } = await import('../lib/sources/collector.js');
const { runTask } = await import('../lib/tasks.js');

let pass = 0, fail = 0, skipped = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log('  ·', t); }
function skip(name, why) { skipped++; console.log('  ⃝', name, '—', why); }
function section(t) { console.log(`\n${t}`); }

// ---------------------------------------------------------------------------
// fake clock（与 lib/scheduler.js 的形状一致：now / setTimeout / clearTimeout）
// ---------------------------------------------------------------------------
const T0 = Date.parse('2026-09-29T12:00:00.000Z');
let fixedNow = T0;
const clock = {
  now: () => new Date(fixedNow),
  setTimeout: (fn, ms) => { clock.calls.push({ fn, ms }); return { id: clock.calls.length }; },
  clearTimeout: () => { clock.cleared++; },
  calls: [],
  cleared: 0,
};
const resetClock = () => { fixedNow = T0; clock.calls = []; clock.cleared = 0; };
const advance = (ms) => { fixedNow += ms; };

// ---------------------------------------------------------------------------
// mock HTTP server（真实 collector 集成组用）
// ---------------------------------------------------------------------------
const ROUTES = new Map();
const json = (body) => ({ status: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) });
const xml = (body) => ({ status: 200, headers: { 'content-type': 'application/rss+xml; charset=utf-8' }, body });
const rssItem = (n, delay = 0) => `<item><title>Fixture item ${n}</title><link>http://feed.test/s/${n}</link>
<description>Summary ${n}</description><pubDate>Tue, 29 Sep 2026 12:00:00 GMT</pubDate></item>`;
ROUTES.set('/feed', () => xml(`<?xml version="1.0"?><rss version="2.0"><channel><title>F</title>${rssItem(1)}${rssItem(2)}</channel></rss>`));
ROUTES.set('/slow-feed', async () => { await new Promise((r) => setTimeout(r, 300)); return xml(`<?xml version="1.0"?><rss version="2.0"><channel><title>Slow</title>${rssItem(9)}</channel></rss>`); });
// 全新内容的 feed：保证 newCount > 0（用于验证 pipeline 批处理触发）
ROUTES.set('/feed-fresh', () => xml(`<?xml version="1.0"?><rss version="2.0"><channel><title>Fresh</title>${rssItem(701)}${rssItem(702)}</channel></rss>`));
ROUTES.set('/status/500', () => ({ status: 500, headers: {}, body: 'err' }));

const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const r = ROUTES.get(u.pathname);
  if (!r) { res.writeHead(404); return res.end('nf'); }
  Promise.resolve(r(req)).then((out) => { res.writeHead(out.status, out.headers); res.end(out.body); });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${mock.address().port}`;
console.log(`source-scheduler.test — mock @ ${BASE}（状态隔离：${TMP}）`);

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
const src = (id, over = {}) => ({
  id, name: id, kind: 'rss', enabled: true, intervalMinutes: 60,
  config: { feedUrl: `${BASE}/feed` }, ...over,
});
const spyCollect = (impl) => {
  const calls = [];
  const fn = async (s, opts) => {
    calls.push({ id: s.id, trigger: opts?.trigger });
    if (impl) return await impl(s);
    return { ok: true, skipped: false, foundCount: 1, newCount: 1, error: null };
  };
  return { fn, calls };
};
const spyPipeline = (impl) => {
  const calls = [];
  const fn = async () => { calls.push(1); if (impl) return await impl(); return { ok: true, task: 'pipeline' }; };
  return { fn, calls };
};
function setup(deps, opts = {}) {
  resetClock();
  sched._resetForTest({ clock, tickMs: opts.tickMs ?? 60_000, deps });
}

console.log('\n=== Step 7-B4 正式测试矩阵 ===');

// ---------------------------------------------------------------------------
section('[1] 基础：启停（1-8）');
{
  scenario('1 scheduler start');
  const c = spyCollect(); const p = spyPipeline();
  setup({ loadSources: async () => [src('a')], collectSource: c.fn, runPipeline: p.fn });
  const r = sched.startSourceScheduler({ runImmediate: false });
  check('1 start 返回 started=true', r.started === true, JSON.stringify(r));
  check('1 running=true', sched.isSourceSchedulerRunning() === true);
  check('1 已注册 1 个定时器', clock.calls.length === 1, String(clock.calls.length));
  check('1 定时器间隔 = tickMs(60s)，不等同于 source interval', clock.calls[0]?.ms === 60_000, String(clock.calls[0]?.ms));

  scenario('2 duplicate start 不创建第二个定时器');
  const r2 = sched.startSourceScheduler({ runImmediate: false });
  check('2 第二次 start 返回 started=false', r2.started === false, JSON.stringify(r2));
  check('2 reason=already_started', r2.reason === 'already_started', String(r2.reason));
  check('2 定时器仍只有 1 个', clock.calls.length === 1, String(clock.calls.length));

  scenario('3 stop');
  sched.stopSourceScheduler();
  check('3 running=false', sched.isSourceSchedulerRunning() === false);
  check('3 stop 后 info.running=false', sched.getSourceSchedulerInfo().running === false);

  scenario('4 restart（stop 后可重新 start）');
  const r4 = sched.startSourceScheduler({ runImmediate: false });
  check('4 restart 成功', r4.started === true && sched.isSourceSchedulerRunning() === true);
  sched.stopSourceScheduler();

  scenario('5 disabled source 不执行');
  const c5 = spyCollect(); const p5 = spyPipeline();
  setup({ loadSources: async () => [src('on', { enabled: true }), src('off', { enabled: false })], collectSource: c5.fn, runPipeline: p5.fn });
  await sched.runSourceSchedulerTick();
  check('5 disabled source 未被调用', !c5.calls.some((x) => x.id === 'off'), JSON.stringify(c5.calls));
  check('5 enabled source 被调用', c5.calls.some((x) => x.id === 'on'), JSON.stringify(c5.calls));

  scenario('6 future nextFetchAt 不执行');
  const c6 = spyCollect(); const p6 = spyPipeline();
  setup({ loadSources: async () => [src('future'), src('now')], collectSource: c6.fn, runPipeline: p6.fn });
  persist.saveSourceState('future', { nextFetchAt: new Date(T0 + 3600_000).toISOString() });
  await sched.runSourceSchedulerTick();
  check('6 未到期的 source 被跳过', !c6.calls.some((x) => x.id === 'future'), JSON.stringify(c6.calls));
  check('6 到期的 source 执行', c6.calls.some((x) => x.id === 'now'));

  scenario('7 due source 执行（nextFetchAt 在过去）');
  const c7 = spyCollect(); const p7 = spyPipeline();
  setup({ loadSources: async () => [src('due')], collectSource: c7.fn, runPipeline: p7.fn });
  persist.saveSourceState('due', { nextFetchAt: new Date(T0 - 60_000).toISOString() });
  const r7 = await sched.runSourceSchedulerTick();
  check('7 dueCount=1', r7.dueCount === 1, JSON.stringify(r7.due));
  check('7 采集被调用', c7.calls.length === 1, JSON.stringify(c7.calls));

  scenario('8 多个 due source 都执行');
  const c8 = spyCollect(); const p8 = spyPipeline();
  setup({ loadSources: async () => [src('s1'), src('s2'), src('s3')], collectSource: c8.fn, runPipeline: p8.fn });
  const r8 = await sched.runSourceSchedulerTick();
  check('8 三个 due source 全部执行', r8.dueCount === 3, JSON.stringify(r8.due));
  check('8 采集调用 3 次', c8.calls.length === 3, String(c8.calls.length));
}

// ---------------------------------------------------------------------------
section('[2] Schedule 规则（9-12）');
{
  scenario('9/10 成功后 nextFetchAt 与 interval 正确（真实 collector + mock HTTP）');
  resetClock();
  sched._resetForTest({ clock, tickMs: 60_000, deps: { loadSources: async () => [src('real_ok', { intervalMinutes: 30 })], collectSource: (s, o) => realCollect(s, o), runPipeline: async () => ({ ok: true }) } });
  const r9 = await sched.runSourceSchedulerTick();
  const st9 = persist.getSourceState('real_ok');
  check('9 采集成功', r9.collected[0]?.ok === true, JSON.stringify(r9.collected));
  check('9 lastFetchAt 已写入（UTC ISO）', typeof st9?.lastFetchAt === 'string' && st9.lastFetchAt.endsWith('Z'), st9?.lastFetchAt);
  check('9 nextFetchAt 已推进（UTC ISO）', typeof st9?.nextFetchAt === 'string' && st9.nextFetchAt.endsWith('Z'), st9?.nextFetchAt);
  check('10 interval=30min 生效', Math.abs(Date.parse(st9.nextFetchAt) - Date.parse(st9.lastFetchAt) - 30 * 60_000) < 2000,
    `${st9?.nextFetchAt} - ${st9?.lastFetchAt}`);
  check('9 成功后 retryAt 为空', !st9?.retryAt, String(st9?.retryAt));
  check('9/10 scheduler 未覆写 collector 负责的字段（failCount=0/health=ok）', st9?.failCount === 0 && st9?.health === 'ok', JSON.stringify({ f: st9?.failCount, h: st9?.health }));

  scenario('11 nextFetchAt = null 视为到期（首次立即执行）');
  const now = new Date(T0);
  check('11 纯函数：nextFetchAt=null → due', sched.isDueSource(src('x'), null, now) === true);
  check('11 纯函数：nextFetchAt=null 且有旧 retryAt（已过）→ due', sched.isDueSource(src('x'), { nextFetchAt: null, retryAt: new Date(T0 - 1000).toISOString() }, now) === true);
  check('11 纯函数：enabled=false → 永不 due', sched.isDueSource(src('x', { enabled: false }), null, now) === false);
  check('11 纯函数：nextFetchAt 未来 → 不 due', sched.isDueSource(src('x'), { nextFetchAt: new Date(T0 + 1000).toISOString() }, now) === false);
  const c11 = spyCollect(); const p11 = spyPipeline();
  setup({ loadSources: async () => [src('brandnew')], collectSource: c11.fn, runPipeline: p11.fn });
  const r11 = await sched.runSourceSchedulerTick();
  check('11 新 source（无 state）在首次 tick 被执行', r11.dueCount === 1, JSON.stringify(r11));

  scenario('12 tick 不依赖服务器本地时区');
  const st12 = persist.getSourceState('real_ok');
  check('12 nextFetchAt 为 UTC（Z 结尾，非 +08:00 偏移）', String(st12?.nextFetchAt).endsWith('Z') && !String(st12?.nextFetchAt).includes('+'), st12?.nextFetchAt);
  check('12 retryAt 计算输出 UTC ISO', /^\d{4}-\d{2}-\d{2}T.*Z$/.test(sched.computeRetryAt(new Date(T0), 30)), sched.computeRetryAt(new Date(T0), 30));
  // 子进程在不同 TZ 下判断同一 source 是否到期，结果必须一致
  const probe = path.join(TMP, 'tz-probe.mjs');
  fs.writeFileSync(probe, `import * as s from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib', 'source-scheduler.js')).href)};
const now = new Date(${T0});
const srcRow = { id: 'tz1', enabled: true, intervalMinutes: 60 };
console.log(JSON.stringify([
  s.isDueSource(srcRow, { nextFetchAt: new Date(${T0} - 60000).toISOString() }, now),
  s.isDueSource(srcRow, { nextFetchAt: new Date(${T0} + 60000).toISOString() }, now),
  s.computeRetryAt(now, 60),
]));`);
  const outs = {};
  for (const tz of ['UTC', 'Asia/Shanghai', 'America/New_York']) {
    outs[tz] = await new Promise((resolve, reject) => {
      const ch = spawn(process.execPath, [probe], { env: { ...process.env, TZ: tz, FINHOT_STATE_DIR: path.join(TMP, 'tz-' + tz.replace(/\//g, '_')) }, stdio: ['ignore', 'pipe', 'pipe'] });
      let so = '', se = '';
      ch.stdout.on('data', (d) => { so += d; });
      ch.stderr.on('data', (d) => { se += d; });
      ch.on('error', reject);
      ch.on('close', (code) => (code === 0 ? resolve(so.trim()) : reject(new Error(`exit ${code}: ${se}`))));
    });
  }
  const vals = Object.values(outs).map((v) => JSON.parse(v.split('\n').pop()));
  check('12 三个 TZ 下到期判断一致（过去=true / 未来=false）',
    vals.every((v) => v[0] === true && v[1] === false), JSON.stringify(outs));
  check('12 三个 TZ 下 retryAt 计算结果一致', new Set(vals.map((v) => v[2])).size === 1, JSON.stringify(vals.map((v) => v[2])));
}

// ---------------------------------------------------------------------------
section('[3] 锁与互斥（13-15）');
{
  scenario('13 同 source 不并发：tick 重入被拒');
  const slow = spyCollect(async () => { await new Promise((r) => setTimeout(r, 120)); return { ok: true, skipped: false, foundCount: 1, newCount: 1 }; });
  const p13 = spyPipeline();
  setup({ loadSources: async () => [src('slow')], collectSource: slow.fn, runPipeline: p13.fn });
  const [a, b] = await Promise.all([sched.runSourceSchedulerTick(), sched.runSourceSchedulerTick()]);
  const skippedTick = [a, b].find((x) => x?.skipped);
  check('13 并发 tick 中仅一个真正执行', !!skippedTick, JSON.stringify([a?.skipped, b?.skipped]));
  check('13 被拒者 reason=tick already running', skippedTick?.reason === 'tick already running', String(skippedTick?.reason));
  check('13 collect 只被调用 1 次', slow.calls.length === 1, String(slow.calls.length));

  scenario('14 manual collect 与 scheduler 互斥（真实 collector + mock HTTP 慢响应）');
  resetClock();
  const manualSrc = src('mutex', { config: { feedUrl: `${BASE}/slow-feed` } });
  const runsBefore = persist.getFetchRuns({ source: 'mutex' }).length;
  sched._resetForTest({ clock, tickMs: 60_000, deps: { loadSources: async () => [manualSrc], collectSource: (s, o) => realCollect(s, o), runPipeline: async () => ({ ok: true }) } });
  const manualPromise = realCollect(manualSrc, { trigger: 'manual' }); // 手动先占锁
  const tickRes = await sched.runSourceSchedulerTick();                 // scheduler 立即 tick
  const manualRes = await manualPromise;
  check('14 manual 采集成功', manualRes.ok === true, JSON.stringify(manualRes));
  check('14 scheduler 侧被锁拒绝（skipped）', (tickRes.collected || []).some((x) => x.skipped === true), JSON.stringify(tickRes.collected));
  check('14 只产生 1 条 fetch_run（无双发请求）', persist.getFetchRuns({ source: 'mutex' }).length === runsBefore + 1, String(persist.getFetchRuns({ source: 'mutex' }).length));
  check('14 被跳过时不写 retryAt（下 tick 再判断）', !persist.getSourceState('mutex')?.retryAt, String(persist.getSourceState('mutex')?.retryAt));
  check('14 trigger 标注正确：manual', persist.getFetchRuns({ source: 'mutex' }).at(-1)?.trigger === 'manual', persist.getFetchRuns({ source: 'mutex' }).at(-1)?.trigger);

  scenario('15 scheduler 自身不重复执行同一 source（依赖 collector 推进 nextFetchAt）');
  // 用真实 collector：成功后 nextFetchAt 被推进，下一次 tick 自然不再 due
  const c15 = spyCollect((s) => realCollect(s, { trigger: 'scheduler' }));
  const p15 = spyPipeline();
  setup({ loadSources: async () => [src('once')], collectSource: c15.fn, runPipeline: p15.fn });
  const r15a = await sched.runSourceSchedulerTick();
  check('15 首次 tick 执行该 source', r15a.dueCount === 1, JSON.stringify(r15a));
  const r15b = await sched.runSourceSchedulerTick(); // 时间未推进 → nextFetchAt 在未来
  check('15 第二次 tick 该 source 不再 due（间隔未到）', r15b.dueCount === 0, JSON.stringify(r15b));
  check('15 collect 累计仅 1 次', c15.calls.length === 1, String(c15.calls.length));
  skip('15b 多实例 source 锁', '当前仅有单进程内存锁（persist.acquireSourceLock）；Multi-instance source locking: NOT IMPLEMENTED，不伪造');
}

// ---------------------------------------------------------------------------
section('[4] 失败隔离（16-20）');
{
  scenario('16-18 多源混合：A fail / B ok / C fail / D ok，失败不杀 scheduler');
  const impl = (s) => (s.id === 'A' || s.id === 'C'
    ? { ok: false, skipped: false, foundCount: 0, newCount: 0, error: s.id === 'A' ? 'HTTP 500' : 'timeout' }
    : { ok: true, skipped: false, foundCount: 2, newCount: 2, error: null });
  const c16 = spyCollect(impl); const p16 = spyPipeline();
  setup({ loadSources: async () => [src('A'), src('B'), src('C'), src('D')], collectSource: c16.fn, runPipeline: p16.fn });
  const r16 = await sched.runSourceSchedulerTick();
  const byId = Object.fromEntries((r16.collected || []).map((x) => [x.sourceId, x]));
  check('16 A 失败被记录', byId.A?.ok === false, JSON.stringify(byId.A));
  check('16 C 失败被记录', byId.C?.ok === false, JSON.stringify(byId.C));
  check('18 B 成功', byId.B?.ok === true, JSON.stringify(byId.B));
  check('18 D 成功', byId.D?.ok === true, JSON.stringify(byId.D));
  check('17 四个 source 全部被尝试（失败未中断循环）', (r16.collected || []).length === 4, String((r16.collected || []).length));
  check('17 scheduler 仍可继续工作（info 正常）', typeof sched.getSourceSchedulerInfo().tickCount === 'number');
  check('16 失败源写入 retryAt（避免每 tick 重试）', !!persist.getSourceState('A')?.retryAt, String(persist.getSourceState('A')?.retryAt));
  check('18 成功源无 retryAt', !persist.getSourceState('B')?.retryAt, String(persist.getSourceState('B')?.retryAt));
  check('16 retryAt = now + intervalMinutes', Math.abs(Date.parse(persist.getSourceState('A').retryAt) - T0 - 60 * 60_000) < 2000, persist.getSourceState('A')?.retryAt);

  scenario('19 success → failure：retryAt 出现，且冷却期内不再执行');
  const c19 = spyCollect(async (s) => (s.id === 'flip' ? { ok: false, skipped: false, foundCount: 0, newCount: 0, error: 'HTTP 500' } : { ok: true, newCount: 1 }));
  const p19 = spyPipeline();
  setup({ loadSources: async () => [src('flip')], collectSource: c19.fn, runPipeline: p19.fn });
  await sched.runSourceSchedulerTick();
  const st19 = persist.getSourceState('flip');
  check('19 失败后 retryAt 已设置', !!st19?.retryAt, String(st19?.retryAt));
  const r19b = await sched.runSourceSchedulerTick(); // 仍在冷却期（未推进时间）
  check('19 冷却期内不再执行（dueCount=0）', r19b.dueCount === 0, JSON.stringify(r19b));
  check('19 采集未被再次调用', c19.calls.length === 1, String(c19.calls.length));

  scenario('20 failure → success：retryAt 被清除');
  const c20 = spyCollect(async () => ({ ok: true, skipped: false, foundCount: 1, newCount: 1, error: null }));
  const p20 = spyPipeline();
  setup({ loadSources: async () => [src('flip')], collectSource: c20.fn, runPipeline: p20.fn });
  advance(61 * 60_000); // 越过冷却期
  const r20 = await sched.runSourceSchedulerTick();
  check('20 冷却期后重新执行', r20.dueCount === 1, JSON.stringify(r20));
  check('20 成功后 retryAt 被清除', !persist.getSourceState('flip')?.retryAt, String(persist.getSourceState('flip')?.retryAt));

  scenario('20b 真实失败路径（HTTP 500）+ scheduler trigger 标注');
  resetClock();
  sched._resetForTest({ clock, tickMs: 60_000, deps: { loadSources: async () => [src('real_fail', { config: { feedUrl: `${BASE}/status/500` } })], collectSource: (s, o) => realCollect(s, o), runPipeline: async () => ({ ok: true }) } });
  const r20b = await sched.runSourceSchedulerTick();
  check('20b 真实 500 采集失败', r20b.collected[0]?.ok === false && r20b.collected[0]?.error === 'HTTP 500', JSON.stringify(r20b.collected));
  check('20b fetch_run 标注 trigger=scheduler', persist.getFetchRuns({ source: 'real_fail' }).at(-1)?.trigger === 'scheduler', persist.getFetchRuns({ source: 'real_fail' }).at(-1)?.trigger);
  check('20b 失败后 retryAt 已设置', !!persist.getSourceState('real_fail')?.retryAt);
  check('20b collector 负责的 failCount 仍为 1（scheduler 未覆写）', persist.getSourceState('real_fail')?.failCount === 1, String(persist.getSourceState('real_fail')?.failCount));
}

// ---------------------------------------------------------------------------
section('[5] Pipeline 批处理（21-24）');
{
  scenario('21 多 source 本轮只触发一次 pipeline');
  const c21 = spyCollect(async () => ({ ok: true, skipped: false, foundCount: 2, newCount: 2, error: null }));
  const p21 = spyPipeline();
  setup({ loadSources: async () => [src('p1'), src('p2'), src('p3')], collectSource: c21.fn, runPipeline: p21.fn });
  const r21 = await sched.runSourceSchedulerTick();
  check('21 采集 3 个 source', (r21.collected || []).length === 3, String((r21.collected || []).length));
  check('21 newCount 汇总 = 6', r21.newCount === 6, String(r21.newCount));
  check('21 pipeline 只被调用 1 次', p21.calls.length === 1, String(p21.calls.length));

  scenario('22 newCount = 0 不触发 pipeline');
  const c22 = spyCollect(async () => ({ ok: true, skipped: false, foundCount: 2, newCount: 0, error: null }));
  const p22 = spyPipeline();
  setup({ loadSources: async () => [src('z1'), src('z2')], collectSource: c22.fn, runPipeline: p22.fn });
  const r22 = await sched.runSourceSchedulerTick();
  check('22 newCount=0', r22.newCount === 0, String(r22.newCount));
  check('22 pipelineRan=false', r22.pipelineRan === false, JSON.stringify(r22));
  check('22 pipeline 未被调用', p22.calls.length === 0, String(p22.calls.length));

  scenario('23 pipeline 失败不杀 scheduler');
  const c23 = spyCollect();
  const p23 = spyPipeline(async () => { throw new Error('pipeline boom'); });
  setup({ loadSources: async () => [src('q1')], collectSource: c23.fn, runPipeline: p23.fn });
  const r23 = await sched.runSourceSchedulerTick();
  check('23 tick 正常结束', !!r23 && r23.pipelineRan === true, JSON.stringify(r23));
  check('23 pipeline 错误被记录，未抛出', r23.pipelineError === 'pipeline boom', String(r23.pipelineError));

  scenario('24 下一 tick 可以继续');
  const c24 = spyCollect(); const p24 = spyPipeline();
  setup({ loadSources: async () => [src('q2')], collectSource: c24.fn, runPipeline: p24.fn });
  sched.startSourceScheduler({ runImmediate: false }); // running=true，tick 结束后应 arm 下一个
  await sched.runSourceSchedulerTick();
  const first = sched.getSourceSchedulerInfo().tickCount;
  const armedAfterFirst = clock.calls.length;
  advance(61 * 60_000);
  const r24b = await sched.runSourceSchedulerTick();
  check('24 下一 tick 成功执行', r24b.dueCount === 1, JSON.stringify(r24b));
  check('24 tickCount 递增', sched.getSourceSchedulerInfo().tickCount === first + 1, `${first}→${sched.getSourceSchedulerInfo().tickCount}`);
  check('24 运行中：每次 tick 后都会 arm 下一个定时器', clock.calls.length > armedAfterFirst, String(clock.calls.length));
  check('24 定时器间隔保持 60s（与 source interval 分离）', clock.calls.at(-1)?.ms === 60_000, String(clock.calls.at(-1)?.ms));
  sched.stopSourceScheduler();

  scenario('24b 真实 pipeline 触发（复用现有 task lock，不建第二套）');
  resetClock();
  sched._resetForTest({ clock, tickMs: 60_000, deps: { loadSources: async () => [src('pipe_ok', { intervalMinutes: 30, config: { feedUrl: `${BASE}/feed-fresh` } })], collectSource: (s, o) => realCollect(s, o), runPipeline: () => runTask('pipeline') } });
  const rPipe = await sched.runSourceSchedulerTick();
  check('24b 本轮有新增 → 触发 pipeline', rPipe.pipelineRan === true, JSON.stringify(rPipe));
  check('24b pipeline 执行成功（ok=true）', rPipe.pipelineResult?.ok === true, JSON.stringify(rPipe.pipelineResult));
  check('24b 日报已生成', persist.listDailies().length >= 1, String(persist.listDailies().length));
  const run2 = await sched.runSourceSchedulerTick();
  check('24b 未到期不再重复触发 pipeline', run2.pipelineRan === false, JSON.stringify(run2));
}

// ---------------------------------------------------------------------------
section('[6] Restart（25-26）');
{
  scenario('25 stop → start 可恢复');
  const c25 = spyCollect(); const p25 = spyPipeline();
  setup({ loadSources: async () => [src('r1')], collectSource: c25.fn, runPipeline: p25.fn });
  sched.startSourceScheduler({ runImmediate: false });
  sched.stopSourceScheduler();
  const r25 = sched.startSourceScheduler({ runImmediate: false });
  check('25 停止后可再次 start', r25.started === true, JSON.stringify(r25));
  check('25 running=true', sched.isSourceSchedulerRunning() === true);
  sched.stopSourceScheduler();

  scenario('26 state restart 后仍能识别 due source');
  persist.saveSourceState('restart_src', { nextFetchAt: new Date(T0 - 60_000).toISOString(), lastOkAt: new Date(T0 - 3600_000).toISOString() });
  const probe = path.join(TMP, 'restart-probe.mjs');
  fs.writeFileSync(probe, `import * as s from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib', 'source-scheduler.js')).href)};
import * as p from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib', 'persist.js')).href)};
const st = p.getSourceState('restart_src');
const srcRow = { id: 'restart_src', enabled: true, intervalMinutes: 60 };
console.log(JSON.stringify({ found: !!st, due: s.isDueSource(srcRow, st, new Date(${T0})), nextFetchAt: st?.nextFetchAt ?? null }));`);
  const out = await new Promise((resolve, reject) => {
    const ch = spawn(process.execPath, [probe], { env: { ...process.env, FINHOT_STATE_DIR: TMP }, stdio: ['ignore', 'pipe', 'pipe'] });
    let so = '', se = '';
    ch.stdout.on('data', (d) => { so += d; });
    ch.stderr.on('data', (d) => { se += d; });
    ch.on('error', reject);
    ch.on('close', (code) => (code === 0 ? resolve(so) : reject(new Error(`exit ${code}: ${se}`))));
  });
  const parsed = JSON.parse(out.trim().split('\n').pop());
  check('26 新进程可读到 source_state', parsed.found === true, JSON.stringify(parsed));
  check('26 新进程仍判定该 source 到期', parsed.due === true, JSON.stringify(parsed));
  check('26 nextFetchAt 跨进程保留（UTC）', String(parsed.nextFetchAt).endsWith('Z'), String(parsed.nextFetchAt));
}

// ---------------------------------------------------------------------------
section('[7] 污染检查');
{
  const realState = path.join(ROOT, 'data', 'state');
  const files = fs.readdirSync(realState).sort();
  check('7.1 真实 data/state 未新增采集/调度文件', files.length === 3 && !files.includes('collected.json') && !files.includes('source_state.json') && !files.includes('fetch_runs.jsonl'), files.join(','));
  check('7.2 测试状态全部落在隔离目录', fs.existsSync(path.join(TMP, 'source_state.json')) || fs.existsSync(path.join(TMP, 'collected.json')), TMP);
  check('7.3 scheduler 未在运行（无定时器泄漏）', sched.isSourceSchedulerRunning() === false);
}

mock.closeAllConnections?.();
mock.close();
console.log(`\n==== source-scheduler.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} / 跳过 ${skipped} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

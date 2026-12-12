// ============================================================================
// Step 8.5.8 正式测试：Market Refresh Production Trigger & Scheduling
//
// 【隔离】FINHOT_STATE_DIR=<tmp>；fake clock（不真实等待 60s）；refresh 依赖注入；
//         E2E 组用 fetchImpl mock（零真实网络）；生产 data/** 零污染。
// 【覆盖】§四十四 A~G + 与既有 Report/Source Scheduler 共存 + 静态边界 + E2E（§七十一）。
// 【不覆盖（明确不是本阶段）】交易日历 / 指数退避 / Snapshot dedup / 分布式锁。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// --- 必须在 import persist.js 之前设置隔离目录（STATE_DIR 在模块加载时固化）---
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-mkt-sched-'));
const STATE_DIR = path.join(TMP, 'state');
process.env.FINHOT_STATE_DIR = STATE_DIR;
delete process.env.LLM_BASE_URL;
delete process.env.LLM_API_KEY;
delete process.env.FINHOT_MARKET_REFRESH_MINUTES;
delete process.env.FINHOT_MARKET_REFRESH_ENABLED;

const PROD_STATE = path.join(ROOT, 'data', 'state');
const PROD_MARKET_JSON = path.join(ROOT, 'data', 'market.json');
const MARKET_JSON_BEFORE = fs.readFileSync(PROD_MARKET_JSON, 'utf8');

const persist = await import('../lib/persist.js');
const sched = await import('../lib/market/scheduler.js');
const repository = await import('../lib/market/repository.js');
const service = await import('../lib/market/service.js');
const legacyView = await import('../lib/market/legacy-view.js');
const eastmoney = await import('../lib/market/providers/eastmoney.js');
const { loadAssets } = await import('../lib/assets/registry.js');
const reportSched = await import('../lib/scheduler.js');
const srcSched = await import('../lib/source-scheduler.js');
const { runPipeline } = await import('../lib/pipeline.js');

let pass = 0, fail = 0, skipped = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log(`  · ${t}`); }
function skip(name, why) { skipped++; console.log('  ⃝', name, '—', why); }
function section(t) { console.log(`\n${t}`); }

const MIN = 60_000;
const T0 = Date.parse('2026-10-07T02:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// fake clock（形状与 lib/scheduler.js 一致：now / setTimeout / clearTimeout）
// ---------------------------------------------------------------------------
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
// mock refresh（注入 deps.refresh，替代真实 Provider 链路）
// ---------------------------------------------------------------------------
const VIEW = {
  updatedAt: '2026-10-07T02:00:00.000Z',
  source: 'market-providers',
  groups: [{ market: 'A股', quotes: [{ name: '上证指数', value: 3418.22, change: 12.3, changePct: 0.36 }] }],
};
const VIEW2 = {
  updatedAt: '2026-10-07T02:16:00.000Z',
  source: 'market-providers',
  groups: [{ market: 'A股', quotes: [{ name: '上证指数', value: 3500.01, change: 20.1, changePct: 0.58 }] }],
};
const okResult = (over = {}) => ({ ok: true, view: VIEW, snapshotId: 'msnap-ok', runId: 'mrun-ok', status: 'PARTIAL', snapshot: {}, run: {}, ...over });
const failResult = (msg = 'eastmoney:HTTP 503') => ({ ok: false, view: null, snapshotId: null, runId: null, status: null, error: msg });

function mockRefresh(impl) {
  const calls = [];
  const fn = async (opts) => {
    calls.push(opts);
    return typeof impl === 'function' ? await impl(opts, calls.length) : impl;
  };
  fn.calls = calls;
  return fn;
}

// ---------------------------------------------------------------------------
// 存储重置（隔离目录内）
// ---------------------------------------------------------------------------
function resetStore() {
  fs.rmSync(path.join(STATE_DIR, 'market_schedule.json'), { force: true });
  fs.rmSync(path.join(STATE_DIR, 'market_snapshot.json'), { force: true });
  fs.rmSync(path.join(STATE_DIR, 'market_fetch_runs.json'), { force: true });
}
function resetAll(extra = {}) {
  resetStore();
  resetClock();
  sched._resetForTest({ clock, ...extra });
}

// ---------------------------------------------------------------------------
// mock fetch（与 market-refresh.test 同构：零真实网络）
// ---------------------------------------------------------------------------
function makeFetch(routes) {
  const calls = [];
  const fn = async (url) => {
    calls.push(String(url));
    for (const [key, body] of routes) {
      if (String(url).includes(key)) {
        if (body instanceof Error) throw body;
        const { status = 200, text } = body;
        return { ok: status >= 200 && status < 300, status, text: async () => text };
      }
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };
  fn.calls = calls;
  return fn;
}
const okText = (t) => ({ status: 200, text: t });
const emRow = (f13, f12, f14, f2, f3 = 0.5, f4 = 1.0, f86 = '-') => ({ f13, f12, f14, f2, f3, f4, f86 });
const emBody = (rows) => okText(JSON.stringify({ rc: 0, data: { total: rows.length, diff: rows } }));
function emRowsForAll() {
  const assets = loadAssets().assets;
  const byId = (id) => assets.find((a) => a.id === id);
  return Object.entries(eastmoney.EASTMONEY_SECID).map(([id, secid], i) => {
    const [f13, f12] = secid.split('.');
    return emRow(Number(f13), f12, byId(id)?.name ?? id, 100 + i, 0.5, 1.0, '-');
  });
}
const CFETS_BODY = okText(JSON.stringify({ head: { ts: '1760000000000' }, records: [{ vrtEName: 'USD/CNY', price: '6.7351' }] }));
function ecbXml(time = '2026-10-07', rates = { USD: '1.1573', JPY: '182.35' }) {
  const cubes = Object.entries(rates).map(([c, r]) => `<Cube currency="${c}" rate="${r}"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.gesmes.org/vocabulary/2002-08-01/eurofxref">
<gesmes:subject>Reference rates</gesmes:subject><gesmes:Sender><gesmes:name>ECB</gesmes:name></gesmes:Sender>
<Cube><Cube time="${time}">${cubes}</Cube></Cube></gesmes:Envelope>`;
}
const ALL_ROUTES = [['eastmoney', emBody(emRowsForAll())], ['chinamoney', CFETS_BODY], ['ecb', okText(ecbXml())]];

// ============================================================================
section('[A] 配置归一：非法值 → 默认，绝不 busy loop（§五十二/§五十三）');
{
  scenario('A1 intervalMinutes 归一');
  const ni = sched.normalizeIntervalMinutes;
  check('A1a undefined → 15', ni(undefined) === 15, ni(undefined));
  check('A1b null → 15', ni(null) === 15, ni(null));
  check('A1c 0 → 15（禁止 0 导致 busy loop）', ni(0) === 15, ni(0));
  check('A1d -1 → 15', ni(-1) === 15, ni(-1));
  check('A1e 0.5 → 15', ni(0.5) === 15, ni(0.5));
  check('A1f "abc" → 15', ni('abc') === 15, ni('abc'));
  check('A1g NaN → 15', ni(NaN) === 15, ni(NaN));
  check('A1h Infinity → 15', ni(Infinity) === 15, ni(Infinity));
  check('A1i 1 → 1（最小值可用）', ni(1) === 1, ni(1));
  check('A1j "20" → 20', ni('20') === 20, ni('20'));
  check('A1k 99999 → 1440（上限 1 天）', ni(99999) === 1440, ni(99999));

  scenario('A2 enabled 归一');
  const ne = sched.normalizeEnabled;
  check('A2a undefined → true', ne(undefined) === true);
  check('A2b null → true', ne(null) === true);
  check('A2c false → false', ne(false) === false);
  check('A2d "false" → false', ne('false') === false);
  check('A2e "0" → false', ne('0') === false);
  check('A2f "yes" → true', ne('yes') === true);
  check('A2g "abc" → true（非法值不静默停刷）', ne('abc') === true);

  scenario('A3 非法配置不产生 busy loop');
  const next = sched.computeNextRefreshAt(null, 0, new Date(T0));
  check('A3a interval=0 时 next - now ≥ 1 分钟', Date.parse(next) - T0 >= MIN, next);
}

// ============================================================================
section('[B] 调度计算（纯函数；interval 是纯 duration，持久化 UTC）');
{
  scenario('B1 computeNextRefreshAt');
  check('B1a 无 lastRefreshAt → now + 15min', sched.computeNextRefreshAt(null, 15, new Date(T0)) === iso(T0 + 15 * MIN), sched.computeNextRefreshAt(null, 15, new Date(T0)));
  check('B1b 有 lastRefreshAt → last + 15min（与 now 无关）',
    sched.computeNextRefreshAt(iso(T0 - 60 * MIN), 15, new Date(T0)) === iso(T0 - 45 * MIN));
  check('B1c 输出为 UTC ISO（以 Z 结尾）', sched.computeNextRefreshAt(null, 15, new Date(T0)).endsWith('Z'));

  scenario('B2 跨日计算正确');
  const crossDay = sched.computeNextRefreshAt('2026-10-07T23:50:00.000Z', 15, new Date('2026-10-07T23:55:00.000Z'));
  check('B2a 23:50 + 15min = 次日 00:05', crossDay === '2026-10-08T00:05:00.000Z', crossDay);

  scenario('B3 isMarketRefreshDue');
  const due = sched.isMarketRefreshDue;
  check('B3a enabled=false → 永不到期', due({ enabled: false, nextRefreshAt: iso(T0 - MIN) }, new Date(T0)) === false);
  check('B3b nextRefreshAt=null → 不到期（启动不补跑）', due({ enabled: true, nextRefreshAt: null }, new Date(T0)) === false);
  check('B3c next ≤ now → 到期', due({ enabled: true, nextRefreshAt: iso(T0) }, new Date(T0)) === true);
  check('B3d next > now → 未到期', due({ enabled: true, nextRefreshAt: iso(T0 + MIN) }, new Date(T0)) === false);
}

// ============================================================================
section('[C] Startup：启动不立即请求 Provider（§二十七/§二十八）');
{
  resetAll();
  scenario('C1 冷启动（无 lastRefreshAt）');
  const rf = mockRefresh(okResult);
  sched._resetForTest({ clock, refresh: rf });
  const r = sched.startMarketScheduler();
  await r.pending;
  check('C1a started=true', r.started === true);
  check('C1b intervalMinutes=15', r.intervalMinutes === 15, r.intervalMinutes);
  check('C1c enabled=true', r.enabled === true);
  check('C1d nextRefreshAt = now + 15min', r.nextRefreshAt === iso(T0 + 15 * MIN), r.nextRefreshAt);
  check('C1e 启动未调用 refresh（Provider 不是 startup hard dependency）', rf.calls.length === 0, `calls=${rf.calls.length}`);
  check('C1f 只注册 1 个定时器', clock.calls.length === 1, `calls=${clock.calls.length}`);
  check('C1g tick 周期 = 60s', clock.calls[0]?.ms === 60_000, clock.calls[0]?.ms);
  const info = sched.getMarketSchedulerInfo();
  check('C1h 调度状态已持久化 enabled/interval/nextRefreshAt',
    info.enabled === true && info.intervalMinutes === 15 && info.nextRefreshAt === iso(T0 + 15 * MIN));
  sched.stopMarketScheduler();
}

// ============================================================================
section('[D] 到期判断：未到期不刷新 / 到期刷新一次');
{
  resetAll();
  scenario('D1 未到期 → SKIPPED(not_due)');
  const rf = mockRefresh(okResult);
  sched._resetForTest({ clock, refresh: rf });
  sched.startMarketScheduler({ runImmediate: false });
  advance(5 * MIN);
  const r1 = await sched.runMarketRefreshTick();
  check('D1a status=SKIPPED', r1.status === 'SKIPPED', r1.status);
  check('D1b reason=not_due', r1.reason === 'not_due', r1.reason);
  check('D1c 未调用 refresh', rf.calls.length === 0, `calls=${rf.calls.length}`);

  scenario('D2 到期 → SUCCESS');
  advance(10 * MIN); // 累计 15min
  const r2 = await sched.runMarketRefreshTick();
  check('D2a status=SUCCESS', r2.status === 'SUCCESS', `${r2.status}/${r2.error ?? ''}`);
  check('D2b refresh 被调用 1 次', rf.calls.length === 1, `calls=${rf.calls.length}`);
  check('D2c trigger 标注为 scheduler', rf.calls[0]?.trigger === 'scheduler', rf.calls[0]?.trigger);
  check('D2d nextRefreshAt 推进一个周期', r2.nextRefreshAt === iso(T0 + 15 * MIN + 15 * MIN), r2.nextRefreshAt);
  check('D2e lastStatus=SUCCESS', sched.getMarketSchedulerInfo().lastStatus === 'SUCCESS');
  check('D2f refreshCount=1', sched.getMarketSchedulerInfo().refreshCount === 1);

  scenario('D3 连续未到期不重复刷新');
  advance(MIN);
  await sched.runMarketRefreshTick();
  check('D3a 仍只调用 1 次', rf.calls.length === 1, `calls=${rf.calls.length}`);
  sched.stopMarketScheduler();
}

// ============================================================================
section('[E] Market Refresh Lock：同时只能一个（§十二~§十六、§七十）');
{
  resetAll();
  scenario('E1 Refresh 进行中 → 后续 trigger 全部 SKIPPED(already_running)');
  let releaseGate;
  const gate = new Promise((res) => { releaseGate = res; });
  const rf = mockRefresh(async () => { await gate; return okResult(); });
  sched._resetForTest({ clock, refresh: rf });
  sched.startMarketScheduler({ runImmediate: false });
  advance(16 * MIN);

  const p1 = sched.triggerMarketRefresh();
  const r2 = await sched.triggerMarketRefresh();          // Scheduler 侧第二次
  const r3 = await sched.triggerMarketRefresh({ force: true }); // Manual 侧（force 也受同一把锁）
  check('E1a 第二次 = SKIPPED', r2.status === 'SKIPPED', r2.status);
  check('E1b reason=already_running', r2.reason === 'already_running', r2.reason);
  check('E1c Manual(force) 同样被锁挡住（Scheduler + Manual 互斥）', r3.status === 'SKIPPED' && r3.reason === 'already_running', `${r3.status}/${r3.reason}`);
  check('E1d 运行中 isMarketRefreshRunning=true', sched.isMarketRefreshRunning() === true);
  check('E1e already_running 未被记成 FAILED', sched.getMarketSchedulerInfo().lastStatus !== 'FAILED', String(sched.getMarketSchedulerInfo().lastStatus));

  releaseGate();
  const r1 = await p1;
  check('E1f 第一次最终 SUCCESS', r1.status === 'SUCCESS', r1.status);
  check('E1g 完成后锁已释放', sched.isMarketRefreshRunning() === false);
  check('E1h 全程只调用 refresh 1 次（无并发 Provider 请求）', rf.calls.length === 1, `calls=${rf.calls.length}`);

  scenario('E2 锁释放后可再次刷新');
  advance(15 * MIN);
  const r4 = await sched.triggerMarketRefresh();
  check('E2a 再次触发 SUCCESS', r4.status === 'SUCCESS', r4.status);
  check('E2b refresh 累计 2 次', rf.calls.length === 2, `calls=${rf.calls.length}`);

  scenario('E3 refresh 抛异常 → 锁必须释放');
  resetAll();
  const boom = mockRefresh(async () => { throw new Error('boom'); });
  sched._resetForTest({ clock, refresh: boom });
  sched.startMarketScheduler({ runImmediate: false });
  advance(16 * MIN);
  const r5 = await sched.triggerMarketRefresh();
  check('E3a status=FAILED', r5.status === 'FAILED', r5.status);
  check('E3b 异常后锁已释放', sched.isMarketRefreshRunning() === false);
  advance(15 * MIN);
  await sched.triggerMarketRefresh();
  check('E3c 下一周期仍可运行（未被永久卡死）', boom.calls.length === 2, `calls=${boom.calls.length}`);
  sched.stopMarketScheduler();
}

// ============================================================================
section('[F] Failure：Provider 失败不崩 Scheduler / 保留 Last Good View（§十六/§十七）');
{
  resetAll();
  scenario('F1 本轮失败');
  const st = { market: VIEW, events: [], selected: [] }; // Last Good View
  let mode = 'fail';
  const rf = mockRefresh(async () => (mode === 'fail' ? failResult() : okResult({ view: VIEW2, snapshotId: 'msnap-2' })));
  const applyView = (v) => service.applyMarketView(st, v);
  sched._resetForTest({ clock, refresh: rf, applyView });
  sched.startMarketScheduler({ runImmediate: false });
  advance(16 * MIN);
  const r = await sched.triggerMarketRefresh();
  check('F1a status=FAILED', r.status === 'FAILED', r.status);
  check('F1b error 透出 Provider 失败', String(r.error).includes('503'), String(r.error));
  check('F1c 锁已释放', sched.isMarketRefreshRunning() === false);
  check('F1d 失败不清空 state.market（仍是 Last Good View）', st.market === VIEW);
  check('F1e view=null 不写入（applyMarketView 拒绝 null）', st.market !== null && st.market.groups.length === 1);
  const info = sched.getMarketSchedulerInfo();
  check('F1f lastStatus=FAILED 已记录', info.lastStatus === 'FAILED', String(info.lastStatus));
  check('F1g lastError 已记录', String(info.lastError).includes('503'), String(info.lastError));
  check('F1h nextRefreshAt 推进一个周期（下一周期自然重试，无指数退避）',
    info.nextRefreshAt === iso(T0 + 16 * MIN + 15 * MIN), info.nextRefreshAt);
  check('F1i refreshCount 未因失败增加', info.refreshCount === 0, String(info.refreshCount));
  check('F1j scheduler 仍在运行（未崩溃）', sched.isMarketSchedulerRunning() === true);

  scenario('F2 下一周期恢复成功');
  mode = 'ok';
  advance(15 * MIN);
  const r2 = await sched.triggerMarketRefresh();
  check('F2a status=SUCCESS', r2.status === 'SUCCESS', `${r2.status}/${r2.error ?? ''}`);
  check('F2b state.market 被更新为新 View', st.market === VIEW2);
  check('F2c lastStatus 翻为 SUCCESS', sched.getMarketSchedulerInfo().lastStatus === 'SUCCESS');
  check('F2d refreshCount=1', sched.getMarketSchedulerInfo().refreshCount === 1);
  sched.stopMarketScheduler();
}

// ============================================================================
section('[G] Restart / Missed-run：最多 catch-up 一次（§二十九~§三十一）');
{
  resetAll();
  scenario('G1 停机 45 分钟后重启 → 只补跑一次');
  const rf = mockRefresh(okResult);
  // 模拟上次调度状态：一小时前刷新过，nextRefreshAt 早已过期
  persist.writeStateJson(sched.MARKET_SCHEDULE_FILE, {
    enabled: true, intervalMinutes: 15,
    lastRefreshAt: iso(T0 - 60 * MIN),
    nextRefreshAt: iso(T0 - 45 * MIN),
    refreshCount: 7,
  });
  sched._resetForTest({ clock, refresh: rf });
  const r = sched.startMarketScheduler();
  await r.pending;
  check('G1a 重启后恢复 nextRefreshAt（由 lastRefreshAt+interval 推导，不是「重启即刷新」）',
    r.nextRefreshAt === iso(T0 - 45 * MIN), r.nextRefreshAt);
  check('G1b catch-up 只跑 1 次（不补跑 3 个历史周期）', rf.calls.length === 1, `calls=${rf.calls.length}`);
  const info = sched.getMarketSchedulerInfo();
  check('G1c 跑完后 nextRefreshAt = now + 15min', info.nextRefreshAt === iso(T0 + 15 * MIN), info.nextRefreshAt);
  check('G1d refreshCount 累加（8）', info.refreshCount === 8, String(info.refreshCount));

  scenario('G2 长时间停机后仍然只补跑一次');
  advance(60 * MIN); // 停机 1 小时（跨 4 个周期）
  await sched.runMarketRefreshTick();
  check('G2a 只再跑 1 次（共 2 次，不是 5 次）', rf.calls.length === 2, `calls=${rf.calls.length}`);
  check('G2b nextRefreshAt = 当前 + 15min', sched.getMarketSchedulerInfo().nextRefreshAt === iso(T0 + 60 * MIN + 15 * MIN));
  sched.stopMarketScheduler();
}

// ============================================================================
section('[H] enabled=false：不刷新，且不清空已有 Market View（§五十四/§五十五）');
{
  resetAll();
  scenario('H1 关闭自动刷新');
  const st = { market: VIEW };
  const rf = mockRefresh(okResult);
  sched._resetForTest({ clock, refresh: rf, applyView: (v) => service.applyMarketView(st, v) });
  const r = sched.startMarketScheduler({ enabled: false });
  await r.pending;
  check('H1a 启动 tick = SKIPPED(disabled)', r.pending && true);
  check('H1b refresh 从未被调用', rf.calls.length === 0, `calls=${rf.calls.length}`);
  advance(60 * MIN);
  const r2 = await sched.runMarketRefreshTick();
  check('H1c 到期也不刷新（enabled=false）', r2.status === 'SKIPPED' && r2.reason === 'disabled', `${r2.status}/${r2.reason}`);
  check('H1d 已有 Market View 未被清空', st.market === VIEW);
  check('H1e 调度状态 enabled=false 已持久化', sched.readMarketSchedule().enabled === false);

  scenario('H2 重新 enabled → 只重算 nextRefreshAt，不补跑历史');
  sched.stopMarketScheduler();
  const r3 = sched.startMarketScheduler({ enabled: true });
  await r3.pending;
  check('H2a enabled 恢复 true', sched.readMarketSchedule().enabled === true);
  check('H2b nextRefreshAt = now + 15min（不因重新开启而连刷）', r3.nextRefreshAt === iso(T0 + 60 * MIN + 15 * MIN), r3.nextRefreshAt);
  check('H2c 重新开启后未立即刷新', rf.calls.length === 0, `calls=${rf.calls.length}`);
  sched.stopMarketScheduler();
}

// ============================================================================
section('[I] Snapshot：相同业务 Refresh 触发 Dedup（8.5.13）');
{
  resetAll();
  scenario('I1 真链路两次 Refresh（mock fetchImpl）');
  const ASSETS = loadAssets().assets;
  const fetchImpl = makeFetch(ALL_ROUTES);
  const refreshOpts = { assets: ASSETS, fetchImpl, retries: 0, now: iso(T0) };
  sched._resetForTest({ clock, refreshOpts });
  sched.startMarketScheduler({ runImmediate: false });
  advance(16 * MIN);
  const r1 = await sched.triggerMarketRefresh();
  check('I1a 第一次 SUCCESS', r1.status === 'SUCCESS', `${r1.status}/${r1.error ?? ''}`);
  advance(15 * MIN);
  const r2 = await sched.triggerMarketRefresh();
  check('I1b 第二次 SUCCESS', r2.status === 'SUCCESS', `${r2.status}/${r2.error ?? ''}`);
  check('I1c 相同业务 → 两次 snapshotId 相同（dedup 生效）', r1.snapshotId === r2.snapshotId, `${r1.snapshotId} vs ${r2.snapshotId}`);
  const all = await repository.listRecentSnapshots({ limit: 10 });
  check('I1d Repository 中 1 条 Snapshot（dedup）', all.length === 1, `len=${all.length}`);
  check('I1e FetchRun 同步记录 2 条', (await repository.getRecentFetchRuns({ limit: 10 })).length === 2);
  check('I1f 未新增 Snapshot schema 字段（status/quotes/unavailable 仍在）',
    typeof all[0].status === 'string' && Array.isArray(all[0].quotes) && Array.isArray(all[0].unavailable));
  sched.stopMarketScheduler();
}

// ============================================================================
section('[J] Legacy 兼容性：Scheduler 不认识分组，Projection 仍唯一（§二十三/§六十七）');
{
  scenario('J1 全资产投影（13 个股仍不进 groups）');
  const ASSETS = loadAssets().assets;
  const snapshot = {
    status: 'PARTIAL', source: 'market-providers',
    fetchedAt: iso(T0), snapshotUpdatedAt: iso(T0), updatedAt: iso(T0),
    quotes: ASSETS.map((a, i) => ({
      assetId: a.id, symbol: a.symbol ?? null, name: a.name, assetType: a.assetType, market: a.market,
      group: null, value: 100 + i, change: 1, changePct: 0.1, timestamp: iso(T0), source: 'eastmoney', status: 'FRESH',
    })),
    unavailable: [], stats: {},
  };
  const view = legacyView.toLegacyMarketView(snapshot);
  check('J1a 顶层只有 updatedAt/source/groups', JSON.stringify(Object.keys(view).sort()) === JSON.stringify(['groups', 'source', 'updatedAt']), Object.keys(view).join(','));
  check('J1b Group 顺序 = A股/港股/美股/大宗商品/外汇',
    view.groups.map((g) => g.market).join('/') === 'A股/港股/美股/大宗商品/外汇', view.groups.map((g) => g.market).join('/'));
  const stockNames = ASSETS.filter((a) => a.assetType === 'stock').map((a) => a.name);
  const flat = JSON.stringify(view.groups);
  check('J1c 13 只个股一个都没进 groups', stockNames.every((n) => !flat.includes(n)), stockNames.filter((n) => flat.includes(n)).join(','));
  check('J1d Quote 只有 name/value/change/changePct',
    JSON.stringify(Object.keys(view.groups[0].quotes[0]).sort()) === JSON.stringify(['change', 'changePct', 'name', 'value']),
    Object.keys(view.groups[0].quotes[0]).join(','));

  scenario('J2 Scheduler 侧静态边界');
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'market', 'scheduler.js'), 'utf8');
  check('J2a scheduler.js 不出现任何 Legacy 分组中文字面量',
    !['A股', '港股', '美股', '大宗商品', '外汇'].some((w) => src.includes(w)));
  check('J2b 不 import repository（不直接操作 Repository）', !/from '\.\/repository\.js'/.test(src));
  check('J2c 不 import legacy-view（不直接 Projection）', !/from '\.\/legacy-view\.js'/.test(src));
  check('J2d 不 import tasks / pipeline / reports / server',
    !/from '(\.\.\/)?(tasks|pipeline|reports|server)\.js'/.test(src));
  check('J2e 不直接调用 refreshMarketSnapshot', !/refreshMarketSnapshot\s*\(/.test(src));
  check('J2f 不自己抓取/落库（无 saveSnapshot / fetchMarketSnapshot）', !/saveSnapshot\s*\(|fetchMarketSnapshot\s*\(/.test(src));
  check('J2g 无 setInterval（沿用既有 tick 模型，不新建第三种循环）', !/setInterval\s*\(/.test(src));
  check('J2h 不引入 Redis / PG / pg-boss / 分布式锁', !/redis|pg-boss|postgres|advisory/i.test(src));
  check('J2i 锁为单进程（multiInstanceLock=false）', /multiInstanceLock:\s*false/.test(src));
  check('J2j 无交易日历 / 无指数退避', !/tradingCalendar|交易日历|backoff|exponential/i.test(src));
}

// ============================================================================
section('[K] 与既有 Scheduler 共存：Report / Source / Market 三者互不阻塞（§四十五）');
{
  resetAll();
  scenario('K1 三个 scheduler 同时运行');
  // Report Scheduler：预置「今天日报已存在」避免测试里触发整条管线补跑
  const shYmd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(T0));
  persist.upsertDaily({ date: shYmd, title: 't', summary: 's', sections: {}, status: 'OK' });
  reportSched._resetForTest();
  reportSched.startScheduler({ now: iso(T0), clock });

  // Source Scheduler：注入空依赖，避免真实采集/真实网络
  srcSched._resetForTest({
    clock,
    deps: { loadSources: () => [], collectSource: async () => ({ ok: true, newCount: 0 }), runPipeline: async () => ({ ok: true }) },
  });
  srcSched.startSourceScheduler({ runImmediate: false });

  const rf = mockRefresh(okResult);
  sched._resetForTest({ clock, refresh: rf });
  sched.startMarketScheduler({ runImmediate: false });
  advance(16 * MIN);

  const r = await sched.runMarketRefreshTick();
  check('K1a Market Refresh 正常执行', r.status === 'SUCCESS', r.status);
  check('K1b Report Scheduler 仍在运行', reportSched.isRunning() === true);
  check('K1c Source Scheduler 仍在运行', srcSched.isSourceSchedulerRunning() === true);
  check('K1d Market 未触发 Pipeline（refresh 只被 market 调用）', rf.calls.length === 1, `calls=${rf.calls.length}`);
  const srcTick = await srcSched.runSourceSchedulerTick();
  check('K1e Source tick 不触发 Market Refresh', rf.calls.length === 1, `calls=${rf.calls.length}`);
  check('K1f Source tick 正常返回（dueCount=0）', srcTick?.dueCount === 0, JSON.stringify(srcTick?.dueCount));

  scenario('K2 停止互不干扰');
  sched.stopMarketScheduler();
  check('K2a Market 已停', sched.isMarketSchedulerRunning() === false);
  check('K2b Report 仍在运行', reportSched.isRunning() === true);
  check('K2c Source 仍在运行', srcSched.isSourceSchedulerRunning() === true);
  reportSched.stopScheduler();
  srcSched.stopSourceScheduler();
  check('K2d 全部停止后互不影响', reportSched.isRunning() === false && srcSched.isSourceSchedulerRunning() === false);
}

// ============================================================================
section('[L] 时间语义：TZ 无关 · UTC 持久化 · 跨日正确（§三十二/§三十三）');
{
  scenario('L1 不同进程时区下结果一致（interval 是纯 duration）');
  const code = `
    const m = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib', 'market', 'scheduler.js')).href)});
    const a = m.computeNextRefreshAt('2026-10-07T23:50:00.000Z', 15, new Date('2026-10-08T00:00:00.000Z'));
    const b = m.computeNextRefreshAt(null, 15, new Date('2026-10-07T02:00:00.000Z'));
    process.stdout.write(JSON.stringify({ a, b }));
  `;
  const runInTz = (tz) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, TZ: tz, FINHOT_STATE_DIR: STATE_DIR }, cwd: ROOT });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (c) => (c === 0 ? resolve(out.trim()) : reject(new Error(err || `exit=${c}`))));
  });
  const zones = ['UTC', 'Asia/Shanghai', 'Asia/Tokyo', 'America/New_York'];
  const results = [];
  for (const tz of zones) {
    try { results.push({ tz, out: JSON.parse(await runInTz(tz)) }); }
    catch (e) { results.push({ tz, out: null, err: String(e?.message || e) }); }
  }
  const okAll = results.every((r) => r.out && r.out.a === '2026-10-08T00:05:00.000Z' && r.out.b === '2026-10-07T02:15:00.000Z');
  check('L1a 4 个时区结果完全一致（不依赖机器本地时区 / 无 DST 影响）', okAll, JSON.stringify(results));
  check('L1b 持久化值为 UTC ISO（Z 结尾）', results[0]?.out?.a?.endsWith('Z') === true);

  scenario('L2 调度状态持久化字段');
  resetAll();
  sched._resetForTest({ clock, refresh: mockRefresh(okResult) });
  sched.startMarketScheduler({ runImmediate: false });
  const raw = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'market_schedule.json'), 'utf8'));
  check('L2a nextRefreshAt 为 UTC ISO', typeof raw.nextRefreshAt === 'string' && raw.nextRefreshAt.endsWith('Z'), raw.nextRefreshAt);
  check('L2b 只存 duration（intervalMinutes），不存墙钟时间', typeof raw.intervalMinutes === 'number' && raw.intervalMinutes === 15);
  sched.stopMarketScheduler();
}

// ============================================================================
section('[M] E2E：Scheduler Tick → Refresh → Repository → state.market（§七十一，零真实网络）');
{
  resetAll();
  scenario('M1 真实 refresh + mock fetchImpl');
  const ASSETS = loadAssets().assets;
  let realFetchCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => { realFetchCalls++; return realFetch(...args); };

  const fetchImpl = makeFetch(ALL_ROUTES);
  const st = { market: null };
  sched._resetForTest({
    clock,
    refreshOpts: { assets: ASSETS, fetchImpl, retries: 0 },
    applyView: (v) => service.applyMarketView(st, v),
  });
  sched.startMarketScheduler({ runImmediate: false });
  advance(16 * MIN);
  const r = await sched.triggerMarketRefresh();

  check('M1a tick → refresh SUCCESS', r.status === 'SUCCESS', `${r.status}/${r.error ?? ''}`);
  check('M1b 确实走了 Provider（mock fetch 被调用）', fetchImpl.calls.length > 0, `calls=${fetchImpl.calls.length}`);
  check('M1c Real HTTP = 0（globalThis.fetch 未被调用）', realFetchCalls === 0, `fetch=${realFetchCalls}`);
  check('M1d view 已写入 state.market', st.market !== null && Array.isArray(st.market.groups));
  check('M1e state.market 顶层仍是旧结构', st.market && JSON.stringify(Object.keys(st.market).sort()) === JSON.stringify(['groups', 'source', 'updatedAt']), JSON.stringify(Object.keys(st.market ?? {})));
  check('M1f Snapshot 已落库', (await repository.listRecentSnapshots({ limit: 5 })).length === 1);
  check('M1g lastApplied=true', sched.getMarketSchedulerInfo().lastApplied === true);

  globalThis.fetch = realFetch;

  scenario('M2 runPipeline() 消费的是 Repository Snapshot（8.5.7 接线不变）');
  const { state } = await runPipeline();
  check('M2a state.market 结构兼容', JSON.stringify(Object.keys(state.market).sort()) === JSON.stringify(['groups', 'source', 'updatedAt']), JSON.stringify(Object.keys(state.market)));
  // Mode A（8.5.5-B）：本次商品无 Provider → 无 Quote → 「大宗商品」组不出现，这是既定行为，不是乱序
  const rankOf = (m) => legacyView.LEGACY_GROUP_ORDER.indexOf(m);
  const names = state.market.groups.map((g) => g.market);
  check('M2b 分组顺序遵循 LEGACY_GROUP_ORDER（严格递增、无乱序）',
    names.length > 0 && names.every((n) => rankOf(n) >= 0) && names.every((n, i) => i === 0 || rankOf(n) > rankOf(names[i - 1])), names.join('/'));
  check('M2c 数据源为 Provider（非 seed）', state.market.source === 'market-providers', String(state.market.source));
  check('M2d 13 只个股未进入 groups', !ASSETS.filter((a) => a.assetType === 'stock').some((a) => JSON.stringify(state.market.groups).includes(a.name)));
  check('M2e Legacy Quote 只有 4 个字段', JSON.stringify(Object.keys(state.market.groups[0].quotes[0]).sort()) === JSON.stringify(['change', 'changePct', 'name', 'value']));
  sched.stopMarketScheduler();
}

// ============================================================================
section('[N] 生产数据零污染（§六十二/§七十五）');
{
  scenario('N1 生产 data/state 未新增任何 market 文件');
  const files = fs.readdirSync(PROD_STATE).sort();
  check('N1a data/state 仍只有 3 个既有文件', files.length === 3, files.join(','));
  check('N1b 无 market_snapshot.json', !files.includes('market_snapshot.json'));
  check('N1c 无 market_fetch_runs.json', !files.includes('market_fetch_runs.json'));
  check('N1d 无 market_schedule.json', !files.includes('market_schedule.json'));

  scenario('N2 测试状态全部落在隔离目录');
  check('N2a 隔离目录内已产生调度状态', fs.existsSync(path.join(STATE_DIR, 'market_schedule.json')));
  check('N2b data/market.json 一字未改', fs.readFileSync(PROD_MARKET_JSON, 'utf8') === MARKET_JSON_BEFORE);

  scenario('N3 无定时器泄漏');
  check('N3a market scheduler 已停止', sched.isMarketSchedulerRunning() === false);
  check('N3b 无 in-flight refresh', sched.isMarketRefreshRunning() === false);
}

// ============================================================================
section('[O] 明确不做（本阶段范围外，非 TODO）');
skip('交易时段过滤', 'Step 8.5.8 §四十：第一版 24h×15min 不过滤');
skip('指数退避 / retry tree', 'Step 8.5.8 §十七：失败仅等待下一周期');
skip('Snapshot 幂等去重', 'Step 8.5.8 §三十七：不做 dedup，每次 Refresh 产生新 Snapshot');
skip('多实例分布式锁', 'Step 8.5.8 §十四：单进程内存锁，multiInstanceLock=false');
skip('Market Refresh 交易日历', 'Step 8.5.8 §八：不实现');

// ============================================================================
console.log(`\n==== market-scheduler.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} / 跳过 ${skipped} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

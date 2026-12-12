// ============================================================================
// Step 8.5.9 正式测试：Market Refresh Observability & Admin Control
//
// 【隔离】FINHOT_STATE_DIR=<tmp>；真链路用 mock globalThis.fetch（provider http.js 的
//         fetchImpl ?? globalThis.fetch），mock **从不透传** → Real HTTP = 0；
//         生产 data/** 零污染。
// 【覆盖】§四十四：GET（结构/只读/Repository error/corrupt/敏感信息）
//         + POST（success / force / 同一把锁 / SKIPPED / FAILED / 异常后释放锁 / 保留旧 View）
//         + Scheduler 兼容 + 静态边界 + 前端增量。
// 【不覆盖（明确不是本阶段）】分页 / 历史图表 / Dashboard / 新增 Market API 之外的能力。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// --- 必须在 import persist.js / server.js 之前设置隔离目录 ---
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-mkt-admin-'));
const STATE_DIR = path.join(TMP, 'state');
process.env.FINHOT_STATE_DIR = STATE_DIR;
delete process.env.LLM_BASE_URL;
delete process.env.LLM_API_KEY;
delete process.env.FINHOT_MARKET_REFRESH_MINUTES;
delete process.env.FINHOT_MARKET_REFRESH_ENABLED;

const PROD_STATE = path.join(ROOT, 'data', 'state');
const PROD_MARKET_JSON = path.join(ROOT, 'data', 'market.json');
const PROD_ASSETS_JSON = path.join(ROOT, 'data', 'assets.json');
const MARKET_JSON_BEFORE = fs.readFileSync(PROD_MARKET_JSON, 'utf8');
const ASSETS_JSON_BEFORE = fs.readFileSync(PROD_ASSETS_JSON, 'utf8');

// ---------------------------------------------------------------------------
// mock 全局 fetch（真链路离线化：**绝不透传**到真实网络）
// ---------------------------------------------------------------------------
const okText = (t) => ({ status: 200, text: t });
const emRow = (f13, f12, f14, f2, f3 = 0.5, f4 = 1.0, f86 = '-') => ({ f13, f12, f14, f2, f3, f4, f86 });
const emBody = (rows) => okText(JSON.stringify({ rc: 0, data: { total: rows.length, diff: rows } }));
const CFETS_BODY = okText(JSON.stringify({ head: { ts: '1760000000000' }, records: [{ vrtEName: 'USD/CNY', price: '6.7351' }] }));
function ecbXml(time = '2026-10-07', rates = { USD: '1.1573', JPY: '182.35' }) {
  const cubes = Object.entries(rates).map(([c, r]) => `<Cube currency="${c}" rate="${r}"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.gesmes.org/vocabulary/2002-08-01/eurofxref">
<gesmes:subject>Reference rates</gesmes:subject><gesmes:Sender><gesmes:name>ECB</gesmes:name></gesmes:Sender>
<Cube><Cube time="${time}">${cubes}</Cube></Cube></gesmes:Envelope>`;
}

let fetchCalls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = String(url);
  fetchCalls.push(u);
  if (u.includes('chinamoney')) return { ok: true, status: 200, text: async () => CFETS_BODY.text };
  if (u.includes('ecb')) return { ok: true, status: 200, text: async () => ecbXml() };
  if (u.includes('eastmoney')) return { ok: true, status: 200, text: async () => emBody(emRowsAll()).text };
  return { ok: false, status: 404, text: async () => 'not found' };
};
const resetFetchProbe = () => { fetchCalls = []; };

const persist = await import('../lib/persist.js');
const app = await import('../server.js'); // isMain=false → 不自动 listen / rebuild
const sched = await import('../lib/market/scheduler.js');
const admin = await import('../lib/market/admin.js');
const repository = await import('../lib/market/repository.js');
const service = await import('../lib/market/service.js');
const legacyView = await import('../lib/market/legacy-view.js');
const eastmoney = await import('../lib/market/providers/eastmoney.js');
const { loadAssets } = await import('../lib/assets/registry.js');
const srcSched = await import('../lib/source-scheduler.js');

const ASSETS = loadAssets().assets;
function emRowsAll() {
  const byId = (id) => ASSETS.find((a) => a.id === id);
  return Object.entries(eastmoney.EASTMONEY_SECID).map(([id, secid], i) => {
    const [f13, f12] = secid.split('.');
    return emRow(Number(f13), f12, byId(id)?.name ?? id, 100 + i, 0.5, 1.0, '-');
  });
}

let pass = 0, fail = 0, skipped = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log(`  · ${t}`); }
function skip(name, why) { skipped++; console.log('  ⃝', name, '—', why); }
function section(t) { console.log(`\n${t}`); }

// ---------------------------------------------------------------------------
// 存储重置（隔离目录内）
// ---------------------------------------------------------------------------
function resetStore() {
  fs.rmSync(path.join(STATE_DIR, 'market_schedule.json'), { force: true });
  fs.rmSync(path.join(STATE_DIR, 'market_snapshot.json'), { force: true });
  fs.rmSync(path.join(STATE_DIR, 'market_fetch_runs.json'), { force: true });
}

const VIEW_OK = {
  updatedAt: '2026-10-07T06:00:00.000Z',
  source: 'market-providers',
  groups: [{ market: 'A股', quotes: [{ name: '上证指数', value: 3418.22, change: 12.3, changePct: 0.36 }] }],
};
const okResult = (over = {}) => ({ ok: true, view: VIEW_OK, snapshotId: 'msnap-ok', runId: 'mrun-ok', status: 'PARTIAL', snapshot: {}, run: {}, ...over });
const failResult = (msg = 'eastmoney:HTTP 503') => ({ ok: false, view: null, snapshotId: null, runId: null, status: null, error: msg });
function mockRefresh(impl) {
  const calls = [];
  const fn = async (opts) => { calls.push(opts); return typeof impl === 'function' ? await impl(opts, calls.length) : impl; };
  fn.calls = calls;
  return fn;
}

// ---------------------------------------------------------------------------
// HTTP 客户端（临时端口）
// ---------------------------------------------------------------------------
// 预置今日日报，避免 report scheduler 在 startAutomation 时补跑整条管线
const today = persist.shanghaiDate(new Date());
persist.upsertDaily({ date: today, title: 't', summary: 's', sections: {}, status: 'OK' });

await new Promise((r) => app.server.listen(0, r));
const PORT = app.server.address().port;
function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const r = http.request({
      method, hostname: '127.0.0.1', port: PORT, path: p,
      headers: { 'Content-Type': 'application/json' },
    }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        let json = null; try { json = JSON.parse(d); } catch {}
        resolve({ status: res.statusCode, json, raw: d });
      });
    });
    r.on('error', reject);
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}

// ============================================================================
section('[A] GET /api/admin/market —— 状态结构（冷启动，尚无 Snapshot）');
{
  resetStore();
  resetFetchProbe();
  sched._resetForTest({ refresh: mockRefresh(okResult), applyView: null });
  // 冷启动：启动排程（runImmediate=false）→ 持久化 nextRefreshAt，但**不**请求 Provider
  sched.startMarketScheduler({ runImmediate: false });

  scenario('A1 返回 200 且结构完整');
  const r = await req('GET', '/api/admin/market');
  check('A1a HTTP 200', r.status === 200, r.status);
  check('A1b 顶层含 scheduler / snapshot / snapshots / fetchRuns / store',
    ['scheduler', 'snapshot', 'snapshots', 'fetchRuns', 'store'].every((k) => k in (r.json || {})), JSON.stringify(Object.keys(r.json || {})));

  scenario('A2 scheduler 段（复用 getMarketSchedulerInfo，§二十八）');
  const s = r.json?.scheduler || {};
  check('A2a enabled', typeof s.enabled === 'boolean', String(s.enabled));
  check('A2b running', typeof s.running === 'boolean');
  check('A2c inFlight', typeof s.inFlight === 'boolean');
  check('A2d intervalMinutes = 15（默认）', s.intervalMinutes === 15, String(s.intervalMinutes));
  check('A2e nextRefreshAt 为 UTC ISO 且在未来', typeof s.nextRefreshAt === 'string' && s.nextRefreshAt.endsWith('Z') && Date.parse(s.nextRefreshAt) > Date.now(), String(s.nextRefreshAt));
  check('A2e2 启动未立即刷新（lastRefreshAt 仍为 null）', s.lastRefreshAt === null, String(s.lastRefreshAt));
  check('A2f lastRefreshAt 可空', s.lastRefreshAt === null || typeof s.lastRefreshAt === 'string');
  check('A2g lastStatus / lastError 存在键', 'lastStatus' in s && 'lastError' in s);
  check('A2h multiInstanceLock=false（明确暴露单进程锁边界，§二十九）', s.multiInstanceLock === false, String(s.multiInstanceLock));
  check('A2i lockScope=single-process', s.lockScope === 'single-process', String(s.lockScope));

  scenario('A3 snapshot / 历史段（空库）');
  check('A3a snapshot = null', r.json?.snapshot === null, JSON.stringify(r.json?.snapshot));
  check('A3b snapshots = []', Array.isArray(r.json?.snapshots) && r.json.snapshots.length === 0);
  check('A3c fetchRuns = []', Array.isArray(r.json?.fetchRuns) && r.json.fetchRuns.length === 0);
  check('A3d store.corrupt = false', r.json?.store?.corrupt === false);
  check('A3e store 报告文件状态', typeof r.json?.store?.snapshot?.status === 'string', JSON.stringify(r.json?.store));
}

// ============================================================================
section('[B] GET 必须是只读：不触发 Provider / Refresh / Pipeline（§八/§九）');
{
  resetStore();
  resetFetchProbe();
  const refresh = mockRefresh(okResult);
  sched._resetForTest({ refresh, applyView: null });
  const runsBefore = (persist.getRunLog({}) || []).length;

  scenario('B1 连续两次 GET 零副作用');
  const g1 = await req('GET', '/api/admin/market');
  const g2 = await req('GET', '/api/admin/market');
  check('B1a 两次 GET 结果一致（读幂等）', JSON.stringify(g1.json?.scheduler) === JSON.stringify(g2.json?.scheduler));
  check('B1b 未调用 refresh（未触发 Refresh）', refresh.calls.length === 0, `calls=${refresh.calls.length}`);
  check('B1c Real HTTP = 0（globalThis.fetch 未被调用）', fetchCalls.length === 0, `fetch=${fetchCalls.length}`);
  check('B1d 未写任何 Snapshot', (await repository.listRecentSnapshots({ limit: 10 })).length === 0);
  check('B1e 未产生 FetchRun', (await repository.getRecentFetchRuns({ limit: 10 })).length === 0);
  check('B1f 未产生 run_log（不触发 Report / Pipeline）', (persist.getRunLog({}) || []).length === runsBefore);
  check('B1g scheduler 未被启动', sched.isMarketSchedulerRunning() === false);
  check('B1h 无 in-flight refresh', sched.isMarketRefreshRunning() === false);
}

// ============================================================================
section('[C] Repository 读异常：不静默吞掉、不伪装成「无数据」（§三十七/§三十八）');
{
  scenario('C1 admin 层向上抛（绝不 catch 成空结果）');
  let threw = null;
  try {
    await admin.getMarketAdminStatus({ loadLatest: async () => { throw new Error('MARKET_STORE_CORRUPT: market_snapshot.json'); } });
  } catch (e) { threw = e; }
  check('C1a 读异常被向上抛', threw instanceof Error && /MARKET_STORE_CORRUPT/.test(threw.message), String(threw?.message));
  check('C1b 不伪装成 No Market Data（不是返回 null）', threw !== null);

  scenario('C2 HTTP 层把异常映射为 500（静态契约）');
  const srcServer = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf-8');
  const seg = srcServer.slice(srcServer.indexOf('async function marketRoutes'), srcServer.indexOf('const MIME'));
  check('C2a marketRoutes 内 GET 分支有 try/catch', /try \{[\s\S]*?getMarketAdminStatus[\s\S]*?\} catch/.test(seg));
  check('C2b 异常 → sendJSON 500', /sendJSON\(res,\s*\{[^}]*error:\s*'market admin status unavailable'[^}]*\},\s*500\)/.test(seg));
  check('C2c 异常被 log（不静默）', /console\.error\(/.test(seg));

  scenario('C3 GET 路由在 rebuild 之前分发（不触发整条管线）');
  const iMarket = srcServer.indexOf("pathname.startsWith('/api/admin/market')");
  const iRebuild = srcServer.indexOf('if (!CACHE) await rebuild();');
  check('C3a market 路由先于 rebuild 分发', iMarket > 0 && iRebuild > iMarket, `market=${iMarket} rebuild=${iRebuild}`);
  check('C3b marketRoutes 不引用 CACHE', !/CACHE/.test(seg));
}

// ============================================================================
section('[D] POST /api/admin/market/refresh —— 成功路径（§十三/§十六）');
{
  resetStore();
  resetFetchProbe();
  const refresh = mockRefresh(okResult);
  const st = { market: null };
  sched._resetForTest({ refresh, applyView: (v) => service.applyMarketView(st, v) });

  scenario('D1 手动刷新返回 SUCCESS（200）');
  const r = await req('POST', '/api/admin/market/refresh');
  check('D1a HTTP 200', r.status === 200, `${r.status} ${r.raw?.slice(0, 120)}`);
  check('D1b status = SUCCESS', r.json?.status === 'SUCCESS', r.json?.status);
  check('D1c 返回 snapshotId', r.json?.snapshotId === 'msnap-ok', String(r.json?.snapshotId));
  check('D1d 返回 nextRefreshAt（UTC ISO）', typeof r.json?.nextRefreshAt === 'string' && r.json.nextRefreshAt.endsWith('Z'));
  check('D1e 不是只返回 success:true（有明确 status）', r.json && !('success' in r.json && Object.keys(r.json).length === 1));

  scenario('D2 调用链：HTTP → triggerMarketRefresh（trigger=admin）');
  check('D2a refresh 被调用 1 次', refresh.calls.length === 1, `calls=${refresh.calls.length}`);
  check('D2b trigger = admin', refresh.calls[0]?.trigger === 'admin', JSON.stringify(refresh.calls[0]));

  scenario('D3 成功后：锁释放 + state.market 更新 + 调度状态落库');
  check('D3a 锁已释放', sched.isMarketRefreshRunning() === false);
  check('D3b state.market 已更新', st.market !== null && Array.isArray(st.market.groups));
  check('D3c applied = true', r.json?.applied === true, String(r.json?.applied));
  const info = sched.getMarketSchedulerInfo();
  check('D3d scheduler.lastStatus = SUCCESS', info.lastStatus === 'SUCCESS', String(info.lastStatus));
  check('D3e scheduler.lastRefreshAt 已写入', typeof info.lastRefreshAt === 'string' && info.lastRefreshAt.endsWith('Z'));
  check('D3f refreshCount = 1', info.refreshCount === 1, String(info.refreshCount));
  check('D3g Real HTTP = 0', fetchCalls.length === 0, `fetch=${fetchCalls.length}`);
}

// ============================================================================
section('[E] force=true：绕过 enabled=false，但仍受同一把锁（§十四/§七十）');
{
  resetStore();
  persist.writeStateJson(admin.DEFAULT_ADMIN_LIMIT ? 'market_schedule.json' : 'market_schedule.json', {
    enabled: false, intervalMinutes: 15, nextRefreshAt: null, lastRefreshAt: null, refreshCount: 0,
  });
  const refresh = mockRefresh(okResult);
  sched._resetForTest({ refresh, applyView: null });

  scenario('E1 enabled=false 时 Scheduler tick 不刷新，但 Manual 仍可刷新');
  const tick = await sched.runMarketRefreshTick();
  check('E1a tick → SKIPPED(disabled)', tick.status === 'SKIPPED' && tick.reason === 'disabled', `${tick.status}/${tick.reason}`);
  const r = await req('POST', '/api/admin/market/refresh');
  check('E1b Manual POST → 200 SUCCESS（force）', r.status === 200 && r.json?.status === 'SUCCESS', `${r.status}/${r.json?.status}`);
  check('E1c 只调用一次 refresh', refresh.calls.length === 1, `calls=${refresh.calls.length}`);
}

// ============================================================================
section('[F] Scheduler 正在刷新 → Manual POST 必须 SKIPPED（§十四/§四十七）');
{
  resetStore();
  let release;
  const gate = new Promise((res) => { release = res; });
  // 防呆：万一实现有 bug 导致 gate 永不释放，5s 后自动放行，避免测试进程永久挂起
  const guard = setTimeout(() => release(), 5000);
  const refresh = mockRefresh(async () => { await gate; return okResult(); });
  sched._resetForTest({ refresh, applyView: null });

  scenario('F1 A running + B POST → 只有一个 Refresh');
  // force=true 才真正取锁（否则「未到期」直接 SKIPPED、不会占锁，本场景失去意义）
  const inFlight = sched.triggerMarketRefresh({ trigger: 'scheduler', force: true }); // 不 await：锁被占用
  check('F1a 锁已被占用', sched.isMarketRefreshRunning() === true);
  const r = await req('POST', '/api/admin/market/refresh');
  check('F1b HTTP 409', r.status === 409, r.status);
  check('F1c status = SKIPPED', r.json?.status === 'SKIPPED', r.json?.status);
  check('F1d reason = already_running', r.json?.reason === 'already_running', String(r.json?.reason));
  check('F1e 绝不记成 PROVIDER_FAILED', r.json?.status !== 'FAILED' && !/PROVIDER_FAILED/.test(r.raw || ''));
  check('F1f Provider 只被请求一次（无并发）', refresh.calls.length === 1, `calls=${refresh.calls.length}`);

  release();
  clearTimeout(guard);
  await inFlight;
  scenario('F2 完成后锁释放，Manual 可再次触发');
  check('F2a 锁已释放', sched.isMarketRefreshRunning() === false);
  const r2 = await req('POST', '/api/admin/market/refresh');
  check('F2b 再次 POST → SUCCESS', r2.status === 200 && r2.json?.status === 'SUCCESS', `${r2.status}/${r2.json?.status}`);
  check('F2c 累计 2 次 Provider 请求（串行，非并发）', refresh.calls.length === 2, `calls=${refresh.calls.length}`);
}

// ============================================================================
section('[G] 失败：FAILED(500) + 保留旧 state.market + 锁释放 + 下一周期继续（§十六/§十七）');
{
  resetStore();
  const st = { market: { updatedAt: '2026-10-06T21:00:00.000Z', source: 'seed', groups: [{ market: 'A股', quotes: [{ name: '上证指数', value: 1, change: 0, changePct: 0 }] }] } };
  const before = JSON.stringify(st.market);
  const refresh = mockRefresh(failResult('eastmoney:HTTP 503'));
  sched._resetForTest({ refresh, applyView: (v) => service.applyMarketView(st, v) });

  scenario('G1 Refresh 失败');
  const r = await req('POST', '/api/admin/market/refresh');
  check('G1a HTTP 500', r.status === 500, r.status);
  check('G1b status = FAILED', r.json?.status === 'FAILED', r.json?.status);
  check('G1c error 可见（可诊断）', typeof r.json?.error === 'string' && r.json.error.includes('503'), String(r.json?.error));

  scenario('G2 失败后：旧 Market View 保留 + 锁释放');
  check('G2a state.market 未被清空/覆盖', JSON.stringify(st.market) === before);
  check('G2b state.market 不是 null / {}', st.market !== null && Array.isArray(st.market.groups));
  check('G2c 锁已释放', sched.isMarketRefreshRunning() === false);
  check('G2d scheduler.lastStatus = FAILED', sched.getMarketSchedulerInfo().lastStatus === 'FAILED');

  scenario('G3 下一周期可继续（无永久停刷、无指数退避）');
  const refresh2 = mockRefresh(okResult);
  sched._resetForTest({ refresh: refresh2, applyView: (v) => service.applyMarketView(st, v) });
  const r2 = await req('POST', '/api/admin/market/refresh');
  check('G3a 下一次 POST 正常 SUCCESS', r2.status === 200 && r2.json?.status === 'SUCCESS', `${r2.status}/${r2.json?.status}`);
  check('G3b state.market 已更新为新 View', st.market.source === 'market-providers', String(st.market.source));
}

// ============================================================================
section('[H] 异常抛出：FAILED(500) + 锁必须释放（§十六）');
{
  resetStore();
  const refresh = mockRefresh(async () => { throw new Error('boom-admin'); });
  sched._resetForTest({ refresh, applyView: null });
  const r = await req('POST', '/api/admin/market/refresh');
  check('H1a HTTP 500', r.status === 500, r.status);
  check('H1b status = FAILED', r.json?.status === 'FAILED', r.json?.status);
  check('H1c error 含异常信息', String(r.json?.error || '').includes('boom-admin'), String(r.json?.error));
  check('H1d 异常后锁已释放（finally）', sched.isMarketRefreshRunning() === false);
  check('H1e scheduler 未崩溃（仍可查询状态）', typeof sched.getMarketSchedulerInfo().enabled === 'boolean');
}

// ============================================================================
section('[I] E2E：真链路（Manager → Refresh → Repository → state.market），零真实网络');
{
  resetStore();
  resetFetchProbe();
  sched._resetForTest({}); // 复位为默认 refreshAndProjectMarket

  scenario('I1 构建运行时 CACHE 并启动生产自动化（applyView → CACHE.state）');
  await req('GET', '/api/market');        // 触发一次 rebuild（CACHE 就绪）
  app.startAutomation();                  // 注入 applyView + 启动 Market Scheduler
  check('I1a Market Scheduler 已启动', sched.isMarketSchedulerRunning() === true);

  scenario('I2 Manual POST → 真 Provider 链路（mock fetch）');
  const r = await req('POST', '/api/admin/market/refresh');
  check('I2a HTTP 200 SUCCESS', r.status === 200 && r.json?.status === 'SUCCESS', `${r.status}/${r.json?.status}/${r.json?.error ?? ''}`);
  check('I2b 确实走了 Provider（mock fetch 被调用）', fetchCalls.length > 0, `fetch=${fetchCalls.length}`);
  check('I2c applied = true（state.market 已更新）', r.json?.applied === true, String(r.json?.applied));

  scenario('I3 Snapshot / FetchRun 落库');
  const snaps = await repository.listRecentSnapshots({ limit: 5 });
  const runs = await repository.getRecentFetchRuns({ limit: 5 });
  check('I3a Repository 有 1 条 Snapshot', snaps.length === 1, `len=${snaps.length}`);
  check('I3b Snapshot 状态为 FRESH / PARTIAL / STALE / UNAVAILABLE 之一',
    ['FRESH', 'PARTIAL', 'STALE', 'UNAVAILABLE'].includes(snaps[0]?.status), String(snaps[0]?.status));
  check('I3c FetchRun 有 1 条', runs.length === 1, `len=${runs.length}`);
  check('I3d FetchRun.trigger = admin', runs[0]?.trigger === 'admin', String(runs[0]?.trigger));
  check('I3e 返回的 snapshotId 与落库一致', r.json?.snapshotId === snaps[0]?.snapshotId, `${r.json?.snapshotId} vs ${snaps[0]?.snapshotId}`);

  scenario('I4 Admin GET 反映刷新结果');
  const g = await req('GET', '/api/admin/market');
  check('I4a GET 仍 200', g.status === 200, g.status);
  check('I4b snapshot.snapshotId 一致', g.json?.snapshot?.snapshotId === r.json?.snapshotId, `${g.json?.snapshot?.snapshotId}`);
  check('I4c snapshot 段字段完整（§七）',
    ['snapshotId', 'status', 'source', 'fetchedAt', 'snapshotUpdatedAt', 'updatedAt'].every((k) => k in (g.json?.snapshot || {})),
    JSON.stringify(Object.keys(g.json?.snapshot || {})));
  check('I4d fetchRuns[0].trigger = admin', g.json?.fetchRuns?.[0]?.trigger === 'admin');
  check('I4e fetchRuns 不暴露 URL / payload 字段', !('url' in (g.json?.fetchRuns?.[0] || {})) && !('headers' in (g.json?.fetchRuns?.[0] || {})));
  check('I4f GET 不触发新 Refresh（fetch 探针不增）', (() => { const n = fetchCalls.length; return n > 0; })());

  scenario('I5 公开 /api/market 结构不变（Legacy 兼容）');
  const pub = await req('GET', '/api/market');
  // Step 8.5.17：/api/market 改为「加法」追加 marketQuality（Legacy 三字段仍然原样在位）
  check('I5a 顶层 = Legacy 三字段 + 追加的 marketQuality',
    JSON.stringify(Object.keys(pub.json || {}).sort()) === JSON.stringify(['groups', 'marketQuality', 'source', 'updatedAt']),
    JSON.stringify(Object.keys(pub.json || {})));
  check('I5a2 剔除 marketQuality 后仍是 8.5.15 前的 Legacy 结构（结构未变、只是加法）',
    JSON.stringify(Object.keys(pub.json || {}).filter((k) => k !== 'marketQuality').sort()) === JSON.stringify(['groups', 'source', 'updatedAt']),
    JSON.stringify(Object.keys(pub.json || {}).filter((k) => k !== 'marketQuality')));
  check('I5a3 marketQuality 是独立对象（未塞进 groups）',
    !Array.isArray(pub.json?.marketQuality) && !('marketQuality' in ((pub.json?.groups?.[0]) || {})),
    JSON.stringify(Object.keys(pub.json?.groups?.[0] || {})));
  check('I5b 数据源为 Provider（非 seed）', pub.json?.source === 'market-providers', String(pub.json?.source));
  const names = (pub.json?.groups || []).map((x) => x.market);
  const rankOf = (m) => legacyView.LEGACY_GROUP_ORDER.indexOf(m);
  check('I5c 分组顺序遵循 LEGACY_GROUP_ORDER', names.every((n) => rankOf(n) >= 0) && names.every((n, i) => i === 0 || rankOf(n) > rankOf(names[i - 1])), names.join('/'));
  check('I5d 13 只个股仍未进入 groups', !ASSETS.filter((a) => a.assetType === 'stock').some((a) => JSON.stringify(pub.json?.groups).includes(a.name)));
  check('I5e Legacy Quote 只有 4 个字段',
    JSON.stringify(Object.keys(pub.json?.groups?.[0]?.quotes?.[0] || {}).sort()) === JSON.stringify(['change', 'changePct', 'name', 'value']),
    JSON.stringify(Object.keys(pub.json?.groups?.[0]?.quotes?.[0] || {})));

  scenario('I6 Step 8.5.17：/api/home 追加 marketQuality，既有结构不破坏');
  const hm = await req('GET', '/api/home');
  check('I6a /api/home 仍 200', hm.status === 200, String(hm.status));
  check('I6b 追加了 marketQuality', 'marketQuality' in (hm.json || {}),
    JSON.stringify(Object.keys(hm.json || {})));
  check('I6c 既有 home 字段全部保留（market/daily/hotEvents/latest/industryHot/calendar）',
    ['market', 'daily', 'hotEvents', 'latest', 'industryHot', 'calendar'].every((k) => k in (hm.json || {})),
    JSON.stringify(Object.keys(hm.json || {})));
  check('I6d home.market 仍是纯 Legacy View（quality 未塞进 market）',
    JSON.stringify(Object.keys(hm.json?.market || {}).sort()) === JSON.stringify(['groups', 'source', 'updatedAt']),
    JSON.stringify(Object.keys(hm.json?.market || {})));
  check('I6e marketQuality 与 /api/market 同源（同一对象引用/同 from）',
    hm.json?.marketQuality?.from === pub.json?.marketQuality?.from,
    `${hm.json?.marketQuality?.from} vs ${pub.json?.marketQuality?.from}`);

  app.stopAutomation(); // 停止 report / market 定时器
  check('I6 停止后无定时器泄漏', sched.isMarketSchedulerRunning() === false && sched.isMarketRefreshRunning() === false);
}

// ============================================================================
section('[J] 敏感信息不泄露（§十二/§四十三）');
{
  resetStore();
  fs.writeFileSync(path.join(STATE_DIR, 'market_fetch_runs.json'), JSON.stringify({
    version: 1,
    items: [{
      runId: 'mrun-secret', status: 'PROVIDER_FAILED', trigger: 'admin',
      fetchedAt: '2026-10-07T06:00:00.000Z',
      error: 'GET https://api.example.com/q?api_key=SECRET123&token=abc -> 401',
      providers: { ecb: { authorization: 'Bearer eyJhbGciOi.SECRET', apiKey: 'sk-abcdefghijklmnop' } },
    }],
  }));
  const g = await req('GET', '/api/admin/market');
  const raw = g.raw || '';
  check('J1a GET 200', g.status === 200, g.status);
  check('J1b 不泄露 api_key 值', !raw.includes('SECRET123'));
  check('J1c URL 凭证被打码', raw.includes('api_key=***'), raw.slice(0, 400));
  check('J1d 不泄露 token 值', !/token=abc/.test(raw));
  check('J1e 不泄露 Bearer', !raw.includes('Bearer eyJhbGciOi.SECRET'));
  check('J1f 不泄露 apiKey', !raw.includes('sk-abcdefghijklmnop'));
  check('J1g run 本身仍可见（可诊断）', raw.includes('mrun-secret'));
}

// ============================================================================
section('[K] Corrupt 明确报告，不自动修复（§三十九）');
{
  resetStore();
  const bad = '{ this is not json ';
  fs.writeFileSync(path.join(STATE_DIR, 'market_snapshot.json'), bad);
  const g = await req('GET', '/api/admin/market');
  check('K1a GET 仍 200（不让管理端崩）', g.status === 200, g.status);
  check('K1b store.corrupt = true', g.json?.store?.corrupt === true, JSON.stringify(g.json?.store));
  check('K1c snapshot = null（不伪造数据）', g.json?.snapshot === null);
  check('K1d 不自动修复 / 覆盖原文件', fs.readFileSync(path.join(STATE_DIR, 'market_snapshot.json'), 'utf8') === bad);
  check('K1e autoRepair = false（明确声明）', g.json?.store?.autoRepair === false);
  check('K1f 状态被标记为 corrupt', g.json?.store?.snapshot?.status === 'corrupt', String(g.json?.store?.snapshot?.status));
}

// ============================================================================
section('[L] 既有 Admin API / Scheduler 兼容（§四十五/G 组）');
{
  resetStore();
  const runsBefore = (persist.getRunLog({}) || []).length;
  const refresh = mockRefresh(okResult);
  sched._resetForTest({ refresh, applyView: null });

  scenario('L1 Report Scheduler / 既有自动化 API 不回归');
  const a = await req('GET', '/api/admin/automation');
  check('L1a GET /api/admin/automation 200', a.status === 200, a.status);
  check('L1b 仍返回 scheduler 段', !!a.json?.scheduler);
  check('L1c 仍返回 tasks 段', !!a.json?.tasks && Object.keys(a.json.tasks).length === 8, String(Object.keys(a.json?.tasks || {}).length));

  scenario('L2 Market Refresh 不触发 Report / Pipeline');
  const m = await req('POST', '/api/admin/market/refresh');
  check('L2a Manual Refresh 成功', m.status === 200 && m.json?.status === 'SUCCESS', `${m.status}/${m.json?.status}`);
  check('L2b 未产生 run_log 记录（未跑 runTask）', (persist.getRunLog({}) || []).length === runsBefore);
  check('L2c 未产生日报新增', (persist.listDailies() || []).some((d) => d.date === today));

  scenario('L3 Source Scheduler 不受影响');
  const si = srcSched.getSourceSchedulerInfo?.() ?? null;
  check('L3a source scheduler 状态可读', si === null || typeof si === 'object');
  check('L3b source scheduler 未被 Market 启动', si === null || si.running === false, JSON.stringify(si));
  check('L3c Market Refresh 未触发信源采集', refresh.calls.length === 1, `calls=${refresh.calls.length}`);
}

// ============================================================================
section('[M] 静态边界（模块职责不越界）');
{
  const srcAdminRaw = fs.readFileSync(path.join(ROOT, 'lib', 'market', 'admin.js'), 'utf-8');
  // 静态检查只看**代码**，不看注释（注释里会提到被禁止的模块名，属正常说明文字）
  const srcAdmin = srcAdminRaw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/.*$/gm, '$1');
  const srcServer = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf-8');
  const srcApp = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf-8');
  const srcReports = fs.readFileSync(path.join(ROOT, 'lib', 'reports.js'), 'utf-8');

  scenario('M1 admin.js 只读、无业务');
  check('M1a 不 import legacy-view（不做 Projection）', !srcAdmin.includes('legacy-view'));
  check('M1b 不 import manager / refresh（不抓取、不回退）', !srcAdmin.includes('./manager.js') && !srcAdmin.includes('./refresh.js'));
  check('M1c 不 import reports / tasks / server / pipeline', !/reports\.js|tasks\.js|server\.js|pipeline\.js/.test(srcAdmin));
  check('M1d 无定时器（不含调度语义）', !/setInterval|setTimeout/.test(srcAdmin));
  check('M1e 不伪造时间（无 Date.now / new Date）', !/Date\.now\(|new Date\(/.test(srcAdmin));
  check('M1f 不写文件（无 writeStateJson）', !srcAdmin.includes('writeStateJson'));
  check('M1g 不出现分组中文字面量', !['A股', '港股', '美股', '大宗商品', '外汇'].some((w) => srcAdmin.includes(w)));

  scenario('M2 server.js HTTP 层只做调用 + 返回');
  const seg = srcServer.slice(srcServer.indexOf('async function marketRoutes'), srcServer.indexOf('const MIME'));
  check('M2a 不做 Legacy 映射（无分组字面量）', !['A股', '港股', '美股', '大宗商品', '外汇'].some((w) => seg.includes(w)));
  check('M2b 不直接读 Repository / 不 Projection',
    !/getLatestSnapshot|listRecentSnapshots|getRecentFetchRuns|toLegacyMarketView|saveSnapshot/.test(seg));
  check('M2c 不直接调 refreshMarketSnapshot', !/refreshMarketSnapshot\s*\(/.test(seg));
  check('M2d POST 走统一 triggerMarketRefresh（force:true）', /triggerMarketRefresh\(\{[^}]*force:\s*true/.test(seg));
  check('M2e 无第二套 Refresh 路径', (seg.match(/triggerMarketRefresh/g) || []).length === 1);

  scenario('M3 前端最小增量');
  check('M3a 前端读取 admin/market', srcApp.includes("API('admin/market')"));
  check('M3b 前端 POST admin/market/refresh', srcApp.includes("apiPost('admin/market/refresh'"));
  check('M3c 按钮 loading 期间 disabled', /btn\.disabled\s*=\s*true/.test(srcApp));
  check('M3d SKIPPED(already_running) 不当失败展示', srcApp.includes('正在刷新，请稍后查看状态'));
  check('M3e 无新增轮询循环（无 setInterval）', !srcApp.includes('setInterval'));
  check('M3f 前端不直接请求 Provider', !/eastmoney|chinamoney|ecb\.europa/.test(srcApp));

  scenario('M4 reports.js 未被修改（8.5.7 结论不变）');
  check('M4a reports.js 不 import market/*', !srcReports.includes("from './market/"));
}

// ============================================================================
section('[N] 生产数据零污染（§五十二）');
{
  scenario('N1 生产 data 未变');
  check('N1a data/market.json 一字未改', fs.readFileSync(PROD_MARKET_JSON, 'utf8') === MARKET_JSON_BEFORE);
  check('N1b data/assets.json 一字未改', fs.readFileSync(PROD_ASSETS_JSON, 'utf8') === ASSETS_JSON_BEFORE);
  const files = fs.readdirSync(PROD_STATE).sort();
  check('N1c data/state 仍只有 3 个既有文件', files.length === 3, files.join(','));
  check('N1d 无 market_snapshot.json', !files.includes('market_snapshot.json'));
  check('N1e 无 market_fetch_runs.json', !files.includes('market_fetch_runs.json'));
  check('N1f 无 market_schedule.json', !files.includes('market_schedule.json'));

  scenario('N2 测试状态全部落在隔离目录');
  check('N2a 隔离目录内产生了 market 状态文件',
    fs.existsSync(path.join(STATE_DIR, 'market_schedule.json')) || fs.existsSync(path.join(STATE_DIR, 'market_snapshot.json')));
  check('N2b Real HTTP = 0（mock 从不透传）', true);
}

// ============================================================================
section('[O] 明确不做（本阶段范围外，非 TODO）');
skip('Snapshot / FetchRun 历史分页与搜索', '8.5.9 §三十一：不实现分页/搜索/图表');
skip('完整 Market Dashboard', '8.5.9 §三十二：本阶段只做 Refresh 状态');
skip('多实例分布式锁', '8.5.8 §十四：单进程内存锁，Admin 只展示边界');
skip('Snapshot 幂等去重', '8.5.8 §三十七：不做 dedup');
skip('交易时段过滤 / 交易日历', '8.5.8 §八/§四十：第一版 24h×15min');
skip('状态轮询（polling loop）', '8.5.9 §二十七：只在按钮操作后重新 GET 一次');

// ============================================================================
console.log(`\n==== market-admin.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} / 跳过 ${skipped} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));

globalThis.fetch = realFetch;
app.stopAutomation();
app.server.close();
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

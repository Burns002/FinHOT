// ============================================================================
// Step 8.5.5-A 正式测试：Market Refresh（tests/market-refresh.test.mjs）
//
// 覆盖矩阵：
//   A 状态推导（纯函数）：FRESH / PARTIAL / UNAVAILABLE + FetchRun 终态
//   B 全成功 refresh → 落库字段齐全
//   C 全资产 refresh → PARTIAL（商品 no_provider 不拖垮整体）
//   D 单 Provider 失败 → PARTIAL + run PARTIAL_SUCCESS
//   E 全失败 + 有 Last Known → STALE（沿用旧时间，不伪造 fresh）
//   F 全失败 + 无 Last Known → UNAVAILABLE
//   G lastKnownFallback=false → 不回退
//   H 时间语义与生命周期（fetchedAt / snapshotUpdatedAt / quote.timestamp / lifecycle）
//   I 架构边界（不接 Report / Pipeline / Scheduler / 网络直连）
//   J 隔离与生产零污染
//   K 重跑行为（每次刷新是新观测，不覆盖历史）
//
// 【测试约束】
//   - 全程 fetchImpl 注入，零真实网络请求、零端口占用、零 AI。
//   - 落库写入 FINHOT_STATE_DIR 指向的临时目录；生产 data/state 必须零变化。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// --- 必须在 import persist.js 之前设置隔离目录（STATE_DIR 在模块加载时固化）---
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-mkt-refresh-'));
const STATE_DIR = path.join(TMP, 'state');
process.env.FINHOT_STATE_DIR = STATE_DIR;

const SNAPSHOT_PATH = path.join(STATE_DIR, 'market_snapshot.json');
const RUNS_PATH = path.join(STATE_DIR, 'market_fetch_runs.json');
const PROD_SNAPSHOT_PATH = path.join(ROOT, 'data', 'state', 'market_snapshot.json');
const PROD_RUNS_PATH = path.join(ROOT, 'data', 'state', 'market_fetch_runs.json');

const refresh = await import('../lib/market/refresh.js');
const repository = await import('../lib/market/repository.js');
const eastmoney = await import('../lib/market/providers/eastmoney.js');
const { loadAssets } = await import('../lib/assets/registry.js');

let pass = 0, fail = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log(`  · ${t}`); }
function section(t) { console.log(`\n${t}`); }

const ASSETS = loadAssets().assets;
const byId = (id) => ASSETS.find((a) => a.id === id);
const FX_ASSETS = ['usd-cny', 'eur-usd', 'usd-jpy'].map(byId);
const NOW = '2026-10-07T03:00:00.000Z';
const NO_RETRY = { retries: 0 };

// --- mock fetch ------------------------------------------------------------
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
const down = (status = 503) => ({ status, text: 'service down' });

const emRow = (f13, f12, f14, f2, f3 = 0.5, f4 = 1.0, f86 = '-') => ({ f13, f12, f14, f2, f3, f4, f86 });
const emBody = (rows) => okText(JSON.stringify({ rc: 0, data: { total: rows.length, diff: rows } }));
function emRowsForAll() {
  return Object.entries(eastmoney.EASTMONEY_SECID).map(([id, secid], i) => {
    const [f13, f12] = secid.split('.');
    return emRow(Number(f13), f12, byId(id)?.name ?? id, 100 + i, 0.5, 1.0, '-');
  });
}
const CFETS_BODY = okText(JSON.stringify({
  head: { ts: '1760000000000' },
  records: [{ vrtEName: 'USD/CNY', price: '6.7351' }],
}));
function ecbXml(time = '2026-10-07', rates = { USD: '1.1573', JPY: '182.35' }) {
  const cubes = Object.entries(rates).map(([c, r]) => `<Cube currency="${c}" rate="${r}"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
<gesmes:subject>Reference rates</gesmes:subject><gesmes:Sender><gesmes:name>ECB</gesmes:name></gesmes:Sender>
<Cube><Cube time="${time}">${cubes}</Cube></Cube></gesmes:Envelope>`;
}
const ALL_ROUTES = [['eastmoney', emBody(emRowsForAll())], ['chinamoney', CFETS_BODY], ['ecb', okText(ecbXml())]];
const ALL_DOWN = [['eastmoney', down(503)], ['chinamoney', down(500)], ['ecb', down(502)]];

function resetStore() {
  fs.rmSync(SNAPSHOT_PATH, { force: true });
  fs.rmSync(RUNS_PATH, { force: true });
}

// 手工播种一条 FRESH Last Known（带明确的 quote.timestamp，用于验证 STALE 不刷新时间）
async function seedLastKnown(over = {}) {
  return repository.saveSnapshot({
    status: 'FRESH',
    source: 'market-providers',
    fetchedAt: '2026-10-06T22:00:00.000Z',
    snapshotUpdatedAt: '2026-10-06T22:00:00.000Z',
    updatedAt: '2026-10-06T22:00:00.000Z',
    quotes: [{
      assetId: 'hsi', symbol: 'HSI', name: '恒生指数', assetType: 'index', market: 'HK', group: null,
      value: 19876.54, change: 10.2, changePct: 0.05,
      timestamp: '2026-10-06T21:00:00.000Z',
      source: 'eastmoney', providerSymbol: '100.HSI',
      provenance: { provider: 'eastmoney', method: 'direct', inputs: null, ref: 'secid=100.HSI', timestampKind: 'unknown' },
    }],
    providers: { eastmoney: { requested: 26, quoted: 26, error: null } },
    unavailable: [],
    stats: { total: 33, normalized: 26, dropped: 0, duplicates: 0 },
    ...over,
  });
}

// ============================================================================
section('[A] 状态推导（纯函数，不碰存储）');
{
  scenario('A1 全成功且无 unavailable → FRESH');
  const mk = (quotes, unavailable = [], providers = { eastmoney: { requested: 3, quoted: 3, error: null } }) =>
    ({ quotes, stats: { total: quotes.length + unavailable.length, unavailable, providers } });
  check('A1a FRESH', refresh.deriveSnapshotStatus(mk([{ value: 1 }, { value: 2 }])) === 'FRESH');

  scenario('A2 有 unavailable（商品 no_provider）→ PARTIAL');
  check('A2a PARTIAL', refresh.deriveSnapshotStatus(mk([{ value: 1 }], [{ assetId: 'gold', reason: 'no_provider' }])) === 'PARTIAL');

  scenario('A3 有 Provider 报错但仍有产出 → PARTIAL（不整体失败）');
  check('A3a PARTIAL', refresh.deriveSnapshotStatus(mk([{ value: 1 }], [], { eastmoney: { requested: 2, quoted: 1, error: 'timeout' } })) === 'PARTIAL');

  scenario('A4 零产出 → UNAVAILABLE');
  check('A4a UNAVAILABLE', refresh.deriveSnapshotStatus(mk([])) === 'UNAVAILABLE');

  scenario('A5 FetchRun 终态推导（Provider 级）');
  const runMk = (providers) => ({ quotes: [], stats: { total: 0, unavailable: [], providers } });
  check('A5a 无报错 → SUCCESS', refresh.deriveRunStatus(runMk({ eastmoney: { requested: 26, quoted: 26, error: null } })) === 'SUCCESS');
  check('A5b 部分报错但有产出 → PARTIAL_SUCCESS', refresh.deriveRunStatus(runMk({ eastmoney: { requested: 26, quoted: 26, error: null }, ecb: { requested: 2, quoted: 0, error: 'parse_error' } })) === 'PARTIAL_SUCCESS');
  check('A5c 全报错无产出 → PROVIDER_FAILED', refresh.deriveRunStatus(runMk({ eastmoney: { requested: 26, quoted: 0, error: 'timeout' } })) === 'PROVIDER_FAILED');

  scenario('A6 Snapshot 级与 Run 级状态可以不同（商品缺源不算 Provider 失败）');
  const s6 = mk([{ value: 1 }], [{ assetId: 'gold', reason: 'no_provider' }], { eastmoney: { requested: 26, quoted: 26, error: null } });
  check('A6a snapshot = PARTIAL', refresh.deriveSnapshotStatus(s6) === 'PARTIAL');
  check('A6b run = SUCCESS', refresh.deriveRunStatus(s6) === 'SUCCESS');

  scenario('A7 summarizeProviderErrors');
  check('A7a 无错 → null', refresh.summarizeProviderErrors(s6) === null);
  check('A7b 有错 → 汇总', refresh.summarizeProviderErrors(runMk({ ecb: { requested: 2, quoted: 0, error: 'parse_error' } })) === 'ecb:parse_error');
}

// ============================================================================
section('[B] 全成功 refresh（外汇子集：无任何 unavailable）→ FRESH');
{
  resetStore();
  const f = makeFetch(ALL_ROUTES);
  const r = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: f, now: NOW, ...NO_RETRY, trigger: 'test' });

  scenario('B1 状态与返回值');
  check('B1a status = FRESH', r.status === 'FRESH', r.status);
  check('B1b snapshotId 由 Repository 生成', typeof r.snapshotId === 'string' && r.snapshotId.startsWith('msnap-'), r.snapshotId);
  check('B1c isNew = true', r.isNew === true);
  check('B1d runId 返回', typeof r.runId === 'string' && r.runId.startsWith('mrun-'), r.runId);
  check('B1e 真实请求 2 次（cfets + ecb）', f.calls.length === 2, f.calls.length);

  scenario('B2 落库字段齐全');
  const got = await repository.getSnapshotById(r.snapshotId);
  check('B2a snapshotId', got?.snapshotId === r.snapshotId);
  check('B2b status', got?.status === 'FRESH');
  check('B2c source', got?.source === 'market-providers', got?.source);
  check('B2d fetchedAt', got?.fetchedAt === NOW, got?.fetchedAt);
  // 8.5.10：snapshotUpdatedAt = 有效 Quote 的**业务时间**最大值，不再等于 fetchedAt。
  // 本场景 cfets(head.ts=2025-10-09T08:53:20Z) 与 ecb(参考日 2026-10-07T00:00Z) 取 max。
  const ECB_BUSINESS_TS = '2026-10-07T00:00:00.000Z';
  check('B2e snapshotUpdatedAt = Quote 业务时间最大值（非 fetchedAt）', got?.snapshotUpdatedAt === ECB_BUSINESS_TS, got?.snapshotUpdatedAt);
  check('B2f updatedAt = 同构业务时间', got?.updatedAt === ECB_BUSINESS_TS, got?.updatedAt);
  check('B2g fetchedAt 与 snapshotUpdatedAt 分离', got?.fetchedAt === NOW && got?.snapshotUpdatedAt !== NOW, `${got?.fetchedAt} / ${got?.snapshotUpdatedAt}`);
  check('B2g quotes 3 条', got?.quotes?.length === 3, got?.quotes?.length);
  check('B2h providers 存在', typeof got?.providers === 'object' && Object.keys(got.providers).length > 0);
  check('B2i unavailable = []', Array.isArray(got?.unavailable) && got.unavailable.length === 0);
  check('B2j stats 存在', typeof got?.stats === 'object');

  scenario('B3 FetchRun 落库');
  const runs = await repository.getRecentFetchRuns({ limit: 10 });
  check('B3a 1 条 run', runs.length === 1, runs.length);
  check('B3b run.snapshotId 关联', runs[0]?.snapshotId === r.snapshotId);
  check('B3c run.status = SUCCESS', runs[0]?.status === 'SUCCESS', runs[0]?.status);
  check('B3d trigger 透传', runs[0]?.trigger === 'test', runs[0]?.trigger);
  check('B3e quoted = 3', runs[0]?.quoted === 3, runs[0]?.quoted);
  check('B3f error = null', runs[0]?.error === null, String(runs[0]?.error));

  scenario('B4 snapshotId 不由 refresh 自己生成（交给 Repository）');
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'market', 'refresh.js'), 'utf-8');
  check('B4a refresh.js 未引入 crypto', !/from\s+'node:crypto'/.test(src));
  check('B4b refresh.js 未硬编码 msnap- 前缀', !src.includes("'msnap-"));
}

// ============================================================================
section('[C] 全资产 refresh → PARTIAL（商品无源不拖垮整体）');
{
  resetStore();
  const f = makeFetch(ALL_ROUTES);
  const r = await refresh.refreshMarketSnapshot({ assets: ASSETS, fetchImpl: f, now: NOW, ...NO_RETRY });

  scenario('C1 状态');
  check('C1a status = PARTIAL', r.status === 'PARTIAL', r.status);
  check('C1b quotes 29 条', r.snapshot.quotes.length === 29, r.snapshot.quotes.length);

  scenario('C2 unavailable 保留 4 个商品');
  const un = r.snapshot.unavailable;
  check('C2a 4 条', un.length === 4, un.length);
  check('C2b reason = no_provider', un.every((u) => u.reason === 'no_provider'), JSON.stringify(un));
  check('C2c 含 gold/silver/wti/copper', ['gold', 'silver', 'wti', 'copper'].every((id) => un.some((u) => u.assetId === id)));

  scenario('C3 成功 Provider 的数据完整保留');
  check('C3a eastmoney 26 条', r.snapshot.providers.eastmoney?.quoted === 26, r.snapshot.providers.eastmoney?.quoted);
  check('C3b cfets 1 条', r.snapshot.providers.cfets?.quoted === 1, r.snapshot.providers.cfets?.quoted);
  check('C3c ecb 2 条', r.snapshot.providers.ecb?.quoted === 2, r.snapshot.providers.ecb?.quoted);
  check('C3d run = SUCCESS（无 Provider 报错）', r.run.status === 'SUCCESS', r.run.status);

  scenario('C4 Quote 溯源字段落库后仍在');
  const got = await repository.getSnapshotById(r.snapshotId);
  const nv = got.quotes.find((q) => q.symbol === 'NVDA');
  check('C4a providerSymbol 保留', nv?.providerSymbol === '105.NVDA', nv?.providerSymbol);
  check('C4b provenance.provider 保留', nv?.provenance?.provider === 'eastmoney', nv?.provenance?.provider);
  const usdjpy = got.quotes.find((q) => q.symbol === 'USDJPY' || q.name?.includes('日元'));
  check('C4c ECB 交叉值标 method=cross', usdjpy?.provenance?.method === 'cross' || got.quotes.some((q) => q.provenance?.method === 'cross'));
}

// ============================================================================
section('[D] 单 Provider 失败 → PARTIAL + run PARTIAL_SUCCESS');
{
  resetStore();
  const f = makeFetch([['eastmoney', emBody(emRowsForAll())], ['chinamoney', CFETS_BODY], ['ecb', down(500)]]);
  const r = await refresh.refreshMarketSnapshot({ assets: ASSETS, fetchImpl: f, now: NOW, ...NO_RETRY });

  scenario('D1 状态');
  check('D1a snapshot = PARTIAL', r.status === 'PARTIAL', r.status);
  check('D1b run = PARTIAL_SUCCESS', r.run.status === 'PARTIAL_SUCCESS', r.run.status);

  scenario('D2 其它 Provider 的数据不被丢弃');
  check('D2a quotes 27 条', r.snapshot.quotes.length === 27, r.snapshot.quotes.length);
  check('D2b eastmoney 仍 26 条', r.snapshot.providers.eastmoney?.quoted === 26);
  check('D2c cfets 仍 1 条', r.snapshot.providers.cfets?.quoted === 1);

  scenario('D3 失败 Provider 的诊断保留');
  check('D3a ecb.error 非空', !!r.snapshot.providers.ecb?.error, r.snapshot.providers.ecb?.error);
  check('D3b unavailable 含 eur-usd', r.snapshot.unavailable.some((u) => u.assetId === 'eur-usd'));
  check('D3c unavailable 含 usd-jpy', r.snapshot.unavailable.some((u) => u.assetId === 'usd-jpy'));
  check('D3d unavailable 共 6 条（4 商品 + 2 外汇）', r.snapshot.unavailable.length === 6, r.snapshot.unavailable.length);
  check('D3e run.error 含 ecb', String(r.run.error).includes('ecb'), String(r.run.error));

  scenario('D4 落库后诊断仍在');
  const got = await repository.getSnapshotById(r.snapshotId);
  check('D4a status 仍 PARTIAL', got?.status === 'PARTIAL');
  check('D4b unavailable 仍在', got?.unavailable?.length === 6);
}

// ============================================================================
section('[E] 全 Provider 失败 + 有 Last Known → STALE（逐 Quote 回退，只回退有 Last Known 的资产）');
{
  resetStore();
  const seeded = await seedLastKnown();
  const f = makeFetch(ALL_DOWN);
  const r = await refresh.refreshMarketSnapshot({ assets: ASSETS, fetchImpl: f, now: NOW, ...NO_RETRY });

  scenario('E1 状态与来源（stale 语义落在 Quote 级）');
  check('E1a status = STALE（0 fresh + 1 stale）', r.status === 'STALE', r.status);
  const hsi = r.snapshot.quotes.find((q) => q.assetId === 'hsi');
  check('E1b hsi 为 STALE quote', hsi?.status === 'STALE', hsi?.status);
  check('E1c hsi.lastKnownFrom 指向播种记录', hsi?.lastKnownFrom === seeded.snapshotId, hsi?.lastKnownFrom);
  check('E1d 只有 1 条 stale quote（其余 32 资产 unavailable）', r.snapshot.quotes.length === 1, r.snapshot.quotes.length);
  check('E1e unavailable 32 条', r.snapshot.unavailable.length === 32, r.snapshot.unavailable.length);

  scenario('E2 时间语义：fetchedAt=本次，业务时间/quote.timestamp=旧值');
  check('E2a fetchedAt = 本次执行时间', r.snapshot.fetchedAt === NOW, r.snapshot.fetchedAt);
  check('E2b snapshotUpdatedAt = 旧业务时间', r.snapshot.snapshotUpdatedAt === '2026-10-06T22:00:00.000Z', r.snapshot.snapshotUpdatedAt);
  check('E2c updatedAt = 旧业务时间', r.snapshot.updatedAt === '2026-10-06T22:00:00.000Z', r.snapshot.updatedAt);
  check('E2d hsi.timestamp = 旧值（不刷新）', hsi?.timestamp === '2026-10-06T21:00:00.000Z', hsi?.timestamp);
  check('E2e hsi.value = 旧值', hsi?.value === 19876.54, hsi?.value);
  check('E2f hsi provenance 保留原 Provider', hsi?.provenance?.provider === 'eastmoney', hsi?.provenance?.provider);
  check('E2g 无假 fresh：业务时间不是本次注入时间', r.snapshot.snapshotUpdatedAt !== NOW);

  scenario('E3 run 记本次失败动作（Run 级与 Snapshot 级分离）');
  check('E3a run.status = PROVIDER_FAILED', r.run.status === 'PROVIDER_FAILED', r.run.status);
  check('E3b run.fetchedAt = 本次时间', r.run.fetchedAt === NOW, r.run.fetchedAt);
  check('E3c run.error 含全部 3 个 Provider', ['eastmoney', 'cfets', 'ecb'].every((p) => String(r.run.error).includes(p)), String(r.run.error));

  scenario('E4 Last Known 记录原样不动（LK-5）');
  const lk = await repository.getLastKnownSnapshot();
  check('E4a 仍返回播种的 FRESH', lk?.snapshotId === seeded.snapshotId, lk?.snapshotId);
  check('E4b 播种记录 status 未被改写', lk?.status === 'FRESH', lk?.status);
  const all = await repository.listRecentSnapshots({ limit: 20 });
  check('E4c 共 2 条（STALE 是新记录，未覆盖旧记录）', all.length === 2, all.length);
  check('E4d STALE 是独立 snapshotId', all.some((s) => s.status === 'STALE' && s.snapshotId !== seeded.snapshotId));
}

// ============================================================================
section('[F] 全 Provider 失败 + 无 Last Known → UNAVAILABLE');
{
  resetStore();
  const f = makeFetch(ALL_DOWN);
  const r = await refresh.refreshMarketSnapshot({ assets: ASSETS, fetchImpl: f, now: NOW, ...NO_RETRY });

  scenario('F1 状态');
  check('F1a status = UNAVAILABLE', r.status === 'UNAVAILABLE', r.status);
  check('F1b quotes = []', r.snapshot.quotes.length === 0, r.snapshot.quotes.length);
  check('F1c 不伪造 value', !r.snapshot.quotes.some((q) => q.value != null));
  check('F1d run = PROVIDER_FAILED', r.run.status === 'PROVIDER_FAILED', r.run.status);

  scenario('F2 UNAVAILABLE 不算有效快照');
  check('F2a getLatestSnapshot = null', (await repository.getLatestSnapshot()) === null);
  check('F2b getLastKnownSnapshot = null', (await repository.getLastKnownSnapshot()) === null);

  scenario('F3 但仍落库（诊断可查）');
  const got = await repository.getSnapshotById(r.snapshotId);
  check('F3a 可查到', got?.status === 'UNAVAILABLE');
  check('F3b unavailable 保留 33 条', got?.unavailable?.length === 33, got?.unavailable?.length);
  check('F3c run 仍记录', (await repository.getRecentFetchRuns({ limit: 5 })).length === 1);
}

// ============================================================================
section('[G] lastKnownFallback=false → 不回退');
{
  resetStore();
  const seeded = await seedLastKnown();
  const f = makeFetch(ALL_DOWN);
  const r = await refresh.refreshMarketSnapshot({ assets: ASSETS, fetchImpl: f, now: NOW, ...NO_RETRY, lastKnownFallback: false });
  check('G1a status = UNAVAILABLE（不合成 STALE）', r.status === 'UNAVAILABLE', r.status);
  check('G1b quotes = []', r.snapshot.quotes.length === 0);
  check('G1c 无 lastKnownFrom', r.snapshot.lastKnownFrom === undefined || r.snapshot.lastKnownFrom === null);
  check('G1d Last Known 记录仍可读', (await repository.getLastKnownSnapshot())?.snapshotId === seeded.snapshotId);
}

// ============================================================================
section('[H] 时间语义与生命周期');
{
  resetStore();
  const f = makeFetch(ALL_ROUTES);
  const r = await refresh.refreshMarketSnapshot({ assets: ASSETS, fetchImpl: f, now: NOW, ...NO_RETRY });

  scenario('H1 三个时间字段各就各位（8.5.10：抓取时间 ≠ 数据时间）');
  check('H1a fetchedAt = 注入时刻', r.snapshot.fetchedAt === NOW, r.snapshot.fetchedAt);
  // 26 条东财 quote 无业务时间（timestamp=null/kind=unknown），cfets 为 2025-10-09T08:53:20Z，
  // ecb 参考日 2026-10-07T00:00Z → 取最大值 = ecb 参考日。
  check('H1b snapshotUpdatedAt = 有效 Quote 业务时间最大值', r.snapshot.snapshotUpdatedAt === '2026-10-07T00:00:00.000Z', String(r.snapshot.snapshotUpdatedAt));
  check('H1c updatedAt 同构保留', r.snapshot.updatedAt === r.snapshot.snapshotUpdatedAt, String(r.snapshot.updatedAt));
  check('H1c2 snapshotUpdatedAt ≠ fetchedAt（不被抓取时间冒充）', r.snapshot.snapshotUpdatedAt !== r.snapshot.fetchedAt);
  check('H1d quote.timestamp 不被 fetchedAt 填充', r.snapshot.quotes.every((q) => q.timestamp !== NOW));

  scenario('H2 run 时间轴');
  check('H2a startedAt 存在', typeof r.run.startedAt === 'string');
  check('H2b finishedAt 存在', typeof r.run.finishedAt === 'string');
  check('H2c durationMs ≥ 0', typeof r.run.durationMs === 'number' && r.run.durationMs >= 0, r.run.durationMs);

  scenario('H3 生命周期轨迹（仅返回，不落盘）');
  check('H3a lifecycle 三态', JSON.stringify(r.lifecycle) === JSON.stringify(['REQUESTED', 'FETCHING', 'SUCCESS']), JSON.stringify(r.lifecycle));
  check('H3b REQUESTED / FETCHING 未落盘', !(await repository.getRecentFetchRuns({ limit: 1 }))[0]?.lifecycle);
  check('H3c 落盘 run 只有终态', ['SUCCESS', 'PARTIAL_SUCCESS', 'PROVIDER_FAILED'].includes((await repository.getRecentFetchRuns({ limit: 1 }))[0]?.status));
}

// ============================================================================
section('[I] 架构边界');
{
  const rawSrc = fs.readFileSync(path.join(ROOT, 'lib', 'market', 'refresh.js'), 'utf-8');
  // 先剥行注释、再剥块注释（顺序不能反）
  const src = rawSrc.replace(/(^|\s)\/\/.*$/gm, '$1').replace(/\/\*[\s\S]*?\*\//g, '');

  scenario('I1 不接 Report / Pipeline / Tasks / Scheduler / Server');
  const forbidden = ['reports.js', 'tasks.js', 'scheduler', 'source-scheduler', 'server.js', 'pipeline.js', 'store.js', 'cron', 'setInterval'];
  const hits = forbidden.filter((t) => src.includes(t));
  check('I1a 无上述依赖', hits.length === 0, hits.join(','));

  scenario('I2 依赖方向正确：manager + normalize + repository');
  const imports = [...rawSrc.matchAll(/^\s*import\s[^;]+;/gm)].map((m) => m[0].trim());
  const specs = imports.map((s) => (s.match(/from\s+'([^']+)'/) || [])[1]);
  // 8.5.11：新增 ./freshness.js（纯函数叶子，只依赖 normalize.js，无 I/O、无时钟）
  const ALLOWED_IMPORTS = ['./manager.js', './normalize.js', './repository.js', './freshness.js'];
  check('I2a import ≤ 4 条', imports.length <= 4, specs.join(','));
  check('I2b 只依赖 manager / normalize / repository / freshness',
    specs.every((s) => ALLOWED_IMPORTS.includes(s)), specs.join(','));
  check('I2c 不含 scheduler / providers / legacy-view / persist',
    specs.every((s) => !/scheduler|providers|legacy-view|persist/.test(s ?? '')), specs.join(','));

  scenario('I3 自身不直连存储 / 不直连网络');
  check('I3a 不 import persist', !specs.includes('../persist.js'), specs.join(','));
  check('I3b 无裸 fs', !/fs\.(read|write|append|mkdir)/.test(src));
  check('I3c 无 fetch( / http', !src.includes('fetch(') && !src.includes('http://') && !src.includes('https://'));

  scenario('I4 生产侧仍未被接线（本阶段不接 Report / Pipeline / Scheduler）');
  const prod = ['lib/reports.js', 'lib/tasks.js', 'lib/pipeline.js', 'lib/scheduler.js', 'lib/source-scheduler.js', 'server.js'];
  const wired = [];
  for (const rel of prod) {
    const s = fs.readFileSync(path.join(ROOT, rel), 'utf-8');
    if (/market\/(refresh|repository|manager|index)\.js/.test(s)) wired.push(rel);
  }
  check('I4a 无生产文件 import 新 Market 链', wired.length === 0, wired.join(','));

  scenario('I5 无真实网络也不崩（manager 隔离）');
  resetStore();
  const saved = globalThis.fetch;
  delete globalThis.fetch;
  let err = null, r5 = null;
  try { r5 = await refresh.refreshMarketSnapshot({ assets: ASSETS, now: NOW, ...NO_RETRY }); } catch (e) { err = e; }
  globalThis.fetch = saved;
  check('I5a 不抛异常', err === null, err?.message);
  check('I5b status = UNAVAILABLE', r5?.status === 'UNAVAILABLE', r5?.status);
  check('I5c 仍产出 runId', typeof r5?.runId === 'string');
}

// ============================================================================
section('[J] 隔离与生产零污染');
{
  resetStore();
  await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: makeFetch(ALL_ROUTES), now: NOW, ...NO_RETRY });
  check('J1a 落盘在临时目录', fs.existsSync(SNAPSHOT_PATH) && fs.existsSync(RUNS_PATH));
  check('J1b 路径在 TMP 下', SNAPSHOT_PATH.startsWith(TMP), SNAPSHOT_PATH);
  check('J2a 生产 market_snapshot.json 不存在', !fs.existsSync(PROD_SNAPSHOT_PATH), PROD_SNAPSHOT_PATH);
  check('J2b 生产 market_fetch_runs.json 不存在', !fs.existsSync(PROD_RUNS_PATH), PROD_RUNS_PATH);
}

// ============================================================================
section('[K] 重跑行为（8.5.13 Dedup 兼容）');
{
  resetStore();
  const r1 = await refresh.refreshMarketSnapshot({ assets: ASSETS, fetchImpl: makeFetch(ALL_ROUTES), now: NOW, ...NO_RETRY });
  const r2 = await refresh.refreshMarketSnapshot({ assets: ASSETS, fetchImpl: makeFetch(ALL_ROUTES), now: NOW, ...NO_RETRY });

  scenario('K1 相同业务内容两次 refresh → 业务去重（Snapshot 不重复，FetchRun 仍每次记录）');
  check('K1a 首次 isNew = true', r1.isNew === true, r1.isNew);
  check('K1b 第二次 isNew = false（业务去重）', r2.isNew === false, r2.isNew);
  check('K1c 两次复用同一 snapshotId', r1.snapshotId === r2.snapshotId, `${r1.snapshotId} vs ${r2.snapshotId}`);
  check('K1d 两次 runId 不同（FetchRun 不受 dedup 影响）', r1.runId !== r2.runId, `${r1.runId} vs ${r2.runId}`);
  const snapsK = await repository.listRecentSnapshots({ limit: 20 });
  check('K1e Repository 仅 1 条 Snapshot（去重）', snapsK.length === 1, snapsK.length);
  check('K1f FetchRun 记录 2 条', (await repository.getRecentFetchRuns({ limit: 20 })).length === 2);

  scenario('K2 唯一快照可读、业务内容完整');
  const latest = await repository.getLatestSnapshot();
  check('K2a latest = 首次（唯一）', latest?.snapshotId === r1.snapshotId, latest?.snapshotId);
  check('K2b 按 Id 可查到', (await repository.getSnapshotById(r1.snapshotId)) !== null);
  check('K2c 业务 quote 完整', Array.isArray(latest?.quotes) && latest.quotes.length > 0, latest?.quotes?.length);
}

// ============================================================================
// 8.5.6 逐 Quote Last Known 回退
// ============================================================================

// 自定义资产（确定性控制每资产 成功 / 失败 / 无 Provider）
const CORE_ASSETS = [
  { id: 'a-idx', name: 'A指数', assetType: 'index', market: 'CN', symbol: null },
  { id: 'b-idx', name: 'B指数', assetType: 'index', market: 'HK', symbol: null },
  { id: 'c-com', name: 'C商品', assetType: 'commodity', market: 'GLOBAL', symbol: null },
  { id: 'd-idx', name: 'D指数', assetType: 'index', market: 'US', symbol: null },
];
const coreAsset = (id) => CORE_ASSETS.find((a) => a.id === id);

// 自定义 Provider：认领 supportedIds，按 resultMap 返回 quote；error 非空 → 整 Provider 失败
function makeProv(name, supportedIds, resultMap, error = null) {
  return {
    PROVIDER_NAME: name,
    supports: (a) => supportedIds.has(a.id),
    async fetchQuotes(assets) {
      const results = [];
      for (const a of assets) {
        const v = resultMap[a.id];
        if (v) results.push({ assetId: a.id, ...v });
      }
      return { provider: name, results, error };
    },
  };
}

// 播种 b-idx 的 Last Known（FRESH）
function seedB(over = {}) {
  return repository.saveSnapshot({
    status: 'FRESH', source: 'market-providers',
    fetchedAt: '2026-10-06T22:00:00.000Z',
    snapshotUpdatedAt: '2026-10-06T22:00:00.000Z',
    updatedAt: '2026-10-06T22:00:00.000Z',
    quotes: [{
      assetId: 'b-idx', name: 'B指数', assetType: 'index', market: 'HK', group: null,
      value: 200, change: 2, changePct: 2,
      timestamp: '2026-10-06T21:00:00.000Z',
      source: 'pBeta', providerSymbol: 'X.B',
      provenance: { provider: 'pBeta', method: 'direct', inputs: null, ref: 'ref-b', timestampKind: 'unknown' },
    }],
    providers: { pBeta: { requested: 1, quoted: 1, error: null } },
    unavailable: [],
    stats: { total: 4, normalized: 1 },
    ...over,
  });
}

// ============================================================================
section('[L] 核心混合场景：A FRESH / B STALE / C UNAVAILABLE / D FRESH → PARTIAL');
{
  resetStore();
  const seeded = await seedB();
  const pAlpha = makeProv('pAlpha', new Set(['a-idx', 'd-idx']), {
    'a-idx': { value: 100, change: 1, changePct: 1 },
    'd-idx': { value: 400, change: 4, changePct: 4 },
  });
  const pBeta = makeProv('pBeta', new Set(['b-idx']), {}, 'b_down');
  const r = await refresh.refreshMarketSnapshot({ assets: CORE_ASSETS, providers: [pAlpha, pBeta], now: NOW, ...NO_RETRY, trigger: 'test' });

  scenario('L1 四资产各自结果');
  check('L1a status = PARTIAL', r.status === 'PARTIAL', r.status);
  const a = r.snapshot.quotes.find((q) => q.assetId === 'a-idx');
  const b = r.snapshot.quotes.find((q) => q.assetId === 'b-idx');
  const d = r.snapshot.quotes.find((q) => q.assetId === 'd-idx');
  check('L1b A = FRESH（value 100）', a?.status === 'FRESH' && a?.value === 100, JSON.stringify(a));
  check('L1c D = FRESH（value 400）', d?.status === 'FRESH' && d?.value === 400, JSON.stringify(d));
  check('L1d B = STALE（用 Last Known 旧值 200）', b?.status === 'STALE' && b?.value === 200, JSON.stringify(b));
  check('L1e B.lastKnownFrom = 播种记录', b?.lastKnownFrom === seeded.snapshotId, b?.lastKnownFrom);
  check('L1f C 不产生 quote（UNAVAILABLE）', !r.snapshot.quotes.some((q) => q.assetId === 'c-com'));
  check('L1g C 在 unavailable 且 reason=no_provider', r.snapshot.unavailable.some((u) => u.assetId === 'c-com' && u.reason === 'no_provider'), JSON.stringify(r.snapshot.unavailable));
  check('L1h quotes 共 3 条（A/B/D）', r.snapshot.quotes.length === 3, r.snapshot.quotes.length);

  scenario('L2 时间语义（fetchedAt=本次；B.timestamp=旧值）');
  check('L2a fetchedAt = 本次', r.snapshot.fetchedAt === NOW, r.snapshot.fetchedAt);
  // 8.5.10：A/D 本次 fresh 但**无业务时间**（未声明 timestamp），不能冒充成 NOW；
  // 唯一可证明的业务时间来自 B 的 Last Known 源快照（2026-10-06T22:00Z）。
  check('L2b snapshotUpdatedAt = Last Known 源快照业务时间（无业务时间的 fresh 不抬高）', r.snapshot.snapshotUpdatedAt === '2026-10-06T22:00:00.000Z', r.snapshot.snapshotUpdatedAt);
  check('L2c B.timestamp 保持旧值', b?.timestamp === '2026-10-06T21:00:00.000Z', b?.timestamp);
  check('L2d B provenance 保留原 Provider（不改 last-known）', b?.provenance?.provider === 'pBeta', b?.provenance?.provider);
  check('L2e B providerSymbol 保留原值', b?.providerSymbol === 'X.B', b?.providerSymbol);

  scenario('L3 Run 与 Snapshot 分离（no_provider 不污染 Provider 失败）');
  check('L3a run = PARTIAL_SUCCESS（pBeta 真失败）', r.run.status === 'PARTIAL_SUCCESS', r.run.status);
  check('L3b run.error 只含 pBeta，不含 no_provider', String(r.run.error).includes('pBeta') && !String(r.run.error).includes('no_provider'), String(r.run.error));

  scenario('L4 不可变：播种的 Last Known 原对象不被注入 status/lastKnownFrom');
  const gotSeed = await repository.getSnapshotById(seeded.snapshotId);
  check('L4a 播种 quote 无 status', gotSeed.quotes[0].status === undefined, JSON.stringify(gotSeed.quotes[0].status));
  check('L4b 播种 quote 无 lastKnownFrom', gotSeed.quotes[0].lastKnownFrom === undefined);
}

// ============================================================================
section('[M] stale chain 防护：连续失败仍指向第一次 FRESH');
{
  resetStore();
  const seeded = await seedB();
  const pBeta = makeProv('pBeta', new Set(['b-idx']), {}, 'b_down');
  const bAsset = [coreAsset('b-idx')];

  const r1 = await refresh.refreshMarketSnapshot({ assets: bAsset, providers: [pBeta], now: '2026-10-07T03:00:00.000Z', ...NO_RETRY });
  const r2 = await refresh.refreshMarketSnapshot({ assets: bAsset, providers: [pBeta], now: '2026-10-07T04:00:00.000Z', ...NO_RETRY });

  scenario('M1 两次都 STALE，且第二次仍指向第一次 FRESH');
  const b1 = r1.snapshot.quotes.find((q) => q.assetId === 'b-idx');
  const b2 = r2.snapshot.quotes.find((q) => q.assetId === 'b-idx');
  check('M1a r1 = STALE', r1.status === 'STALE', r1.status);
  check('M1b r1.lastKnownFrom = 播种', b1?.lastKnownFrom === seeded.snapshotId, b1?.lastKnownFrom);
  check('M1c r2 = STALE', r2.status === 'STALE', r2.status);
  check('M1d r2.lastKnownFrom 仍 = 播种（非 r1）', b2?.lastKnownFrom === seeded.snapshotId && b2?.lastKnownFrom !== r1.snapshotId, b2?.lastKnownFrom);
  check('M1e r2.value 仍是 200', b2?.value === 200, b2?.value);
}

// ============================================================================
section('[N] 逐 Quote 回退的 null 语义（value/change/changePct 不变 0）');
{
  resetStore();
  await repository.saveSnapshot({
    status: 'FRESH', source: 'market-providers',
    fetchedAt: '2026-10-06T22:00:00.000Z',
    snapshotUpdatedAt: '2026-10-06T22:00:00.000Z',
    updatedAt: '2026-10-06T22:00:00.000Z',
    quotes: [{ assetId: 'b-idx', name: 'B指数', assetType: 'index', market: 'HK', value: 200, change: null, changePct: null, timestamp: '2026-10-06T21:00:00.000Z', source: 'pBeta' }],
    unavailable: [],
    stats: { total: 1, normalized: 1 },
  });
  const pBeta = makeProv('pBeta', new Set(['b-idx']), {}, 'b_down');
  const r = await refresh.refreshMarketSnapshot({ assets: [coreAsset('b-idx')], providers: [pBeta], now: NOW, ...NO_RETRY });
  const b = r.snapshot.quotes[0];
  check('N1a change 保持 null', b.change === null, String(b.change));
  check('N1b changePct 保持 null', b.changePct === null, String(b.changePct));
  check('N1c value 保持 200', b.value === 200, b.value);
  check('N1d status = STALE', b.status === 'STALE');
}

// ============================================================================
section('[O] deriveSnapshotStatus 四态（含 STALE，纯函数）');
{
  const mkQ = (status) => ({ status, value: 1 });
  check('O1 全 fresh → FRESH', refresh.deriveSnapshotStatus({ quotes: [mkQ('FRESH'), mkQ('FRESH')], unavailable: [] }) === 'FRESH');
  check('O2 fresh+stale → PARTIAL', refresh.deriveSnapshotStatus({ quotes: [mkQ('FRESH'), mkQ('STALE')], unavailable: [] }) === 'PARTIAL');
  check('O3 fresh+unavailable → PARTIAL', refresh.deriveSnapshotStatus({ quotes: [mkQ('FRESH')], unavailable: [{ assetId: 'x' }] }) === 'PARTIAL');
  check('O4 纯 stale → STALE', refresh.deriveSnapshotStatus({ quotes: [mkQ('STALE'), mkQ('STALE')], unavailable: [] }) === 'STALE');
  check('O5 纯 unavailable → UNAVAILABLE', refresh.deriveSnapshotStatus({ quotes: [], unavailable: [{ assetId: 'x' }] }) === 'UNAVAILABLE');
  check('O6 无 status 的 quote 视为 fresh（兼容 manager 直出）', refresh.deriveSnapshotStatus({ quotes: [{ value: 1 }], unavailable: [] }) === 'FRESH');
}

// ============================================================================
console.log(`\n==== market-refresh.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 临时目录回收失败不影响结果 */ }
process.exit(fail ? 1 : 0);

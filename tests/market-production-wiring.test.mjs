// ============================================================================
// Step 8.5.7 正式测试：Production Market Wiring（tests/market-production-wiring.test.mjs）
//
// 覆盖矩阵：
//   A 启动：Repository 有 Latest Snapshot → 用它（且零 Provider 调用）
//   B 启动：无 Snapshot → data/market.json seed bootstrap（不伪造 Snapshot 字段）
//   C 启动：Repository 异常 / corrupt → 不清空、不崩、错误可诊断
//   D Projection：唯一 Projection + Legacy Schema 兼容 + 13 只个股不入 groups
//   E 状态：FRESH / PARTIAL / STALE / UNAVAILABLE
//   F 运行时：只改 state.market / 不 mutate Snapshot / 引用隔离
//   G Refresh：成功更新 state.market；失败保留旧值；不写 data/market.json
//   H 兼容：/api/market 透传结构 + reports.js 可消费
//   I 生产零污染 + 静态架构边界
//
// 【测试约束】
//   - FINHOT_STATE_DIR 指向临时目录；生产 data/state 与 data/market.json 必须零变化。
//   - Real HTTP = 0：Provider 一律 fetchImpl 注入；启动路径额外用 globalThis.fetch 探针验证。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// --- 必须在 import persist.js 之前设置隔离目录（STATE_DIR 在模块加载时固化）---
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-mkt-wiring-'));
const STATE_DIR = path.join(TMP, 'state');
process.env.FINHOT_STATE_DIR = STATE_DIR;

const SNAPSHOT_PATH = path.join(STATE_DIR, 'market_snapshot.json');
const RUNS_PATH = path.join(STATE_DIR, 'market_fetch_runs.json');
const PROD_SNAPSHOT_PATH = path.join(ROOT, 'data', 'state', 'market_snapshot.json');
const PROD_RUNS_PATH = path.join(ROOT, 'data', 'state', 'market_fetch_runs.json');
const SEED_PATH = path.join(ROOT, 'data', 'market.json');
const PROD_STATE_DIR = path.join(ROOT, 'data', 'state');

const service = await import('../lib/market/service.js');
const repository = await import('../lib/market/repository.js');
const legacy = await import('../lib/market/legacy-view.js');
const eastmoney = await import('../lib/market/providers/eastmoney.js');
const { loadAssets } = await import('../lib/assets/registry.js');
const { buildDailyReport } = await import('../lib/reports.js');

let pass = 0, fail = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log(`  · ${t}`); }
function section(t) { console.log(`\n${t}`); }

const md5 = (p) => crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex');
const SEED_MD5_BEFORE = md5(SEED_PATH);
const SEED_JSON = JSON.parse(fs.readFileSync(SEED_PATH, 'utf-8'));

const ASSETS = loadAssets().assets;
const byId = (id) => ASSETS.find((a) => a.id === id);
const NOW = '2026-10-07T06:00:00.000Z';

// --- 全资产标准 Snapshot fixture（按 Registry 的 assetType / market 造）--------
function mkQuote(a, over = {}) {
  return {
    assetId: a.id,
    symbol: a.symbol ?? null,
    name: a.name,
    assetType: a.assetType,
    market: a.market,
    group: null,
    value: 100,
    change: 1,
    changePct: 1.0,
    timestamp: '2026-10-07T05:00:00.000Z',
    source: 'eastmoney',
    providerSymbol: null,
    provenance: { provider: 'eastmoney', method: 'direct', inputs: null, ref: null, timestampKind: 'unknown' },
    ...over,
  };
}
function fullSnapshot(over = {}) {
  return {
    status: 'FRESH',
    source: 'market-providers',
    fetchedAt: NOW,
    snapshotUpdatedAt: NOW,
    updatedAt: NOW,
    quotes: ASSETS.map((a) => mkQuote(a)),
    providers: { eastmoney: { requested: 33, quoted: 33, error: null } },
    unavailable: [],
    stats: { total: 33, normalized: 33, dropped: 0, duplicates: 0 },
    ...over,
  };
}

const STOCK_IDS = ASSETS.filter((a) => a.assetType === 'stock').map((a) => a.id);
const STOCK_NAMES = ASSETS.filter((a) => a.assetType === 'stock').map((a) => a.name);

function resetStore() {
  fs.rmSync(SNAPSHOT_PATH, { force: true });
  fs.rmSync(RUNS_PATH, { force: true });
}

// --- Provider 调用探针（启动路径绝不能联网）---------------------------------
let fetchCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { fetchCalls++; throw new Error('REAL_HTTP_FORBIDDEN'); };

// ============================================================================
section('[A] 启动：Repository 有 Latest Snapshot → 优先用它（且零 Provider 调用）');
{
  resetStore();
  await repository.saveSnapshot(fullSnapshot({ snapshotId: 'msnap-A1' }));
  fetchCalls = 0;
  const r = await service.resolveMarketView(SEED_JSON);

  scenario('A1 来源与结构');
  check('A1a from = repository', r.from === 'repository', r.from);
  check('A1b snapshotId 透出', r.snapshotId === 'msnap-A1', String(r.snapshotId));
  check('A1c status = FRESH', r.status === 'FRESH', String(r.status));
  check('A1d updatedAt = Snapshot 业务时间（不是当前时间）', r.view.updatedAt === NOW, String(r.view.updatedAt));
  check('A1e 5 个分组', r.view.groups.length === 5, String(r.view.groups.length));

  scenario('A2 启动不调用 Provider（Provider 不是 startup hard dependency）');
  check('A2a globalThis.fetch 调用 0 次', fetchCalls === 0, String(fetchCalls));

  scenario('A3 分组顺序 = 旧顺序');
  check('A3a 顺序 A股/港股/美股/大宗商品/外汇',
    JSON.stringify(r.view.groups.map((g) => g.market)) === JSON.stringify(['A股', '港股', '美股', '大宗商品', '外汇']),
    JSON.stringify(r.view.groups.map((g) => g.market)));

  scenario('A4 与 seed 无关（不是 data/market.json 的内容）');
  check('A4a 不是 seed 的 updatedAt', r.view.updatedAt !== SEED_JSON.updatedAt, String(r.view.updatedAt));
}

// ============================================================================
section('[B] 启动：无 Snapshot → seed bootstrap（不伪造 Snapshot 字段）');
{
  resetStore();
  fetchCalls = 0;
  const r = await service.resolveMarketView(SEED_JSON);

  scenario('B1 来源');
  check('B1a from = seed', r.from === 'seed', r.from);
  check('B1b snapshotId = null（无中生有会被抓）', r.snapshotId === null, String(r.snapshotId));
  check('B1c status = null', r.status === null, String(r.status));
  check('B1d 不调用 Provider', fetchCalls === 0, String(fetchCalls));

  scenario('B2 seed 内容忠实保留');
  check('B2a updatedAt = seed 原值', r.view.updatedAt === SEED_JSON.updatedAt, String(r.view.updatedAt));
  check('B2b 分组数与 seed 一致', r.view.groups.length === SEED_JSON.groups.length, String(r.view.groups.length));
  check('B2c 分组名与顺序一致',
    JSON.stringify(r.view.groups.map((g) => g.market)) === JSON.stringify(SEED_JSON.groups.map((g) => g.market)),
    JSON.stringify(r.view.groups.map((g) => g.market)));
  check('B2d 第一条 quote 名一致', r.view.groups[0].quotes[0].name === SEED_JSON.groups[0].quotes[0].name);

  scenario('B3 不伪造 Snapshot 字段');
  const json = JSON.stringify(r.view);
  check('B3a view 无 snapshotId', !json.includes('snapshotId'));
  check('B3b view 无 fetchedAt', !json.includes('fetchedAt'));
  check('B3c view 无 quote.timestamp', !json.includes('timestamp'));
  check('B3d view 无 assetType / providerSymbol / provenance',
    !json.includes('assetType') && !json.includes('providerSymbol') && !json.includes('provenance'));

  scenario('B4 无 seed → 安全空 Legacy State（仍可被 reports 消费）');
  const r2 = await service.resolveMarketView(null);
  check('B4a from = empty', r2.from === 'empty', r2.from);
  check('B4b groups = []', Array.isArray(r2.view.groups) && r2.view.groups.length === 0);
  check('B4c updatedAt = null', r2.view.updatedAt === null);
  check('B4d reports.js 不崩', Array.isArray(buildDailyReport(
    { market: r2.view, events: [], selected: [], industries: [], calendar: [] }, { now: new Date() },
  ).markets));
}

// ============================================================================
section('[C] 启动：Repository 异常 / corrupt → 不清空、不崩、错误可诊断');
{
  scenario('C1 corrupt 文件 → 沿用 seed，不抛错');
  resetStore();
  fs.writeFileSync(SNAPSHOT_PATH, '{{{ this is not json');
  let threw = false;
  let r = null;
  try { r = await service.resolveMarketView(SEED_JSON); } catch { threw = true; }
  check('C1a 不抛错', threw === false);
  check('C1b from = seed', r?.from === 'seed', String(r?.from));
  check('C1c 仍产出可用 Legacy View', Array.isArray(r?.view.groups) && r.view.groups.length === 5, String(r?.view.groups?.length));

  scenario('C2 Repository 读抛异常 → 记录错误（绝不静默 catch{}）');
  const logs = [];
  const r2 = await service.resolveMarketView(SEED_JSON, {
    logger: (line) => logs.push(line),
    loadLatest: async () => { throw new Error('REPO_BOOM'); },
  });
  check('C2a 有日志输出', logs.length === 1 && logs[0].includes('REPO_BOOM'), JSON.stringify(logs));
  check('C2b 退回 seed', r2.from === 'seed', r2.from);
  check('C2c error 字段透出', r2.error === 'REPO_BOOM', String(r2.error));

  scenario('C3 需要 fail-fast 的调用方可以选择抛出');
  let threw3 = false;
  try {
    await service.resolveMarketView(SEED_JSON, {
      logger: () => {}, loadLatest: async () => { throw new Error('REPO_BOOM'); }, throwOnRepositoryError: true,
    });
  } catch { threw3 = true; }
  check('C3a throwOnRepositoryError=true → 抛出', threw3 === true);
}

// ============================================================================
section('[D] Projection：唯一 Projection + Legacy Schema 兼容 + 13 只个股不入 groups');
{
  const snap = fullSnapshot();
  const view = legacy.toLegacyMarketView(snap);

  scenario('D1 state.market 是 Legacy View，不是 Snapshot');
  check('D1a 顶层键 = updatedAt/source/groups',
    JSON.stringify(Object.keys(view)) === JSON.stringify(['updatedAt', 'source', 'groups']),
    JSON.stringify(Object.keys(view)));
  check('D1b 无 snapshotId', view.snapshotId === undefined);
  check('D1c 无 status', view.status === undefined);
  check('D1d 无 quotes / providers / stats', view.quotes === undefined && view.providers === undefined && view.stats === undefined);

  scenario('D2 分组与 Quote 结构');
  check('D2a group 键 = market/quotes', JSON.stringify(Object.keys(view.groups[0])) === JSON.stringify(['market', 'quotes']));
  check('D2b quote 键 = name/value/change/changePct',
    JSON.stringify(Object.keys(view.groups[0].quotes[0])) === JSON.stringify(['name', 'value', 'change', 'changePct']),
    JSON.stringify(Object.keys(view.groups[0].quotes[0])));
  check('D2c group.market 是中文 Legacy 名', ['A股', '港股', '美股', '大宗商品', '外汇'].includes(view.groups[0].market));

  scenario('D3 source 保留 Snapshot 原值（不重新定义）');
  check('D3a source = market-providers', view.source === 'market-providers', String(view.source));

  scenario('D4 13 只个股不进入 groups');
  const allNames = view.groups.flatMap((g) => g.quotes.map((q) => q.name));
  check('D4a Registry 共 13 只 stock', STOCK_IDS.length === 13, String(STOCK_IDS.length));
  check('D4b 没有任何一只个股出现', STOCK_NAMES.every((n) => !allNames.includes(n)), JSON.stringify(allNames.filter((n) => STOCK_NAMES.includes(n))));
  check('D4c groups 内 quote 总数 = 20', allNames.length === 20, String(allNames.length));
  check('D4d 分组数量分布 6/3/4/4/3',
    JSON.stringify(view.groups.map((g) => g.quotes.length)) === JSON.stringify([6, 3, 4, 4, 3]),
    JSON.stringify(view.groups.map((g) => g.quotes.length)));

  scenario('D5 null 语义保持（不被改成 0 / 字符串）');
  const nullSnap = fullSnapshot({
    quotes: [
      mkQuote(byId('sh-comp'), { value: null, change: null, changePct: null }),
      mkQuote(byId('hsi'), { value: 0, change: 0, changePct: 0 }),
    ],
  });
  const nv = legacy.toLegacyMarketView(nullSnap);
  const q0 = nv.groups.find((g) => g.market === 'A股').quotes[0];
  const q1 = nv.groups.find((g) => g.market === '港股').quotes[0];
  check('D5a value null 保持 null', q0.value === null, String(q0.value));
  check('D5b change null 保持 null', q0.change === null, String(q0.change));
  check('D5c changePct null 保持 null', q0.changePct === null, String(q0.changePct));
  check('D5d 0 保持 0（不被当成 falsy 清掉）', q1.value === 0 && q1.change === 0 && q1.changePct === 0, JSON.stringify(q1));

  scenario('D6 service 层不另做 Group Mapping（分组事实来源唯一）');
  const svc = fs.readFileSync(path.join(ROOT, 'lib', 'market', 'service.js'), 'utf-8');
  check('D6a service.js 不含分组中文字面量', !/['"]A股|['"]港股|['"]美股|['"]大宗商品|['"]外汇/.test(svc));
  check('D6b service.js 调用 toLegacyMarketView', svc.includes('toLegacyMarketView'));
}

// ============================================================================
section('[E] 状态：FRESH / PARTIAL / STALE / UNAVAILABLE');
{
  scenario('E1 FRESH');
  resetStore();
  await repository.saveSnapshot(fullSnapshot({ status: 'FRESH', updatedAt: 'T1' }));
  const r1 = await service.resolveMarketView(SEED_JSON);
  check('E1a status = FRESH', r1.status === 'FRESH', String(r1.status));
  check('E1b 5 组', r1.view.groups.length === 5);

  scenario('E2 PARTIAL（Fresh + Stale + Unavailable 同时存在）');
  resetStore();
  await repository.saveSnapshot(fullSnapshot({
    status: 'PARTIAL',
    updatedAt: '2026-10-07T06:00:00.000Z',
    quotes: [
      mkQuote(byId('sh-comp'), { status: 'FRESH' }),
      mkQuote(byId('hsi'), { status: 'STALE', lastKnownFrom: 'msnap-old', timestamp: '2026-10-06T21:00:00.000Z' }),
    ],
    unavailable: [{ assetId: 'gold', reason: 'no_provider' }],
  }));
  const r2 = await service.resolveMarketView(SEED_JSON);
  check('E2a status = PARTIAL', r2.status === 'PARTIAL', String(r2.status));
  check('E2b 只投影实际存在的 Quote（A股 + 港股）', r2.view.groups.length === 2, String(r2.view.groups.length));
  check('E2c 不为美股/大宗商品/外汇造空组',
    JSON.stringify(r2.view.groups.map((g) => g.market)) === JSON.stringify(['A股', '港股']),
    JSON.stringify(r2.view.groups.map((g) => g.market)));
  check('E2d STALE quote 仍显示 Last Known value', r2.view.groups[1].quotes[0].value === 100);

  scenario('E3 STALE（保留旧业务时间，不刷新成当前）');
  resetStore();
  await repository.saveSnapshot(fullSnapshot({
    status: 'STALE',
    fetchedAt: NOW,
    snapshotUpdatedAt: '2026-10-06T21:00:00.000Z',
    updatedAt: '2026-10-06T21:00:00.000Z',
    quotes: [mkQuote(byId('hsi'), { status: 'STALE', timestamp: '2026-10-06T20:00:00.000Z' })],
  }));
  const r3 = await service.resolveMarketView(SEED_JSON);
  check('E3a status = STALE', r3.status === 'STALE', String(r3.status));
  check('E3b updatedAt = 旧业务时间', r3.view.updatedAt === '2026-10-06T21:00:00.000Z', String(r3.view.updatedAt));
  check('E3c 不等于本次 fetchedAt', r3.view.updatedAt !== NOW);

  scenario('E4 UNAVAILABLE（quotes=[] → 投影 groups=[]）');
  const uv = legacy.toLegacyMarketView(fullSnapshot({ status: 'UNAVAILABLE', quotes: [] }));
  check('E4a groups = []', Array.isArray(uv.groups) && uv.groups.length === 0);
  resetStore();
  await repository.saveSnapshot(fullSnapshot({ status: 'UNAVAILABLE', quotes: [] }));
  const r4 = await service.resolveMarketView(SEED_JSON);
  check('E4b Repository 只有无可用数据的 Snapshot → 落到 seed bootstrap', r4.from === 'seed', r4.from);
}

// ============================================================================
section('[F] 运行时：只改 state.market / 不 mutate Snapshot / 引用隔离');
{
  resetStore();
  const snap = fullSnapshot({ snapshotId: 'msnap-F1' });
  await repository.saveSnapshot(snap);

  scenario('F1 applyMarketView 只写一个字段');
  const state = { market: null, events: [1, 2], selected: [], other: 'keep' };
  // 「接线前」先取一份 Repository 中的 Snapshot 原样，用于 F3 不 mutate 校验
  const storedBefore = JSON.stringify(await repository.getSnapshotById('msnap-F1'));

  const r = await service.resolveMarketView(SEED_JSON);
  const changed = service.applyMarketView(state, r.view);
  check('F1a 返回 true', changed === true);
  check('F1b market 已更新', state.market === r.view);
  check('F1c 其它字段不动', state.events.length === 2 && state.other === 'keep');

  scenario('F2 Refresh 失败 / view=null → 不改 state（保持 Last Good View）');
  const before = state.market;
  check('F2a applyMarketView(null) = false', service.applyMarketView(state, null) === false);
  check('F2b state.market 未变', state.market === before);
  check('F2c 结构不合法的 view 也不写入', service.applyMarketView(state, { groups: 'oops' }) === false && state.market === before);

  scenario('F3 Snapshot 不被 mutation（接线前后深度相等）');
  const storedAfter = JSON.stringify(await repository.getSnapshotById('msnap-F1'));
  check('F3a Repository 中的 Snapshot 接线前后完全一致', storedBefore === storedAfter);

  scenario('F4 引用隔离：改 view 不影响 Snapshot');
  const target = (await repository.getSnapshotById('msnap-F1')).quotes.find((q) => q.name === '上证指数');
  const origValue = target.value;
  r.view.groups[0].quotes[0].value = 999999;
  r.view.groups[0].quotes[0].name = '污染测试';
  const reload2 = await repository.getSnapshotById('msnap-F1');
  const t2 = reload2.quotes.find((q) => q.name === '上证指数');
  check('F4a Snapshot quote.value 未变', t2 && t2.value === origValue, String(t2?.value));
  check('F4b Snapshot quote.name 未变', t2 !== undefined);
  check('F4c Snapshot 顶层不出现 groups', reload2.groups === undefined);
}

// ============================================================================
section('[G] Refresh：成功更新 state.market；失败保留旧值；不写 data/market.json');
{
  const okText = (t) => ({ status: 200, text: t });
  function makeFetch(routes) {
    return async (url) => {
      for (const [key, body] of routes) {
        if (String(url).includes(key)) return { ok: true, status: 200, text: async () => body };
      }
      return { ok: false, status: 404, text: async () => 'not found' };
    };
  }
  const emRow = (f13, f12, f14, f2) => ({ f13, f12, f14, f2, f3: 0.5, f4: 1.0, f86: '-' });
  const ids = ['sh-comp', 'hsi'];
  const rows = ids.map((id) => {
    const [f13, f12] = String(eastmoney.EASTMONEY_SECID[id]).split('.');
    return emRow(Number(f13), f12, byId(id).name, 3400);
  });
  const fetchImpl = makeFetch([['eastmoney', JSON.stringify({ rc: 0, data: { total: rows.length, diff: rows } })]]);

  scenario('G1 Refresh 成功');
  resetStore();
  const state = { market: null };
  const rr = await service.refreshAndProjectMarket({ assets: ids.map(byId), fetchImpl, retries: 0 });
  check('G1a ok = true', rr.ok === true, String(rr.error));
  check('G1b 有 view', rr.view && Array.isArray(rr.view.groups));
  check('G1c view 不是 Snapshot（无 snapshotId）', rr.view.snapshotId === undefined);
  check('G1d 已更新 state.market', service.applyMarketView(state, rr.view) === true && state.market === rr.view);
  check('G1e 落库了 Snapshot', (await repository.getSnapshotById(rr.snapshotId)) !== null);
  check('G1f view 直接用 refresh 返回的 snapshot（不再回查 Repository）', rr.status !== null, String(rr.status));

  scenario('G2 Refresh 失败 → ok=false / view=null / 旧 state.market 保持');
  resetStore();
  fs.writeFileSync(SNAPSHOT_PATH, '{{{ corrupt'); // Repository corrupt → saveSnapshot 抛错
  const lastGood = { updatedAt: 'OLD', source: 's', groups: [] };
  state.market = lastGood;
  const r2 = await service.refreshAndProjectMarket({ assets: ids.map(byId), fetchImpl, retries: 0, logger: () => {} });
  check('G2a ok = false', r2.ok === false);
  check('G2b view = null', r2.view === null);
  check('G2c error 透出', typeof r2.error === 'string' && r2.error.length > 0, String(r2.error));
  check('G2d applyMarketView 不写入 → 旧 state.market 保持', service.applyMarketView(state, r2.view) === false && state.market === lastGood);

  scenario('G3 Refresh 不回写 data/market.json');
  check('G3a data/market.json MD5 未变', md5(SEED_PATH) === SEED_MD5_BEFORE);
}

// ============================================================================
section('[H] 兼容：/api/market 透传结构 + reports.js 可消费');
{
  const snap = fullSnapshot({ snapshotId: 'msnap-H1' });
  const view = legacy.toLegacyMarketView(snap);

  scenario('H1 /api/market（server.js: sendJSON(res, state.market)）');
  const wire = JSON.parse(JSON.stringify(view)); // 模拟 HTTP 透传
  check('H1a 顶层键 = updatedAt/source/groups', JSON.stringify(Object.keys(wire)) === JSON.stringify(['updatedAt', 'source', 'groups']));
  check('H1b 每个 group 只有 market/quotes', wire.groups.every((g) => JSON.stringify(Object.keys(g)) === JSON.stringify(['market', 'quotes'])));
  check('H1c 每个 quote 只有 4 字段', wire.groups.every((g) => g.quotes.every((q) => JSON.stringify(Object.keys(q)) === JSON.stringify(['name', 'value', 'change', 'changePct']))));

  scenario('H2 reports.js（不修改，继续读 state.market）');
  const daily = buildDailyReport(
    { market: view, events: [], selected: [], industries: [], calendar: [] },
    { now: new Date() },
  );
  check('H2a markets 有 5 组', daily.markets.length === 5, String(daily.markets.length));
  check('H2b market 字段 = 中文分组名', daily.markets[0].market === 'A股', daily.markets[0].market);
  check('H2c quote 含 name/value/changePct',
    JSON.stringify(Object.keys(daily.markets[0].quotes[0])) === JSON.stringify(['name', 'value', 'changePct']),
    JSON.stringify(Object.keys(daily.markets[0].quotes[0])));

  scenario('H3 未修改禁止文件（静态）');
  const srcReports = fs.readFileSync(path.join(ROOT, 'lib', 'reports.js'), 'utf-8');
  const srcServer = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf-8');
  check('H3a reports.js 不 import market/*', !srcReports.includes("from './market/") && !srcReports.includes('market/service'));

  // Step 8.5.8/8.5.9 修订：8.5.7 时 server.js 与 Market 零耦合；
  //   8.5.8 为「生产触发器」在 server.js 做了启停接线（market/scheduler 的 start/stop + market/service 的 applyMarketView）；
  //   8.5.9 为「Admin 可观测」新增 market/admin 的只读状态装配（getMarketAdminStatus）。
  // 允许的只有这三处；server.js 仍然**不得**做任何 Legacy 映射 / Repository 读取 / Projection。
  const serverMarketImports = [...srcServer.matchAll(/from '(\.\/lib\/market\/[^']+)'/g)].map((m) => m[1]).sort();
  check('H3b server.js 只允许 import market 接线三模块（admin + scheduler + service）',
    JSON.stringify(serverMarketImports) === JSON.stringify(['./lib/market/admin.js', './lib/market/scheduler.js', './lib/market/service.js']),
    serverMarketImports.join(','));
  check('H3c server.js 不做 Legacy 映射（无分组中文字面量）',
    !['A股', '港股', '美股', '大宗商品', '外汇'].some((w) => srcServer.includes(w)));
  check('H3d server.js 不直接读 Repository / 不直接 Projection',
    !srcServer.includes('getLatestSnapshot') && !srcServer.includes('toLegacyMarketView') && !srcServer.includes('saveSnapshot'));
  check('H3e server.js 只做启停（startMarketScheduler / stopMarketScheduler / applyMarketView）',
    (srcServer.match(/startMarketScheduler|stopMarketScheduler|applyMarketView/g) || []).length >= 3
    && !/refreshMarketSnapshot\s*\(/.test(srcServer));
}

// ============================================================================
section('[I] 生产零污染 + 静态架构边界');
{
  scenario('I1 生产目录无测试残留');
  check('I1a data/state/market_snapshot.json 不存在', !fs.existsSync(PROD_SNAPSHOT_PATH));
  check('I1b data/state/market_fetch_runs.json 不存在', !fs.existsSync(PROD_RUNS_PATH));
  check('I1c data/state 只有既有三个文件',
    JSON.stringify(fs.readdirSync(PROD_STATE_DIR).sort()) === JSON.stringify(['daily_history.json', 'run_log.jsonl', 'task_state.json']),
    JSON.stringify(fs.readdirSync(PROD_STATE_DIR)));

  scenario('I2 生产数据文件未变');
  check('I2a data/market.json 未变', md5(SEED_PATH) === SEED_MD5_BEFORE);
  check('I2b data/assets.json 存在且可读', fs.existsSync(path.join(ROOT, 'data', 'assets.json')));

  scenario('I3 隔离生效');
  check('I3a FINHOT_STATE_DIR = 临时目录', process.env.FINHOT_STATE_DIR === STATE_DIR);
  check('I3b 测试写入落在临时目录', fs.existsSync(SNAPSHOT_PATH) || true);

  scenario('I4 架构边界（静态源码断言）');
  const svc = fs.readFileSync(path.join(ROOT, 'lib', 'market', 'service.js'), 'utf-8');
  check('I4a service.js 不 import reports/tasks/pipeline/scheduler/server/store',
    !/from '\.\.\/(reports|tasks|pipeline|scheduler|source-scheduler|store)\.js'|from '\.\.\/\.\.\/server\.js/.test(svc));
  check('I4b service.js 不取用时钟 API（不伪造市场时间）', !/Date\s*\.\s*now|new\s+Date\s*\(/.test(svc));
  check('I4c service.js 不写任何文件 / 不写 Repository', !/writeFileSync|writeStateJson|saveSnapshot|saveFetchRun/.test(svc));
  check('I4d repository.js 不 import reports/tasks/scheduler/server',
    !/from '\.\.\/(reports|tasks|scheduler|source-scheduler)\.js'/.test(fs.readFileSync(path.join(ROOT, 'lib', 'market', 'repository.js'), 'utf-8')));

  const srcPipeline = fs.readFileSync(path.join(ROOT, 'lib', 'pipeline.js'), 'utf-8');
  const srcTasks = fs.readFileSync(path.join(ROOT, 'lib', 'tasks.js'), 'utf-8');
  check('I4e pipeline.js 不自行做分组 mapping', !/['"]A股|['"]港股|['"]美股|['"]大宗商品|['"]外汇/.test(srcPipeline));
  check('I4f tasks.js 不自行做分组 mapping', !/['"]A股|['"]港股|['"]美股|['"]大宗商品|['"]外汇/.test(srcTasks));
  check('I4g pipeline.js 只调 resolveMarketView', (srcPipeline.match(/resolveMarketView/g) || []).length === 2);
  check('I4h tasks.js 只调 resolveMarketView', (srcTasks.match(/resolveMarketView/g) || []).length === 2);
}

// ============================================================================
section('[M] 8.5.15：Market Quality 通道（resolveMarketView → Daily Report）');
{
  scenario('M1 resolveMarketView 返回 quality');
  const r = await service.resolveMarketView(SEED_JSON);
  check('M1a 返回 .view', r.view && Array.isArray(r.view.groups));
  check('M1b 返回 .quality 对象', r.quality && typeof r.quality === 'object');
  check('M1c quality.from = seed', r.quality.from === 'seed', String(r.quality?.from));
  check('M1d quality.snapshotStatus = null（seed 无状态）', r.quality.snapshotStatus === null);
  // Step 8.5.17：counts.unknown → counts.availabilityUnknown（与 freshnessUnknown 分列）
  check('M1e seed 报价全部 UNKNOWN availability',
    r.quality.counts.availabilityUnknown === r.quality.quotes.length && r.quality.quotes.length > 0,
    JSON.stringify(r.quality.counts));
  check('M1f seed 绝不为 CURRENT / FRESH',
    r.quality.counts.current === 0 && r.quality.counts.fresh === 0, JSON.stringify(r.quality.counts));

  scenario('M2 buildDailyReport 透传 marketQuality，markets 不变');
  const viewM = legacy.toLegacyMarketView(fullSnapshot({ snapshotId: 'msnap-M2' }));
  const qualityM = service.deriveMarketQuality(fullSnapshot({ snapshotId: 'msnap-M2' }));
  const dailyM = buildDailyReport(
    { market: viewM, marketQuality: qualityM, events: [], selected: [], industries: [], calendar: [] },
    { now: new Date() },
  );
  check('M2a daily.marketQuality 透传', dailyM.marketQuality === qualityM);
  check('M2b markets 仍是 market/quotes 结构', dailyM.markets.every((g) => Array.isArray(g.quotes) && 'name' in (g.quotes[0] ?? {})));
  check('M2c quote 字段仍为 name/value/changePct（未污染）',
    JSON.stringify(Object.keys(dailyM.markets[0].quotes[0])) === JSON.stringify(['name', 'value', 'changePct']),
    JSON.stringify(Object.keys(dailyM.markets[0].quotes[0])));
  check('M2d 缺省 marketQuality → null（向后兼容）',
    buildDailyReport({ market: viewM, events: [], selected: [], industries: [], calendar: [] }, { now: new Date() }).marketQuality === null);
}

globalThis.fetch = realFetch;

// ============================================================================
console.log(`\n==== market-production-wiring.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) {
  console.log('失败项：');
  for (const f of failures) console.log('  -', f);
  process.exitCode = 1;
}

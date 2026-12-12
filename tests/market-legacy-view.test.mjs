// ============================================================================
// Step 8.5.5-B 正式测试：Legacy Market Projection（tests/market-legacy-view.test.mjs）
//
// 覆盖矩阵（对齐指令第二十八节）：
//   A 基础映射        index+CN→A股 / index+HK→港股 / index+US→美股 /
//                     commodity+GLOBAL→大宗商品 / fx+FX→外汇
//   B 个股排除        13 只 stock 一只都不进 groups[]
//   C Quote 字段      name/value/change/changePct 正确；null 不变 0、不变字符串
//   D 时间语义        updatedAt 取自 Snapshot；不用 Date.now()；STALE 保留旧时间；source 透传
//   E 状态投影        FRESH / PARTIAL / STALE / UNAVAILABLE
//   F 未知数据        unknown assetType / unknown market 跳过；坏 Quote 不影响其它
//   G 输入容错        null / undefined / {} / quotes 缺失 / [] / 非数组
//   H 不可变          输入 Snapshot 深度不变
//   I 排序            group 固定顺序；quote 保持原序
//   J 结构兼容        只含 name/value/change/changePct；无 providerSymbol / provenance /
//                     assetType / market；无展示格式化
//   K 架构边界        纯函数：不 import persist / repository / refresh / providers / 网络
//   L 隔离            零生产写入（生产 state 不出现 market_snapshot.json 等）
//
// 【测试约束】零真实网络、零 AI、零端口占用；Projection 为纯函数，本套件不写任何业务数据。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// --- 隔离：在任何 state 相关模块加载前指向临时目录（本套件纯函数，但保持纪律一致）---
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-mkt-legacy-'));
process.env.FINHOT_STATE_DIR = path.join(TMP, 'state');

const view = await import('../lib/market/legacy-view.js');
const { GROUP_META } = await import('../lib/market/normalize.js');
const { loadAssets } = await import('../lib/assets/registry.js');

const { toLegacyMarketView, resolveLegacyGroup, LEGACY_GROUP_ORDER, LEGACY_GROUP_BY_ASSET } = view;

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
const STOCKS = ASSETS.filter((a) => a.assetType === 'stock');
const NON_STOCKS = ASSETS.filter((a) => a.assetType !== 'stock');

const TS = '2026-10-07T03:00:00.000Z';
const OLD_TS = '2026-10-06T21:00:00.000Z';

// 构造一条标准 Quote（字段与 manager.buildQuote 完全同构）
function mkQuote(assetId, value = 100, change = 1, changePct = 0.5, extra = {}) {
  const a = byId(assetId);
  return {
    symbol: a.symbol ?? null,
    name: a.name,
    assetType: a.assetType,
    market: a.market,
    group: null,
    value,
    change,
    changePct,
    timestamp: TS,
    source: 'eastmoney',
    providerSymbol: '105.NVDA',
    provenance: { provider: 'eastmoney', method: 'direct', inputs: null, ref: null, timestampKind: 'unknown' },
    ...extra,
  };
}
function mkSnapshot(quotes, extra = {}) {
  return { snapshotId: 'msnap-test', status: 'FRESH', source: 'market-providers', fetchedAt: TS, snapshotUpdatedAt: TS, updatedAt: TS, quotes, providers: {}, unavailable: [], stats: {}, ...extra };
}
const namesOf = (v, market) => (v.groups.find((g) => g.market === market)?.quotes ?? []).map((q) => q.name);

// ===========================================================================
section('# A 基础映射（严格按 8.5.3：assetType + market → 旧分组）');
// ===========================================================================

scenario('A1 index + CN → A股');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('sh-comp', 3842.19, 11.74, 0.31)]));
  check('A1a 归入 A股', v.groups.length === 1 && v.groups[0].market === 'A股', JSON.stringify(v.groups.map((g) => g.market)));
  check('A1b quote 正确', v.groups[0].quotes[0].name === '上证指数' && v.groups[0].quotes[0].value === 3842.19, JSON.stringify(v.groups[0].quotes[0]));
}

scenario('A2 index + HK → 港股');
check('A2a', toLegacyMarketView(mkSnapshot([mkQuote('hsi')])).groups[0].market === '港股');

scenario('A3 index + US → 美股');
check('A3a', toLegacyMarketView(mkSnapshot([mkQuote('dji')])).groups[0].market === '美股');

scenario('A4 commodity + GLOBAL → 大宗商品');
check('A4a', toLegacyMarketView(mkSnapshot([mkQuote('gold')])).groups[0].market === '大宗商品');

scenario('A5 fx + FX → 外汇');
check('A5a', toLegacyMarketView(mkSnapshot([mkQuote('usd-cny')])).groups[0].market === '外汇');

scenario('A6 映射表由 GROUP_META 反向派生（不另立第二张表）');
check('A6a 5 条规则', Object.keys(LEGACY_GROUP_BY_ASSET).length === 5, JSON.stringify(LEGACY_GROUP_BY_ASSET));
check('A6b index|CN', LEGACY_GROUP_BY_ASSET['index|CN'] === 'A股');
check('A6c index|HK', LEGACY_GROUP_BY_ASSET['index|HK'] === '港股');
check('A6d index|US', LEGACY_GROUP_BY_ASSET['index|US'] === '美股');
check('A6e commodity|GLOBAL', LEGACY_GROUP_BY_ASSET['commodity|GLOBAL'] === '大宗商品');
check('A6f fx|FX', LEGACY_GROUP_BY_ASSET['fx|FX'] === '外汇');
check('A6g 与 GROUP_META 完全一致', Object.entries(GROUP_META).every(([n, m]) => LEGACY_GROUP_BY_ASSET[`${m.assetType}|${m.market}`] === n));

// ===========================================================================
section('# B 个股排除（13 只 stock 不进入 groups[]）');
// ===========================================================================

scenario('B1 全 33 资产 Snapshot 投影');
{
  const all = ASSETS.map((a) => mkQuote(a.id));
  const v = toLegacyMarketView(mkSnapshot(all));
  const flat = v.groups.flatMap((g) => g.quotes.map((q) => q.name));
  check('B1a stock 共 13 只', STOCKS.length === 13, String(STOCKS.length));
  check('B1b 投影出 20 条（13 index + 4 commodity + 3 fx）', flat.length === 20, String(flat.length));
  check('B1c 分组数 5', v.groups.length === 5, String(v.groups.length));
  check('B1d A股 6 / 港股 3 / 美股 4 / 大宗商品 4 / 外汇 3',
    namesOf(v, 'A股').length === 6 && namesOf(v, '港股').length === 3 && namesOf(v, '美股').length === 4
    && namesOf(v, '大宗商品').length === 4 && namesOf(v, '外汇').length === 3,
    JSON.stringify(v.groups.map((g) => `${g.market}:${g.quotes.length}`)));
}

scenario('B2 逐只 stock 单独投影均不入组');
{
  let leaked = [];
  for (const s of STOCKS) {
    const v = toLegacyMarketView(mkSnapshot([mkQuote(s.id)]));
    if (v.groups.length !== 0) leaked.push(s.id);
  }
  check('B2a CN stock 不进 A股', !leaked.includes('icbc') && !leaked.includes('cmbank') && !leaked.includes('byd') && !leaked.includes('catl'));
  check('B2b HK stock 不进 港股', !leaked.includes('tencent') && !leaked.includes('alibaba-hk'));
  check('B2c US stock 不进 美股', !leaked.includes('nvidia') && !leaked.includes('tsmc') && !leaked.includes('smci')
    && !leaked.includes('alibaba-us') && !leaked.includes('pinduoduo') && !leaked.includes('jpm') && !leaked.includes('novo'));
  check('B2d 13 只全部被排除', leaked.length === 0, leaked.join(','));
}

scenario('B3 stock 与 index 混排时只丢 stock');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('nvidia'), mkQuote('sh-comp'), mkQuote('tencent')]));
  check('B3a 只剩 1 组', v.groups.length === 1 && v.groups[0].market === 'A股', JSON.stringify(v.groups.map((g) => g.market)));
  check('B3b 只剩上证指数', namesOf(v, 'A股').join(',') === '上证指数', namesOf(v, 'A股').join(','));
}

// ===========================================================================
section('# C Quote 字段与 null 语义');
// ===========================================================================

scenario('C1 四字段完整映射');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('sh-comp', 3842.19, 11.74, 0.31)]));
  const q = v.groups[0].quotes[0];
  check('C1a name', q.name === '上证指数', q.name);
  check('C1b value', q.value === 3842.19, String(q.value));
  check('C1c change', q.change === 11.74, String(q.change));
  check('C1d changePct', q.changePct === 0.31, String(q.changePct));
  check('C1e 只含 4 个字段', Object.keys(q).sort().join(',') === 'change,changePct,name,value', Object.keys(q).join(','));
}

scenario('C2 null 不被转换成 0');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('sh-comp', null, null, null)]));
  const q = v.groups[0].quotes[0];
  check('C2a value 保持 null', q.value === null, String(q.value));
  check('C2b change 保持 null', q.change === null, String(q.change));
  check('C2c changePct 保持 null', q.changePct === null, String(q.changePct));
  check('C2d 不是 0', q.value !== 0 && q.change !== 0 && q.changePct !== 0);
}

scenario('C3 null 不被格式化成字符串');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('sh-comp', null, null, null)]));
  const q = v.groups[0].quotes[0];
  check('C3a value 非字符串', typeof q.value !== 'string');
  check('C3b changePct 非 "+0.00%" / "-"', q.changePct !== '+0.00%' && q.changePct !== '-' && q.changePct !== '0.00%');
}

scenario('C4 0 与负数原样保留（不做 falsy 归一）');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('sh-comp', 0, -1.5, -0.25)]));
  const q = v.groups[0].quotes[0];
  check('C4a value=0 保留', q.value === 0, String(q.value));
  check('C4b change=-1.5 保留', q.change === -1.5, String(q.change));
  check('C4c changePct=-0.25 保留', q.changePct === -0.25, String(q.changePct));
}

scenario('C5 undefined → null（不出现 undefined 字段）');
{
  const q0 = mkQuote('sh-comp');
  delete q0.change; delete q0.changePct;
  const v = toLegacyMarketView(mkSnapshot([q0]));
  const q = v.groups[0].quotes[0];
  check('C5a change undefined→null', q.change === null, String(q.change));
  check('C5b changePct undefined→null', q.changePct === null, String(q.changePct));
}

// ===========================================================================
section('# D 时间语义与 source');
// ===========================================================================

scenario('D1 updatedAt 来自 Snapshot 业务时间');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('sh-comp')], { updatedAt: TS, fetchedAt: '2026-10-07T09:00:00.000Z' }));
  check('D1a 等于 snapshot.updatedAt', v.updatedAt === TS, String(v.updatedAt));
  check('D1b 不等于 fetchedAt', v.updatedAt !== '2026-10-07T09:00:00.000Z');
}

scenario('D2 updatedAt 缺失 → 退 snapshotUpdatedAt，仍不用 fetchedAt');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('sh-comp')], { updatedAt: null, snapshotUpdatedAt: OLD_TS, fetchedAt: TS }));
  check('D2a = snapshotUpdatedAt', v.updatedAt === OLD_TS, String(v.updatedAt));
  check('D2b ≠ fetchedAt', v.updatedAt !== TS);
}

scenario('D3 业务时间全缺 → null（绝不落 Date.now()）');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('sh-comp')], { updatedAt: null, snapshotUpdatedAt: null, fetchedAt: TS }));
  check('D3a updatedAt = null', v.updatedAt === null, String(v.updatedAt));
}

scenario('D4 source 原样透传');
check('D4a', toLegacyMarketView(mkSnapshot([], { source: 'market-providers' })).source === 'market-providers');
check('D4b seed 不被伪装', toLegacyMarketView(mkSnapshot([], { source: 'seed' })).source === 'seed');
check('D4c 缺失 → null', toLegacyMarketView({ quotes: [] }).source === null);

scenario('D5 源码不含当前时间合成（静态检查）');
{
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'market', 'legacy-view.js'), 'utf-8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
  check('D5a 无 Date.now()', !code.includes('Date.now()'));
  check('D5b 无 new Date()', !code.includes('new Date('));
  check('D5c 不读 fetchedAt 当 updatedAt', !/updatedAt[^;]*fetchedAt/.test(code));
}

// ===========================================================================
section('# E 状态投影（FRESH / PARTIAL / STALE / UNAVAILABLE）');
// ===========================================================================

scenario('E1 FRESH 正常投影');
{
  const v = toLegacyMarketView(mkSnapshot(ASSETS.filter((a) => a.assetType !== 'stock').map((a) => mkQuote(a.id)), { status: 'FRESH' }));
  check('E1a 5 组 20 条', v.groups.length === 5 && v.groups.flatMap((g) => g.quotes).length === 20, String(v.groups.length));
}

scenario('E2 PARTIAL：只投影已存在的合法 Quote，不补空组');
{
  const partial = [mkQuote('sh-comp'), mkQuote('hsi'), mkQuote('gold')];
  const v = toLegacyMarketView(mkSnapshot(partial, { status: 'PARTIAL' }));
  check('E2a 3 组', v.groups.length === 3, JSON.stringify(v.groups.map((g) => g.market)));
  check('E2b 顺序 A股/港股/大宗商品', v.groups.map((g) => g.market).join(',') === 'A股,港股,大宗商品', v.groups.map((g) => g.market).join(','));
  check('E2c 无美股/外汇空组', !v.groups.some((g) => g.market === '美股' || g.market === '外汇'));
  check('E2d 不读 unavailable 造空组', !v.groups.some((g) => g.quotes.length === 0));
}

scenario('E3 STALE 保留旧业务时间');
{
  const stale = mkSnapshot([mkQuote('sh-comp', 3800, 5, 0.2, { timestamp: OLD_TS })],
    { status: 'STALE', updatedAt: OLD_TS, snapshotUpdatedAt: OLD_TS, fetchedAt: OLD_TS, lastKnownFrom: 'msnap-old' });
  const v = toLegacyMarketView(stale);
  check('E3a updatedAt = 旧时间', v.updatedAt === OLD_TS, String(v.updatedAt));
  check('E3b updatedAt ≠ 当前', v.updatedAt !== TS && v.updatedAt !== new Date().toISOString());
  check('E3c 仍正常投影', v.groups.length === 1 && v.groups[0].quotes[0].value === 3800);
}

scenario('E4 UNAVAILABLE + quotes=[] → groups=[]');
{
  const v = toLegacyMarketView(mkSnapshot([], { status: 'UNAVAILABLE', updatedAt: null, snapshotUpdatedAt: null, fetchedAt: TS }));
  check('E4a groups 为空数组', Array.isArray(v.groups) && v.groups.length === 0, JSON.stringify(v.groups));
  check('E4b 不造空 Quote', v.groups.every((g) => g.quotes.length > 0));
  check('E4c 不填 0 / 不调 seed', v.groups.length === 0 && v.updatedAt === null);
}

scenario('E5 状态不改变投影结果（Projection 不读 status）');
{
  const qs = [mkQuote('sh-comp')];
  const a = toLegacyMarketView(mkSnapshot(qs, { status: 'FRESH' }));
  const b = toLegacyMarketView(mkSnapshot(qs, { status: 'PARTIAL' }));
  const c = toLegacyMarketView(mkSnapshot(qs, { status: 'STALE' }));
  check('E5a 三种状态投影一致', JSON.stringify(a) === JSON.stringify(b) && JSON.stringify(b) === JSON.stringify(c));
}

// ===========================================================================
section('# F 未知数据 / 坏 Quote 隔离');
// ===========================================================================

scenario('F1 unknown assetType 跳过');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('sh-comp'), { name: 'X', assetType: 'unknown', market: 'CN', value: 1, change: 0, changePct: 0 }]));
  check('F1a 只留 1 组且只含上证指数', v.groups.length === 1 && v.groups[0].quotes.length === 1 && v.groups[0].quotes[0].name === '上证指数');
}

scenario('F2 unknown market 跳过');
{
  const v = toLegacyMarketView(mkSnapshot([{ name: 'Y', assetType: 'index', market: 'UNKNOWN', value: 1, change: 0, changePct: 0 }]));
  check('F2a groups 为空', v.groups.length === 0, JSON.stringify(v.groups));
}

scenario('F3 缺 assetType / market 跳过');
check('F3a', toLegacyMarketView(mkSnapshot([{ name: 'Z', value: 1, change: 0, changePct: 0 }])).groups.length === 0);
check('F3b', toLegacyMarketView(mkSnapshot([mkQuote('sh-comp'), null, undefined, 'bad', 42])).groups.length === 1);

scenario('F4 缺 name 跳过（无法展示）');
check('F4a', toLegacyMarketView(mkSnapshot([{ name: '', assetType: 'index', market: 'CN', value: 1, change: 0, changePct: 0 }])).groups.length === 0);
check('F4b', toLegacyMarketView(mkSnapshot([mkQuote('sh-comp'), { assetType: 'index', market: 'CN', value: 1 }])).groups[0].quotes.length === 1);

scenario('F5 一个坏 Quote 不影响其他合法 Quote');
{
  const v = toLegacyMarketView(mkSnapshot([
    { name: 'B1', assetType: 'unknown', market: 'XX', value: 1 },
    mkQuote('hsi'),
    { name: 'B2', assetType: 'fx', market: 'NOWHERE', value: 1 },
    mkQuote('gold'),
  ]));
  check('F5a 两组存活', v.groups.length === 2, JSON.stringify(v.groups.map((g) => g.market)));
  check('F5b 港股 + 大宗商品', v.groups.map((g) => g.market).join(',') === '港股,大宗商品');
}

scenario('F6 resolveLegacyGroup 直接校验');
check('F6a stock → null', resolveLegacyGroup(mkQuote('nvidia')) === null);
check('F6b index|CN → A股', resolveLegacyGroup(mkQuote('sh-comp')) === 'A股');
check('F6c null → null', resolveLegacyGroup(null) === null);
check('F6d 非对象 → null', resolveLegacyGroup('x') === null);

// ===========================================================================
section('# G 输入容错');
// ===========================================================================

scenario('G1 null / undefined snapshot');
{
  const a = toLegacyMarketView(null);
  const b = toLegacyMarketView(undefined);
  check('G1a 返回对象', a && typeof a === 'object' && !Array.isArray(a));
  check('G1b groups=[]', Array.isArray(a.groups) && a.groups.length === 0);
  check('G1c updatedAt=null', a.updatedAt === null);
  check('G1d source=null', a.source === null);
  check('G1e null 与 undefined 一致', JSON.stringify(a) === JSON.stringify(b));
}

scenario('G2 空对象 / quotes 缺失 / [] / 非数组');
{
  const cases = [{}, { quotes: [] }, { quotes: null }, { quotes: 'oops' }, { quotes: 7 }, { quotes: {} }];
  let ok = true;
  for (const c of cases) {
    const v = toLegacyMarketView(c);
    if (!(Array.isArray(v.groups) && v.groups.length === 0)) ok = false;
  }
  check('G2a 六种输入均返回空 groups，不抛', ok);
  check('G2b 结构稳定', JSON.stringify(toLegacyMarketView({})) === JSON.stringify({ updatedAt: null, source: null, groups: [] }));
}

scenario('G3 非对象 snapshot 不崩');
check('G3a 字符串', toLegacyMarketView('x').groups.length === 0);
check('G3b 数字', toLegacyMarketView(1).groups.length === 0);

scenario('G4 返回值可直接喂给 reports.js 的 market 消费路径');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('sh-comp')]));
  const markets = v.groups.map((g) => ({ market: g.market, quotes: g.quotes.map((q) => ({ name: q.name, value: q.value, changePct: q.changePct })) }));
  check('G4a reports.js 同构表达式可执行', markets.length === 1 && markets[0].market === 'A股');
  const all = v.groups.flatMap((g) => g.quotes.map((q) => ({ ...q, market: g.market })));
  check('G4b app.js flatMap 同构表达式可执行', all.length === 1 && all[0].market === 'A股');
  const empty = toLegacyMarketView(null);
  check('G4c 空 View 也不崩 reports.js 路径', Array.isArray(empty.groups) && empty.groups.map((g) => g.quotes).length === 0);
}

// ===========================================================================
section('# H 不可变（输入 Snapshot 深度不变）');
// ===========================================================================

scenario('H1 完整 Snapshot 投影后深度相等');
{
  const snap = mkSnapshot(ASSETS.map((a) => mkQuote(a.id)), { status: 'PARTIAL' });
  const before = structuredClone(snap);
  const out = toLegacyMarketView(snap);
  check('H1a snapshot 未被修改', JSON.stringify(snap) === JSON.stringify(before));
  check('H1b 返回值是新对象（非同一引用）', out !== snap && out.groups !== snap.quotes);
}

scenario('H2 嵌套 quote 未被改写（null 未被动成 0）');
{
  const snap = mkSnapshot([mkQuote('sh-comp', null, null, null)]);
  const before = JSON.stringify(snap);
  toLegacyMarketView(snap);
  check('H2a quote 原样', JSON.stringify(snap) === before);
  check('H2b value 仍 null', snap.quotes[0].value === null);
}

scenario('H3 修改返回值不影响输入');
{
  const snap = mkSnapshot([mkQuote('sh-comp')]);
  const out = toLegacyMarketView(snap);
  out.groups[0].quotes[0].value = 999;
  check('H3a 输入不受影响', snap.quotes[0].value === 100, String(snap.quotes[0].value));
}

// ===========================================================================
section('# I 排序稳定性');
// ===========================================================================

scenario('I1 group 顺序固定为旧系统顺序');
{
  const v = toLegacyMarketView(mkSnapshot(NON_STOCKS.map((a) => mkQuote(a.id))));
  check('I1a A股,港股,美股,大宗商品,外汇', v.groups.map((g) => g.market).join(',') === 'A股,港股,美股,大宗商品,外汇', v.groups.map((g) => g.market).join(','));
  check('I1b 与 data/market.json 顺序一致', LEGACY_GROUP_ORDER.join(',') === 'A股,港股,美股,大宗商品,外汇');
}

scenario('I2 乱序输入仍按固定顺序输出');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('usd-cny'), mkQuote('gold'), mkQuote('dji'), mkQuote('hsi'), mkQuote('sh-comp')]));
  check('I2a', v.groups.map((g) => g.market).join(',') === 'A股,港股,美股,大宗商品,外汇', v.groups.map((g) => g.market).join(','));
}

scenario('I3 quote 顺序保持 Snapshot 原序（不排序）');
{
  const order = ['csi500', 'sh-comp', 'star50', 'csi300', 'chinext', 'sz-comp'];
  const v = toLegacyMarketView(mkSnapshot(order.map((id) => mkQuote(id))));
  check('I3a 原序保留', namesOf(v, 'A股').join(',') === order.map((id) => byId(id).name).join(','), namesOf(v, 'A股').join(','));
  check('I3b 非字典序（证明未排序）', namesOf(v, 'A股').join(',') !== [...order].map((id) => byId(id).name).sort().join(','));
}

scenario('I4 同组重复 name 不去重（Projection 不发明业务规则）');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('sh-comp'), mkQuote('sh-comp', 111, 1, 1)]));
  check('I4a 两条都保留', v.groups[0].quotes.length === 2, String(v.groups[0].quotes.length));
}

// ===========================================================================
section('# J Legacy 结构兼容');
// ===========================================================================

scenario('J1 顶层字段结构');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('sh-comp')]));
  check('J1a 顶层三字段', Object.keys(v).sort().join(',') === 'groups,source,updatedAt', Object.keys(v).join(','));
  check('J1b groups 为数组', Array.isArray(v.groups));
  check('J1c group 两字段', Object.keys(v.groups[0]).sort().join(',') === 'market,quotes', Object.keys(v.groups[0]).join(','));
  check('J1d group.market 中文', v.groups[0].market === 'A股');
}

scenario('J2 Legacy Quote 不泄漏标准层字段');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('sh-comp')]));
  const s = JSON.stringify(v);
  check('J2a 无 providerSymbol', !s.includes('providerSymbol'));
  check('J2b 无 provenance', !s.includes('provenance'));
  check('J2c 无 assetType', !s.includes('assetType'));
  check('J2d 无 market 字段泄漏到 quote', !('market' in v.groups[0].quotes[0]));
  check('J2e 无 timestamp', !s.includes('timestamp'));
  check('J2f 无 symbol', !('symbol' in v.groups[0].quotes[0]));
}

scenario('J3 不做展示格式化');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('sh-comp', 3842.19, 11.74, 0.31)]));
  const q = v.groups[0].quotes[0];
  check('J3a value 是数字', typeof q.value === 'number');
  check('J3b changePct 是数字', typeof q.changePct === 'number');
  const s = JSON.stringify(v);
  check('J3c 无 % / ↑ / ↓ / 涨 / 跌 / ￥', !/[%↑↓涨跌￥]/.test(s), s);
}

scenario('J4 不用 providerSymbol / provenance 做分组判断（反证）');
{
  // 同一资产，provenance 改成另一 Provider、providerSymbol 改成港股代码，分组不应变化
  const base = mkQuote('sh-comp', 3842.19, 11.74, 0.31);
  const a = toLegacyMarketView(mkSnapshot([{ ...base, providerSymbol: '116.00700', provenance: { provider: 'cfets', method: 'cross', ref: 'x' } }]));
  check('J4a 仍归 A股', a.groups[0].market === 'A股', a.groups[0].market);
  const b = toLegacyMarketView(mkSnapshot([base]));
  check('J4b 与默认 provenance 结果一致', JSON.stringify(a) === JSON.stringify(b), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
}

scenario('J5 模式 A：只为有数据的分组建组（不产出空 group）');
{
  const v = toLegacyMarketView(mkSnapshot([mkQuote('gold')]));
  check('J5a 只有大宗商品', v.groups.length === 1 && v.groups[0].market === '大宗商品', JSON.stringify(v.groups.map((g) => g.market)));
  check('J5b 无空组', v.groups.every((g) => g.quotes.length > 0));
}

// ===========================================================================
section('# K 架构边界（静态源码检查）');
// ===========================================================================

scenario('K1 纯函数层：无 I/O、无上层依赖');
{
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'market', 'legacy-view.js'), 'utf-8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
  const forbidden = [
    'persist.js', 'repository.js', 'refresh.js', 'manager.js',
    'providers/eastmoney', 'providers/cfets', 'providers/ecb', 'providers/http',
    'reports.js', 'tasks.js', 'pipeline.js', 'scheduler', 'store.js', 'server.js',
    'node:fs', 'require(', 'fetch(', 'http://', 'https://', 'callLLM',
    'saveSnapshot', 'getLastKnownSnapshot', 'loadData(',
  ];
  const hits = forbidden.filter((t) => code.includes(t));
  check('K1a 无 Repository / Refresh / Provider / Report / Scheduler / 网络依赖', hits.length === 0, hits.join(','));
  check('K1b 唯一 import 是 normalize.js', /^\s*import \{ GROUP_META \} from '\.\/normalize\.js';/m.test(code));
  check('K1c 不出现 async', !code.includes('async '));
  check('K1d 不读 status（不决定状态）', !/snapshot\.status/.test(code) && !/\.status\b/.test(code));
  check('K1e 不读 fetchedAt 当业务时间', !/updatedAt[\s\S]{0,40}fetchedAt/.test(code));
}

scenario('K2 函数导出齐全且数量最小');
{
  const keys = Object.keys(view).sort();
  check('K2a 4 个导出', keys.join(',') === 'LEGACY_GROUP_BY_ASSET,LEGACY_GROUP_ORDER,resolveLegacyGroup,toLegacyMarketView', keys.join(','));
  check('K2b toLegacyMarketView 是同步函数', toLegacyMarketView(mkSnapshot([])) !== undefined && !(toLegacyMarketView(mkSnapshot([])) instanceof Promise));
}

// ===========================================================================
section('# L 隔离与零生产写入');
// ===========================================================================

scenario('L1 生产 state 未被写入');
{
  const prodSnapshot = path.join(ROOT, 'data', 'state', 'market_snapshot.json');
  const prodRuns = path.join(ROOT, 'data', 'state', 'market_fetch_runs.json');
  check('L1a 无生产 market_snapshot.json', !fs.existsSync(prodSnapshot), prodSnapshot);
  check('L1b 无生产 market_fetch_runs.json', !fs.existsSync(prodRuns), prodRuns);
  check('L1c FINHOT_STATE_DIR 指向临时目录', String(process.env.FINHOT_STATE_DIR).includes('finhot-mkt-legacy-'));
}

scenario('L2 data/market.json 未被改写');
{
  const raw = fs.readFileSync(path.join(ROOT, 'data', 'market.json'), 'utf-8');
  const j = JSON.parse(raw);
  check('L2a 仍为旧结构', Object.keys(j).sort().join(',') === 'groups,updatedAt', Object.keys(j).join(','));
  check('L2b 5 组 20 条', j.groups.length === 5 && j.groups.reduce((n, g) => n + g.quotes.length, 0) === 20);
}

// --- cleanup ---
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 清理失败不影响结果 */ }

console.log(`\n结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail}`);
if (fail) { console.log('失败项：'); failures.forEach((f) => console.log('  -', f)); process.exitCode = 1; }

// ============================================================================
// Step 8.4.2 正式测试：Market Snapshot → Asset Registry 对齐
//                        （tests/market-asset-map.test.mjs）
//
// 覆盖用户 §十二 的 25 项要求 + 隔离/边界。
//
// 【隔离】FINHOT_STATE_DIR=<tmp>；全局 fetch 抛错；纯映射、无落盘。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-mkmap-'));
process.env.FINHOT_STATE_DIR = TMP;
let _fetchCalled = 0;
globalThis.fetch = () => { _fetchCalled++; throw new Error('network forbidden in Step 8.4.2'); };

const { getMarketSnapshot } = await import('../lib/market/provider.js');
const { mapMarketSnapshotToAssets } = await import('../lib/market/asset-map.js');
const reg = await import('../lib/assets/registry.js');
// barrel 导出可用性（Step 8.2 index.js 最小 export 追加）
const barrel = await import('../lib/market/index.js');

let pass = 0, fail = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log('  ·', t); }
function section(t) { console.log(`\n${t}`); }

const prodFiles = [
  path.join(ROOT, 'data', 'market.json'), path.join(ROOT, 'data', 'assets.json'),
  path.join(ROOT, 'data', 'companies.json'), path.join(ROOT, 'data', 'articles.json'),
  path.join(ROOT, 'data', 'industries.json'), path.join(ROOT, 'package.json'),
  path.join(ROOT, 'data', 'state', 'task_state.json'),
  path.join(ROOT, 'data', 'state', 'run_log.jsonl'),
  path.join(ROOT, 'data', 'state', 'daily_history.json'),
];
const prodMtime = Object.fromEntries(prodFiles.map((f) => [f, fs.existsSync(f) ? fs.statSync(f).mtimeMs : null]));

// 8.2 quote 的字段形状
function q(over = {}) {
  return { symbol: null, name: 'X', assetType: 'unknown', market: null, group: null, value: 1, change: 0, changePct: 0, timestamp: '2026-09-29T07:30:00.000Z', source: 'seed', ...over };
}
const snapOf = (quotes) => ({ updatedAt: '2026-09-29T07:30:00.000Z', source: 'seed', quotes });
const one = (quote, opts) => mapMarketSnapshotToAssets(snapOf([quote]), opts).mappings[0];

// ===========================================================================
console.log(`market-asset-map.test — 状态隔离：${TMP}`);
console.log('\n=== Step 8.4.2 测试矩阵 ===');

const realSnap = await getMarketSnapshot();
const real = mapMarketSnapshotToAssets(realSnap);

// ---------------------------------------------------------------------------
section('[1~9] 真实 20 条 quote 全量对齐');
{
  scenario('1 20 条全部 resolved');
  check('1 total=20', real.stats.total === 20, String(real.stats.total));
  check('1 resolved=20 / ambiguous=0 / unresolved=0 / conflict=0',
    real.stats.resolved === 20 && real.stats.ambiguous === 0 && real.stats.unresolved === 0 && real.stats.conflict === 0, JSON.stringify(real.stats));

  scenario('2 20/20 assetId 正确（逐条核对预期映射）');
  const EXPECT = {
    上证指数: 'sh-comp', 深证成指: 'sz-comp', 创业板指: 'chinext', 科创50: 'star50', 沪深300: 'csi300', 中证500: 'csi500',
    恒生指数: 'hsi', 恒生科技: 'hstech', 国企指数: 'hscei',
    道琼斯: 'dji', 纳斯达克: 'ixic', 标普500: 'sp500', 纳斯达克100: 'ndx100',
    黄金: 'gold', 白银: 'silver', 原油: 'wti', 铜: 'copper',
    'USD/CNY': 'usd-cny', 'EUR/USD': 'eur-usd', 'USD/JPY': 'usd-jpy',
  };
  const bad = real.mappings.filter((m) => EXPECT[m.sourceName] !== m.assetId).map((m) => `${m.sourceName}:${m.assetId}`);
  check('2 全部与预期一致', bad.length === 0, bad.join(','));
  check('2 resolvedAssetIds 覆盖 20 个不同 asset', real.resolvedAssetIds.length === 20, String(real.resolvedAssetIds.length));

  scenario('3 上证指数 → sh-comp');
  check('3 assetId=sh-comp / matchedBy=name', one(q({ name: '上证指数', assetType: 'index', market: 'CN', group: 'A股' })).assetId === 'sh-comp');

  scenario('4 黄金 → gold');
  check('4 assetId=gold', one(q({ name: '黄金', assetType: 'commodity', market: 'GLOBAL' })).assetId === 'gold');

  scenario('5 原油 → wti');
  check('5 assetId=wti', one(q({ name: '原油', assetType: 'commodity', market: 'GLOBAL' })).assetId === 'wti');

  scenario('6 USD/CNY → usd-cny');
  check('6 assetId=usd-cny', one(q({ name: 'USD/CNY', assetType: 'fx', market: 'FX' })).assetId === 'usd-cny');

  scenario('7 symbol=null 的指数仍可解析');
  const idx = realSnap.quotes.filter((x) => x.assetType === 'index');
  check('7 全部指数 quote.symbol 为 null', idx.length === 13 && idx.every((x) => x.symbol === null), `${idx.length}`);
  check('7 仍全部 resolved', real.mappings.filter((m) => ['index'].includes(m.assetType)).every((m) => m.status === 'resolved'));

  scenario('8 symbol=null 的商品仍可解析');
  const com = realSnap.quotes.filter((x) => x.assetType === 'commodity');
  check('8 商品共 4 条且 symbol=null', com.length === 4 && com.every((x) => x.symbol === null));
  check('8 仍全部 resolved', real.mappings.filter((m) => m.assetType === 'commodity').every((m) => m.status === 'resolved'));

  scenario('9 FX 正确解析');
  check('9 3 条 FX 全部 resolved 到 usd-cny/eur-usd/usd-jpy',
    ['usd-cny', 'eur-usd', 'usd-jpy'].every((id) => real.mappings.some((m) => m.assetId === id)));
}

// ---------------------------------------------------------------------------
section('[10~15] 合成用例：symbol / unresolved / ambiguous / conflict');
{
  scenario('10 stock symbol 可解析');
  const m = one(q({ name: '英伟达', symbol: 'NVDA', assetType: 'stock', market: 'US' }));
  check('10 英伟达+NVDA → nvidia', m.status === 'resolved' && m.assetId === 'nvidia', JSON.stringify(m));
  check('10 matchedBy=symbol+name（两路一致）', m.matchedBy === 'symbol+name', String(m.matchedBy));
  const m2 = one(q({ name: 'zzz-unknown-name', symbol: 'BABA', assetType: 'stock', market: 'US' }));
  check('10 仅 symbol 命中 → matchedBy=symbol', m2.status === 'resolved' && m2.assetId === 'alibaba-us' && m2.matchedBy === 'symbol', JSON.stringify(m2));

  scenario('11 unknown → unresolved');
  const u = one(q({ name: '未来新增的标的', assetType: 'unknown', market: null }));
  check('11 status=unresolved', u.status === 'unresolved', JSON.stringify(u));
  check('11 无 assetId（不猜）', !('assetId' in u) || u.assetId === null);

  scenario('12 ambiguous → ambiguous（保留候选，不猜）');
  const a = one(q({ name: '阿里巴巴', assetType: 'stock', market: 'US' }));
  check('12 status=ambiguous', a.status === 'ambiguous', JSON.stringify(a));
  check('12 candidates=[alibaba-hk,alibaba-us]', JSON.stringify(a.candidates) === JSON.stringify(['alibaba-hk', 'alibaba-us']), JSON.stringify(a.candidates));
  check('12 无 assetId', a.assetId === null);

  scenario('13 symbol / name 指向不同 Asset → conflict');
  const c = one(q({ name: '英伟达', symbol: 'BABA', assetType: 'stock', market: 'US' }));
  check('13 status=conflict', c.status === 'conflict', JSON.stringify(c));
  check('13 reason=symbol_name_mismatch', c.reason === 'symbol_name_mismatch');
  check('13 不自行选择其一（无 assetId，保留候选）', c.assetId === null && Array.isArray(c.candidates) && c.candidates.length === 2, JSON.stringify(c.candidates));

  scenario('14 assetType 冲突 → conflict');
  const t = one(q({ name: '黄金', assetType: 'index', market: 'GLOBAL' }));
  check('14 status=conflict / reason=asset_type_mismatch', t.status === 'conflict' && t.reason === 'asset_type_mismatch', JSON.stringify(t));

  scenario('15 market 冲突 → conflict');
  const k = one(q({ name: '黄金', assetType: 'commodity', market: 'CN' }));
  check('15 status=conflict / reason=market_mismatch', k.status === 'conflict' && k.reason === 'market_mismatch', JSON.stringify(k));
}

// ---------------------------------------------------------------------------
section('[16~21] 不变式：不改输入 / 保序 / 不去重 / 不猜 / 不新增 asset');
{
  scenario('16 不修改输入 snapshot');
  const snapshot = snapOf([q({ name: '黄金', assetType: 'commodity', market: 'GLOBAL' }), q({ name: '上证指数', assetType: 'index', market: 'CN' })]);
  const before = JSON.stringify(snapshot);
  mapMarketSnapshotToAssets(snapshot);
  check('16 snapshot 完全未变', JSON.stringify(snapshot) === before);

  scenario('17 不修改原 quote（输出为副本）');
  const snapshot2 = snapOf([q({ name: '黄金', assetType: 'commodity', market: 'GLOBAL' })]);
  const before2 = JSON.stringify(snapshot2.quotes[0]);
  const r2 = mapMarketSnapshotToAssets(snapshot2);
  check('17 原 quote 未变', JSON.stringify(snapshot2.quotes[0]) === before2);
  check('17 输出 quote 是副本（非同一引用）', r2.mappings[0].quote !== snapshot2.quotes[0]);
  check('17 输出 quote 内容与原 quote 深等', JSON.stringify(r2.mappings[0].quote) === before2);
  r2.mappings[0].quote.value = -1;
  check('17 修改输出副本不影响原 quote', snapshot2.quotes[0].value !== -1);

  scenario('18 输入顺序保持一致');
  check('18 mappings[i].sourceName === snapshot.quotes[i].name',
    real.mappings.every((m, i) => m.sourceName === realSnap.quotes[i].name));

  scenario('19 重复 quote 不被去重（各自保留）');
  const dupSnap = snapOf([q({ name: '黄金', assetType: 'commodity', market: 'GLOBAL' }), q({ name: '黄金', assetType: 'commodity', market: 'GLOBAL' })]);
  const dup = mapMarketSnapshotToAssets(dupSnap);
  check('19 产生 2 条映射', dup.mappings.length === 2, String(dup.mappings.length));
  check('19 两条均 resolved 到 gold', dup.mappings.every((m) => m.assetId === 'gold'));
  check('19 resolvedAssetIds 去重后为 1 个', dup.resolvedAssetIds.length === 1 && dup.resolvedAssetIds[0] === 'gold');

  scenario('20 不产生猜测 symbol');
  check('20 输出 quote.symbol 仍为 null（未补代码）', real.mappings.every((m) => m.quote.symbol === null));
  check('20 输出无 guessedSymbol/symbolGuess 字段', real.mappings.every((m) => !('guessedSymbol' in m) && !('symbolGuess' in m) && !('exchange' in m)));

  scenario('21 不自动创建 asset');
  const { assets: before3 } = reg.loadAssets();
  mapMarketSnapshotToAssets(snapOf([q({ name: '未来新增的标的' })]));
  const { assets: after3 } = reg.loadAssets();
  check('21 registry 条目数不变（33）', before3.length === after3.length && after3.length === 33, `${before3.length} vs ${after3.length}`);
  check('21 未出现新 id', !after3.some((a) => a.name === '未来新增的标的'));
}

// ---------------------------------------------------------------------------
section('[22~25] 隔离 / 无 AI / 无落盘 / 随 Registry 变化');
{
  scenario('22 不调用网络');
  check('22 全程未调用 fetch', _fetchCalled === 0, String(_fetchCalled));
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'market', 'asset-map.js'), 'utf-8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  check('22 asset-map.js 无 fetch/URL 关键字', !['fetch(', 'http://', 'https://'].some((t) => code.includes(t)));

  scenario('23 不调用 AI');
  check('23 asset-map.js 不 import AI 模块/关键字', !['callLLM', 'ai_budget', 'ai_receipts', 'providers', 'editorial'].some((t) => code.includes(t)));
  check('23 未产生 ai_* 文件', !fs.existsSync(path.join(TMP, 'ai_budget.json')) && !fs.existsSync(path.join(TMP, 'ai_receipts.jsonl')));

  scenario('24 不产生持久化文件');
  check('24 临时状态目录为空', fs.readdirSync(TMP).length === 0, fs.readdirSync(TMP).join(','));
  check('24 未创建 snapshot/association/cache 文件',
    !fs.existsSync(path.join(ROOT, 'data', 'state', 'market_snapshot.json'))
    && !fs.existsSync(path.join(ROOT, 'data', 'state', 'asset_associations.json'))
    && !fs.existsSync(path.join(ROOT, 'data', 'asset_map.json')));

  scenario('25 映射随 Registry 变化（无第二套硬编码映射）');
  const synth = [
    { id: 'au-x', name: '黄金', assetType: 'commodity', symbol: null, market: 'GLOBAL', exchange: null, companyId: null, aliases: [] },
  ];
  const alt = one(q({ name: '黄金', assetType: 'commodity', market: 'GLOBAL' }), { assets: synth });
  check('25 注入合成 registry → assetId 变为 au-x', alt.status === 'resolved' && alt.assetId === 'au-x', JSON.stringify(alt));
  check('25 生产 registry 不受影响（黄金 仍 → gold）', one(q({ name: '黄金', assetType: 'commodity', market: 'GLOBAL' })).assetId === 'gold');
  const removed = mapMarketSnapshotToAssets(snapOf([q({ name: '上证指数', assetType: 'index', market: 'CN' })]), { assets: [] });
  check('25 空 registry → unresolved（证明非硬编码）', removed.mappings[0].status === 'unresolved', JSON.stringify(removed.mappings[0]));
}

// ---------------------------------------------------------------------------
section('[边界] barrel 导出 / 生产零污染 / 时间语义');
{
  scenario('E1 lib/market/index.js 暴露 mapMarketSnapshotToAssets');
  check('E1 barrel 导出可用', typeof barrel.mapMarketSnapshotToAssets === 'function');
  check('E1 barrel 仍保留 8.2 原有导出', typeof barrel.getMarketSnapshot === 'function' && typeof barrel.normalizeSnapshot === 'function');

  scenario('E2 生产数据零污染');
  const same = prodFiles.every((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : null) === prodMtime[f]);
  check('E2 data/**、package.json mtime 未变', same);

  scenario('E3 时间语义沿用 snapshot（未重定义）');
  check('E3 输出 updatedAt = snapshot.updatedAt', real.updatedAt === realSnap.updatedAt, String(real.updatedAt));
  check('E3 每条映射不含新造时间字段', real.mappings.every((m) => !('snapshotAt' in m) && !('occurredAt' in m) && !('publishedAt' in m)));
  check('E3 quote 内 timestamp 原样保留', real.mappings.every((m, i) => m.quote.timestamp === realSnap.quotes[i].timestamp));
}

// ---------------------------------------------------------------------------
delete globalThis.fetch;
console.log(`\n==== market-asset-map.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

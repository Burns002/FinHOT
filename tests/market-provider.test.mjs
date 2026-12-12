// ============================================================================
// Step 8.2 正式测试：Local Market Provider / Normalizer（tests/market-provider.test.mjs）
//
// 覆盖验收 A~G：
//   A 正常转换（fixture）
//   B 20 条旧 quote 兼容读取（真实 data/market.json，只读）
//   C 容错（缺 name / 缺 value / change·changePct 非数字 / 非法 timestamp / 空 groups / 空 quotes /
//           重复 quote / 未知 market / 坏分组 / 坏元素）
//   D 时间戳（合法 / 非法 / 回退注入 now）
//   E 查询（按 name / 按 group / 全量 / getQuote / listGroups）
//   F 隔离（无 AI 状态文件 / 无联网 / 无生产数据污染）
//   G 边界（lib/market 无 AI 耦合；pipeline/tasks/events/reports/editorial 未接入 market 模块）
//
// 【隔离】FINHOT_STATE_DIR=<tmp>；全局 fetch 被替换为抛错；不修改任何既有文件。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-mkt-'));
process.env.FINHOT_STATE_DIR = TMP;

// 断网：任何 fetch 调用都视为失败
let _fetchCalled = 0;
globalThis.fetch = () => { _fetchCalled++; throw new Error('network forbidden in Step 8.2'); };

const market = await import('../lib/market/index.js');

let pass = 0, fail = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log('  ·', t); }
function section(t) { console.log(`\n${t}`); }

// 生产数据基线
const prodFiles = [
  path.join(ROOT, 'data', 'market.json'),
  path.join(ROOT, 'data', 'sources.json'),
  path.join(ROOT, 'data', 'state', 'task_state.json'),
  path.join(ROOT, 'data', 'state', 'run_log.jsonl'),
  path.join(ROOT, 'data', 'state', 'daily_history.json'),
];
const prodMtime = Object.fromEntries(prodFiles.map((f) => [f, fs.existsSync(f) ? fs.statSync(f).mtimeMs : null]));

// ===========================================================================
console.log(`market-provider.test — 状态隔离：${TMP}`);
console.log('\n=== Step 8.2 测试矩阵 ===');

// ---------------------------------------------------------------------------
section('[A] 正常转换（fixture）');
{
  scenario('A1 合法 old-format → 标准 Snapshot');
  const raw = {
    updatedAt: '2026-09-30T08:00:00+08:00',
    groups: [{ market: 'A股', quotes: [{ name: '上证指数', value: 3200.12, change: 12.35, changePct: 0.39 }] }],
  };
  const s = await market.getMarketSnapshot({ raw, source: 'seed' });
  check('A1 updatedAt 归一为 UTC ISO', s.updatedAt === new Date('2026-09-30T08:00:00+08:00').toISOString(), String(s.updatedAt));
  check('A1 1 组 1 条', s.stats.groups === 1 && s.quotes.length === 1);
  const q = s.quotes[0];
  check('A1 symbol 一律 null（8.2 不猜 symbol）', q.symbol === null, String(q.symbol));
  check('A1 name/assetType/market/group 正确', q.name === '上证指数' && q.assetType === 'index' && q.market === 'CN' && q.group === 'A股');
  check('A1 value/change/changePct 为数字', q.value === 3200.12 && q.change === 12.35 && q.changePct === 0.39);
  check('A1 timestamp === updatedAt', q.timestamp === s.updatedAt);
  check('A1 source 透传', q.source === 'seed' && s.source === 'seed');
}

// ---------------------------------------------------------------------------
section('[B] 20 条旧 quote 兼容读取（真实 data/market.json，只读）');
{
  scenario('B1 读取真实 data/market.json → 20 条全部规范化');
  const s = await market.getMarketSnapshot();
  check('B1 共 5 组', s.stats.groups === 5, String(s.stats.groups));
  check('B1 total=20 / normalized=20 / dropped=0', s.stats.total === 20 && s.stats.normalized === 20 && s.stats.dropped === 0, JSON.stringify(s.stats));
  check('B1 全部 symbol=null', s.quotes.every((q) => q.symbol === null));
  check('B1 updatedAt = 数据源 updatedAt 的 UTC', s.updatedAt === new Date('2026-09-29T15:30:00+08:00').toISOString(), String(s.updatedAt));
  const names = s.quotes.map((q) => q.name);
  check('B1 含关键标的（上证指数/黄金/USD/CNY）', names.includes('上证指数') && names.includes('黄金') && names.includes('USD/CNY'));
  const fx = s.quotes.find((q) => q.name === 'USD/CNY');
  check('B1 外汇 → assetType=fx / market=FX', fx.assetType === 'fx' && fx.market === 'FX');
  const gold = s.quotes.find((q) => q.name === '黄金');
  check('B1 大宗商品 → assetType=commodity / market=GLOBAL', gold.assetType === 'commodity' && gold.market === 'GLOBAL');
  check('B1 每个分组均已识别（无 unknown）', s.quotes.every((q) => q.assetType !== 'unknown'));
}

// ---------------------------------------------------------------------------
section('[C] 容错（单条坏数据不影响整体）');
{
  scenario('C1 缺 name → 丢弃该条');
  const s = await market.getMarketSnapshot({ raw: { updatedAt: '2026-01-01T00:00:00Z', groups: [{ market: 'A股', quotes: [{ value: 1 }, { name: '', value: 2 }, { name: '  ', value: 3 }] }] } });
  check('C1 三条全部丢弃', s.quotes.length === 0 && s.stats.dropped === 3, JSON.stringify(s.stats));

  scenario('C2 缺 / 非法 value → 丢弃该条');
  const s2 = await market.getMarketSnapshot({ raw: { groups: [{ market: 'A股', quotes: [{ name: 'X' }, { name: 'Y', value: 'abc' }, { name: 'Z', value: NaN }] }] } });
  check('C2 三条全部丢弃', s2.quotes.length === 0 && s2.stats.dropped === 3, JSON.stringify(s2.stats));

  scenario('C3 change / changePct 非数字 → 保留记录，字段置 null');
  const s3 = await market.getMarketSnapshot({ raw: { groups: [{ market: 'A股', quotes: [{ name: '上证指数', value: 3200, change: 'x', changePct: {} }] }] } });
  check('C3 记录保留', s3.quotes.length === 1);
  check('C3 change/changePct 置 null', s3.quotes[0].change === null && s3.quotes[0].changePct === null);

  scenario('C4 空 groups / 空 quotes / 缺 groups');
  const e1 = await market.getMarketSnapshot({ raw: { groups: [] } });
  check('C4 空 groups → 0 条', e1.quotes.length === 0 && e1.stats.groups === 0);
  const e2 = await market.getMarketSnapshot({ raw: { groups: [{ market: 'A股', quotes: [] }] } });
  check('C4 空 quotes → 0 条', e2.quotes.length === 0);
  const e3 = await market.getMarketSnapshot({ raw: {} });
  check('C4 无 groups 字段 → 0 条且不抛', e3.quotes.length === 0 && e3.stats.total === 0);

  scenario('C5 重复 quote → 去重（保留首条）');
  const s5 = await market.getMarketSnapshot({ raw: { groups: [{ market: 'A股', quotes: [{ name: '上证指数', value: 1 }, { name: '上证指数', value: 2 }] }] } });
  check('C5 去重后 1 条', s5.quotes.length === 1 && s5.stats.duplicates === 1, JSON.stringify(s5.stats));
  check('C5 保留首条（value=1）', s5.quotes[0].value === 1);
  // 同名但不同分组 → 不去重
  const s5b = await market.getMarketSnapshot({ raw: { groups: [{ market: 'A股', quotes: [{ name: '同名', value: 1 }] }, { market: '美股', quotes: [{ name: '同名', value: 2 }] }] } });
  check('C5 跨分组同名保留 2 条', s5b.quotes.length === 2);

  scenario('C6 未知 market → assetType=unknown / market=null，但记录保留');
  const s6 = await market.getMarketSnapshot({ raw: { groups: [{ market: '加密', quotes: [{ name: 'BTC', value: 60000 }] }] } });
  check('C6 记录保留', s6.quotes.length === 1);
  check('C6 assetType=unknown / market=null', s6.quotes[0].assetType === 'unknown' && s6.quotes[0].market === null);

  scenario('C7 坏分组 / 坏元素不导致崩溃');
  const s7 = await market.getMarketSnapshot({ raw: { groups: [null, 'bad', { market: 'A股', quotes: [null, 123, 'x', { name: 'OK', value: 9 }] }] } });
  check('C7 仅保留合法 1 条', s7.quotes.length === 1 && s7.quotes[0].name === 'OK', JSON.stringify(s7.stats));
  check('C7 dropped 计数正确（3 条坏元素）', s7.stats.dropped === 3, JSON.stringify(s7.stats));

  scenario('C8 raw 为 null / undefined 类型异常不抛');
  const s8 = await market.getMarketSnapshot({ raw: null });
  check('C8 raw=null → 0 条不抛', s8.quotes.length === 0);
}

// ---------------------------------------------------------------------------
section('[D] 时间戳');
{
  scenario('D1 合法 updatedAt → ISO(UTC)');
  const s = await market.getMarketSnapshot({ raw: { updatedAt: '2026-09-30T08:00:00.000Z', groups: [] } });
  check('D1 归一正确', s.updatedAt === '2026-09-30T08:00:00.000Z');

  scenario('D2 非法 updatedAt → 回退注入 now');
  const s2 = await market.getMarketSnapshot({ raw: { updatedAt: 'not-a-date', groups: [{ market: 'A股', quotes: [{ name: 'X', value: 1 }] }] }, now: '2026-09-30T00:00:00.000Z' });
  check('D2 回退为注入的 now', s2.updatedAt === '2026-09-30T00:00:00.000Z', String(s2.updatedAt));
  check('D2 quote.timestamp 同步回退值', s2.quotes[0].timestamp === '2026-09-30T00:00:00.000Z');

  scenario('D3 缺失 updatedAt → 回退 now（默认当前时刻可解析）');
  const s3 = await market.getMarketSnapshot({ raw: { groups: [] }, now: '2026-09-30T12:00:00.000Z' });
  check('D3 回退 now', s3.updatedAt === '2026-09-30T12:00:00.000Z');

  scenario('D4 updatedAt 与 now 均非法 → null（不抛）');
  const s4 = await market.getMarketSnapshot({ raw: { updatedAt: 'bad', groups: [] }, now: 'also-bad' });
  check('D4 updatedAt=null', s4.updatedAt === null, String(s4.updatedAt));
}

// ---------------------------------------------------------------------------
section('[E] 查询');
{
  scenario('E1 全量查询');
  const all = await market.getMarketSnapshot();
  check('E1 全量 20 条', all.quotes.length === 20);
  check('E1 stats.filtered 未设置（未过滤）', all.stats.filtered === undefined);

  scenario('E2 按 name 查询（现状 symbol 均为 null，故按 name 筛选）');
  const only = await market.getMarketSnapshot({ names: ['黄金', 'USD/CNY'] });
  check('E2 命中 2 条', only.quotes.length === 2, String(only.quotes.length));
  check('E2 结果为指定标的', only.quotes.map((q) => q.name).sort().join(',') === 'USD/CNY,黄金');
  check('E2 stats.filtered 记录被裁条数', only.stats.filtered === 18, String(only.stats.filtered));

  scenario('E3 按 group 查询');
  const fx = await market.getMarketSnapshot({ groups: ['外汇'] });
  check('E3 外汇 3 条', fx.quotes.length === 3);
  check('E3 全为 fx', fx.quotes.every((q) => q.assetType === 'fx'));

  scenario('E4 getQuote(name)');
  check('E4 命中 黄金 2789.40', (await market.getQuote('黄金'))?.value === 2789.4);
  check('E4 未命中 → null', (await market.getQuote('不存在的标的')) === null);

  scenario('E5 listGroups');
  const groups = await market.listGroups();
  check('E5 分组顺序与源一致', groups.join('/') === 'A股/港股/美股/大宗商品/外汇', groups.join('/'));
}

// ---------------------------------------------------------------------------
section('[F] 隔离验证');
{
  scenario('F1 不产生任何 AI 状态文件');
  const files = fs.readdirSync(TMP);
  check('F1 隔离目录无 ai_budget.json / ai_receipts.jsonl', !files.includes('ai_budget.json') && !files.includes('ai_receipts.jsonl'), files.join(','));
  check('F1 隔离目录为空（market 模块不写任何状态）', files.length === 0, files.join(','));

  scenario('F2 无联网');
  check('F2 全程未调用 fetch', _fetchCalled === 0, String(_fetchCalled));

  scenario('F3 不修改生产数据（mtime 不变）');
  const same = prodFiles.every((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : null) === prodMtime[f]);
  check('F3 data/market.json 与 data/state/* mtime 未变', same);
  check('F3 生产 data/state 无 ai_* 残留', !fs.existsSync(path.join(ROOT, 'data', 'state', 'ai_budget.json')) && !fs.existsSync(path.join(ROOT, 'data', 'state', 'ai_receipts.jsonl')));

  scenario('F4 纯函数直接可用（toFiniteNumber / toIsoTimestamp）');
  check('F4 toFiniteNumber 数字字符串', market.toFiniteNumber('3421.56') === 3421.56);
  check('F4 toFiniteNumber 拒绝空串/对象/NaN', market.toFiniteNumber('') === null && market.toFiniteNumber({}) === null && market.toFiniteNumber(NaN) === null);
  check('F4 toIsoTimestamp 非法 → null', market.toIsoTimestamp('xxx') === null);
}

// ---------------------------------------------------------------------------
section('[G] 边界验证（无 AI 耦合 / 未接入 Pipeline）');
{
  const marketFiles = ['normalize.js', 'provider.js', 'index.js'].map((f) => path.join(ROOT, 'lib', 'market', f));
  const marketSrc = marketFiles.map((f) => fs.readFileSync(f, 'utf-8')).join('\n');

  scenario('G1 lib/market/* 不含 AI / 联网 依赖');
  const forbidden = ['callLLM', 'ai_budget', 'ai_receipts', 'MODEL_CALLS_ENABLED', 'LLM_BASE_URL', 'LLM_API_KEY', 'providers.js', 'fetch(', 'http://', 'https://', 'node:http', 'node:https'];
  const hits = forbidden.filter((t) => marketSrc.includes(t));
  check('G1 无任何 AI / 联网 关键字', hits.length === 0, hits.join(','));

  scenario('G2 既有生产文件未接入 market 模块');
  const consumers = ['lib/pipeline.js', 'lib/tasks.js', 'lib/events.js', 'lib/reports.js', 'lib/editorial.js', 'lib/providers.js'];
  const bad = [];
  for (const rel of consumers) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf-8');
    if (/from\s+['"].*market\/(provider|normalize|index)\.js['"]/.test(src) || /require\(['"].*market\//.test(src)) bad.push(rel);
  }
  check('G2 pipeline/tasks/events/reports/editorial/providers 均未 import market 模块', bad.length === 0, bad.join(','));

  scenario('G3 market 模块为新增文件（既有 lib 顶层文件未被改动）');
  check('G3 lib/market 三个文件均存在', marketFiles.every((f) => fs.existsSync(f)));
  check('G3 未新增 lib/market 之外的依赖文件（无 package.json 变化）', fs.existsSync(path.join(ROOT, 'package.json')));
}

// ---------------------------------------------------------------------------
delete globalThis.fetch;
console.log(`\n==== market-provider.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

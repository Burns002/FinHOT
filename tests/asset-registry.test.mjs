// ============================================================================
// Step 8.3.2 正式测试：Asset Registry（tests/asset-registry.test.mjs）
//
// 覆盖：
//   一 数据数量（33 = 13 stock + 13 index + 4 commodity + 3 fx）
//   二 唯一性（id；symbol+market）
//   三 类型值域 / 四 market 值域 / 五 exchange 全 null
//   六 companyId 规则 / 七 symbol 规则
//   八 Alibaba 1 Company → 2 Asset
//   九 Resolver 精确解析 / 十 ambiguous 安全处理（自然 + 合成）
//   十一 严格禁止模糊匹配（无 contains/startsWith/fuzzy）
//   十二 隔离（零污染 / 无联网 / 无 AI / 未接入生产链路）
//
// 【隔离】FINHOT_STATE_DIR=<tmp>；全局 fetch 替换为抛错；只读取 data/assets.json。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-assets-'));
process.env.FINHOT_STATE_DIR = TMP;

let _fetchCalled = 0;
globalThis.fetch = () => { _fetchCalled++; throw new Error('network forbidden in Step 8.3.2'); };

const reg = await import('../lib/assets/registry.js');

let pass = 0, fail = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log('  ·', t); }
function section(t) { console.log(`\n${t}`); }

const prodFiles = [
  path.join(ROOT, 'data', 'assets.json'),
  path.join(ROOT, 'data', 'companies.json'),
  path.join(ROOT, 'data', 'market.json'),
  path.join(ROOT, 'data', 'industries.json'),
  path.join(ROOT, 'data', 'state', 'task_state.json'),
  path.join(ROOT, 'data', 'state', 'run_log.jsonl'),
  path.join(ROOT, 'data', 'state', 'daily_history.json'),
];
const prodMtime = Object.fromEntries(prodFiles.map((f) => [f, fs.existsSync(f) ? fs.statSync(f).mtimeMs : null]));

const { version, assets } = reg.loadAssets();
const byType = (t) => assets.filter((a) => a.assetType === t);
const okId = (q) => { const r = reg.resolveAsset(q); return r && r.status === 'ok' ? r.asset.id : null; };

// ===========================================================================
console.log(`asset-registry.test — 状态隔离：${TMP}`);
console.log('\n=== Step 8.3.2 测试矩阵 ===');

// ---------------------------------------------------------------------------
section('[一] 数据数量');
{
  scenario('一1 顶层结构');
  check('一1 version=1', version === 1, String(version));
  check('一1 assets 为数组', Array.isArray(assets));

  scenario('一2 各类型数量与总数');
  check('一2 stock=13', byType('stock').length === 13, String(byType('stock').length));
  check('一2 index=13', byType('index').length === 13, String(byType('index').length));
  check('一2 commodity=4', byType('commodity').length === 4, String(byType('commodity').length));
  check('一2 fx=3', byType('fx').length === 3, String(byType('fx').length));
  check('一2 total=33', assets.length === 33, String(assets.length));
  check('一2 33 = 12 company + 1 ADR + 13 index + 4 commodity + 3 fx',
    12 + 1 + 13 + 4 + 3 === assets.length);
}

// ---------------------------------------------------------------------------
section('[二] 唯一性');
{
  scenario('二1 asset.id 唯一');
  const ids = assets.map((a) => a.id);
  check('二1 id 无重复', new Set(ids).size === ids.length, `${ids.length} vs ${new Set(ids).size}`);

  scenario('二2 (symbol + market) 唯一（仅对非 null symbol）');
  const keys = assets.filter((a) => a.symbol != null).map((a) => `${String(a.symbol).toLowerCase()}|${a.market}`);
  check('二2 symbol+market 无重复', new Set(keys).size === keys.length, keys.join(','));
  check('二2 不要求 symbol 全局唯一（仅组合唯一）', true);
}

// ---------------------------------------------------------------------------
section('[三~五] 值域：assetType / market / exchange');
{
  scenario('三1 assetType 只允许 stock/index/commodity/fx');
  const allowed = new Set(['stock', 'index', 'commodity', 'fx']);
  const bad = assets.filter((a) => !allowed.has(a.assetType)).map((a) => `${a.id}:${a.assetType}`);
  check('三1 无越界 assetType', bad.length === 0, bad.join(','));

  scenario('四1 market 只允许 US/CN/HK/GLOBAL/FX');
  const mAllowed = new Set(['US', 'CN', 'HK', 'GLOBAL', 'FX']);
  const mBad = assets.filter((a) => !mAllowed.has(a.market)).map((a) => `${a.id}:${a.market}`);
  check('四1 无越界 market', mBad.length === 0, mBad.join(','));

  scenario('五1 exchange 全部为 null');
  const eBad = assets.filter((a) => a.exchange !== null).map((a) => a.id);
  check('五1 exchange 全 null', eBad.length === 0, eBad.join(','));
}

// ---------------------------------------------------------------------------
section('[六~七] companyId / symbol 规则');
{
  scenario('六1 股票必须有 companyId');
  const noCo = byType('stock').filter((a) => !a.companyId).map((a) => a.id);
  check('六1 13 stock 均有 companyId', noCo.length === 0, noCo.join(','));
  const coIds = new Set(byType('stock').map((a) => a.companyId));
  check('六1 stock 覆盖 12 个不同 companyId', coIds.size === 12, [...coIds].join(','));

  scenario('六2 指数/商品/外汇 companyId 必须为 null');
  const nonStock = [...byType('index'), ...byType('commodity'), ...byType('fx')];
  check('六2 非股票 companyId 全 null', nonStock.every((a) => a.companyId === null));

  scenario('七1 symbol 规则');
  check('七1 13 stock 全部有 symbol', byType('stock').every((a) => typeof a.symbol === 'string' && a.symbol.length > 0));
  check('七1 13 index 全部 symbol=null', byType('index').every((a) => a.symbol === null));
  check('七1 4 commodity 全部 symbol=null', byType('commodity').every((a) => a.symbol === null));
  check('七1 3 fx 全部有 symbol', byType('fx').every((a) => typeof a.symbol === 'string' && a.symbol.length > 0));
  check('七1 无 000001.SS / XAU/USD / WTI 等臆造代码',
    !assets.some((a) => a.symbol === '000001.SS' || a.symbol === 'XAU/USD' || a.symbol === 'WTI' || a.symbol === '399001.SZ' || a.symbol === 'HG'));

  scenario('七2 股票 symbol 与 companies.json 的 ticker 一致');
  const companies = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'companies.json'), 'utf-8')).companies;
  const tickerById = Object.fromEntries(companies.map((c) => [c.id, c.ticker]));
  const mismatch = [];
  for (const a of byType('stock')) {
    if (a.id === 'alibaba-us') { if (a.symbol !== 'BABA') mismatch.push('alibaba-us'); continue; }
    if (a.id === 'alibaba-hk') { if (a.symbol !== tickerById.alibaba) mismatch.push('alibaba-hk'); continue; }
    if (tickerById[a.companyId] !== a.symbol) mismatch.push(`${a.id}:${a.symbol}≠${tickerById[a.companyId]}`);
  }
  check('七2 12 家 ticker 一致', mismatch.length === 0, mismatch.join(','));

  scenario('七3 fx symbol 使用项目标准货币对记号');
  const fxSymbols = byType('fx').map((a) => a.symbol).sort().join(',');
  check('七3 fx symbol = USD/CNY,EUR/USD,USD/JPY', fxSymbols === 'EUR/USD,USD/CNY,USD/JPY', fxSymbols);
}

// ---------------------------------------------------------------------------
section('[八] Alibaba 1 Company → 2 Asset');
{
  scenario('八1 getAssetsByCompany("alibaba") → 2 个 asset');
  const list = reg.getAssetsByCompany('alibaba');
  check('八1 恰好 2 条', list.length === 2, String(list.length));
  check('八1 id 为 alibaba-hk / alibaba-us', list.map((a) => a.id).sort().join(',') === 'alibaba-hk,alibaba-us');
  const hk = list.find((a) => a.id === 'alibaba-hk');
  const us = list.find((a) => a.id === 'alibaba-us');
  check('八1 hk: symbol=09988 / market=HK / companyId=alibaba', hk.symbol === '09988' && hk.market === 'HK' && hk.companyId === 'alibaba');
  check('八1 us: symbol=BABA / market=US / companyId=alibaba', us.symbol === 'BABA' && us.market === 'US' && us.companyId === 'alibaba');
  check('八1 二者 assetType 均为 stock', hk.assetType === 'stock' && us.assetType === 'stock');

  scenario('八2 单个公司只返回其自身资产');
  check('八2 nvidia → [nvidia]', reg.getAssetsByCompany('nvidia').map((a) => a.id).join(',') === 'nvidia');
  check('八2 未知 companyId → []', reg.getAssetsByCompany('不存在的公司').length === 0);
}

// ---------------------------------------------------------------------------
section('[九] Resolver 精确解析');
{
  const cases = [
    ['NVDA', 'nvidia'], ['nvda', 'nvidia'], ['NvDa', 'nvidia'], ['英伟达', 'nvidia'], ['NVIDIA', 'nvidia'],
    ['TSMC', 'tsmc'], ['台积电', 'tsmc'],
    ['09988', 'alibaba-hk'], ['BABA', 'alibaba-us'],
    ['上证指数', 'sh-comp'], ['黄金', 'gold'], ['原油', 'wti'], ['USD/CNY', 'usd-cny'],
    ['601398', 'icbc'], ['600036', 'cmbank'], ['002594', 'byd'], ['300750', 'catl'], ['00700', 'tencent'],
    ['深证成指', 'sz-comp'], ['创业板指', 'chinext'], ['科创50', 'star50'], ['沪深300', 'csi300'], ['中证500', 'csi500'],
    ['恒生指数', 'hsi'], ['恒生科技', 'hstech'], ['国企指数', 'hscei'],
    ['道琼斯', 'dji'], ['纳斯达克', 'ixic'], ['标普500', 'sp500'], ['纳斯达克100', 'ndx100'],
    ['白银', 'silver'], ['铜', 'copper'], ['EUR/USD', 'eur-usd'], ['USD/JPY', 'usd-jpy'],
  ];
  for (const [q, want] of cases) {
    scenario(`九 ${q} → ${want}`);
    const r = reg.resolveAsset(q);
    check(`九 ${q} 命中 ${want}`, r && r.status === 'ok' && r.asset.id === want, r ? JSON.stringify(r).slice(0, 120) : 'null');
  }

  scenario('九 拉丁大小写不敏感 / 中文精确');
  check('九 hsi 小写与大写同解', okId('hsi') === 'hsi' && okId('HSI') === 'hsi');
  check('九 中文不做大小写（精确）', okId('黄金') === 'gold');

  scenario('九 getAssetById');
  check('九 getAssetById("gold") 命中', reg.getAssetById('gold')?.name === '黄金');
  check('九 getAssetById("不存在") → null', reg.getAssetById('不存在') === null);
}

// ---------------------------------------------------------------------------
section('[十] ambiguous 安全处理');
{
  scenario('十1 自然歧义：阿里巴巴 → alibaba-hk / alibaba-us');
  const r = reg.resolveAsset('阿里巴巴');
  check('十1 status=ambiguous（不是硬选一个）', r && r.status === 'ambiguous', JSON.stringify(r).slice(0, 160));
  check('十1 候选恰好 2 个', r && Array.isArray(r.candidates) && r.candidates.length === 2);
  check('十1 候选为 alibaba-hk / alibaba-us',
    r && r.candidates.map((c) => c.id).sort().join(',') === 'alibaba-hk,alibaba-us');
  check('十1 未返回单条 asset 字段（不伪装成功）', r && !('asset' in r));

  scenario('十2 其它共享别名同样歧义（阿里 / Alibaba / alibaba）');
  for (const q of ['阿里', 'Alibaba', 'alibaba']) {
    const x = reg.resolveAsset(q);
    check(`十2 ${q} → ambiguous`, x && x.status === 'ambiguous', JSON.stringify(x).slice(0, 120));
  }

  scenario('十3 合成歧义（注入临时表，不污染生产 data/assets.json）');
  const temp = [
    { id: 'aaa-x', name: '甲公司', assetType: 'stock', symbol: 'AAA', market: 'US', exchange: null, companyId: 'aaa1', aliases: ['共享别名', 'AAA'] },
    { id: 'aaa-y', name: '乙公司', assetType: 'stock', symbol: 'AAB', market: 'HK', exchange: null, companyId: 'aaa2', aliases: ['共享别名', 'AAB'] },
  ];
  const rx = reg.resolveAsset('共享别名', temp);
  check('十3 合成表命中 2 个 → ambiguous', rx && rx.status === 'ambiguous' && rx.candidates.length === 2, JSON.stringify(rx).slice(0, 160));
  const ry = reg.resolveAsset('AAA', temp);
  check('十3 唯一别名仍正常命中', ry && ry.status === 'ok' && ry.asset.id === 'aaa-x');
  check('十3 生产 assets.json 未被注入表影响', reg.getAssetById('aaa-x') === null);

  scenario('十4 Resolver 只按 id/alias/name 匹配（symbol 非独立查找键）');
  // 规范优先级不含 symbol；真实数据中 ticker 同时出现在 aliases 中，故仍可解析
  const unreachable = assets
    .filter((a) => a.symbol != null)
    .filter((a) => { const r = reg.resolveAsset(a.symbol); return !(r && r.status === 'ok' && r.asset.id === a.id); })
    .map((a) => a.id);
  check('十4 每个非 null symbol 都能解析回其自身 asset（经 alias/name）', unreachable.length === 0, unreachable.join(','));
}

// ---------------------------------------------------------------------------
section('[十一] 严格禁止模糊匹配');
{
  scenario('十一1 不含 / 前缀 / 相似 均不命中');
  for (const q of ['山东黄金', '上证', '纳斯', 'NVD', 'NVDAX', '恒生', '美元', '黄金ETF', '沪深', 'NASDAQ', 'Apple', '苹果']) {
    const r = reg.resolveAsset(q);
    check(`十一1 「${q}」→ 无匹配（null）`, r === null, r ? JSON.stringify(r).slice(0, 120) : 'null');
  }

  scenario('十一2 源码层面无模糊匹配 / AI / 联网 关键字');
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'assets', 'registry.js'), 'utf-8');
  const forbidden = ['.includes(', '.startsWith(', 'indexOf(', 'toLowerCase().includes', 'levenshtein', 'fuzzy', 'similarity', 'callLLM', 'fetch(', 'http://', 'https://', 'ai_budget'];
  const hits = forbidden.filter((t) => src.includes(t));
  check('十一2 registry.js 无模糊匹配/AI/联网 关键字', hits.length === 0, hits.join(','));
}

// ---------------------------------------------------------------------------
section('[十二] 隔离与边界');
{
  scenario('十二1 生产数据零污染');
  const same = prodFiles.every((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : null) === prodMtime[f]);
  check('十二1 data/** mtime 未变', same);
  check('十二1 未创建任何 state 文件', fs.readdirSync(TMP).length === 0, fs.readdirSync(TMP).join(','));
  check('十二1 未创建 data/state 之外的新数据文件（无 assets-cache）', !fs.existsSync(path.join(ROOT, 'data', 'assets-cache.json')));

  scenario('十二2 无联网');
  check('十二2 全程未调用 fetch', _fetchCalled === 0, String(_fetchCalled));

  scenario('十二3 未接入既有生产链路');
  const consumers = ['lib/pipeline.js', 'lib/tasks.js', 'lib/events.js', 'lib/reports.js', 'lib/editorial.js', 'lib/market/provider.js', 'server.js'];
  const bad = [];
  for (const rel of consumers) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf-8');
    if (/assets\/registry|assets\/index|from ['"].*assets\//.test(src)) bad.push(rel);
  }
  check('十二3 pipeline/tasks/events/reports/editorial/market/server 均未 import assets 模块', bad.length === 0, bad.join(','));

  scenario('十二4 无新依赖');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
  check('十二4 依赖仍只有 fast-xml-parser', Object.keys(pkg.dependencies || {}).join(',') === 'fast-xml-parser');
}

// ---------------------------------------------------------------------------
delete globalThis.fetch;
console.log(`\n==== asset-registry.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

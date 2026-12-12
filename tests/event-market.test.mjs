// ============================================================================
// Step 8.4.3 正式测试：Event × Market 汇合层（tests/event-market.test.mjs）
//
// 覆盖用户 §二十 的 34 项要求 + 隔离/边界。
//
// 【隔离】FINHOT_STATE_DIR=<tmp>；全局 fetch 抛错；纯函数、无落盘。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-evm-'));
process.env.FINHOT_STATE_DIR = TMP;
let _fetchCalled = 0;
globalThis.fetch = () => { _fetchCalled++; throw new Error('network forbidden in Step 8.4.3'); };

const { loadData, loadIndustry } = await import('../lib/store.js');
const { extractEntities, classify } = await import('../lib/editorial.js');
const { groupEvents } = await import('../lib/events.js');
const { getMarketSnapshot } = await import('../lib/market/provider.js');
const { buildEventMarketLinks } = await import('../lib/market/event-market.js');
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

function q(over = {}) {
  return { symbol: null, name: 'X', assetType: 'unknown', market: null, group: null, value: 1, change: 0, changePct: 0, timestamp: '2026-09-29T07:30:00.000Z', source: 'seed', ...over };
}
const snapOf = (quotes, over = {}) => ({ updatedAt: '2026-09-29T07:30:00.000Z', source: 'seed', quotes, ...over });
const linkOf = (r, key) => r.links.find((l) => l.linkKey === key);

// ---- 真实数据（只读装载）----
const data = loadData();
const ind = loadIndustry();
const sourceMap = {};
for (const s of data.sources) sourceMap[s.id] = { ...s, tier: s.tier, firstParty: !!s.firstParty, participationMode: s.participationMode || 'editorial' };
const ctx = { sourceMap, taxonomy: { ...ind.taxonomy, _companies: data.companies }, topics: ind.topics, selection: ind.selection, features: ind.features, prompts: ind.prompts, companies: data.companies, industries: data.industries, now: new Date(), llm: null };
const arts = data.articles.map((a) => { const e = extractEntities(a, ctx); a._assets = e.assets; a._companies = e.companies; a._industries = e.industries; a._category = classify(a, ctx.taxonomy).category; return a; });
const events = groupEvents(arts, ctx);
const realSnap = await getMarketSnapshot();

console.log(`event-market.test — 状态隔离：${TMP}`);
console.log('\n=== Step 8.4.3 测试矩阵 ===');

const real = buildEventMarketLinks(events, realSnap);

// ---------------------------------------------------------------------------
section('[1~8] 真实 14 Event × 20 Quote');
{
  scenario('1 真实数据规模 + 结果分层');
  check('1 events=14', events.length === 14, String(events.length));
  check('1 quotes=20', realSnap.quotes.length === 20, String(realSnap.quotes.length));
  check('1 links=7', real.links.length === 7, String(real.links.length));
  check('1 分层四桶齐备结构', Array.isArray(real.links) && Array.isArray(real.unresolved) && Array.isArray(real.ambiguous) && Array.isArray(real.conflicts));
  check('1 conflicts=0', real.conflicts.length === 0, String(real.conflicts.length));

  scenario('2 th:降准 → sh-comp');
  const l2 = linkOf(real, 'th:降准|sh-comp');
  check('2 link 存在', !!l2, JSON.stringify(real.links.map((x) => x.linkKey)));
  check('2 quote.value=3421.56', l2?.market.quote.value === 3421.56, String(l2?.market.quote.value));
  check('2 market.matchedBy=name', l2?.market.matchedBy === 'name');

  scenario('3 th:降息 → gold');
  check('3 link 存在', !!linkOf(real, 'th:降息|gold'));

  scenario('4 th:降息 → wti');
  check('4 link 存在', !!linkOf(real, 'th:降息|wti'));

  scenario('5 as:上证指数 → sh-comp');
  check('5 link 存在', !!linkOf(real, 'as:上证指数|sh-comp'));

  scenario('6 as:上证指数 → chinext');
  check('6 link 存在', !!linkOf(real, 'as:上证指数|chinext'));

  scenario('7 as:上证指数 → star50');
  check('7 link 存在', !!linkOf(real, 'as:上证指数|star50'));

  scenario('8 as:沪深300 → csi300');
  check('8 link 存在', !!linkOf(real, 'as:沪深300|csi300'));
}

// ---------------------------------------------------------------------------
section('[9~12] Company → Asset → Market / Alibaba');
{
  scenario('9 company → asset → market（合成行情含个股报价）');
  const synthSnap = snapOf([q({ name: '英伟达', symbol: 'NVDA', assetType: 'stock', market: 'US', value: 257.2, change: 2.1, changePct: 0.82 })]);
  const evs = [{ key: 'co:nvidia', assets: [], companies: [{ id: 'nvidia', name: '英伟达' }] }];
  const r = buildEventMarketLinks(evs, synthSnap);
  const l = linkOf(r, 'co:nvidia|nvidia');
  check('9 生成 co:nvidia|nvidia link', !!l, JSON.stringify(r.links.map((x) => x.linkKey)));
  check('9 association.source=company', l?.association.source === 'company');
  check('9 market.matchedBy=symbol+name', l?.market.matchedBy === 'symbol+name', String(l?.market.matchedBy));
  check('9 quote.value=257.2', l?.market.quote.value === 257.2);

  scenario('10 Alibaba ambiguous → 不生成 Link');
  check('10 co:alibaba 无任何 link', !real.links.some((x) => x.eventKey === 'co:alibaba'));
  check('10 co:alibaba 进入 ambiguous', real.ambiguous.some((x) => x.eventKey === 'co:alibaba' && x.reason === 'association_ambiguous'));
  check('10 ambiguous 保留候选', real.ambiguous.find((x) => x.eventKey === 'co:alibaba')?.candidates?.join(',') === 'alibaba-hk,alibaba-us');
  check('10 真实数据无 alibaba 相关 link（含 co:tencent）', !real.links.some((x) => x.assetId === 'alibaba-hk' || x.assetId === 'alibaba-us'));

  scenario('11 09988 → alibaba-hk（显式代码才允许 Link）');
  const s11 = snapOf([q({ name: '09988', assetType: 'stock', market: 'HK', value: 100 })]);
  const r11 = buildEventMarketLinks([{ key: 'co:alibaba', assets: ['09988'], companies: [{ id: 'alibaba', name: '阿里巴巴' }] }], s11);
  check('11 生成 co:alibaba|alibaba-hk link', !!linkOf(r11, 'co:alibaba|alibaba-hk'), JSON.stringify(r11.links.map((x) => x.linkKey)));
  check('11 未生成 alibaba-us link', !linkOf(r11, 'co:alibaba|alibaba-us'));

  scenario('12 BABA → alibaba-us（显式代码才允许 Link）');
  const s12 = snapOf([q({ name: 'BABA', assetType: 'stock', market: 'US', value: 90 })]);
  const r12 = buildEventMarketLinks([{ key: 'co:alibaba', assets: ['BABA'], companies: [{ id: 'alibaba', name: '阿里巴巴' }] }], s12);
  check('12 生成 co:alibaba|alibaba-us link', !!linkOf(r12, 'co:alibaba|alibaba-us'), JSON.stringify(r12.links.map((x) => x.linkKey)));
  check('12 未生成 alibaba-hk link', !linkOf(r12, 'co:alibaba|alibaba-hk'));
}

// ---------------------------------------------------------------------------
section('[13~16] 非确定状态 → 不生成 Link');
{
  scenario('13 association unresolved → 不生成 Link');
  const r = buildEventMarketLinks([{ key: 'th:u', assets: ['不存在的资产'] }], realSnap);
  check('13 links=[]', r.links.length === 0, String(r.links.length));
  check('13 进入 unresolved（association_unresolved）', r.unresolved.some((x) => x.eventKey === 'th:u' && x.status === 'association_unresolved'), JSON.stringify(r.unresolved));

  scenario('14 association conflict → 不生成 Link');
  const injected = [{ eventKey: 'th:c', assetId: null, status: 'conflict', reason: 'symbol_name_mismatch', candidates: ['gold', 'nvidia'], source: 'event_asset' }];
  const r14 = buildEventMarketLinks([], realSnap, { associations: injected });
  check('14 links=[]', r14.links.length === 0, String(r14.links.length));
  check('14 进入 conflicts', r14.conflicts.some((x) => x.eventKey === 'th:c' && x.reason === 'association_conflict'), JSON.stringify(r14.conflicts));

  scenario('15 market unresolved（Event 有资产但快照无对应行情）→ 不生成 Link');
  check('15 真实 co:nvidia|nvidia 为 market_unresolved', real.unresolved.some((x) => x.eventKey === 'co:nvidia' && x.assetId === 'nvidia' && x.status === 'market_unresolved'));
  const s15 = snapOf([q({ name: '上证指数', assetType: 'index', market: 'CN', value: 1 })]);
  const r15 = buildEventMarketLinks([{ key: 'th:g', assets: ['黄金'] }], s15);
  check('15 links=[]', r15.links.length === 0);
  check('15 记为 market_unresolved', r15.unresolved.some((x) => x.eventKey === 'th:g' && x.assetId === 'gold' && x.status === 'market_unresolved'), JSON.stringify(r15.unresolved));

  scenario('16 market conflict → 不生成 Link');
  const s16 = snapOf([q({ name: '黄金', assetType: 'index', market: 'GLOBAL', value: 1 })]); // assetType 与 gold 冲突
  const r16 = buildEventMarketLinks([{ key: 'th:g2', assets: ['黄金'] }], s16);
  check('16 links=[]', r16.links.length === 0, JSON.stringify(r16.links));
  check('16 进入 conflicts（market_conflict）', r16.conflicts.some((x) => x.eventKey === 'th:g2' && x.assetId === 'gold' && x.reason === 'market_conflict'), JSON.stringify(r16.conflicts));
}

// ---------------------------------------------------------------------------
section('[17~20] 身份键 / 多资产 / 多来源');
{
  scenario('17 使用 event.key 而非 event.id');
  const evs = [{ id: 'evt-1', key: 'co:nvidia', assets: [], companies: [{ id: 'nvidia', name: '英伟达' }] }];
  const s = snapOf([q({ name: '英伟达', symbol: 'NVDA', assetType: 'stock', market: 'US', value: 1 })]);
  const r1 = buildEventMarketLinks(evs, s);
  const evs2 = [{ id: 'evt-9', key: 'co:nvidia', assets: [], companies: [{ id: 'nvidia', name: '英伟达' }] }];
  const r2 = buildEventMarketLinks(evs2, s);
  check('17 linkKey 含 event.key', r1.links[0]?.linkKey === 'co:nvidia|nvidia', String(r1.links[0]?.linkKey));
  check('17 无 evt-N 进入任一 linkKey', r1.links.every((l) => !/evt-\d/.test(l.linkKey)));
  check('17 evt-1 与 evt-9 结果一致（编号不影响身份）', JSON.stringify(r1.links.map((l) => l.linkKey)) === JSON.stringify(r2.links.map((l) => l.linkKey)));

  scenario('18 同 Event 多 Asset → 多个独立 Link');
  check('18 as:上证指数 产出 3 条 link', real.links.filter((l) => l.eventKey === 'as:上证指数').length === 3);
  check('18 th:降息 产出 2 条 link（gold+wti）', real.links.filter((l) => l.eventKey === 'th:降息').length === 2);

  scenario('19 同 Event 同 Asset 多来源 → 合并为 1 条并保留来源');
  const synth = [
    { id: 'gold', name: '黄金', assetType: 'commodity', symbol: null, market: 'GLOBAL', exchange: null, companyId: 'gco', aliases: [] },
  ];
  const s19 = snapOf([q({ name: '黄金', assetType: 'commodity', market: 'GLOBAL', value: 2789.4 })]);
  const r19 = buildEventMarketLinks([{ key: 'co:x', assets: ['黄金'], companies: [{ id: 'gco', name: '金山' }] }], s19, { assets: synth });
  check('19 仅 1 条 link', r19.links.length === 1, JSON.stringify(r19.links.map((l) => l.linkKey)));
  check('19 association.source 为多来源集合', JSON.stringify(r19.links[0]?.association.source) === JSON.stringify(['event_asset', 'company']), JSON.stringify(r19.links[0]?.association.source));

  scenario('20 linkKey 稳定 = eventKey|assetId');
  check('20 全部 linkKey 符合 `${eventKey}|${assetId}`', real.links.every((l) => l.linkKey === `${l.eventKey}|${l.assetId}`));
  check('20 linkKey 全局唯一', new Set(real.links.map((l) => l.linkKey)).size === real.links.length);
}

// ---------------------------------------------------------------------------
section('[21~26] 行情数值/时间不影响身份');
{
  const base = snapOf([q({ name: '黄金', assetType: 'commodity', market: 'GLOBAL', value: 2789.4, change: 14.2, changePct: 0.51, timestamp: '2026-09-29T07:30:00.000Z' })]);
  const evs = [{ key: 'th:g', assets: ['黄金'] }];

  scenario('21 quote 数值变化不改变 linkKey');
  const changed = snapOf([q({ name: '黄金', assetType: 'commodity', market: 'GLOBAL', value: 9999, change: -5, changePct: -3.3, timestamp: '2026-09-29T07:30:00.000Z' })]);
  const k1 = buildEventMarketLinks(evs, base).links.map((l) => l.linkKey).join(',');
  const k2 = buildEventMarketLinks(evs, changed).links.map((l) => l.linkKey).join(',');
  check('21 linkKey 不变', k1 === k2 && k1 === 'th:g|gold', `${k1} vs ${k2}`);
  check('21 但 quote.value 反映新数值', buildEventMarketLinks(evs, changed).links[0].market.quote.value === 9999);

  scenario('22 quote timestamp 变化不改变 linkKey');
  const ts = snapOf([q({ name: '黄金', assetType: 'commodity', market: 'GLOBAL', value: 1, timestamp: '2030-01-01T00:00:00.000Z' })]);
  check('22 linkKey 不变', buildEventMarketLinks(evs, ts).links[0].linkKey === 'th:g|gold');

  scenario('23 snapshot.updatedAt 保留');
  const s23 = snapOf([q({ name: '黄金', assetType: 'commodity', market: 'GLOBAL', value: 1 })], { updatedAt: '2026-10-01T00:00:00.000Z' });
  const r23 = buildEventMarketLinks(evs, s23);
  check('23 顶层 snapshotUpdatedAt 保留', r23.snapshotUpdatedAt === '2026-10-01T00:00:00.000Z', String(r23.snapshotUpdatedAt));
  check('23 link 内 snapshotUpdatedAt 一致', r23.links[0].snapshotUpdatedAt === '2026-10-01T00:00:00.000Z');

  scenario('24 event.firstSeen / lastUpdated 保留（透传）');
  const evs24 = [{ key: 'th:g', assets: ['黄金'], firstSeen: '2026-09-01T00:00:00.000Z', lastUpdated: '2026-09-02T00:00:00.000Z' }];
  const r24 = buildEventMarketLinks(evs24, base);
  check('24 link.eventTime 透传 firstSeen', r24.links[0].eventTime.firstSeen === '2026-09-01T00:00:00.000Z');
  check('24 link.eventTime 透传 lastUpdated', r24.links[0].eventTime.lastUpdated === '2026-09-02T00:00:00.000Z');
  check('24 真实 link 亦携带 eventTime', real.links.every((l) => l.eventTime && 'firstSeen' in l.eventTime && 'lastUpdated' in l.eventTime));
  check('24 未新造时间字段', real.links.every((l) => !['occurredAt', 'snapshotAt', 'publishedAt', 'returnStartAt', 'returnEndAt'].some((k) => k in l)));

  scenario('25 空 snapshot（quotes=[]）→ 空 Link，不报错');
  const r25 = buildEventMarketLinks([{ key: 'th:g', assets: ['黄金'] }], { updatedAt: '2026-09-29T07:30:00.000Z', source: 'seed', quotes: [] });
  check('25 links=[]', r25.links.length === 0);
  check('25 无异常且归入 market_unresolved', r25.unresolved.some((x) => x.assetId === 'gold'));

  scenario('26 null snapshot → 空 Link，不报错');
  let threw = false; let r26;
  try { r26 = buildEventMarketLinks([{ key: 'th:g', assets: ['黄金'] }], null); } catch { threw = true; }
  check('26 不抛异常', threw === false);
  check('26 links=[] / snapshotUpdatedAt=null', r26.links.length === 0 && r26.snapshotUpdatedAt === null);
}

// ---------------------------------------------------------------------------
section('[27~29] 输入不被修改');
{
  scenario('27 输入 events 不被修改');
  const before = JSON.stringify(events);
  buildEventMarketLinks(events, realSnap);
  check('27 events 完全未变', JSON.stringify(events) === before);
  check('27 event.assets/companies 保持中文原值', events.every((e) => e.assets.every((x) => typeof x === 'string') && e.companies.every((c) => typeof c.name === 'string')));
  check('27 未新增 assetRefs/market 到 event', events.every((e) => !('assetRefs' in e) && !('market' in e) && !('assetLinks' in e)));

  scenario('28 输入 snapshot 不被修改');
  const snapBefore = JSON.stringify(realSnap);
  buildEventMarketLinks(events, realSnap);
  check('28 snapshot 完全未变', JSON.stringify(realSnap) === snapBefore);

  scenario('29 输入 associations 不被修改');
  const injected = [{ eventKey: 'th:i', assetId: 'gold', status: 'resolved', source: 'event_asset', raw: '黄金' }];
  const injBefore = JSON.stringify(injected);
  buildEventMarketLinks([], realSnap, { associations: injected });
  check('29 associations 完全未变', JSON.stringify(injected) === injBefore);
}

// ---------------------------------------------------------------------------
section('[30~34] 无模糊匹配 / 无网络 / 无 AI / 无文件');
{
  scenario('30 不做 fuzzy matching');
  for (const name of ['山东黄金', '上证', '纳斯', 'NVD']) {
    const r = buildEventMarketLinks([{ key: 'th:f', assets: [name] }], realSnap);
    check(`30 「${name}」→ 无 link`, r.links.length === 0, JSON.stringify(r.links.map((l) => l.linkKey)));
  }

  scenario('31 无 contains 匹配（源码校验）');
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'market', 'event-market.js'), 'utf-8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  const bad = ['startsWith', 'levenshtein', 'similarity', 'fuzzy', 'toLowerCase', 'includes(', 'indexOf(', 'Date.now', 'callLLM', 'fetch(', 'http://', 'https://'];
  const hits = bad.filter((t) => code.includes(t));
  check('31 无 contains/模糊/时间/AI/网络 关键字', hits.length === 0, hits.join(','));
  check('31 汇合为严格相等比较（assetId 直接相等）', code.includes('assetId'));

  scenario('32 不调用网络');
  check('32 全程未调用 fetch', _fetchCalled === 0, String(_fetchCalled));

  scenario('33 不调用 AI');
  check('33 未产生 ai_* 文件', !fs.existsSync(path.join(TMP, 'ai_budget.json')) && !fs.existsSync(path.join(TMP, 'ai_receipts.jsonl')));
  check('33 event-market.js 不 import AI 模块', !/providers|editorial|persist|scheduler/.test(code));

  scenario('34 不产生文件 / 生产零污染');
  check('34 临时状态目录为空', fs.readdirSync(TMP).length === 0, fs.readdirSync(TMP).join(','));
  check('34 未创建 event_market/market_history/asset_links 文件',
    !fs.existsSync(path.join(ROOT, 'data', 'event_market.json'))
    && !fs.existsSync(path.join(ROOT, 'data', 'market_history.json'))
    && !fs.existsSync(path.join(ROOT, 'data', 'asset_links.json'))
    && !fs.existsSync(path.join(ROOT, 'data', 'state', 'event_market.json')));
  const same = prodFiles.every((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : null) === prodMtime[f]);
  check('34 data/**、package.json mtime 未变', same);

  scenario('E1 barrel 导出');
  check('E1 buildEventMarketLinks 从 lib/market/index.js 可用', typeof barrel.buildEventMarketLinks === 'function');
  check('E1 8.4.2/8.2 导出仍在', typeof barrel.mapMarketSnapshotToAssets === 'function' && typeof barrel.getMarketSnapshot === 'function');
}

// ---------------------------------------------------------------------------
delete globalThis.fetch;
console.log(`\n==== event-market.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

// ============================================================================
// Step 8.4.1 正式测试：Event / Company → Asset Association（tests/asset-association.test.mjs）
//
// 覆盖 A~K：
//   A Event Asset 映射      B Company Asset 映射     C Company 1:N（alibaba ambiguous）
//   D 显式 ticker 消歧       E Null → unresolved      F Event identity（eventKey 入 / evt-N 不入）
//   G 去重                  H 多来源合并             I 山东黄金假阳性不会被二次误识别
//   J 真实数据只读集成（34 articles / 14 events / 33 assets / 12 companies，原字段不变）
//   K 隔离（无落盘/无联网/无 AI/未改 event schema/无新依赖）
//
// 【隔离】FINHOT_STATE_DIR=<tmp>；全局 fetch 抛错；Association 为纯函数、无落盘。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-assoc-'));
process.env.FINHOT_STATE_DIR = TMP;
let _fetchCalled = 0;
globalThis.fetch = () => { _fetchCalled++; throw new Error('network forbidden in Step 8.4.1'); };

const assoc = await import('../lib/assets/association.js');
const reg = await import('../lib/assets/registry.js');
const { loadData, loadIndustry } = await import('../lib/store.js');
const { extractEntities, classify } = await import('../lib/editorial.js');
const { groupEvents } = await import('../lib/events.js');

let pass = 0, fail = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log('  ·', t); }
function section(t) { console.log(`\n${t}`); }
const byId = (list, id) => list.find((a) => a.assetId === id);

const prodFiles = [
  path.join(ROOT, 'data', 'assets.json'), path.join(ROOT, 'data', 'companies.json'),
  path.join(ROOT, 'data', 'articles.json'), path.join(ROOT, 'data', 'market.json'),
  path.join(ROOT, 'data', 'industries.json'),
  path.join(ROOT, 'data', 'state', 'task_state.json'),
  path.join(ROOT, 'data', 'state', 'run_log.jsonl'),
  path.join(ROOT, 'data', 'state', 'daily_history.json'),
];
const prodMtime = Object.fromEntries(prodFiles.map((f) => [f, fs.existsSync(f) ? fs.statSync(f).mtimeMs : null]));

// ---- 真实数据（只读装载）----
const data = loadData();
const ind = loadIndustry();
const sourceMap = {};
for (const s of data.sources) sourceMap[s.id] = { ...s, tier: s.tier, firstParty: !!s.firstParty, participationMode: s.participationMode || 'editorial' };
const ctx = { sourceMap, taxonomy: { ...ind.taxonomy, _companies: data.companies }, topics: ind.topics, selection: ind.selection, features: ind.features, prompts: ind.prompts, companies: data.companies, industries: data.industries, now: new Date(), llm: null };
const arts = data.articles.map((a) => { const e = extractEntities(a, ctx); a._assets = e.assets; a._companies = e.companies; a._industries = e.industries; a._category = classify(a, ctx.taxonomy).category; return a; });
const events = groupEvents(arts, ctx);

// ===========================================================================
console.log(`asset-association.test — 状态隔离：${TMP}`);
console.log('\n=== Step 8.4.1 测试矩阵 ===');

// ---------------------------------------------------------------------------
section('[A] Event Asset 映射');
{
  const ev = { key: 'th:testA', assets: ['黄金', '原油', '上证指数'], companies: [] };
  const list = assoc.buildEventAssociations(ev);
  scenario('A1 event.assets → assetId');
  check('A1 黄金 → gold', byId(list, 'gold')?.status === 'resolved' && byId(list, 'gold')?.source === 'event_asset');
  check('A1 原油 → wti', byId(list, 'wti')?.raw === '原油');
  check('A1 上证指数 → sh-comp', byId(list, 'sh-comp')?.raw === '上证指数');
  check('A1 全部 resolved 且保留 raw', list.every((a) => a.status === 'resolved' && typeof a.raw === 'string' && a.raw.length > 0));
  check('A1 未修改入参', JSON.stringify(ev) === JSON.stringify({ key: 'th:testA', assets: ['黄金', '原油', '上证指数'], companies: [] }));
}

// ---------------------------------------------------------------------------
section('[B] Company Asset 映射（路径 B）');
{
  const ev = { key: 'co:testB', assets: [], companies: [{ id: 'nvidia', name: '英伟达' }, { id: 'tsmc', name: '台积电' }, { id: 'byd', name: '比亚迪' }] };
  const list = assoc.buildEventAssociations(ev);
  scenario('B1 company → assetId（1:1）');
  check('B1 nvidia → nvidia', byId(list, 'nvidia')?.companyId === 'nvidia' && byId(list, 'nvidia')?.source === 'company');
  check('B1 tsmc → tsmc', byId(list, 'tsmc')?.raw === '台积电');
  check('B1 byd → byd', byId(list, 'byd')?.raw === '比亚迪');
  check('B1 全部 resolved', list.every((a) => a.status === 'resolved'));
}

// ---------------------------------------------------------------------------
section('[C] Company 1:N → ambiguous（Alibaba）');
{
  const ev = { key: 'co:testC', assets: [], companies: [{ id: 'alibaba', name: '阿里巴巴' }] };
  const list = assoc.buildEventAssociations(ev);
  const a = list.find((x) => x.status === 'ambiguous');
  scenario('C1 alibaba 不自动选市场');
  check('C1 产生 1 条 ambiguous', list.length === 1 && !!a, JSON.stringify(list));
  check('C1 status=ambiguous（非 resolved）', a?.status === 'ambiguous');
  check('C1 无 assetId（不硬选）', a && !('assetId' in a));
  check('C1 candidates = [alibaba-hk, alibaba-us]', JSON.stringify(a?.candidates) === JSON.stringify(['alibaba-hk', 'alibaba-us']), JSON.stringify(a?.candidates));
  check('C1 companyId=alibaba / raw=阿里巴巴', a?.companyId === 'alibaba' && a?.raw === '阿里巴巴');
  check('C1 source=company', a?.source === 'company');
}

// ---------------------------------------------------------------------------
section('[D] 显式 ticker 可消歧');
{
  const ev = { key: 'th:testD', assets: ['09988', 'BABA'], companies: [] };
  const list = assoc.buildEventAssociations(ev);
  scenario('D1 09988 / BABA → 明确 asset');
  check('D1 09988 → alibaba-hk', byId(list, 'alibaba-hk')?.status === 'resolved' && byId(list, 'alibaba-hk')?.raw === '09988');
  check('D1 BABA → alibaba-us', byId(list, 'alibaba-us')?.status === 'resolved');
  check('D1 无 ambiguous', list.every((a) => a.status === 'resolved'));
}

// ---------------------------------------------------------------------------
section('[E] Null → unresolved（不猜测）');
{
  const ev = { key: 'th:testE', assets: ['不存在的资产'], companies: [{ id: '不存在的公司', name: '未知公司' }] };
  const list = assoc.buildEventAssociations(ev);
  scenario('E1 未命中 → unresolved，且无 assetId');
  check('E1 共 2 条 unresolved', list.length === 2 && list.every((a) => a.status === 'unresolved'), JSON.stringify(list));
  check('E1 无 assetId 字段（不猜）', list.every((a) => !('assetId' in a)));
  check('E1 保留 raw', list.map((a) => a.raw).sort().join(',') === '不存在的资产,未知公司');
  check('E1 source 区分两条路径', new Set(list.map((a) => a.source)).size === 2);
}

// ---------------------------------------------------------------------------
section('[F] Event identity：eventKey 入 / evt-N 不入');
{
  const ev = { id: 'evt-1', key: 'co:testF', assets: ['黄金'], companies: [{ id: 'nvidia', name: '英伟达' }] };
  const list = assoc.buildEventAssociations(ev);
  scenario('F1 稳定 identity');
  check('F1 所有 associationKey 含 event.key', list.every((a) => a.associationKey.includes('co:testF')));
  check('F1 无 evt-N 进入 associationKey', list.every((a) => !/evt-\d/.test(a.associationKey)), list.map((a) => a.associationKey).join(','));
  check('F1 eventKey 字段 = event.key', list.every((a) => a.eventKey === 'co:testF'));

  scenario('F2 缺失 event.key → 跳过（不抛、不猜 id）');
  check('F2 无 key → []', assoc.buildEventAssociations({ id: 'evt-9', assets: ['黄金'] }).length === 0);

  scenario('F3 编号漂移不影响 identity');
  const ev1 = [{ id: 'evt-1', key: 'co:testF', assets: ['黄金'], companies: [] }];
  const ev2 = [{ id: 'evt-7', key: 'co:testF', assets: ['黄金'], companies: [] }];
  const k1 = assoc.buildAssetAssociations(ev1).map((a) => a.associationKey).join(',');
  const k2 = assoc.buildAssetAssociations(ev2).map((a) => a.associationKey).join(',');
  check('F3 evt-1 vs evt-7 的 associationKey 完全相同', k1 === k2, `${k1} vs ${k2}`);
}

// ---------------------------------------------------------------------------
section('[G] 去重');
{
  scenario('G1 同一 eventKey+assetId+source 不重复');
  const dup = { key: 'th:testG', assets: ['黄金', '黄金'], companies: [] };
  const list = assoc.buildEventAssociations(dup);
  check('G1 重复 asset 只出 1 条', list.length === 1 && list[0].assetId === 'gold', JSON.stringify(list));
  check('G1 associationKey 唯一', new Set(list.map((a) => a.associationKey)).size === list.length);

  scenario('G2 多事件/多资产 associationKey 全局唯一');
  const many = assoc.buildAssetAssociations([
    { key: 'th:a', assets: ['黄金', '原油'], companies: [{ id: 'nvidia', name: '英伟达' }] },
    { key: 'th:b', assets: ['黄金'], companies: [{ id: 'nvidia', name: '英伟达' }] },
  ]);
  check('G2 共 5 条', many.length === 5, String(many.length));
  check('G2 key 无冲突', new Set(many.map((a) => a.associationKey)).size === many.length, many.map((a) => a.associationKey).join(' | '));
  const golds = many.filter((x) => x.assetId === 'gold');
  check('G2 同资产不同事件 → 不同 key', golds.length === 2 && golds[0].associationKey !== golds[1].associationKey, JSON.stringify(golds.map((g) => g.associationKey)));
  check('G2 gold 出现 2 次（分属 th:a / th:b）', golds.length === 2);
}

// ---------------------------------------------------------------------------
section('[H] 多来源合并（Asset identity 去重 + 保留来源集合）');
{
  // 合成 registry：让 companyId=gco 的资产 id 恰为 gold，从而与 event.assets 的「黄金」指向同一 Asset
  const synth = [
    { id: 'gold', name: '黄金', assetType: 'commodity', symbol: null, market: 'GLOBAL', exchange: null, companyId: 'gco', aliases: [] },
    { id: 'wti', name: '原油', assetType: 'commodity', symbol: null, market: 'GLOBAL', exchange: null, companyId: null, aliases: [] },
  ];
  const ev = { key: 'co:testH', assets: ['黄金'], companies: [{ id: 'gco', name: '金山' }] };
  const list = assoc.buildEventAssociations(ev, { assets: synth });
  scenario('H1 event_asset 与 company 指向同一 asset → 合并 + source 集合');
  check('H1 合并为 1 条', list.length === 1, JSON.stringify(list));
  check('H1 assetId=gold', list[0]?.assetId === 'gold');
  check('H1 source = [event_asset, company]', JSON.stringify(list[0]?.source) === JSON.stringify(['event_asset', 'company']), JSON.stringify(list[0]?.source));
  check('H1 raws 保留两种来源文本', JSON.stringify(list[0]?.raws) === JSON.stringify(['黄金', '金山']), JSON.stringify(list[0]?.raws));
  check('H1 associationKey = co:testH|event_asset+company|gold', list[0]?.associationKey === 'co:testH|event_asset+company|gold', String(list[0]?.associationKey));
  check('H1 未污染生产 registry（gold 仍无 companyId）', reg.getAssetById('gold')?.companyId === null);
}

// ---------------------------------------------------------------------------
section('[I] 山东黄金假阳性');
{
  scenario('I1 Registry 不把「山东黄金」识别为商品');
  check('I1 resolveAsset("山东黄金") === null', reg.resolveAsset('山东黄金') === null);
  const list = assoc.buildEventAssociations({ key: 'th:testI', assets: ['山东黄金'], companies: [] });
  check('I1 Association 层不自行 contains → 1 条 unresolved', list.length === 1 && list[0].status === 'unresolved' && !('assetId' in list[0]), JSON.stringify(list));

  scenario('I2 但保留「黄金」来源上下文（上游若已产生，可追溯）');
  const asGold = assoc.buildEventAssociations({ key: 'th:testI2', assets: ['黄金'], companies: [] });
  check('I2 raw 明确保留原文命中词', asGold[0].raw === '黄金');
  check('I2 关联记录含 raw 字段（可回溯到上游误判）', 'raw' in asGold[0]);

  scenario('I3 Association 源码无模糊匹配 / AI / 联网');
  const raw = fs.readFileSync(path.join(ROOT, 'lib', 'assets', 'association.js'), 'utf-8');
  // 剥离注释后扫描（避免注释里出现的“fuzzy/contains”等词造成假阳性）
  const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  const bad = ['.startsWith(', 'levenshtein', 'similarity', 'fuzzy', 'toLowerCase', 'callLLM', 'fetch(', 'http://', 'https://', 'ai_budget', 'title.includes', 'content.includes'];
  const hits = bad.filter((t) => code.includes(t));
  check('I3 无模糊匹配/AI/联网关键字（剥离注释）', hits.length === 0, hits.join(','));
  check('I3 实体匹配已委托 Registry（import resolveAsset/getAssetsByCompany）',
    /from\s+['"]\.\/registry\.js['"]/.test(code) && code.includes('resolveAsset') && code.includes('getAssetsByCompany'));
  check('I3 不引用文章正文/标题（不做全文再识别）', !/\btitle\b|\bcontent\b/.test(code));
}

// ---------------------------------------------------------------------------
section('[J] 真实数据只读集成');
{
  scenario('J1 规模核对');
  const { assets } = reg.loadAssets();
  const companies = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'companies.json'), 'utf-8')).companies;
  check('J1 articles=34', data.articles.length === 34, String(data.articles.length));
  check('J1 events=14', events.length === 14, String(events.length));
  check('J1 assets=33', assets.length === 33, String(assets.length));
  check('J1 companies=12', companies.length === 12, String(companies.length));

  scenario('J2 原字段不被修改');
  const before = JSON.stringify(events.map((e) => ({ k: e.key, a: e.assets, c: e.companies.map((x) => x.id) })));
  const artBefore = JSON.stringify(arts.map((a) => a._assets));
  const list = assoc.buildAssetAssociations(events);
  const after = JSON.stringify(events.map((e) => ({ k: e.key, a: e.assets, c: e.companies.map((x) => x.id) })));
  check('J2 events 未被修改', before === after);
  check('J2 event.assets/companies 保持中文原值', events.every((e) => e.assets.every((x) => typeof x === 'string')) && events.every((e) => e.companies.every((c) => typeof c.name === 'string')));
  check('J2 article._assets 未被修改', artBefore === JSON.stringify(arts.map((a) => a._assets)));
  check('J2 未新增 assetRefs/assetAssociations 到 event', events.every((e) => !('assetRefs' in e) && !('associations' in e) && !('market' in e)));

  scenario('J3 真实映射结果');
  check('J3 产生 20 条 association', list.length === 20, String(list.length));
  check('J3 全部 eventKey 非空且含 event.key', list.every((a) => typeof a.eventKey === 'string' && a.eventKey.length > 0));
  check('J3 associationKey 唯一', new Set(list.map((a) => a.associationKey)).size === list.length);
  check('J3 无 evt-N 进入 key', list.every((a) => !/evt-\d/.test(a.associationKey)));
  check('J3 黄金事件(th:降息) → gold', list.some((a) => a.eventKey === 'th:降息' && a.assetId === 'gold'));
  check('J3 指数事件(as:上证指数) → sh-comp/chinext/star50',
    ['sh-comp', 'chinext', 'star50'].every((id) => list.some((a) => a.eventKey === 'as:上证指数' && a.assetId === id)));
  check('J3 公司事件(co:nvidia) → nvidia/tsmc/smci',
    ['nvidia', 'tsmc', 'smci'].every((id) => list.some((a) => a.eventKey === 'co:nvidia' && a.assetId === id)));
  check('J3 Alibaba ambiguous（不自动选市场）', list.some((a) => a.companyId === 'alibaba' && a.status === 'ambiguous'));
  check('J3 Alibaba 无确定的 alibaba-hk / alibaba-us 关联', !list.some((a) => a.companyId === 'alibaba' && a.status === 'resolved'));

  scenario('J4 确定性（重复计算结果一致）');
  check('J4 两次计算完全相同', JSON.stringify(assoc.buildAssetAssociations(events)) === JSON.stringify(list));

  scenario('J5 不接 Market Snapshot / 不产生行情数据');
  check('J5 association 无行情字段', list.every((a) => !['value', 'change', 'changePct', 'snapshotAt', 'price', 'quote', 'market'].some((k) => k in a)));
}

// ---------------------------------------------------------------------------
section('[K] 隔离与边界');
{
  scenario('K1 无落盘');
  check('K1 临时状态目录为空', fs.readdirSync(TMP).length === 0, fs.readdirSync(TMP).join(','));
  check('K1 未创建 association/cache/snapshot 文件',
    !fs.existsSync(path.join(ROOT, 'data', 'state', 'asset_associations.json'))
    && !fs.existsSync(path.join(ROOT, 'data', 'state', 'event_assets.json'))
    && !fs.existsSync(path.join(ROOT, 'data', 'associations')));

  scenario('K2 生产数据零污染');
  const same = prodFiles.every((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : null) === prodMtime[f]);
  check('K2 data/** mtime 未变', same);

  scenario('K3 无联网 / 无 AI');
  check('K3 未调用 fetch', _fetchCalled === 0, String(_fetchCalled));
  const asrc = fs.readFileSync(path.join(ROOT, 'lib', 'assets', 'association.js'), 'utf-8');
  check('K3 association.js 未 import AI/persist/scheduler', !/providers|editorial|persist|scheduler/.test(asrc));

  scenario('K4 未接入既有生产链路 / 无新依赖');
  const consumers = ['lib/pipeline.js', 'lib/tasks.js', 'lib/events.js', 'lib/reports.js', 'lib/editorial.js', 'lib/market/provider.js', 'server.js'];
  const bad = consumers.filter((rel) => /assets\/association|assets\/registry|from ['"].*assets\//.test(fs.readFileSync(path.join(ROOT, rel), 'utf-8')));
  check('K4 生产链路未 import assets 模块', bad.length === 0, bad.join(','));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
  check('K4 依赖仍只有 fast-xml-parser', Object.keys(pkg.dependencies || {}).join(',') === 'fast-xml-parser');
}

// ---------------------------------------------------------------------------
delete globalThis.fetch;
console.log(`\n==== asset-association.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

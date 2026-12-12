// Personal Digest Builder 测试（Step 8.6.3）—— 隔离临时状态目录，不污染 data/state。
// 覆盖：真实匹配 / 无 watchlist / 空 watchlist / 无匹配项 / 同事件多文章去重 /
// 同文章重复去重 / 排序稳定 / 缺字段不崩 / 可追溯 / 无虚构 / 上海业务日期 /
// generatedAt 与 date 语义 / 同输入内容稳定。
//
// 不使用 node:test（沿用项目既有 check() 自定义框架）；不调用 AI / 不发起 HTTP。

const TMP = (await import('node:fs')).mkdtempSync(
  (await import('node:path')).join((await import('node:os')).tmpdir(), 'finhot-digest-builder-')
);
process.env.FINHOT_STATE_DIR = TMP;

const builder = await import('../lib/digest/builder.js');
const { buildPersonalDigest, STATUS } = builder;

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}  ${extra}`); }
}

// —— 稳定实体（与 data/companies.json、data/industries.json 真实 id 对齐）——
const CO = { nvidia: { id: 'nvidia' }, byd: { id: 'byd' }, cmb: { id: 'cmbank' } };
const IND = { ai: { id: 'ai' }, newenergy: { id: 'newenergy' }, bank: { id: 'bank' } };

// —— 文章 fixture（管线处理后形状：_companies/_industries/_score/_selected/_summary/_sourceName）——
const ARTICLES = [
  { id: 'a1', title: '英伟达业绩超预期', url: 'u1', publishedAt: '2026-09-28T05:00:00+08:00', sourceId: 'bloomberg', _sourceName: 'Bloomberg', _score: 90, _selected: true, _companies: [CO.nvidia], _industries: [IND.ai], _summary: { whatHappened: '英伟达数据中心收入大涨', facts: ['收入+56%'] } },
  { id: 'a2', title: 'Nvidia beats estimates', url: 'u2', publishedAt: '2026-09-28T04:45:00+08:00', sourceId: 'reuters', _sourceName: 'Reuters', _score: 80, _selected: true, _companies: [CO.nvidia], _industries: [], _summary: { whatHappened: 'Nvidia tops estimates', facts: [] } },
  { id: 'a3', title: '比亚迪海外销量新高', url: 'u3', publishedAt: '2026-09-28T11:00:00+08:00', sourceId: 'cls', _sourceName: '财联社', _score: 70, _selected: true, _companies: [CO.byd], _industries: [IND.newenergy], _summary: { whatHappened: '比亚迪海外销量创新高' } },
  { id: 'a4', title: '招行零售优势凸显', url: 'u4', publishedAt: '2026-09-26T14:30:00+08:00', sourceId: 'stcn', _sourceName: '证券时报', _score: 60, _selected: true, _companies: [CO.cmb], _industries: [IND.bank], _summary: { whatHappened: '招行零售优势凸显' } },
  { id: 'a5', title: '黄金创历史新高', url: 'u5', publishedAt: '2026-09-29T08:25:00+08:00', sourceId: 'bloomberg', _sourceName: 'Bloomberg', _score: 50, _selected: true, _companies: [], _industries: [], _summary: { whatHappened: '金价新高' } },
];

// —— 事件 fixture（events.js 输出形状：id/companies/industries/hotness/sourceCount/relatedArticles/facts）——
const EVENTS = [
  { id: 'evt-1', title: '英伟达相关动态', hotness: 100, sourceCount: 3, companies: [CO.nvidia], industries: [IND.ai], facts: ['收入+56%'], relatedArticles: [{ id: 'a1' }, { id: 'a2' }] },
  { id: 'evt-2', title: '比亚迪相关动态', hotness: 80, sourceCount: 2, companies: [CO.byd], industries: [IND.newenergy], facts: [], relatedArticles: [{ id: 'a3' }] },
  { id: 'evt-3', title: '银行行业动态', hotness: 60, sourceCount: 2, companies: [CO.cmb], industries: [IND.bank], facts: [], relatedArticles: [{ id: 'a4' }] },
  { id: 'evt-4', title: '黄金相关动态', hotness: 40, sourceCount: 1, companies: [], industries: [], facts: [], relatedArticles: [{ id: 'a5' }] },
];

const REPORT_REF = { date: '2026-09-28' };
const EXEC = new Date('2026-09-28T08:00:00+08:00');

// --------------------------------------------------------------------------
console.log('\n[1] 有真实匹配条件（watchlist companies=[nvidia]）→ 正确个人相关摘要');
{
  const d = buildPersonalDigest({ articles: ARTICLES, events: EVENTS, reportRef: REPORT_REF, watchlist: { companies: ['nvidia'], industries: [] }, execTime: EXEC });
  check('status = SUCCESS', d.status === STATUS.SUCCESS, d.status);
  check('relevantEvents 仅含 evt-1（不含无关事件）', d.sections.relevantEvents.length === 1 && d.sections.relevantEvents[0].id === 'evt-1', JSON.stringify(d.sections.relevantEvents.map(e => e.id)));
  check('importantArticles 含 a1,a2（不含 a3/a4/a5）', d.sections.importantArticles.length === 2 && d.sections.importantArticles.every(a => ['a1', 'a2'].includes(a.id)), JSON.stringify(d.sections.importantArticles.map(a => a.id)));
  check('watchedAssets 含 nvidia 且命中计数正确', d.sections.watchedAssets.some(w => w.id === 'nvidia' && w.type === 'company' && w.matchedEventCount >= 1 && w.matchedArticleCount === 2), JSON.stringify(d.sections.watchedAssets));
  check('criteria.source = explicit_watchlist', d.criteria.source === 'explicit_watchlist', d.criteria.source);
  check('criteria.watchlistAvailable = true', d.criteria.watchlistAvailable === true);
  check('criteria.marketLinked = false（不伪装）', d.criteria.marketLinked === false);
  check('marketHighlights 为空（无关联映射）', Array.isArray(d.sections.marketHighlights) && d.sections.marketHighlights.length === 0);
  check('stats.articleCount = 2', d.stats.articleCount === 2, String(d.stats.articleCount));
  check('stats.eventCount = 1', d.stats.eventCount === 1, String(d.stats.eventCount));
  check('sourceRefs.reportDate 可追溯', d.sourceRefs.reportDate === '2026-09-28', d.sourceRefs.reportDate);
  check('sourceRefs.articleIds / eventIds 正确', JSON.stringify(d.sourceRefs.articleIds) === JSON.stringify(['a1', 'a2']) && JSON.stringify(d.sourceRefs.eventIds) === JSON.stringify(['evt-1']), JSON.stringify(d.sourceRefs));
  check('文章复用已有中文摘要（不重新编辑）', d.sections.importantArticles[0].summary === '英伟达数据中心收入大涨', d.sections.importantArticles[0].summary);
}

// --------------------------------------------------------------------------
console.log('\n[2] 没有 watchlist（null）→ 明确标记 NO_PERSONALIZATION_DATA，不伪装');
{
  const d = buildPersonalDigest({ articles: ARTICLES, events: EVENTS, execTime: EXEC });
  check('status = NO_PERSONALIZATION_DATA', d.status === STATUS.NO_PERSONALIZATION_DATA, d.status);
  check('所有 section 为空', d.sections.watchedAssets.length === 0 && d.sections.relevantEvents.length === 0 && d.sections.importantArticles.length === 0 && d.sections.marketHighlights.length === 0);
  check('stats 全为 0', d.stats.matchedCount === 0 && d.stats.eventCount === 0 && d.stats.articleCount === 0);
  check('criteria.source = none', d.criteria.source === 'none');
  check('criteria.watchlistAvailable = false', d.criteria.watchlistAvailable === false);
  check('未把全站热点冒充为个性化（relevantEvents 空）', d.sections.relevantEvents.length === 0);
}

// --------------------------------------------------------------------------
console.log('\n[3] watchlist 为空数组 → 等同无个性化数据');
{
  const d = buildPersonalDigest({ articles: ARTICLES, events: EVENTS, watchlist: { companies: [], industries: [] }, execTime: EXEC });
  check('status = NO_PERSONALIZATION_DATA', d.status === STATUS.NO_PERSONALIZATION_DATA, d.status);
  check('relevantEvents 为空', d.sections.relevantEvents.length === 0);
}

// --------------------------------------------------------------------------
console.log('\n[4] watchlist industries=[bank] → 匹配银行事件与文章');
{
  const d = buildPersonalDigest({ articles: ARTICLES, events: EVENTS, reportRef: REPORT_REF, watchlist: { companies: [], industries: ['bank'] }, execTime: EXEC });
  check('status = SUCCESS', d.status === STATUS.SUCCESS);
  check('匹配 evt-3 与 a4', d.sections.relevantEvents.map(e => e.id).join(',') === 'evt-3' && d.sections.importantArticles.map(a => a.id).join(',') === 'a4', JSON.stringify([d.sections.relevantEvents.map(e => e.id), d.sections.importantArticles.map(a => a.id)]));
  check('watchedAssets 含 bank(industry)', d.sections.watchedAssets.some(w => w.id === 'bank' && w.type === 'industry'), JSON.stringify(d.sections.watchedAssets));
}

// --------------------------------------------------------------------------
console.log('\n[5] 多篇文章属于同一事件 → relevantEvents 不重复展示该事件');
{
  // a1,a2 都归属 evt-1；relevantEvents 仍只出现一次 evt-1
  const d = buildPersonalDigest({ articles: ARTICLES, events: EVENTS, watchlist: { companies: ['nvidia'], industries: [] }, execTime: EXEC });
  const ids = d.sections.relevantEvents.map(e => e.id);
  check('evt-1 仅出现一次', ids.filter(x => x === 'evt-1').length === 1, JSON.stringify(ids));
  check('importantArticles 含 a1 与 a2（两篇不同文章均保留）', d.sections.importantArticles.length === 2, JSON.stringify(d.sections.importantArticles.map(a => a.id)));
  check('a1 的 relatedEventIds 含 evt-1（可追溯）', d.sections.importantArticles.find(a => a.id === 'a1').relatedEventIds.includes('evt-1'), JSON.stringify(d.sections.importantArticles.find(a => a.id === 'a1').relatedEventIds));
}

// --------------------------------------------------------------------------
console.log('\n[6] 同一文章重复出现 → 正确去重');
{
  const dup = [ARTICLES[0], ARTICLES[0]]; // a1 两次
  const d = buildPersonalDigest({ articles: dup, events: EVENTS, watchlist: { companies: ['nvidia'], industries: [] }, execTime: EXEC });
  check('importantArticles 仅 1 条 a1', d.sections.importantArticles.length === 1 && d.sections.importantArticles[0].id === 'a1', JSON.stringify(d.sections.importantArticles.map(a => a.id)));
}

// --------------------------------------------------------------------------
console.log('\n[7] 排序规则稳定（事件按 hotness 降序，文章按 _score 降序）');
{
  const d = buildPersonalDigest({ articles: ARTICLES, events: EVENTS, watchlist: { companies: ['nvidia', 'byd'], industries: [] }, execTime: EXEC });
  // 同时匹配 nvidia(evt-1,h100) 与 byd(evt-2,h80)
  check('事件按 hotness 降序', d.sections.relevantEvents[0].id === 'evt-1' && d.sections.relevantEvents[1].id === 'evt-2', JSON.stringify(d.sections.relevantEvents.map(e => `${e.id}:${e.hotness}`)));
  // 文章 a1(90) > a2(80) > a3(70)
  check('文章按 _score 降序', d.sections.importantArticles.map(a => a.id).join(',') === 'a1,a2,a3', JSON.stringify(d.sections.importantArticles.map(a => `${a.id}:${a._score}`)));
}

// --------------------------------------------------------------------------
console.log('\n[8] 缺少可选字段时不崩溃（文章缺 _summary，事件缺 facts）');
{
  const art = { id: 'z1', title: '某文章', sourceId: 'x', _companies: [CO.nvidia], _industries: [], _score: 10 }; // 无 _summary
  const ev = { id: 'evt-z', title: '某事件', hotness: 5, sourceCount: 1, companies: [CO.nvidia], industries: [] }; // 无 facts/relatedArticles
  const d = buildPersonalDigest({ articles: [art], events: [ev], watchlist: { companies: ['nvidia'], industries: [] }, execTime: EXEC });
  check('不抛错且生成成功', d.status === STATUS.SUCCESS);
  check('缺 _summary 时 summary = null（不崩）', d.sections.importantArticles[0].summary === null);
  check('缺 facts 时 facts = []（不崩）', Array.isArray(d.sections.relevantEvents[0].facts) && d.sections.relevantEvents[0].facts.length === 0);
  check('缺 relatedArticles 时 relatedArticleIds = []', Array.isArray(d.sections.relevantEvents[0].relatedArticleIds) && d.sections.relevantEvents[0].relatedArticleIds.length === 0);
}

// --------------------------------------------------------------------------
console.log('\n[9] 文章与事件引用可追溯（sourceRefs）');
{
  const d = buildPersonalDigest({ articles: ARTICLES, events: EVENTS, reportRef: REPORT_REF, watchlist: { companies: ['nvidia', 'byd'], industries: [] }, execTime: EXEC });
  check('eventIds 覆盖 evt-1,evt-2', JSON.stringify(d.sourceRefs.eventIds) === JSON.stringify(['evt-1', 'evt-2']), JSON.stringify(d.sourceRefs.eventIds));
  check('articleIds 覆盖 a1,a2,a3', JSON.stringify(d.sourceRefs.articleIds) === JSON.stringify(['a1', 'a2', 'a3']), JSON.stringify(d.sourceRefs.articleIds));
  check('sourceRefs.reportDate 正确', d.sourceRefs.reportDate === '2026-09-28');
}

// --------------------------------------------------------------------------
console.log('\n[10] 业务日期采用 Asia/Shanghai（UTC 跨午夜仍正确）');
{
  // 北京时间 2026-10-08 00:00 对应 UTC 2026-10-07T16:00:00Z → 上海日期应为 2026-10-08
  const d1 = buildPersonalDigest({ articles: [], events: [], watchlist: { companies: ['nvidia'], industries: [] }, execTime: new Date('2026-10-07T16:00:00Z') });
  check('UTC 2026-10-07T16:00Z → 上海 2026-10-08', d1.date === '2026-10-08', d1.date);
  check('digestId 含上海日期', d1.digestId === 'personal-digest-2026-10-08', d1.digestId);

  // UTC 2026-10-08T00:00:00Z = 北京 08:00 → 同样 2026-10-08
  const d2 = buildPersonalDigest({ articles: [], events: [], watchlist: { companies: ['nvidia'], industries: [] }, execTime: new Date('2026-10-08T00:00:00Z') });
  check('UTC 2026-10-08T00:00Z → 上海 2026-10-08', d2.date === '2026-10-08', d2.date);

  // 北京凌晨 07:50（UTC 2026-09-28T23:50:00Z）→ 上海日历日 2026-09-29（旧实现会错误回退到 09-28）
  const d3 = buildPersonalDigest({ articles: [], events: [], watchlist: { companies: ['nvidia'], industries: [] }, execTime: new Date('2026-09-28T23:50:00Z') });
  check('北京 09-29 07:50(UTC 09-28 23:50) → 上海 2026-09-29（旧 bug 误回退到 09-28）', d3.date === '2026-09-29', d3.date);
}

// --------------------------------------------------------------------------
console.log('\n[11] generatedAt 与 date 语义不混淆（同日期不同生成时间 → date 相同）');
{
  const tA = new Date('2026-10-08T00:05:00+08:00');
  const tB = new Date('2026-10-08T23:55:00+08:00');
  const dA = buildPersonalDigest({ articles: [], events: [], watchlist: { companies: ['nvidia'], industries: [] }, execTime: tA });
  const dB = buildPersonalDigest({ articles: [], events: [], watchlist: { companies: ['nvidia'], industries: [] }, execTime: tB });
  check('两时刻同属上海 2026-10-08', dA.date === '2026-10-08' && dB.date === '2026-10-08', `${dA.date}/${dB.date}`);
  check('date 相同', dA.date === dB.date);
  check('generatedAt 不同（反映真实生成时间）', dA.generatedAt !== dB.generatedAt && dA.generatedAt === tA.toISOString() && dB.generatedAt === tB.toISOString());
}

// --------------------------------------------------------------------------
console.log('\n[12] 相同输入重复生成 → 业务内容稳定（digestId 同，sections 深相等）');
{
  const in1 = { articles: ARTICLES, events: EVENTS, reportRef: REPORT_REF, watchlist: { companies: ['nvidia', 'byd'], industries: [] }, execTime: EXEC };
  const a = buildPersonalDigest(in1);
  const b = buildPersonalDigest(in1);
  check('digestId 相同', a.digestId === b.digestId);
  check('sections 深相等', JSON.stringify(a.sections) === JSON.stringify(b.sections));
  check('sourceRefs 深相等', JSON.stringify(a.sourceRefs) === JSON.stringify(b.sourceRefs));
  check('stats 深相等', JSON.stringify(a.stats) === JSON.stringify(b.stats));
}

// --------------------------------------------------------------------------
console.log('\n[13] version 与 generatedAt 字段存在且类型正确');
{
  const d = buildPersonalDigest({ articles: ARTICLES, events: EVENTS, watchlist: { companies: ['nvidia'], industries: [] }, execTime: EXEC });
  check('version = 1', d.version === 1);
  check('generatedAt 为 ISO 字符串', typeof d.generatedAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(d.generatedAt));
}

// --------------------------------------------------------------------------
console.log(`\n=== digest-builder: ${pass} passed, ${fail} failed ===`);
if (fail > 0) { console.log('FAILED:', fails.join(' | ')); process.exit(1); }

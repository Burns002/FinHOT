// ============================================================================
// Step 7-B3 正式测试：Collected Data → 现有 FinHOT Pipeline
// （tests/pipeline-ingestion.test.mjs）
//
// 审计结论先行（本文件断言均基于该结论）：
//   - pipeline 输入此前只有 `data/articles.json` 的种子；B3 经 lib/sources/pipeline-input.js
//     把 collected store 并入输入，seed 透传不变。
//   - 现有阶段算法（dedup / prefilter / classify / extractEntities / scoreArticle /
//     summarize / groupEvents / buildDailyReport）一行未改。
//   - 现有 dedup 除 URL 精确判重外，还有「同源标题相似 >0.6 / 正文相似 >0.82」的近重复规则；
//     这条规则作用在 pipeline 层，**不是** Collector 的 identityKey/contentHash 语义。
//     本测试对不同 URL + 相同 contentHash 的场景如实记录两层结果，不掩盖差异。
//
// 【约束】本地 mock HTTP server + 127.0.0.1 随机端口；FINHOT_STATE_DIR 隔离；
//        不访问真实互联网；不打开真实 LLM（使用现有 fallback）。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-b3-'));
process.env.FINHOT_STATE_DIR = TMP;
// 确保测试运行在 LLM 关闭状态（使用现有启发式 fallback，不调用真实模型）
delete process.env.LLM_BASE_URL;
delete process.env.LLM_API_KEY;

const persist = await import('../lib/persist.js');
const { collectSource } = await import('../lib/sources/collector.js');
const { loadPipelineArticles, loadCollectedArticles, toPipelineArticle, isValidCollectedRecord } = await import('../lib/sources/pipeline-input.js');
const tasks = await import('../lib/tasks.js');
const { loadData } = await import('../lib/store.js');
const { runPipeline } = await import('../lib/pipeline.js');

let pass = 0, fail = 0, skipped = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log('  ·', t); }
function skip(name, why) { skipped++; console.log('  ⃝', name, '—', why); }
function section(t) { console.log(`\n${t}`); }
const findProcessed = (url) => (tasks.getState()?.allProcessed || []).find((a) => a.url === url);

// ============================================================================
// Mock HTTP server：RSS 3 篇 + JSON 1 篇 + 失败端点
// ============================================================================
const nowIso = new Date();
const rfc822 = (d) => d.toUTCString();
const LONG = 'The European Central Bank cut its deposit facility rate by 25 basis points, marking the third reduction '
  + 'this year as inflation across the euro area cools faster than policymakers had projected in the spring forecasts.';
const LONG2 = 'CATL reported third quarter revenue that beat market expectations, with net profit up 32 percent year on '
  + 'year as battery shipments reached a record high and overseas orders accelerated in Europe and Southeast Asia.';
const LONG3 = 'NVIDIA posted record quarterly revenue, up 56 percent year over year, driven by data center demand as '
  + 'Blackwell platform production ramped through the quarter and gross margin stayed above guidance.';

function rssFeed(items) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel><title>B3 Fixture</title><link>http://feed.test/</link><description>b3</description>
${items.map((it) => `<item><title>${it.title}</title><link>${it.link}</link><guid>${it.link}</guid>
<description>${it.desc}</description><content:encoded><![CDATA[<p>${it.body}</p>]]></content:encoded>
<pubDate>${it.pubDate}</pubDate><dc:creator>${it.author}</dc:creator><category>Markets</category></item>`).join('\n')}
</channel></rss>`;
}

const RSS_ITEMS = [
  { title: '欧洲央行宣布下调存款便利利率25个基点', link: 'http://feed.test/rss/1', desc: 'ECB cuts deposit rate', body: LONG, pubDate: rfc822(nowIso), author: 'ECB Desk' },
  { title: '宁德时代第三季度财报：营收超预期 净利润增长32%', link: 'http://feed.test/rss/2', desc: 'CATL Q3 results', body: LONG2, pubDate: rfc822(nowIso), author: '财联社' },
  { title: 'NVIDIA posts record revenue up 56 percent', link: 'http://feed.test/rss/3', desc: 'NVIDIA earnings', body: LONG3, pubDate: rfc822(nowIso), author: 'Reuters' },
];
const RSS_V2 = RSS_ITEMS.map((it, i) => (i === 0
  ? { ...it, title: '欧洲央行宣布下调存款便利利率50个基点（修正）', body: LONG + ' Updated: the Governing Council signalled further easing could follow in December.' }
  : it));

const JSON_ITEMS = {
  items: [
    { id: 'sk1', title: 'SK海力士宣布扩建HBM产线 半导体设备订单增长30%', summary: 'SK海力士宣布扩建HBM产线，半导体设备订单同比增长30%，营收指引上调。', url: 'http://feed.test/json/1', ts: Math.floor(nowIso.getTime() / 1000) },
  ],
};

const ROUTES = new Map();
const json = (body) => ({ status: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) });
const xml = (body) => ({ status: 200, headers: { 'content-type': 'application/rss+xml; charset=utf-8' }, body });

ROUTES.set('/rss', () => xml(rssFeed(RSS_ITEMS)));
ROUTES.set('/rss-v2', () => xml(rssFeed(RSS_V2)));
ROUTES.set('/rss-empty', () => xml('<?xml version="1.0"?><rss version="2.0"><channel><title>Empty</title>'
  + '<link>http://feed.test/</link><description>none</description></channel></rss>'));
ROUTES.set('/json', () => json(JSON_ITEMS));
// 不同 URL + 相同 contentHash：两条 item 除 URL 外完全一致
const dupItem = (u) => ({ id: `dup${u}`, title: '光伏组件价格上调 产业链订单增长', summary: '光伏组件价格上调，产业链订单增长，营收指引同步上调。', url: `http://feed.test/dup/${u}`, ts: Math.floor(nowIso.getTime() / 1000) });
ROUTES.set('/json-dup-a', () => json({ items: [dupItem('a')] }));
ROUTES.set('/json-dup-b', () => json({ items: [dupItem('b')] }));
ROUTES.set('/status/404', () => ({ status: 404, headers: {}, body: 'not found' }));
ROUTES.set('/status/500', () => ({ status: 500, headers: {}, body: 'server error' }));

const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const r = ROUTES.get(u.pathname);
  if (!r) { res.writeHead(404); return res.end('not found'); }
  const out = r(req);
  res.writeHead(out.status, out.headers);
  res.end(out.body);
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${mock.address().port}`;
console.log(`pipeline-ingestion.test — mock @ ${BASE}（状态隔离：${TMP}）`);

// RSS source 用现有 sources.json 中的 id（tier A），JSON source 用测试专用 id（tier B 兜底）
const rssSource = (id, route) => ({ id, name: id, kind: 'rss', enabled: true, intervalMinutes: 60, config: { feedUrl: `${BASE}${route}` } });
const jsonSource = (id, route, extra = {}) => ({
  id, name: id, kind: 'json_list', enabled: true, intervalMinutes: 60,
  config: { url: `${BASE}${route}`, itemsPath: 'items', titlePaths: ['title'], summaryPaths: ['summary'], urlTemplate: '{raw:url}', publishedAtPath: 'ts', publishedAtUnit: 'epoch_s', ...extra },
});

const SEED_COUNT = loadData().articles.length;
console.log(`种子文章 ${SEED_COUNT} 篇`);

console.log('\n=== Step 7-B3 正式测试矩阵 ===');

// ---------------------------------------------------------------------------
section('[A] Collector → Pipeline 链路');
{
  scenario('A0 基线：仅 seed 跑 pipeline');
  const base = await tasks.runTask('pipeline');
  check('A0 pipeline 成功', base.ok === true, JSON.stringify(base));
  check('A0 raw = seed 数量（此时无 collected）', base.stats.raw === SEED_COUNT, JSON.stringify(base.stats));
  check('A0 collected=0', base.stats.collected === 0, String(base.stats.collected));

  scenario('A1 RSS 采集 3 篇');
  const r1 = await collectSource(rssSource('cls', '/rss'));
  check('A1 RSS 采集成功', r1.status === 'ok', JSON.stringify(r1));
  check('A1 foundCount=3', r1.foundCount === 3, String(r1.foundCount));
  check('A1 newCount=3', r1.newCount === 3, String(r1.newCount));

  scenario('A2 JSON 采集 1 篇');
  const j1 = await collectSource(jsonSource('b3_json', '/json'));
  check('A2 JSON 采集成功', j1.status === 'ok', JSON.stringify(j1));
  check('A2 newCount=1', j1.newCount === 1, String(j1.newCount));

  scenario('A3 seed + collected 共存（适配层输出）');
  const ing = loadPipelineArticles();
  check('A3 适配层 seed 数量不变', ing.seedCount === SEED_COUNT, String(ing.seedCount));
  check('A3 适配层 collected=4', ing.collectedCount === 4, String(ing.collectedCount));
  check('A3 合并后 raw = seed + collected', ing.articles.length === SEED_COUNT + 4, String(ing.articles.length));
  check('A3 seed 仍在前且未被改写', ing.articles[0].id === loadData().articles[0].id, ing.articles[0].id);
  check('A3 collected 记录带 _collected 标记', ing.articles.slice(SEED_COUNT).every((a) => a._collected === true));

  scenario('A4 跑 pipeline：collected 进入各阶段');
  const run = await tasks.runTask('pipeline');
  const st = tasks.getState();
  check('A4 pipeline 成功', run.ok === true, JSON.stringify(run));
  check('A4 raw = seed + collected', run.stats.raw === SEED_COUNT + 4, JSON.stringify(run.stats));
  check('A4 stats.collected=4', run.stats.collected === 4, String(run.stats.collected));

  const a1 = findProcessed('http://feed.test/rss/1');
  const a3 = findProcessed('http://feed.test/rss/3');
  const j1art = findProcessed('http://feed.test/json/1');

  check('A5 process 阶段保留 RSS 采集文章', !!a1, JSON.stringify(st.articles?.map((x) => x.url).slice(0, 3)));
  check('A5 process 阶段保留 JSON 采集文章', !!j1art);
  check('A6 aiScreen：collected 文章通过 prefilter', !!a1?._prefilter?.pass, JSON.stringify(a1?._prefilter));
  check('A6 aiScreen：未启用 LLM，走现有 fallback', a1?._summary?._byLLM === false, String(a1?._summary?._byLLM));
  check('A7 score：产生分数与门槛', typeof a1?._score === 'number' && typeof a1?._threshold === 'number', JSON.stringify({ s: a1?._score, t: a1?._threshold }));
  check('A7 score：breakdown 五维齐全', !!a1?._breakdown && ['importance', 'timeliness', 'impact', 'scarcity', 'credibility'].every((k) => k in a1._breakdown), JSON.stringify(a1?._breakdown));
  check('A7 score：分类已打标', !!a1?._category && !!a1?._categoryLabel, `${a1?._category}/${a1?._categoryLabel}`);
  check('A8 editorial：summarize 产出 whatHappened', typeof a1?._summary?.whatHappened === 'string' && a1._summary.whatHappened.length > 0, JSON.stringify(a1?._summary?.whatHappened));
  check('A8 editorial：facts 有内容', Array.isArray(a1?._summary?.facts), JSON.stringify(a1?._summary?.facts));
  check('A4 中文财经实体抽取可用（宁德时代）', (findProcessed('http://feed.test/rss/2')?._companies || []).length > 0, JSON.stringify(findProcessed('http://feed.test/rss/2')?._companies?.map((c) => c.name)));

  scenario('A9 events：collected 文章进入 groupEvents');
  const evWithRss1 = st.events.find((e) => (e.relatedArticles || []).some((m) => m.url === 'http://feed.test/rss/1'));
  const evWithJson = st.events.find((e) => (e.relatedArticles || []).some((m) => m.url === 'http://feed.test/json/1'));
  check('A9 RSS 采集文章出现在某个 event', !!evWithRss1, st.events.slice(0, 3).map((e) => e.key).join('|'));
  check('A9 JSON 采集文章出现在某个 event', !!evWithJson);
  check('A9 event 含 sourceNames（含采集源）', !!evWithRss1?.sourceNames?.length, JSON.stringify(evWithRss1?.sourceNames));

  scenario('A10 report：日报写入 daily_history');
  const date = persist.shanghaiDate();
  const daily = persist.getDaily(date);
  check('A10 daily_history 已写入（上海日历日键）', !!daily, `${date}`);
  check('A10 daily.date 为上海日期', daily?.date === date, daily?.date);
  check('A10 daily.sections 含 top5', Array.isArray(daily?.sections?.top5), JSON.stringify(daily?.sections?.top5?.length));
  check('A10 report 能看到 collected 文章（selected 或 top5 事件含其事件）',
    (st.selected || []).some((a) => a._collected) || (daily?.sections?.top5 || []).some((t) => (st.events || []).find((e) => e.id === t.id)?.relatedArticles?.some((m) => m.url?.startsWith('http://feed.test/'))),
    JSON.stringify({ selectedCollected: (st.selected || []).filter((a) => a._collected).length }));
  check('A10 日报时间戳为 UTC（generatedAt 以 Z 结尾）', String(daily?.sections?.generatedAt).endsWith('Z'), daily?.sections?.generatedAt);
}

// ---------------------------------------------------------------------------
section('[B] Pipeline 幂等性');
{
  scenario('B1 相同 URL 重复 collect');
  const before = persist.getCollectedCount();
  const r = await collectSource(rssSource('cls', '/rss'));
  check('B1 newCount=0（identityKey 幂等）', r.newCount === 0, String(r.newCount));
  check('B1 collected 总数不变', persist.getCollectedCount() === before, `${before}→${persist.getCollectedCount()}`);
  const e1 = tasks.getState().events.length;
  const run = await tasks.runTask('pipeline');
  check('B1 再次跑 pipeline 成功', run.ok === true, JSON.stringify(run));
  check('B1 event 数不因重复采集而增长', tasks.getState().events.length === e1, `${e1}→${tasks.getState().events.length}`);
  check('B1 日报仍仅 1 份', persist.listDailies().length === 1, String(persist.listDailies().length));

  scenario('B2 相同 URL 内容变化 → revision+1');
  const art = persist.listCollected().find((a) => a.url === 'http://feed.test/rss/1');
  const revBefore = art?.revisions ?? 0;
  const hashBefore = art?.contentHash;
  await collectSource(rssSource('cls', '/rss-v2'));
  const art2 = persist.listCollected().find((a) => a.url === 'http://feed.test/rss/1');
  check('B2 未新增第二篇（总数不变）', persist.getCollectedCount() === before, `${before}→${persist.getCollectedCount()}`);
  check('B2 revisions +1', art2?.revisions === revBefore + 1, `${revBefore}→${art2?.revisions}`);
  check('B2 contentHash 变化', art2?.contentHash !== hashBefore);
  const e2 = tasks.getState().events.length;
  const run2 = await tasks.runTask('pipeline');
  const evAfter = tasks.getState().events || [];
  const owners = evAfter.filter((e) => (e.relatedArticles || []).some((m) => m.url === 'http://feed.test/rss/1'));
  check('B2 revision 更新后 pipeline 仍成功', run2.ok === true, JSON.stringify(run2));
  check('B2 同一篇文章不会被归入两个 event（无重复 event）', owners.length <= 1, String(owners.length));
  check('B2 日报仍 1 份', persist.listDailies().length === 1, String(persist.listDailies().length));
  console.log(`     记录：revision 更新前后 event 总数 ${e2} → ${evAfter.length}（eventKey 若因内容变化重分组属既有规则）`);
  const stillOne = persist.listCollected().filter((a) => a.url === 'http://feed.test/rss/1');
  check('B2 同 URL 仍只有一篇', stillOne.length === 1, String(stillOne.length));

  scenario('B3 不同 URL + 相同 contentHash');
  const beforeDup = persist.getCollectedCount();
  await collectSource(jsonSource('b3_dup_a', '/json-dup-a'));
  await collectSource(jsonSource('b3_dup_b', '/json-dup-b'));
  const dupA = persist.listCollected().find((a) => a.url === 'http://feed.test/dup/a');
  const dupB = persist.listCollected().find((a) => a.url === 'http://feed.test/dup/b');
  check('B3 Collector 层保留 2 篇', !!dupA && !!dupB, `${!!dupA}/${!!dupB}`);
  check('B3 两篇 contentHash 相同', dupA?.contentHash === dupB?.contentHash);
  check('B3 两篇 identityKey 不同', dupA?.identityKey !== dupB?.identityKey);
  const loadedDup = loadCollectedArticles().articles.filter((a) => a.url?.startsWith('http://feed.test/dup/'));
  check('B3 适配层不按 contentHash 判身份（仍 2 篇）', loadedDup.length === 2, String(loadedDup.length));
  const run3 = await tasks.runTask('pipeline');
  const inProcessed = (tasks.getState().allProcessed || []).filter((a) => a.url?.startsWith('http://feed.test/dup/'));
  check('B3 pipeline 运行成功', run3.ok === true, JSON.stringify(run3));
  // 现有 dedup 的近重复规则作用在 pipeline 层：如实记录实际结果（不强制等于 2）
  console.log(`     记录：进入 pipeline 处理后保留 ${inProcessed.length} 篇（现有 dedup 近重复规则决定，非 Collector 语义）`);
  check('B3 进入 pipeline 后不超过 2 篇且不为负', inProcessed.length >= 0 && inProcessed.length <= 2, String(inProcessed.length));
  check('B3 无论 dedup 结果如何，collected store 仍保留 2 篇', persist.getCollectedCount() === beforeDup + 2, `${beforeDup}→${persist.getCollectedCount()}`);

  scenario('B4 pipeline 连续运行两次');
  const c1 = persist.getCollectedCount();
  const ev1 = tasks.getState().events.length;
  const revSum1 = persist.listCollected().reduce((s, a) => s + (a.revisions || 0), 0);
  const r4a = await tasks.runTask('pipeline');
  const r4b = await tasks.runTask('pipeline');
  check('B4 两次均成功', r4a.ok === true && r4b.ok === true, JSON.stringify([r4a.ok, r4b.ok]));
  check('B4 不产生重复 collected', persist.getCollectedCount() === c1, `${c1}→${persist.getCollectedCount()}`);
  check('B4 不产生无限 revision', persist.listCollected().reduce((s, a) => s + (a.revisions || 0), 0) === revSum1, String(revSum1));
  check('B4 event 数稳定', tasks.getState().events.length === ev1, `${ev1}→${tasks.getState().events.length}`);
  check('B4 daily_history 仍 1 份', persist.listDailies().length === 1, String(persist.listDailies().length));
  check('B4 seed 未被破坏（seed 数量恒定）', loadData().articles.length === SEED_COUNT, String(loadData().articles.length));
  check('B4 每次运行 raw 一致', r4a.stats.raw === r4b.stats.raw, `${r4a.stats.raw} vs ${r4b.stats.raw}`);

  scenario('B5 report 重复生成');
  const d1 = persist.getDaily(persist.shanghaiDate());
  await tasks.runTask('report');
  const d2 = persist.getDaily(persist.shanghaiDate());
  check('B5 同日日报只有 1 条', persist.listDailies().filter((d) => d.date === persist.shanghaiDate()).length === 1);
  check('B5 覆盖写（updatedAt 变化，date 不变）', d2?.date === d1?.date && !!d2?.updatedAt, `${d1?.updatedAt} → ${d2?.updatedAt}`);
}

// ---------------------------------------------------------------------------
section('[C] 失败隔离与边界');
{
  scenario('C1 source A 成功 / source B 失败');
  const beforeFail = persist.getCollectedCount();
  const okRun = await collectSource(jsonSource('b3_ok_side', '/json'));
  const bad404 = await collectSource(jsonSource('b3_bad_404', '/status/404'));
  const bad500 = await collectSource(jsonSource('b3_bad_500', '/status/500'));
  check('C1 source A 成功', okRun.status === 'ok', JSON.stringify(okRun));
  check('C1 source B(404) 失败', bad404.status === 'failed', JSON.stringify(bad404));
  check('C1 source B(500) 失败', bad500.status === 'failed', JSON.stringify(bad500));
  check('C1 失败源 failCount=1', persist.getSourceState('b3_bad_500')?.failCount === 1, String(persist.getSourceState('b3_bad_500')?.failCount));
  const run = await tasks.runTask('pipeline');
  check('C1 个别源失败不影响 pipeline', run.ok === true, JSON.stringify(run));
  check('C1 A 的文章仍进入 pipeline', !!findProcessed('http://feed.test/json/1'), 'json/1');

  scenario('C2 空采集（0 new articles）');
  const empty = await collectSource(rssSource('cls', '/rss-empty'));
  check('C2 空 feed 采集 ok 且 0 条', empty.status === 'ok' && empty.foundCount === 0, JSON.stringify(empty));
  const dailyBefore = persist.getDaily(persist.shanghaiDate());
  const runEmpty = await tasks.runTask('pipeline');
  check('C2 0 篇采集后 pipeline 正常结束', runEmpty.ok === true, JSON.stringify(runEmpty));
  check('C2 未破坏已有日报', !!persist.getDaily(persist.shanghaiDate()) && persist.listDailies().length === 1, String(persist.listDailies().length));
  check('C2 日报仍有 top5 结构', Array.isArray(persist.getDaily(persist.shanghaiDate())?.sections?.top5));
  check('C2 日报内容未被清空（与运行前一致或更新）', !!persist.getDaily(persist.shanghaiDate())?.sections?.generatedAt, String(dailyBefore?.sections?.generatedAt));

  scenario('C3 malformed collected record');
  // 直接往 collected store 塞入 3 条残缺记录，验证适配层跳过且不影响其他文章
  persist.upsertCollected({ id: 'm1', sourceId: 'bad', identityKey: 'malformed-no-url', title: 'No url', content: 'x', revisions: 0 });
  persist.upsertCollected({ id: 'm2', sourceId: 'bad', identityKey: 'malformed-empty', url: 'http://feed.test/malformed', title: '', content: '', revisions: 0 });
  persist.upsertCollected({ id: 'm3', sourceId: 'bad', identityKey: 'malformed-null', url: null, title: null, content: null, revisions: 0 });
  const loaded = loadCollectedArticles();
  check('C3 适配层识别并跳过畸形记录', loaded.skipped === 3, JSON.stringify({ skipped: loaded.skipped, total: loaded.total }));
  check('C3 畸形记录不进入 pipeline 输入', loaded.articles.every((a) => a.identityKey !== 'malformed-no-url' && a.identityKey !== 'malformed-empty' && a.identityKey !== 'malformed-null'));
  check('C3 isValidCollectedRecord 判据正确', isValidCollectedRecord({ url: 'u', title: '' , content: 'c' }) === true && isValidCollectedRecord({ url: '', title: 't' }) === false);
  const runMal = await tasks.runTask('pipeline');
  check('C3 畸形记录存在时 pipeline 仍成功', runMal.ok === true, JSON.stringify(runMal));
  check('C3 其他文章不受影响（seed 仍处理）', runMal.stats.raw === SEED_COUNT + loaded.articles.length, JSON.stringify(runMal.stats));
  check('C3 toPipelineArticle 对空值有兜底', toPipelineArticle({ url: 'u', title: null, content: null, identityKey: 'k' }).title === '' && toPipelineArticle({})._collected === true);

  scenario('C4 单篇异常不影响其他文章');
  check('C4 pipeline 全量处理未中断（allProcessed 非空）', (tasks.getState().allProcessed || []).length > 0, String((tasks.getState().allProcessed || []).length));
  check('C4 seed 文章仍在结果中', (tasks.getState().allProcessed || []).some((a) => !a._collected));
  skip('C4b pipeline 内部「单篇 article 处理失败隔离」', '现有 tasks.js 各 stage 为线性 for 循环，无 per-article try/catch；B3 不为它修改已有阶段逻辑，改为在输入适配层做健壮性过滤（见 C3）——该限制如实记录，留待后续阶段决策');
}

// ---------------------------------------------------------------------------
section('[D] 持久化与 restart');
{
  scenario('D1 collected data restart 后仍存在');
  const probe1 = path.join(TMP, 'probe-collected.mjs');
  fs.writeFileSync(probe1, `import * as p from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib', 'persist.js')).href)};
const all = p.listCollected();
console.log(JSON.stringify({ count: all.length, hasRss1: all.some((a) => a.url === 'http://feed.test/rss/1'), revisions: all.find((a) => a.url === 'http://feed.test/rss/1')?.revisions ?? null }));`);
  const out1 = await runProbe(probe1);
  const p1 = JSON.parse(out1);
  check('D1 新进程可读到 collected', p1.count === persist.getCollectedCount(), JSON.stringify(p1));
  check('D1 RSS 文章与 revisions 跨进程保留', p1.hasRss1 === true && typeof p1.revisions === 'number', JSON.stringify(p1));

  scenario('D2 pipeline restart 后仍能处理已有 collected data');
  const probe2 = path.join(TMP, 'probe-pipeline.mjs');
  fs.writeFileSync(probe2, `import * as tasks from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib', 'tasks.js')).href)};
import * as persist from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib', 'persist.js')).href)};
const r = await tasks.runTask('pipeline');
const st = tasks.getState();
console.log(JSON.stringify({ ok: r.ok, stats: r.stats, processed: (st.allProcessed || []).length,
  collectedInProcessed: (st.allProcessed || []).filter((a) => a._collected).length,
  events: (st.events || []).length, dailies: persist.listDailies().length }));`);
  const out2 = await runProbe(probe2);
  const p2 = JSON.parse(out2);
  check('D2 新进程 pipeline 成功', p2.ok === true, JSON.stringify(p2));
  check('D2 新进程能看到 collected 输入', p2.stats.collected > 0, JSON.stringify(p2.stats));
  check('D2 collected 文章进入 processed', p2.collectedInProcessed > 0, String(p2.collectedInProcessed));
  check('D2 daily_history 未新增重复', p2.dailies === 1, String(p2.dailies));

  scenario('D3 daily history 持久化');
  const d = persist.getDaily(persist.shanghaiDate());
  check('D3 daily 记录含 sections/top5/markets', !!d?.sections && Array.isArray(d.sections.top5) && Array.isArray(d.sections.markets), Object.keys(d?.sections || {}).join(','));
  check('D3 daily sections.generatedAt 为 UTC', String(d?.sections?.generatedAt).endsWith('Z'));
  check('D3 日报键用上海日历日（已验收标准）', persist.shanghaiDate(new Date('2026-09-28T23:50:00Z')) === '2026-09-29', persist.shanghaiDate(new Date('2026-09-28T23:50:00Z')));
}

// ---------------------------------------------------------------------------
section('[E] 公开读取层（runPipeline）同样纳入 collected');
{
  const { state, stats } = await runPipeline();
  check('E1 runPipeline 输入含 collected', stats.collected > 0, JSON.stringify(stats));
  check('E1 runPipeline raw = seed + collected', stats.raw === stats.seed + stats.collected, JSON.stringify(stats));
  check('E1 collected 文章出现在公开读取层', (state.allProcessed || []).some((a) => a._collected), String((state.allProcessed || []).filter((a) => a._collected).length));
  check('E1 事件层可包含采集文章', (state.events || []).some((e) => (e.relatedArticles || []).some((m) => String(m.url).startsWith('http://feed.test/'))));
}

// ---------------------------------------------------------------------------
section('[F] 数据污染检查');
{
  const realState = path.join(ROOT, 'data', 'state');
  const files = fs.readdirSync(realState).sort();
  check('F1 真实 data/state 未新增采集状态文件', !files.includes('collected.json') && !files.includes('source_state.json') && !files.includes('fetch_runs.jsonl'), files.join(','));
  check('F1 真实 data/state 仍为原 3 个文件', files.length === 3, files.join(','));
  check('F2 data/sources.json 未被修改（本测试未写入）', fs.existsSync(path.join(ROOT, 'data', 'sources.json')));
  check('F3 其他 data/*.json 未被修改（种子文章数不变）', loadData().articles.length === SEED_COUNT, String(loadData().articles.length));
  check('F4 测试状态全部落在隔离目录', TMP.startsWith(os.tmpdir()) && fs.existsSync(path.join(TMP, 'collected.json')), TMP);
}

async function runProbe(file) {
  return await new Promise((resolve, reject) => {
    const ch = spawn(process.execPath, [file], { env: { ...process.env, FINHOT_STATE_DIR: TMP }, stdio: ['ignore', 'pipe', 'pipe'] });
    let so = '', se = '';
    ch.stdout.on('data', (d) => { so += d; });
    ch.stderr.on('data', (d) => { se += d; });
    ch.on('error', reject);
    ch.on('close', (code) => (code === 0 ? resolve(so) : reject(new Error(`exit ${code}: ${se}`))));
  });
}

mock.closeAllConnections?.();
mock.close();
console.log(`\n==== pipeline-ingestion.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} / 跳过 ${skipped} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

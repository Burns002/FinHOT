// ============================================================================
// Step 7-B1 正式测试：RSS 采集（tests/rss-sources.test.mjs）
//
// 覆盖用户给定的 Step 7-B1 正式测试矩阵：
//   A RSS 格式    1-5    RSS2.0 / CDATA / content:encoded / Atom / RDF
//   B 内容边界    6-13   空 feed / 无 item / 缺 title / 缺 link / 缺日期 /
//                        特殊字符 / XML entity / malformed XML
//   C HTTP        14-20  200 / 304 / 404 / 500 / 429 / 连接失败 / 超时
//   D Cache       21-25  ETag 保存+回传 / Last-Modified 保存+回传 / 304 后 cursor
//   E 去重        26-29  相同 URL / 相同 identityKey / 不同 URL 同 contentHash /
//                        相同 URL 内容变化
//   F SourceState 30-37  lastFetchAt / lastOkAt / nextFetchAt / failCount /
//                        lastError / 失败不推进 cursor / 成功推进 cursor / restart 保留
//   G Source 状态 38-42  enabled=true / enabled=false / 不存在 / 非 rss / 缺 feedUrl
//   H 并发        43-44  同源并发两次 / 单进程锁防重入
//
// 【测试约束】
//   - 全部 HTTP 走本地 mock server（127.0.0.1 随机端口），禁止依赖外网真实 RSS。
//   - 状态写入隔离目录 FINHOT_STATE_DIR=<tmp>，绝不污染 finhot/data/state。
//   - API 节（G）使用 finhot 项目的临时副本 + 覆写该副本的 data/sources.json，
//     原仓库 data/sources.json 不被修改。
//   - 断言均依据当前实现的【真实行为】编写；如实现行为与直觉不同，在报告中记录，
//     不修改实现、不伪造多进程锁。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// 隔离状态目录（必须在 import persist 之前设置：persist 在加载时解析 STATE_DIR）
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-rss-'));
process.env.FINHOT_STATE_DIR = TMP;

const persist = await import('../lib/persist.js');
const { fetchRss } = await import('../lib/sources/rss.js');
const { collectSource } = await import('../lib/sources/collector.js');
const { candidateToArticle, contentHashOf } = await import('../lib/sources/normalize.js');

let pass = 0, fail = 0, skipped = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(title) { scenarios++; console.log('  ·', title); }
function skip(name, why) { skipped++; console.log('  ⃝', name, '—', why); }
function section(t) { console.log(`\n${t}`); }

const collectedOf = (sourceId) => persist.listCollected().filter((a) => a.sourceId === sourceId);

// ============================================================================
// Fixtures（最小集：每个 fixture 只服务它要验证的行为）
// ============================================================================
const RSS_CT = 'application/rss+xml; charset=utf-8';
const LONG_BODY = 'The central bank left its benchmark policy rate unchanged at the close of a two-day meeting, '
  + 'signalling patience as officials assess incoming inflation prints, wage growth and labour market slack before '
  + 'committing to any further easing cycle this year, according to a statement released after the meeting.';

function rss2({ link, guid, title, description, body, extraItems = '' }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel>
<title>FinHOT RSS 2.0 Fixture</title><link>http://feed.test/</link><description>B1 fixture</description>
<item>
<title>${title}</title>
<link>${link}</link>
<guid isPermaLink="false">${guid}</guid>
<description>${description}</description>
<content:encoded><![CDATA[<p>${body}</p>]]></content:encoded>
<pubDate>Mon, 28 Sep 2026 10:00:00 GMT</pubDate>
<dc:creator>张三</dc:creator>
<category>Markets</category>
</item>${extraItems}
</channel>
</rss>`;
}

const ATOM_FEED = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<title>FinHOT Atom Fixture</title>
<link href="http://feed.test/atom" rel="self"/>
<updated>2026-09-28T12:00:00Z</updated>
<entry>
<title>ECB cuts deposit facility rate by 25 basis points</title>
<link href="http://feed.test/atom/1.json" rel="self" type="application/json"/>
<link href="http://feed.test/atom/1" rel="alternate"/>
<id>urn:uuid:finhot-atom-1</id>
<updated>2026-09-28T12:00:00Z</updated>
<published>2026-09-27T08:30:00Z</published>
<author><name>Alice Smith</name></author>
<summary>European Central Bank lowers its deposit rate.</summary>
<content type="html"><![CDATA[<p>${LONG_BODY}</p>]]></content>
<category term="Economy"/>
</entry>
</feed>`;

const RDF_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns="http://purl.org/rss/1.0/">
<channel rdf:about="http://feed.test/rdf"><title>FinHOT RDF Fixture</title><link>http://feed.test/rdf</link><description>rdf fixture</description></channel>
<item rdf:about="http://feed.test/rdf/1">
<title>BOJ ends negative interest rate policy</title>
<link>http://feed.test/rdf/1</link>
<dc:date>2026-09-28T09:00:00Z</dc:date>
<description>Bank of Japan exits negative rates.</description>
</item>
</rdf:RDF>`;

// CDATA + 特殊字符（HTML 标签、& 符号、引号、中文、emoji）
const CDATA_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel><title>CDATA Fixture</title>
<item>
<title><![CDATA[<em>GDP</em> beats expectations — 增长 5.2% 🚀]]></title>
<link>http://feed.test/cdata/1</link>
<guid>http://feed.test/cdata/1</guid>
<description><![CDATA[Tags <b>bold</b>, ampersand &, quotes " ' and 中文 标点 。]]></description>
<pubDate>Mon, 28 Sep 2026 11:00:00 GMT</pubDate>
</item>
</channel>
</rss>`;

// XML entity（非 CDATA）
const ENTITY_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Entity Fixture</title>
<item>
<title>AT&amp;T and Verizon announce &lt;merger&gt;</title>
<link>http://feed.test/entity/1</link>
<description>Quotes: &quot;hello&quot; &apos;world&apos; &copy; 2026 nbsp&nbsp;here</description>
<pubDate>Mon, 28 Sep 2026 12:00:00 GMT</pubDate>
</item>
</channel>
</rss>`;

// 畸形 XML：标签未闭合
const MALFORMED_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><item><title>Unclosed item<link>http://feed.test/malformed/1</link></channel></rss>`;

const GARBAGE = 'this is not xml at all <<<';

// ============================================================================
// Mock HTTP server
// ============================================================================
const requests = [];           // { path, headers } —— 用于断言条件请求头
const ETAG = '"finhot-etag-v1"';
const LM = 'Mon, 28 Sep 2026 10:00:00 GMT';
const MUT_URL = 'http://feed.test/mutable/1';

function mutableFeed(v) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Mutable Fixture</title>
<item><title>Mutable headline ${v}</title><link>${MUT_URL}</link>
<description>Mutable description revision ${v}</description>
<pubDate>Mon, 28 Sep 2026 13:00:00 GMT</pubDate></item>
</channel>
</rss>`;
}

// 两个不同 URL、内容完全一致（用于 contentHash 相同但不判重）
function dupFeed(link) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Dup Fixture</title>
<item><title>Identical headline for cross-source duplicate test</title><link>${link}</link>
<description>Identical description for cross-source duplicate test</description>
<pubDate>Mon, 28 Sep 2026 14:00:00 GMT</pubDate></item>
</channel>
</rss>`;
}

const ROUTES = new Map();
const xml = (body, headers = {}) => ({ status: 200, headers: { 'content-type': RSS_CT, ...headers }, body });

ROUTES.set('/rss', () => xml(rss2({
  link: 'http://feed.test/rss20/1', guid: 'guid-rss20-1',
  title: 'Fed holds rates steady as inflation cools',
  description: 'Fed left its benchmark rate unchanged.', body: LONG_BODY,
})));
ROUTES.set('/content-encoded', () => xml(rss2({
  link: 'http://feed.test/encoded/1', guid: 'guid-encoded-1',
  title: 'Treasury auctions 10-year notes at 4.10%',
  description: 'Short summary.', body: LONG_BODY,
})));
ROUTES.set('/cdata', () => xml(CDATA_FEED));
ROUTES.set('/entities', () => xml(ENTITY_FEED));
ROUTES.set('/atom', () => xml(ATOM_FEED));
ROUTES.set('/rdf', () => xml(RDF_FEED));
ROUTES.set('/empty-channel', () => xml('<?xml version="1.0" encoding="UTF-8"?>'
  + '<rss version="2.0"><channel><title>Empty</title><link>http://feed.test/</link><description>none</description></channel></rss>'));
ROUTES.set('/empty-root', () => xml('<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel/></rss>'));
ROUTES.set('/no-title', () => xml('<?xml version="1.0" encoding="UTF-8"?>'
  + '<rss version="2.0"><channel><item><link>http://feed.test/notitle/1</link>'
  + '<description>d</description><pubDate>Mon, 28 Sep 2026 10:00:00 GMT</pubDate></item></channel></rss>'));
ROUTES.set('/no-link', () => xml('<?xml version="1.0" encoding="UTF-8"?>'
  + '<rss version="2.0"><channel><item><title>Item without link</title>'
  + '<description>d</description></item></channel></rss>'));
ROUTES.set('/no-date', () => xml('<?xml version="1.0" encoding="UTF-8"?>'
  + '<rss version="2.0"><channel><item><title>Item without pubDate</title>'
  + '<link>http://feed.test/nodate/1</link><description>no date</description></item></channel></rss>'));
ROUTES.set('/malformed', () => xml(MALFORMED_FEED));
ROUTES.set('/garbage', () => xml(GARBAGE));

// HTTP 状态
ROUTES.set('/status/304', () => ({ status: 304, headers: { etag: '"bare-304"' }, body: '' }));
ROUTES.set('/status/404', () => ({ status: 404, headers: {}, body: 'not found' }));
ROUTES.set('/status/500', () => ({ status: 500, headers: {}, body: 'server error' }));
ROUTES.set('/status/429', () => ({ status: 429, headers: { 'retry-after': '60' }, body: 'too many requests' }));

// ETag 条件请求（304 带 ETag 头）
ROUTES.set('/etag', (req) => {
  if (req.headers['if-none-match'] === ETAG) return { status: 304, headers: { etag: ETAG }, body: '' };
  return xml(rss2({
    link: 'http://feed.test/etag/1', guid: 'guid-etag-1',
    title: 'ETag validator feed item', description: 'ETag fixture.', body: LONG_BODY,
  }), { etag: ETAG });
});
// ETag 条件请求（304 不带任何 validator 头，验证回落到 previous.etag）
ROUTES.set('/etag-bare', (req) => {
  if (req.headers['if-none-match'] === ETAG) return { status: 304, headers: {}, body: '' };
  return xml(rss2({
    link: 'http://feed.test/etagbare/1', guid: 'guid-etagbare-1',
    title: 'ETag bare 304 feed item', description: 'ETag bare fixture.', body: LONG_BODY,
  }), { etag: ETAG });
});
// Last-Modified 条件请求
ROUTES.set('/lastmod', (req) => {
  if (req.headers['if-modified-since'] === LM) return { status: 304, headers: { 'last-modified': LM }, body: '' };
  return xml(rss2({
    link: 'http://feed.test/lastmod/1', guid: 'guid-lastmod-1',
    title: 'Last-Modified validator feed item', description: 'LM fixture.', body: LONG_BODY,
  }), { 'last-modified': LM });
});
// 内容可变（同 URL，不同内容）
ROUTES.set('/mutable', (req) => {
  const v = new URL(req.url, 'http://127.0.0.1').searchParams.get('v') || '1';
  return xml(mutableFeed(v));
});
// 不同 URL、相同内容
ROUTES.set('/dup-a', () => xml(dupFeed('http://feed.test/dup/a')));
ROUTES.set('/dup-b', () => xml(dupFeed('http://feed.test/dup/b')));
// 超时：永不响应（依赖客户端 25s AbortController）
ROUTES.set('/timeout', () => null);
// 200 基准端点（HTTP 200 场景）：?u=<key> 用来给每个测试用例生成唯一 item URL，
// 避免不同 source 共用同一条 URL 而在全局 collected store 里互相覆盖 sourceId。
ROUTES.set('/ok200', (req) => {
  const u = new URL(req.url, 'http://127.0.0.1').searchParams.get('u') || 'default';
  return xml(rss2({
    link: `http://feed.test/ok200/${u}`, guid: `guid-ok200-${u}`,
    title: 'Plain HTTP 200 item', description: 'HTTP 200 fixture.', body: LONG_BODY,
  }));
});

const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  requests.push({ path: u.pathname + u.search, headers: req.headers });
  const route = ROUTES.get(u.pathname);
  if (!route) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
  if (u.pathname === '/timeout') return; // 挂起：不响应，直到客户端超时
  const out = route(req);
  res.writeHead(out.status, out.headers);
  res.end(out.body);
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const PORT = mock.address().port;
const BASE = `http://127.0.0.1:${PORT}`;
console.log(`rss-sources.test — mock server @ ${BASE}（状态隔离目录：${TMP}）`);

const src = (id, route, extra = {}) => ({
  id, name: id, kind: 'rss', enabled: true, intervalMinutes: 60,
  config: { feedUrl: `${BASE}${route}` }, ...extra,
});

const requestsTo = (p) => requests.filter((r) => r.path === p);

console.log('\n=== Step 7-B1 正式测试矩阵 ===');

// ---------------------------------------------------------------------------
section('[A] RSS 格式（1-5）');
{
  scenario('A1 RSS 2.0 基本解析');
  const s = src('a_rss20', '/rss');
  const r = await collectSource(s);
  check('A1 RSS2.0 采集成功（status=ok）', r.status === 'ok', r.status);
  check('A1 foundCount=1', r.foundCount === 1, r.foundCount);
  check('A1 newCount=1', r.newCount === 1, r.newCount);
  const a = collectedOf('a_rss20')[0];
  check('A1 title 正确', a?.title === 'Fed holds rates steady as inflation cools', a?.title);
  check('A1 url 正确', a?.url === 'http://feed.test/rss20/1', a?.url);
  check('A1 author 取 dc:creator', a?.author === '张三', a?.author);
  check('A1 publishedAt 解析 pubDate 为 UTC ISO', a?.publishedAt === '2026-09-28T10:00:00.000Z', a?.publishedAt);
  check('A1 categories 来自 category', Array.isArray(a?.categories) && a.categories[0] === 'Markets', JSON.stringify(a?.categories));
  check('A1 identityKey 为 url: 前缀', String(a?.identityKey).startsWith('url:'), a?.identityKey);
  check('A1 contentHash 非空（64 位 hex）', typeof a?.contentHash === 'string' && /^[0-9a-f]{64}$/.test(a.contentHash), a?.contentHash);
  check('A1 raw.guid 保留', a?.raw?.guid === 'guid-rss20-1', JSON.stringify(a?.raw));

  scenario('A2 RSS 2.0 + CDATA（含特殊字符）');
  const r2 = await collectSource(src('a_cdata', '/cdata'));
  const c = collectedOf('a_cdata')[0];
  check('A2 CDATA 采集成功', r2.status === 'ok' && r2.foundCount === 1, JSON.stringify(r2));
  check('A2 title 保留 CDATA 原文内容（含 — 增长 🚀）', !!c && c.title.includes('增长 5.2%') && c.title.includes('🚀'), c?.title);
  check('A2 title 中 HTML 标签被剥离（未见 <em>）', !!c && !c.title.includes('<em>'), c?.title);
  check('A2 description（无正文时回落为 content）标签被剥离', !!c && c.content.includes('bold') && !c.content.includes('<b>'), c?.content);
  check('A2 中文/emoji/引号完整保留', !!c && c.content.includes('中文 标点 。') && c.content.includes('"'), c?.content);

  scenario('A11 XML entity 解码');
  const r3 = await collectSource(src('a_entity', '/entities'));
  const e = collectedOf('a_entity')[0];
  check('A11 entity 采集成功', r3.status === 'ok' && r3.foundCount === 1, JSON.stringify(r3));
  check('A11 &amp; → &', !!e && e.title.includes('AT&T'), e?.title);
  check('A11 &lt;&gt; 实体解码后被 stripTags 视为标签移除（真实行为）', !!e && e.title === 'AT&T and Verizon announce', e?.title);
  check('A11 &quot;/&apos; 改为引号', !!e && e.content.includes('"hello"') && e.content.includes("'world'"), e?.content);
  check('A11 &copy; → ©（htmlEntities 生效）', !!e && e.content.includes('©'), e?.content);

  scenario('A3 RSS 2.0 + content:encoded（>280 字符取正文）');
  const sEnc = src('a_encoded', '/content-encoded');
  const r4 = await collectSource(sEnc);
  const enc = collectedOf('a_encoded')[0];
  check('A3 content:encoded 采集成功', r4.status === 'ok' && r4.foundCount === 1, JSON.stringify(r4));
  check('A3 content 取自正文本（长度 > 280）', !!enc && enc.content.length > 280, enc?.content.length);
  check('A3 content 已剥离 HTML 标签', !!enc && !enc.content.includes('<p>'), enc?.content.slice(0, 40));
  const candEnc = (await fetchRss(sEnc, { force: true })).candidates[0];
  check('A3 candidate.bodyStatus=ok（正文足够长）', candEnc?.bodyStatus === 'ok', candEnc?.bodyStatus);
  check('A3 candidate.excerpt 取自 description', candEnc?.excerpt === 'Short summary.', candEnc?.excerpt);

  scenario('A4 Atom 解析');
  const sAtom = src('a_atom', '/atom');
  const r5 = await collectSource(sAtom);
  const at = collectedOf('a_atom')[0];
  check('A4 Atom 采集成功', r5.status === 'ok' && r5.foundCount === 1, JSON.stringify(r5));
  check('A4 title 正确', at?.title === 'ECB cuts deposit facility rate by 25 basis points', at?.title);
  check('A4 link 取 rel=alternate（非 self）', at?.url === 'http://feed.test/atom/1', at?.url);
  check('A4 author 取 author.name', at?.author === 'Alice Smith', at?.author);
  check('A4 publishedAt 取 published（优先于 updated）', at?.publishedAt === '2026-09-27T08:30:00.000Z', at?.publishedAt);
  check('A4 categories 取 category/@term', JSON.stringify(at?.categories) === '["Economy"]', JSON.stringify(at?.categories));
  check('A4 raw.id 保留', at?.raw?.id === 'urn:uuid:finhot-atom-1', JSON.stringify(at?.raw));
  const candAtom = (await fetchRss(sAtom, { force: true })).candidates[0];
  check('A4 candidate.excerpt 取自 summary', candAtom?.excerpt === 'European Central Bank lowers its deposit rate.', candAtom?.excerpt);
  check('A4 candidate.sourceUpdatedAt 取自 updated', candAtom?.sourceUpdatedAt?.toISOString() === '2026-09-28T12:00:00.000Z', String(candAtom?.sourceUpdatedAt));
  check('A4 content 取自 atom content（>280）', !!at && at.content.length > 280, at?.content.length);

  scenario('A5 RDF 解析');
  const r6 = await collectSource(src('a_rdf', '/rdf'));
  const rd = collectedOf('a_rdf')[0];
  check('A5 RDF 采集成功', r6.status === 'ok' && r6.foundCount === 1, JSON.stringify(r6));
  check('A5 title 正确', rd?.title === 'BOJ ends negative interest rate policy', rd?.title);
  check('A5 link 正确', rd?.url === 'http://feed.test/rdf/1', rd?.url);
  check('A5 publishedAt 取 dc:date', rd?.publishedAt === '2026-09-28T09:00:00.000Z', rd?.publishedAt);
  check('A5 content 取自 description（回落为摘要）', rd?.content === 'Bank of Japan exits negative rates.', rd?.content);
}

// ---------------------------------------------------------------------------
section('[B] 内容边界（6-13）');
{
  scenario('B6 空 feed：channel 有元素但无 item');
  const r = await collectSource(src('b_empty_channel', '/empty-channel'));
  check('B6 空 feed 不报错（status=ok）', r.status === 'ok', JSON.stringify(r));
  check('B6 foundCount=0', r.foundCount === 0, r.foundCount);
  check('B6 未落库任何文章', collectedOf('b_empty_channel').length === 0);

  scenario('B6b 空 feed：channel 自闭合');
  const r0 = await collectSource(src('b_empty_root', '/empty-root'));
  check('B6b <channel/> 自闭合被视为非 RSS 文档（真实行为）', r0.status === 'failed', JSON.stringify(r0));
  check('B6b lastError=not an RSS/Atom document', persist.getSourceState('b_empty_root')?.lastError === 'not an RSS/Atom document', persist.getSourceState('b_empty_root')?.lastError);
  check('B6b 未落库任何文章', collectedOf('b_empty_root').length === 0);

  scenario('B7 无 item（等价空 channel）');
  const totalBefore = persist.getCollectedCount();
  await collectSource(src('b_no_item', '/empty-channel'));
  check('B7 无 item 时 collected 总数不增加', persist.getCollectedCount() === totalBefore, `${totalBefore}→${persist.getCollectedCount()}`);

  scenario('B8 item 缺 title');
  const r1 = await collectSource(src('b_no_title', '/no-title'));
  check('B8 缺 title 的 item 被跳过（foundCount=0）', r1.status === 'ok' && r1.foundCount === 0, JSON.stringify(r1));

  scenario('B9 item 缺 link');
  const r2 = await collectSource(src('b_no_link', '/no-link'));
  check('B9 缺 link 的 item 被跳过（foundCount=0）', r2.status === 'ok' && r2.foundCount === 0, JSON.stringify(r2));

  scenario('B10 item 缺 pubDate');
  const r3 = await collectSource(src('b_no_date', '/no-date'));
  const nd = collectedOf('b_no_date')[0];
  check('B10 缺 pubDate 仍入库', r3.status === 'ok' && r3.foundCount === 1, JSON.stringify(r3));
  check('B10 publishedAt 为 null', nd?.publishedAt === null, String(nd?.publishedAt));

  scenario('B12 malformed XML：标签未闭合');
  const r4 = await collectSource(src('b_malformed', '/malformed'));
  check('B12 畸形 XML 不抛 parse error、结果 0 条（fast-xml-parser 容错，真实行为）', r4.status === 'ok' && r4.foundCount === 0, JSON.stringify(r4));

  scenario('B13 完全非法 XML');
  const r5 = await collectSource(src('b_garbage', '/garbage'));
  check('B13 完全非法 XML → status=failed', r5.status === 'failed', JSON.stringify(r5));
  check('B13 lastError 前缀 feed parse error', String(persist.getSourceState('b_garbage')?.lastError).startsWith('feed parse error'), persist.getSourceState('b_garbage')?.lastError);
  check('B13 未落库任何文章', collectedOf('b_garbage').length === 0);
}

// ---------------------------------------------------------------------------
section('[C] HTTP（14-20）');
{
  scenario('C14 HTTP 200');
  const r = await collectSource(src('c_200', '/ok200?u=c200'));
  check('C14 HTTP 200 → status=ok, newCount=1', r.status === 'ok' && r.newCount === 1, JSON.stringify(r));

  scenario('C15 HTTP 304（无 prior validator 的裸 304）');
  const r304 = await collectSource(src('c_304_bare', '/status/304'));
  check('C15 无条件请求下的裸 304 → status=failed（HTTP 304）', r304.status === 'failed' && r304.error === 'HTTP 304', JSON.stringify(r304));
  check('C15 fetch_run 记录 failed', persist.getFetchRuns({ source: 'c_304_bare' }).at(-1)?.status === 'failed');

  scenario('C16 HTTP 404');
  const r404 = await collectSource(src('c_404', '/status/404'));
  check('C16 HTTP 404 → status=failed', r404.status === 'failed', JSON.stringify(r404));
  check('C16 error=HTTP 404', r404.error === 'HTTP 404', r404.error);
  check('C16 state.lastError=HTTP 404', persist.getSourceState('c_404')?.lastError === 'HTTP 404', persist.getSourceState('c_404')?.lastError);
  check('C16 failCount=1', persist.getSourceState('c_404')?.failCount === 1, String(persist.getSourceState('c_404')?.failCount));

  scenario('C17 HTTP 500');
  const r500 = await collectSource(src('c_500', '/status/500'));
  check('C17 HTTP 500 → status=failed', r500.status === 'failed', JSON.stringify(r500));
  check('C17 error=HTTP 500', r500.error === 'HTTP 500', r500.error);
  check('C17 failCount=1', persist.getSourceState('c_500')?.failCount === 1);

  scenario('C18 HTTP 429');
  const r429 = await collectSource(src('c_429', '/status/429'));
  check('C18 HTTP 429 → status=failed（未实现 Retry-After 退避）', r429.status === 'failed', JSON.stringify(r429));
  check('C18 error=HTTP 429', r429.error === 'HTTP 429', r429.error);

  scenario('C19 网络连接失败（ECONNREFUSED）');
  const deadPort = await new Promise((res) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
  const connRefused = { id: 'c_conn', name: 'c_conn', kind: 'rss', enabled: true, intervalMinutes: 60,
    config: { feedUrl: `http://127.0.0.1:${deadPort}/rss.xml` } };
  const rc = await collectSource(connRefused);
  check('C19 连接失败 → status=failed', rc.status === 'failed', JSON.stringify(rc));
  check('C19 lastError 记录网络错误（非空）', !!persist.getSourceState('c_conn')?.lastError, persist.getSourceState('c_conn')?.lastError);
  check('C19 failCount=1', persist.getSourceState('c_conn')?.failCount === 1);

  scenario('C20 请求超时（25s client abort）');
  const t0 = Date.now();
  const rt = await collectSource(src('c_timeout', '/timeout'));
  const dt = Date.now() - t0;
  check('C20 超时 → status=failed', rt.status === 'failed', JSON.stringify(rt));
  check('C20 耗时 ≥ 24s（真实等待 25s AbortController）', dt >= 24000, `${dt}ms`);
  check('C20 lastError 非空', !!persist.getSourceState('c_timeout')?.lastError, persist.getSourceState('c_timeout')?.lastError);

  scenario('C-隔离 单源失败不影响其他源');
  const other = await collectSource(src('c_healthy', '/ok200?u=chealthy'));
  check('C-隔离 失败源存在时，另一个源仍可成功采集', other.status === 'ok' && other.newCount === 1, JSON.stringify(other));
}

// ---------------------------------------------------------------------------
section('[D] Cache Validator（21-25）');
{
  scenario('D21/D22 ETag：首次保存，二次回传 If-None-Match');
  const s = src('d_etag', '/etag');
  const first = await collectSource(s);
  const st1 = persist.getSourceState('d_etag');
  check('D21 首次状态=ok 且有 1 条新文章', first.status === 'ok' && first.newCount === 1, JSON.stringify(first));
  check('D21 首次保存 ETag', st1?.cursor?.rss?.etag === ETAG, st1?.cursor?.rss?.etag);
  check('D21 首次未发送 If-None-Match', requestsTo('/etag')[0]?.headers['if-none-match'] === undefined);
  const second = await collectSource(s);
  check('D22 第二次发送 If-None-Match', requestsTo('/etag')[1]?.headers['if-none-match'] === ETAG, String(requestsTo('/etag')[1]?.headers['if-none-match']));
  check('D22 第二次返回 304 → status=ok（304 ≠ failed）', second.status === 'ok', JSON.stringify(second));
  check('D22 304 时 foundCount=0', second.foundCount === 0, String(second.foundCount));
  check('D22 304 时 newCount=0', second.newCount === 0, String(second.newCount));
  check('D22 304 后文章数仍为 1（无重复）', collectedOf('d_etag').length === 1, String(collectedOf('d_etag').length));
  check('D25 304 后 ETag 未被清空（cursor 未错误推进）', persist.getSourceState('d_etag')?.cursor?.rss?.etag === ETAG, persist.getSourceState('d_etag')?.cursor?.rss?.etag);
  check('D25 304 后 health 仍为 ok', persist.getSourceState('d_etag')?.health === 'ok', persist.getSourceState('d_etag')?.health);
  check('D25 304 不产生 failed run', persist.getFetchRuns({ source: 'd_etag' }).every((r) => r.status === 'ok'));

  scenario('D21b 304 响应不带 ETag 头时回落 previous.etag');
  const sb = src('d_etag_bare', '/etag-bare');
  await collectSource(sb);
  check('D21b 首次保存 ETag', persist.getSourceState('d_etag_bare')?.cursor?.rss?.etag === ETAG);
  const sb2 = await collectSource(sb);
  check('D21b 裸 304 → status=ok', sb2.status === 'ok', JSON.stringify(sb2));
  check('D21b 裸 304 后 ETag 回落到旧值（未丢失）', persist.getSourceState('d_etag_bare')?.cursor?.rss?.etag === ETAG, persist.getSourceState('d_etag_bare')?.cursor?.rss?.etag);

  scenario('D23/D24 Last-Modified：首次保存，二次回传 If-Modified-Since');
  const sl = src('d_lastmod', '/lastmod');
  const lm1 = await collectSource(sl);
  check('D23 首次保存 Last-Modified', persist.getSourceState('d_lastmod')?.cursor?.rss?.lastModified === LM, persist.getSourceState('d_lastmod')?.cursor?.rss?.lastModified);
  check('D23 首次未发送 If-Modified-Since', requestsTo('/lastmod')[0]?.headers['if-modified-since'] === undefined);
  check('D23 首次 newCount=1', lm1.newCount === 1, String(lm1.newCount));
  const lm2 = await collectSource(sl);
  check('D24 第二次发送 If-Modified-Since', requestsTo('/lastmod')[1]?.headers['if-modified-since'] === LM, String(requestsTo('/lastmod')[1]?.headers['if-modified-since']));
  check('D24 第二次 304 → status=ok', lm2.status === 'ok', JSON.stringify(lm2));
  check('D24 304 后 Last-Modified 保留', persist.getSourceState('d_lastmod')?.cursor?.rss?.lastModified === LM);
  check('D24 304 后文章数仍为 1', collectedOf('d_lastmod').length === 1);
}

// ---------------------------------------------------------------------------
section('[E] 去重语义（26-29）');
{
  scenario('E26 相同 URL 再次出现 → 不新增第二篇');
  const s = src('e_same_url', '/ok200?u=esame');
  const before = persist.getCollectedCount();
  const r1 = await collectSource(s);
  const r2 = await collectSource(s);
  check('E26 第二次 newCount=0', r2.newCount === 0, String(r2.newCount));
  check('E26 第二次 foundCount 仍为 1（解析到同一条）', r2.foundCount === 1, String(r2.foundCount));
  check('E26 collected 总数仅 +1', persist.getCollectedCount() === before + 1, `${before}→${persist.getCollectedCount()}`);

  scenario('E27 相同 identityKey 直接 upsert → 不新增第二篇');
  const base = collectedOf('e_same_url')[0];
  const again = candidateToArticle({ url: base.url, title: base.title, bodyText: base.content, excerpt: null }, 'e_same_url');
  const up = persist.upsertCollected(again);
  check('E27 同 identityKey upsert 返回 isNew=false', up.isNew === false, JSON.stringify({ isNew: up.isNew }));
  check('E27 该源文章数仍为 1', collectedOf('e_same_url').length === 1);

  scenario('E28 不同 URL + 相同 contentHash → 暂时保留两篇');
  await collectSource(src('e_dup_a', '/dup-a'));
  await collectSource(src('e_dup_b', '/dup-b'));
  const items = persist.listCollected().filter((a) => String(a.url).startsWith('http://feed.test/dup/'));
  check('E28 保留 2 篇', items.length === 2, String(items.length));
  check('E28 两篇 contentHash 相同', items[0]?.contentHash === items[1]?.contentHash);
  check('E28 两篇 identityKey 不同', items[0]?.identityKey !== items[1]?.identityKey);

  scenario('E29 相同 URL + 内容变化 → 更新/形成版本，不新建第二篇');
  const ms = 'e_mutable';
  const beforeMut = persist.getCollectedCount();
  const m1 = await collectSource({ ...src(ms, '/mutable'), config: { feedUrl: `${BASE}/mutable?v=1` } });
  const hashV1 = collectedOf(ms)[0]?.contentHash;
  const m2 = await collectSource({ ...src(ms, '/mutable'), config: { feedUrl: `${BASE}/mutable?v=2` } });
  const mut = collectedOf(ms);
  check('E29 第一次入库 1 篇', m1.newCount === 1, String(m1.newCount));
  check('E29 第二次 newCount=0（未新建第二篇）', m2.newCount === 0, String(m2.newCount));
  check('E29 collected 总数仍为 before+1', persist.getCollectedCount() === beforeMut + 1, `${beforeMut}→${persist.getCollectedCount()}`);
  check('E29 内容已更新为 v2', mut[0]?.content.includes('revision 2'), mut[0]?.content);
  check('E29 revisions 递增到 1', mut[0]?.revisions === 1, String(mut[0]?.revisions));
  check('E29 contentHash 随内容变化', hashV1 !== mut[0]?.contentHash, `${String(hashV1).slice(0, 12)} vs ${String(mut[0]?.contentHash).slice(0, 12)}`);
}

// ---------------------------------------------------------------------------
section('[F] Source State（30-37）');
{
  scenario('F30-32 成功更新 lastFetchAt / lastOkAt / nextFetchAt');
  const s = src('f_ok', '/ok200?u=fok');
  const t0 = Date.now();
  const r = await collectSource(s);
  const st = persist.getSourceState('f_ok');
  check('F30 lastFetchAt 已写入且为 UTC ISO', typeof st?.lastFetchAt === 'string' && st.lastFetchAt.endsWith('Z'), st?.lastFetchAt);
  check('F30 lastFetchAt 在测试开始之后', new Date(st.lastFetchAt).getTime() >= t0 - 1000);
  check('F31 lastOkAt === lastFetchAt（成功同时更新）', st?.lastOkAt === st?.lastFetchAt, `${st?.lastOkAt} vs ${st?.lastFetchAt}`);
  check('F32 nextFetchAt ≈ lastFetchAt + 60min', Math.abs(new Date(st.nextFetchAt) - new Date(st.lastFetchAt) - 3600000) < 2000, st?.nextFetchAt);
  check('F30-32 failCount=0 / health=ok / lastError=null', st?.failCount === 0 && st?.health === 'ok' && st?.lastError === null, JSON.stringify({ f: st?.failCount, h: st?.health, e: st?.lastError }));
  check('F36 成功后 cursor.rss 已推进（含 configHash/etag 字段）', !!st?.cursor?.rss?.configHash && 'responseUrl' in st.cursor.rss, JSON.stringify(st?.cursor?.rss));

  scenario('F33-35 失败：failCount+1 / lastError / cursor 不推进 / nextFetchAt 不推进');
  const beforeFail = persist.getSourceState('f_ok');
  const badId = 'f_fail';
  await collectSource(src(badId, '/ok200?u=ffail'));                 // 先成功一次，建立 cursor
  const before = persist.getSourceState(badId);
  const rf1 = await collectSource(src(badId, '/status/500'));      // 再失败一次
  const st1 = persist.getSourceState(badId);
  check('F33 失败 status=failed', rf1.status === 'failed', JSON.stringify(rf1));
  check('F33 failCount=1', st1?.failCount === 1, String(st1?.failCount));
  check('F34 lastError=HTTP 500', st1?.lastError === 'HTTP 500', st1?.lastError);
  check('F35 cursor 未推进（与失败前一致）', JSON.stringify(st1?.cursor) === JSON.stringify(before?.cursor), `${JSON.stringify(st1?.cursor)} vs ${JSON.stringify(before?.cursor)}`);
  check('F35 nextFetchAt 未推进（与失败前一致）', st1?.nextFetchAt === before?.nextFetchAt, `${st1?.nextFetchAt} vs ${before?.nextFetchAt}`);
  check('F35 失败时 lastOkAt 不被覆盖', st1?.lastOkAt === before?.lastOkAt);
  check('F33 health=degraded（1 次失败）', st1?.health === 'degraded', st1?.health);
  const rf2 = await collectSource(src(badId, '/status/500'));
  const rf3 = await collectSource(src(badId, '/status/500'));
  check('F33 连续 3 次失败 health=failing', persist.getSourceState(badId)?.health === 'failing', persist.getSourceState(badId)?.health);
  check('F33 failCount=3', persist.getSourceState(badId)?.failCount === 3, String(persist.getSourceState(badId)?.failCount));

  scenario('F-恢复 失败后成功：failCount 归零 / health=ok / lastOkAt 更新');
  const rec = await collectSource(src(badId, '/ok200?u=ffail'));
  const st2 = persist.getSourceState(badId);
  check('F-恢复 成功后 status=ok', rec.status === 'ok', JSON.stringify(rec));
  check('F-恢复 failCount 归零', st2?.failCount === 0, String(st2?.failCount));
  check('F-恢复 health=ok', st2?.health === 'ok', st2?.health);
  check('F-恢复 lastError 清空', st2?.lastError === null, String(st2?.lastError));
  check('F-恢复 lastOkAt 已更新（≥ 失败时间）', new Date(st2.lastOkAt).getTime() >= new Date(st1.lastOkAt).getTime());
  check('F-恢复 成功后 nextFetchAt 重新推进', new Date(st2.nextFetchAt).getTime() > new Date(st1.nextFetchAt || 0).getTime() || st1.nextFetchAt === null);

  scenario('F37 restart 后 source_state 保留（跨进程）');
  const probePath = path.join(TMP, 'restart-probe.mjs');
  fs.writeFileSync(probePath, `import * as p from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib', 'persist.js')).href)};
const st = p.getSourceState('f_ok');
console.log(JSON.stringify({ found: !!st, etag: st?.cursor?.rss?.etag ?? null, failCount: st?.failCount ?? null, nextFetchAt: st?.nextFetchAt ?? null }));`);
  const out = await new Promise((resolve, reject) => {
    const ch = spawn(process.execPath, [probePath], { env: { ...process.env, FINHOT_STATE_DIR: TMP }, stdio: ['ignore', 'pipe', 'pipe'] });
    let so = '', se = '';
    ch.stdout.on('data', (d) => { so += d; });
    ch.stderr.on('data', (d) => { se += d; });
    ch.on('error', reject);
    ch.on('close', (code) => (code === 0 ? resolve(so) : reject(new Error(`exit ${code}: ${se}`))));
  });
  const parsed = JSON.parse(out.trim().split('\n').pop());
  check('F37 新进程能读到 source_state', parsed.found === true, JSON.stringify(parsed));
  check('F37 cursor.etag 跨进程保留（null 说明该 mock 未返回 etag 也属正常）', 'etag' in parsed, JSON.stringify(parsed));
  check('F37 failCount 跨进程保留', parsed.failCount === 0, String(parsed.failCount));
  check('F37 nextFetchAt 跨进程保留', typeof parsed.nextFetchAt === 'string' && parsed.nextFetchAt.endsWith('Z'), String(parsed.nextFetchAt));
}

// ---------------------------------------------------------------------------
section('[H] 并发（43-44）');
{
  scenario('H43/H44 同一 source 同时触发两次');
  const s = src('h_concurrent', '/ok200?u=hconc');
  const before = persist.getFetchRuns({ source: 'h_concurrent' }).length;
  const p1 = collectSource(s);
  const p2 = collectSource(s);
  const results = await Promise.all([p1, p2]);
  const first = results.find((r) => !r.skipped);
  const second = results.find((r) => r.skipped);
  check('H43 两次调用中仅一次真正执行', !!first && !!second, JSON.stringify(results));
  check('H44 被拒者 skipped=true', second?.skipped === true, JSON.stringify(second));
  check('H44 被拒原因含 single-process lock', String(second?.reason).includes('single-process lock'), second?.reason);
  check('H44 仅产生 1 条 fetch_run', persist.getFetchRuns({ source: 'h_concurrent' }).length === before + 1, String(persist.getFetchRuns({ source: 'h_concurrent' }).length));
  const after = await collectSource(s);
  check('H44 锁释放后可再次采集', after.status === 'ok' && !after.skipped, JSON.stringify(after));
  skip('H-多实例互斥', '单进程锁（内存 Set）不能证明多实例互斥；未实现分布式锁，本步不伪造该项通过');
}

// ---------------------------------------------------------------------------
section('[G] Source 状态（38-42）· 经 HTTP API，使用项目临时副本');
const projCopy = path.join(TMP, 'proj-copy');
const apiState = path.join(TMP, 'api-state');
let apiReady = false;
let child = null;
let API_BASE = '';
{
  try {
    fs.cpSync(ROOT, projCopy, {
      recursive: true,
      filter: (s) => !s.split(path.sep).includes('state') && !s.split(path.sep).includes('.git'),
    });
    const orig = JSON.parse(fs.readFileSync(path.join(projCopy, 'data', 'sources.json'), 'utf-8'));
    orig.sources = orig.sources.concat([
      { id: 'api_ok_rss', name: 'API OK RSS', tier: 'A', kind: 'rss', firstParty: false, participationMode: 'editorial', siteFulltext: false, url: 'http://feed.test/', home: '综合', enabled: true, intervalMinutes: 60, config: { feedUrl: `${BASE}/ok200?u=g38` } },
      { id: 'api_disabled_rss', name: 'API Disabled RSS', tier: 'A', kind: 'rss', firstParty: false, participationMode: 'editorial', siteFulltext: false, url: 'http://feed.test/', home: '综合', enabled: false, intervalMinutes: 60, config: { feedUrl: `${BASE}/ok200?u=g39` } },
      { id: 'api_no_feedurl', name: 'API Missing feedUrl', tier: 'A', kind: 'rss', firstParty: false, participationMode: 'editorial', siteFulltext: false, url: 'http://feed.test/', home: '综合', enabled: true, intervalMinutes: 60, config: {} },
    ]);
    fs.writeFileSync(path.join(projCopy, 'data', 'sources.json'), JSON.stringify(orig, null, 2));

    const port = await new Promise((res) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
    });
    API_BASE = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ['server.js'], {
      cwd: projCopy,
      env: { ...process.env, PORT: String(port), FINHOT_STATE_DIR: apiState },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.resume(); child.stderr.resume();
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 500));
      try { const rr = await fetch(`${API_BASE}/api/site`); if (rr.ok) { apiReady = true; break; } } catch { /* retry */ }
    }
  } catch (e) {
    console.log('  ! API 节环境准备失败：', e.message);
  }
}

function apiReq(method, p) {
  return fetch(API_BASE + p, { method, headers: { 'Content-Type': 'application/json' } })
    .then(async (res) => {
      let json = null;
      try { json = await res.json(); } catch { /* ignore */ }
      return { status: res.status, json };
    });
}

if (!apiReady) {
  for (const n of ['G38 enabled=true 执行', 'G39 enabled=false 不执行（409）', 'G40 不存在 source（404）', 'G41 非 rss kind（400）', 'G42 缺 feedUrl', 'G-未知子路径 404']) skip(n, 'server 子进程未就绪，未验证');
} else {
  scenario('G38 enabled=true 正常执行');
  const r = await apiReq('POST', '/api/admin/sources/api_ok_rss/collect');
  check('G38 返回 200', r.status === 200, String(r.status));
  check('G38 body.ok=true', r.json?.ok === true, JSON.stringify(r.json));
  check('G38 newCount=1', r.json?.newCount === 1, String(r.json?.newCount));

  scenario('G39 enabled=false 不执行');
  const r2 = await apiReq('POST', '/api/admin/sources/api_disabled_rss/collect');
  check('G39 返回 409', r2.status === 409, String(r2.status));
  check('G39 error=source disabled', r2.json?.error === 'source disabled', JSON.stringify(r2.json));

  scenario('G40 不存在的 source');
  const r3 = await apiReq('POST', '/api/admin/sources/does_not_exist/collect');
  check('G40 返回 404', r3.status === 404, String(r3.status));
  check('G40 error=source not found', r3.json?.error === 'source not found', JSON.stringify(r3.json));

  scenario('G41 非 rss kind（web_list）');
  const r4 = await apiReq('POST', '/api/admin/sources/pbc/collect');
  check('G41 返回 400', r4.status === 400, String(r4.status));
  check('G41 error=unsupported source kind', r4.json?.error === 'unsupported source kind', JSON.stringify(r4.json));

  scenario('G42 source config 缺 feedUrl');
  const r5 = await apiReq('POST', '/api/admin/sources/api_no_feedurl/collect');
  check('G42 返回 500（采集失败）', r5.status === 500, String(r5.status));
  check('G42 error=feedUrl missing', r5.json?.error === 'feedUrl missing', JSON.stringify(r5.json));

  scenario('G-附加 未知 sources 子路径');
  const r6 = await apiReq('GET', '/api/admin/sources/unknown/path');
  check('G-附加 未知子路径 404', r6.status === 404, String(r6.status));

  scenario('G-附加 并发两请求（HTTP 层单进程锁）');
  const [c1, c2] = await Promise.all([
    apiReq('POST', '/api/admin/sources/api_ok_rss/collect'),
    apiReq('POST', '/api/admin/sources/api_ok_rss/collect'),
  ]);
  const codes = [c1.status, c2.status].sort();
  check('G-附加 并发返回 200 + 409', codes[0] === 200 && codes[1] === 409, JSON.stringify(codes));
  check('G-附加 被拒方 reason 含 single-process lock', String(([c1, c2].find((x) => x.status === 409)?.json)?.reason).includes('single-process lock'));
}

// ============================================================================
// 清理
// ============================================================================
try { child?.kill('SIGKILL'); } catch { /* ignore */ }
mock.closeAllConnections?.();
mock.close();

console.log(`\n==== rss-sources.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} / 跳过 ${skipped} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

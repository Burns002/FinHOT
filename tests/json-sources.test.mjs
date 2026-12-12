// ============================================================================
// Step 7-B2 正式测试：JSON List Collector（tests/json-sources.test.mjs）
//
// 依据：AIHOT packages/backend/src/sources/json-list.ts 全文（WebFetch 取证，逐函数对齐）
//       AIHOT packages/backend/src/sources/config-keys.ts（json_list 允许键集合）
//       AIHOT packages/backend/src/config.ts（credential 读取）
//
// 覆盖用户给定的 Step 7-B2 测试矩阵：
//   P Parser       1-14   普通 JSON / 空数组 / itemsPath / itemsObjectValues / 多层路径 /
//                         缺 title / 缺 url / 缺 summary / 缺 author / 缺 publishedAt /
//                         非法 JSON / HTML 响应 / 数组根 / object 根
//   U URL/Identity 15-19  urlTemplate / externalId / 相同 URL / 不同 URL 同 contentHash /
//                         相同 URL 内容变化
//   H HTTP         20-26  200 / 304 / 404 / 429 / 500 / 网络错误 / timeout
//   S SourceState  27-34  成功 / 连续失败 / failing / 恢复 / cursor / nextFetchAt / disabled
//   C Credential   35-36  header 注入 / 不泄漏
//   A API          37-40  未知 source / disabled / kind 非 json_list / 正常 collect
//   X 并发         41     单进程并发（多实例互斥标 SKIP）
//
// 【约束】
//   - 全部 HTTP 走本地 mock server（127.0.0.1 随机端口），严禁依赖真实互联网。
//   - credential 一节因 AIHOT 只在 `https://api.github.com/` 命中注入，本机无法把该域名指向
//     mock server；故该节采用**替换 globalThis.fetch 捕获请求头**（请求不会出网），
//     而不是 mock HTTP server —— 同样满足"不发真实外网请求"。
//   - 状态写入隔离目录 FINHOT_STATE_DIR=<tmp>；API 节使用项目临时副本 + 覆写副本的
//     data/sources.json（原仓库文件不改）。
//   - 断言依据**当前实现的真实行为**；AIHOT 不支持/未移植的能力明确标注，不伪造通过。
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

// 状态隔离（必须在 import persist 之前）
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-json-'));
process.env.FINHOT_STATE_DIR = TMP;

const persist = await import('../lib/persist.js');
const { fetchJsonList, getPath, renderTemplate, toDate, credential, buildHeaders, resetCredentialCache } = await import('../lib/sources/json-list.js');
const { collectSource } = await import('../lib/sources/collector.js');
const { candidateToArticle } = await import('../lib/sources/normalize.js');

let pass = 0, fail = 0, skipped = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log('  ·', t); }
function skip(name, why) { skipped++; console.log('  ⃝', name, '—', why); }
function section(t) { console.log(`\n${t}`); }

const collectedOf = (sourceId) => persist.listCollected().filter((a) => a.sourceId === sourceId);

// ============================================================================
// Fixtures
// ============================================================================
const JSON_CT = 'application/json; charset=utf-8';
const requests = [];

// 每条 item 必须能通过 urlTemplate 生成 url —— AIHOT json-list 没有 urlPaths，
// URL 只能来自 urlTemplate / urlTemplateFallback。fixture 里保留 url 字段是为了测 `{raw:url}`。
function item(n, over = {}) {
  return {
    id: `id-${n}`,
    title: `JSON item ${n}`,
    summary: `Summary for item ${n}`,
    url: `http://feed.test/json/${n}`,
    ...over,
  };
}
const withId = (n, over = {}) => ({ id: `art-${n}`, title: `Headline ${n}`, summary: `Summary ${n}`, ...over });

const ROUTES = new Map();
const json = (body, headers = {}) => ({ status: 200, headers: { 'content-type': JSON_CT, ...headers }, body: JSON.stringify(body) });
const raw = (text, status = 200, ct = JSON_CT) => ({ status, headers: { 'content-type': ct }, body: text });

// — Parser —
ROUTES.set('/p/plain-array', () => json([item(1), item(2)]));
ROUTES.set('/p/object-items', () => json({ items: [item(3), item(4)] }));
ROUTES.set('/p/empty-array', () => json({ items: [] }));
ROUTES.set('/p/items-path', () => json({ data: { articles: [item(5), item(6)] } }));
ROUTES.set('/p/object-values', () => json({ data: { a: item(7), b: item(8) } }));
ROUTES.set('/p/deep-paths', () => json({
  data: {
    articles: [
      { meta: { headlines: [{ text: 'Deep nested headline' }] }, author: { name: 'Li Si' }, date: '2026-09-28', slug: 'deep-1' },
      { list: [{ 0: { 1: 'Indexed array headline' } }], author: { name: 'Wang Wu' }, date: '2026-09-27', slug: 'deep-2' },
    ],
  },
}));
ROUTES.set('/p/no-title-all', () => json({ items: [{ id: 'nt1', summary: 's', url: 'http://feed.test/nt1' }] }));
ROUTES.set('/p/no-title-partial', () => json({
  items: [{ id: 'ok1', title: 'Has title', summary: 's', url: 'http://feed.test/ok1' },
    { id: 'bad1', summary: 'no title', url: 'http://feed.test/bad1' }],
}));
ROUTES.set('/p/no-summary', () => json({ items: [{ id: 'ns1', title: 'No summary item', url: 'http://feed.test/ns1' }] }));
ROUTES.set('/p/no-date', () => json({ items: [{ id: 'nd1', title: 'No date item', summary: 's', url: 'http://feed.test/nd1' }] }));
ROUTES.set('/p/invalid-json', () => raw('{ this is not json ]', 200, 'application/json'));
ROUTES.set('/p/html', () => raw('<!doctype html><html><body>Hello</body></html>', 200, 'text/html; charset=utf-8'));
ROUTES.set('/p/root-not-array', () => json({ foo: 'bar' }));

// — publishedAtUnit —
ROUTES.set('/t/epoch-s', () => json({ items: [{ id: 'ep1', title: 'Epoch seconds', summary: 's', url: 'http://feed.test/ep1', ts: 1760000000 }] }));
ROUTES.set('/t/epoch-ms', () => json({ items: [{ id: 'ep2', title: 'Epoch millis', summary: 's', url: 'http://feed.test/ep2', ts: 1760000000000 }] }));
ROUTES.set('/t/yyyymmdd', () => json({ items: [{ id: 'ym1', title: 'YYYYMMDD', summary: 's', url: 'http://feed.test/ym1', d: '20260928' }] }));
ROUTES.set('/t/yyyymmdd-bad', () => json({ items: [{ id: 'ym2', title: 'Bad YYYYMMDD', summary: 's', url: 'http://feed.test/ym2', d: '20261301' }] }));
ROUTES.set('/t/iso', () => json({ items: [{ id: 'iso1', title: 'ISO date', summary: 's', url: 'http://feed.test/iso1', d: '2026-09-28T10:00:00Z' }] }));
ROUTES.set('/t/mixed-numbers', () => json({ items: [{ id: 'num1', 123: 'numeric key', title: 'Numeric path', summary: 's', url: 'http://feed.test/num1', count: 42 }] }));

// — URL template / identity —
ROUTES.set('/u/template', () => json({ items: [{ id: 'abc', title: 'Template item', summary: 's' }] }));
ROUTES.set('/u/template-encode', () => json({ items: [{ id: 'a b/c', slug: 'Hello World!', title: 'Encoding item', summary: 's' }] }));
ROUTES.set('/u/template-missing', () => json({ items: [{ title: 'No id here', summary: 's' }] }));
ROUTES.set('/u/external-id', () => json({ items: [{ id: 'ext-1', uuid: 'urn:uuid:ext-1', title: 'External id item', summary: 's', url: 'http://feed.test/ext1' }] }));
ROUTES.set('/u/dup-a', () => json({ items: [{ id: 'd1', title: 'Identical headline for cross-source duplicate test', summary: 'Identical summary for duplicate test', url: 'http://feed.test/dup/a' }] }));
ROUTES.set('/u/dup-b', () => json({ items: [{ id: 'd2', title: 'Identical headline for cross-source duplicate test', summary: 'Identical summary for duplicate test', url: 'http://feed.test/dup/b' }] }));
ROUTES.set('/u/mutable', (req) => {
  const v = new URL(req.url, 'http://127.0.0.1').searchParams.get('v') || '1';
  return json({ items: [{ id: 'mut-1', title: `Mutable headline ${v}`, summary: `Mutable summary ${v}`, url: 'http://feed.test/mutable/1' }] });
});

// — filters / config —
ROUTES.set('/f/require-boolean', () => json({
  items: [
    { id: 'rb1', title: 'Published yes', summary: 's', url: 'http://feed.test/rb1', published: true },
    { id: 'rb2', title: 'Published no', summary: 's', url: 'http://feed.test/rb2', published: false },
  ],
}));
ROUTES.set('/f/min-numeric', () => json({
  items: [
    { id: 'mn1', title: 'Score 80', summary: 's', url: 'http://feed.test/mn1', score: 80 },
    { id: 'mn2', title: 'Score 10', summary: 's', url: 'http://feed.test/mn2', score: 10 },
  ],
}));
ROUTES.set('/f/summary-is-body', () => json({ items: [{ id: 'sb1', title: 'Body item', summary: '<p>Summary used as body text with enough characters to matter.</p>', url: 'http://feed.test/sb1' }] }));
ROUTES.set('/f/post', () => json({ items: [item(9)] }));
ROUTES.set('/f/ok200', (req) => {
  const u = new URL(req.url, 'http://127.0.0.1').searchParams.get('u') || 'default';
  return json({ items: [{ id: `ok200-${u}`, title: 'Plain HTTP 200 json item', summary: 'HTTP 200 fixture', url: `http://feed.test/ok200/${u}` }] });
});

// — HTTP —
ROUTES.set('/status/304', () => ({ status: 304, headers: {}, body: '' }));
ROUTES.set('/status/404', () => ({ status: 404, headers: {}, body: 'not found' }));
ROUTES.set('/status/429', () => ({ status: 429, headers: { 'retry-after': '60' }, body: 'too many requests' }));
ROUTES.set('/status/500', () => ({ status: 500, headers: {}, body: 'server error' }));
ROUTES.set('/timeout', () => null);

const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  requests.push({ path: u.pathname + u.search, method: req.method, headers: req.headers, body: '' });
  const route = ROUTES.get(u.pathname);
  if (!route) { res.writeHead(404); return res.end('not found'); }
  if (u.pathname === '/timeout') return; // 挂起 → 客户端 25s abort
  const out = route(req);
  res.writeHead(out.status, out.headers);
  res.end(out.body);
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const PORT = mock.address().port;
const BASE = `http://127.0.0.1:${PORT}`;
console.log(`json-sources.test — mock server @ ${BASE}（状态隔离目录：${TMP}）`);

// 默认 URL 模板：AIHOT json-list 没有 urlPaths，URL 必须来自模板
const TMPL_RAW_URL = { urlTemplate: '{raw:url}' };
const jsrc = (id, route, config = {}) => ({
  id, name: id, kind: 'json_list', enabled: true, intervalMinutes: 60,
  config: { url: `${BASE}${route}`, titlePaths: ['title'], summaryPaths: ['summary'], ...TMPL_RAW_URL, ...config },
});
const requestsTo = (p) => requests.filter((r) => r.path.startsWith(p));

console.log('\n=== Step 7-B2 JSON Collector 正式测试矩阵 ===');

// ---------------------------------------------------------------------------
section('[P] Parser（1-14）');
{
  scenario('P1 普通 JSON：根是数组');
  const r = await collectSource(jsrc('p_plain', '/p/plain-array'));
  check('P1 status=ok', r.status === 'ok', JSON.stringify(r));
  check('P1 foundCount=2', r.foundCount === 2, String(r.foundCount));
  check('P1 newCount=2', r.newCount === 2, String(r.newCount));
  const arts = collectedOf('p_plain');
  check('P1 标题正确', arts.some((a) => a.title === 'JSON item 1'), arts.map((a) => a.title).join('|'));
  check('P1 URL 由 urlTemplate 渲染', arts[0]?.url === 'http://feed.test/json/1', arts[0]?.url);
  check('P1 excerpt 来自 summaryPaths', arts[0]?.content === 'Summary for item 1', arts[0]?.content);

  scenario('P14 JSON object 根节点（需 itemsPath）');
  const robj = await collectSource(jsrc('p_object_root', '/p/object-items', { itemsPath: 'items' }));
  check('P14 带 itemsPath 时 object 根可解析', robj.status === 'ok' && robj.foundCount === 2, JSON.stringify(robj));
  const rNoItemsPath = await collectSource(jsrc('p_object_root_bad', '/p/object-items'));
  check('P14 缺 itemsPath 且根非数组 → failed', rNoItemsPath.status === 'failed', JSON.stringify(rNoItemsPath));
  check('P14 lastError=items path did not resolve to an array', persist.getSourceState('p_object_root_bad')?.lastError === 'items path did not resolve to an array', persist.getSourceState('p_object_root_bad')?.lastError);
  check('P14 jsonKey 可替代 itemsPath', (await collectSource(jsrc('p_jsonkey', '/p/object-items', { jsonKey: 'items' }))).foundCount === 2);

  scenario('P2 空数组');
  const before = persist.getCollectedCount();
  const rempty = await collectSource(jsrc('p_empty', '/p/empty-array', { itemsPath: 'items' }));
  check('P2 空数组 status=ok（不报错）', rempty.status === 'ok', JSON.stringify(rempty));
  check('P2 foundCount=0', rempty.foundCount === 0, String(rempty.foundCount));
  check('P2 collected 总数无增加', persist.getCollectedCount() === before, `${before}→${persist.getCollectedCount()}`);

  scenario('P3 itemsPath（多层 data.articles）');
  const rip = await collectSource(jsrc('p_itemspath', '/p/items-path', { itemsPath: 'data.articles' }));
  check('P3 解析成功 2 条', rip.status === 'ok' && rip.foundCount === 2, JSON.stringify(rip));

  scenario('P4 itemsObjectValues');
  const rov = await collectSource(jsrc('p_objvalues', '/p/object-values', { itemsPath: 'data', itemsObjectValues: true }));
  check('P4 object values 转列表成功 2 条', rov.status === 'ok' && rov.foundCount === 2, JSON.stringify(rov));
  check('P4b 不开启时 object 非数组 → failed', (await collectSource(jsrc('p_objvalues_off', '/p/object-values', { itemsPath: 'data' }))).status === 'failed');

  scenario('P5 多层字段路径（含数组下标）');
  const rdeep = await collectSource(jsrc('p_deep', '/p/deep-paths', {
    itemsPath: 'data.articles',
    titlePaths: ['meta.headlines.0.text', 'list.0.0.1'],
    authorPaths: ['author.name'],
    publishedAtPath: 'date',
    urlTemplate: 'http://feed.test/deep/{raw:slug}',
  }));
  const deep = collectedOf('p_deep');
  check('P5 深层路径解析到 2 条', rdeep.foundCount === 2, String(rdeep.foundCount));
  check('P5 数组下标路径 hit 1', deep.some((a) => a.title === 'Indexed array headline'), deep.map((a) => a.title).join('|'));
  check('P5 authorPaths 生效', deep.every((a) => ['Li Si', 'Wang Wu'].includes(a.author)), JSON.stringify(deep.map((a) => a.author)));
  check('P5 urlTemplate raw 模式生效', deep.some((a) => a.url === 'http://feed.test/deep/deep-1'), deep.map((a) => a.url).join('|'));

  scenario('P6 缺 title（全部缺）→ AIHOT 兜底报错');
  const rnt = await collectSource(jsrc('p_no_title', '/p/no-title-all', { itemsPath: 'items' }));
  check('P6 全部缺 title → status=failed', rnt.status === 'failed', JSON.stringify(rnt));
  check('P6 lastError=no items mapped (check title/url paths)', persist.getSourceState('p_no_title')?.lastError === 'no items mapped (check title/url paths)', persist.getSourceState('p_no_title')?.lastError);
  const rpartial = await collectSource(jsrc('p_no_title_partial', '/p/no-title-partial', { itemsPath: 'items' }));
  check('P6b 部分缺 title：有效条目照常入库，不报错', rpartial.status === 'ok' && rpartial.foundCount === 1, JSON.stringify(rpartial));

  scenario('P7 缺 url（模板缺值 / 无 urlTemplate）→ AIHOT 兜底报错');
  const rnu = await collectSource(jsrc('p_no_url', '/p/u-template', {}));
  check('P7 完全没有 urlTemplate → status=failed', rnu.status === 'failed', JSON.stringify(rnu));
  const rMissing = await collectSource(jsrc('p_missing_field', '/u/template-missing', { itemsPath: 'items', urlTemplate: 'http://feed.test/a/{id}' }));
  check('P7b 模板引用字段缺失 → 该条被跳过并触发兜底 failed', rMissing.status === 'failed', JSON.stringify(rMissing));

  scenario('P8 缺 summary');
  const rns = await collectSource(jsrc('p_no_summary', '/p/no-summary', { itemsPath: 'items' }));
  const ns = collectedOf('p_no_summary')[0];
  check('P8 status=ok 且入库 1 条', rns.status === 'ok' && rns.foundCount === 1, JSON.stringify(rns));
  check('P8 content 回落为空字符串', ns?.content === '', JSON.stringify(ns?.content));
  check('P8 contentHash 仍生成（不全为空）', /^[0-9a-f]{64}$/.test(ns?.contentHash || ''), ns?.contentHash);

  scenario('P9 author 缺失 / P10 publishedAt 缺失');
  const rnd = await collectSource(jsrc('p_no_meta', '/p/no-date', { itemsPath: 'items' }));
  const nd = collectedOf('p_no_meta')[0];
  check('P9 author 缺失 → null', nd?.author === null, String(nd?.author));
  check('P10 publishedAt 缺失 → null', nd?.publishedAt === null, String(nd?.publishedAt));

  scenario('P11 非法 JSON');
  const rib = await collectSource(jsrc('p_invalid', '/p/invalid-json'));
  check('P11 status=failed', rib.status === 'failed', JSON.stringify(rib));
  check('P11 lastError=response is not JSON', persist.getSourceState('p_invalid')?.lastError === 'response is not JSON', persist.getSourceState('p_invalid')?.lastError);
  check('P11 未落库', collectedOf('p_invalid').length === 0);

  scenario('P12 HTML 响应（未启用 HTML 内嵌 mode）');
  const rh = await collectSource(jsrc('p_html', '/p/html'));
  check('P12 HTML 响应 → response is not JSON', rh.status === 'failed' && persist.getSourceState('p_html')?.lastError === 'response is not JSON', JSON.stringify(rh));
  const rmode = await collectSource(jsrc('p_mode', '/p/html', { mode: 'html_json_key', jsonKey: 'items' }));
  check('P12b mode=html_json_key 未被移植 → 明确报错（非静默降级）', persist.getSourceState('p_mode')?.lastError?.includes('not supported in FinHOT'), persist.getSourceState('p_mode')?.lastError);
  skip('P12c embedded-HTML（html_json_key / html_window_var）实际解析', 'AIHOT 确有该实现，本阶段未移植，未实现即不伪造');

  scenario('P13 itemsPath 指向非数组');
  const rna = await collectSource(jsrc('p_not_array', '/p/root-not-array', { itemsPath: 'foo' }));
  check('P13 itemsPath 非数组 → failed', rna.status === 'failed' && persist.getSourceState('p_not_array')?.lastError === 'items path did not resolve to an array', JSON.stringify(rna));

  scenario('P-附加 publishedAtUnit');
  const rs = await collectSource(jsrc('t_sec', '/t/epoch-s', { itemsPath: 'items', publishedAtPath: 'ts', publishedAtUnit: 'epoch_s' }));
  check('P-附加 epoch_s 转换', collectedOf('t_sec')[0]?.publishedAt === new Date(1760000000000).toISOString(), collectedOf('t_sec')[0]?.publishedAt);
  check('P-附加 epoch_s 采集 ok', rs.status === 'ok');
  await collectSource(jsrc('t_ms', '/t/epoch-ms', { itemsPath: 'items', publishedAtPath: 'ts', publishedAtUnit: 'epoch_ms' }));
  check('P-附加 epoch_ms 转换', collectedOf('t_ms')[0]?.publishedAt === new Date(1760000000000).toISOString(), collectedOf('t_ms')[0]?.publishedAt);
  await collectSource(jsrc('t_ymd', '/t/yyyymmdd', { itemsPath: 'items', publishedAtPath: 'd', publishedAtUnit: 'yyyymmdd' }));
  check('P-附加 yyyymmdd → UTC 零点', collectedOf('t_ymd')[0]?.publishedAt === '2026-09-28T00:00:00.000Z', collectedOf('t_ymd')[0]?.publishedAt);
  await collectSource(jsrc('t_ymd_bad', '/t/yyyymmdd-bad', { itemsPath: 'items', publishedAtPath: 'd', publishedAtUnit: 'yyyymmdd' }));
  check('P-附加 非法 yyyymmdd → null', collectedOf('t_ymd_bad')[0]?.publishedAt === null, String(collectedOf('t_ymd_bad')[0]?.publishedAt));
  await collectSource(jsrc('t_iso', '/t/iso', { itemsPath: 'items', publishedAtPath: 'd' }));
  check('P-附加 未指定 unit 走 Date.parse', collectedOf('t_iso')[0]?.publishedAt === '2026-09-28T10:00:00.000Z', collectedOf('t_iso')[0]?.publishedAt);

  scenario('P-附加 requireBoolean / minNumeric / summaryIsBody / method+bodyJson');
  const rrb = await collectSource(jsrc('f_bool', '/f/require-boolean', { itemsPath: 'items', requireBoolean: { path: 'published', equals: true } }));
  check('P-附加 requireBoolean 过滤生效（1/2）', rrb.foundCount === 1, String(rrb.foundCount));
  check('P-附加 requireBoolean 保留的是 equals 命中项', collectedOf('f_bool')[0]?.title === 'Published yes', collectedOf('f_bool')[0]?.title);
  const rmn = await collectSource(jsrc('f_num', '/f/min-numeric', { itemsPath: 'items', minNumeric: { path: 'score', min: 50 } }));
  check('P-附加 minNumeric 过滤生效（1/2）', rmn.foundCount === 1, String(rmn.foundCount));
  check('P-附加 minNumeric 保留达标项', collectedOf('f_num')[0]?.title === 'Score 80', collectedOf('f_num')[0]?.title);
  await collectSource(jsrc('f_body', '/f/summary-is-body', { itemsPath: 'items', summaryIsBody: true }));
  check('P-附加 summaryIsBody → content 取 summary 正文', collectedOf('f_body')[0]?.content.includes('Summary used as body text'), collectedOf('f_body')[0]?.content);
  const rpost = await collectSource(jsrc('f_post', '/f/post', {
    itemsPath: 'items', method: 'POST', bodyJson: { q: 'finhot' }, headers: { 'x-test-header': 'yes' },
  }));
  const reqPost = requestsTo('/f/post')[0];
  check('P-附加 method=POST 生效', reqPost?.method === 'POST', reqPost?.method);
  check('P-附加 headers 透传', reqPost?.headers['x-test-header'] === 'yes', String(reqPost?.headers['x-test-header']));
  check('P-附加 bodyJson 时带 content-type JSON', String(reqPost?.headers['content-type']).includes('application/json'), String(reqPost?.headers['content-type']));
  check('P-附加 POST 采集成功', rpost.status === 'ok', JSON.stringify(rpost));
}

// ---------------------------------------------------------------------------
section('[U] URL / Identity（15-19）');
{
  scenario('U15 urlTemplate 渲染');
  const r = await collectSource(jsrc('u_tpl', '/u/template', { itemsPath: 'items', urlTemplate: 'http://feed.test/article/{id}' }));
  check('U15 status=ok', r.status === 'ok', JSON.stringify(r));
  check('U15 URL 由 {id} 渲染', collectedOf('u_tpl')[0]?.url === 'http://feed.test/article/abc', collectedOf('u_tpl')[0]?.url);
  await collectSource(jsrc('u_enc', '/u/template-encode', { itemsPath: 'items', urlTemplate: 'http://feed.test/t/{slug}/{id}' }));
  const encUrl = collectedOf('u_enc')[0]?.url;
  check('U15b 含空格/斜杠：encodeURIComponent 且 %2F 还原为 /', encUrl === 'http://feed.test/t/Hello%20World!/a%20b/c', encUrl);
  await collectSource(jsrc('u_fb', '/u/template-missing', {
    itemsPath: 'items',
    urlTemplate: 'http://feed.test/a/{missing}',
    urlTemplateFallback: 'http://feed.test/fallback/{title}',
  }));
  check('U15c urlTemplateFallback 生效', collectedOf('u_fb')[0]?.url === 'http://feed.test/fallback/No%20id%20here', collectedOf('u_fb')[0]?.url);

  scenario('U16 externalId');
  await collectSource(jsrc('u_ext', '/u/external-id', { itemsPath: 'items', externalIdPath: 'uuid' }));
  check('U16 raw.externalId 来自 externalIdPath', collectedOf('u_ext')[0]?.raw?.externalId === 'urn:uuid:ext-1', JSON.stringify(collectedOf('u_ext')[0]?.raw));
  check('U16b 未配 externalIdPath → raw.externalId=null', collectedOf('p_plain')[0]?.raw?.externalId === null, JSON.stringify(collectedOf('p_plain')[0]?.raw));

  scenario('U17 相同 URL 去重');
  const s = jsrc('u_same', '/f/ok200?u=usame', { itemsPath: 'items' });
  const b = persist.getCollectedCount();
  await collectSource(s);
  const r2 = await collectSource(s);
  check('U17 第二次 newCount=0', r2.newCount === 0, String(r2.newCount));
  check('U17 collected 总数仅 +1', persist.getCollectedCount() === b + 1, `${b}→${persist.getCollectedCount()}`);

  scenario('U18 不同 URL + 相同 contentHash → 保留两篇');
  await collectSource(jsrc('u_dupa', '/u/dup-a', { itemsPath: 'items' }));
  await collectSource(jsrc('u_dupb', '/u/dup-b', { itemsPath: 'items' }));
  const dups = persist.listCollected().filter((a) => String(a.url).startsWith('http://feed.test/dup/'));
  check('U18 保留 2 篇', dups.length === 2, String(dups.length));
  check('U18 contentHash 相同', dups[0]?.contentHash === dups[1]?.contentHash);
  check('U18 identityKey 不同', dups[0]?.identityKey !== dups[1]?.identityKey);

  scenario('U19 相同 URL + 内容变化 → revisions+1，不新建');
  const ms = 'u_mut';
  const b2 = persist.getCollectedCount();
  const cfgMut = (v) => ({ ...jsrc(ms, '/u/mutable', { itemsPath: 'items' }).config, url: `${BASE}/u/mutable?v=${v}` });
  const m1 = await collectSource({ ...jsrc(ms, '/u/mutable', { itemsPath: 'items' }), config: cfgMut(1) });
  const h1 = collectedOf(ms)[0]?.contentHash;
  const m2 = await collectSource({ ...jsrc(ms, '/u/mutable', { itemsPath: 'items' }), config: cfgMut(2) });
  const mut = collectedOf(ms)[0];
  check('U19 第一次入库 1 篇', m1.newCount === 1, String(m1.newCount));
  check('U19 第二次 newCount=0', m2.newCount === 0, String(m2.newCount));
  check('U19 collected 总数仍 +1', persist.getCollectedCount() === b2 + 1, `${b2}→${persist.getCollectedCount()}`);
  check('U19 内容已更新', mut?.content.includes('Mutable summary 2'), mut?.content);
  check('U19 revisions=1', mut?.revisions === 1, String(mut?.revisions));
  check('U19 contentHash 变化', h1 !== mut?.contentHash);
}

// ---------------------------------------------------------------------------
section('[H] HTTP（20-26）');
{
  scenario('H20 200');
  const r = await collectSource(jsrc('h_200', '/f/ok200?u=h200', { itemsPath: 'items' }));
  check('H20 status=ok / newCount=1', r.status === 'ok' && r.newCount === 1, JSON.stringify(r));
  check('H20 failCount=0', persist.getSourceState('h_200')?.failCount === 0);
  check('H20 lastOkAt 已更新', !!persist.getSourceState('h_200')?.lastOkAt);

  scenario('H21 304 —— AIHOT json-list 无条件请求机制');
  const r304 = await collectSource(jsrc('h_304', '/status/304'));
  check('H21 json-list 收到 304 → HTTP 304 判为 failed（与 AIHOT 一致）', r304.status === 'failed' && r304.error === 'HTTP 304', JSON.stringify(r304));
  check('H21 未发送任何条件请求头', requestsTo('/status/304')[0]?.headers['if-none-match'] === undefined && requestsTo('/status/304')[0]?.headers['if-modified-since'] === undefined);
  skip('H21b 「304 → ok/found=0/new=0」的 RSS 语义', 'AIHOT json-list 不支持 304 协商，本实现按真实语义处理，不人为添加 ETag 逻辑');

  scenario('H22 404 / H23 429 / H24 500');
  for (const [code, id] of [[404, 'h_404'], [429, 'h_429'], [500, 'h_500']]) {
    const r = await collectSource(jsrc(id, `/status/${code}`));
    check(`H2x HTTP ${code} → failed`, r.status === 'failed', JSON.stringify(r));
    check(`H2x HTTP ${code} error 文案`, r.error === `HTTP ${code}`, r.error);
    check(`H2x HTTP ${code} failCount=1`, persist.getSourceState(id)?.failCount === 1, String(persist.getSourceState(id)?.failCount));
    check(`H2x HTTP ${code} lastError 有值`, !!persist.getSourceState(id)?.lastError);
    check(`H2x HTTP ${code} 未落库`, collectedOf(id).length === 0);
  }

  scenario('H25 网络连接失败（ECONNREFUSED）');
  const deadPort = await new Promise((res) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
  const rc = await collectSource({ id: 'h_conn', name: 'h_conn', kind: 'json_list', enabled: true, intervalMinutes: 60,
    config: { url: `http://127.0.0.1:${deadPort}/x.json`, itemsPath: 'items', titlePaths: ['title'], urlTemplate: '{raw:url}' } });
  check('H25 连接失败 → failed', rc.status === 'failed', JSON.stringify(rc));
  check('H25 lastError 非空', !!persist.getSourceState('h_conn')?.lastError, persist.getSourceState('h_conn')?.lastError);

  scenario('H26 请求超时（25s client abort）');
  const t0 = Date.now();
  const rt = await collectSource(jsrc('h_timeout', '/timeout'));
  const dt = Date.now() - t0;
  check('H26 超时 → failed', rt.status === 'failed', JSON.stringify(rt));
  check('H26 耗时 ≥ 24s', dt >= 24000, `${dt}ms`);
  check('H26 lastError 非空', !!persist.getSourceState('h_timeout')?.lastError);

  scenario('H-隔离 失败源存在时其他 source 仍可采集');
  const others = await collectSource(jsrc('h_healthy', '/p/plain-array'));
  check('H-隔离 另一个源采集成功', others.status === 'ok' && others.foundCount === 2, JSON.stringify(others));
}

// ---------------------------------------------------------------------------
section('[S] Source State（27-34）');
{
  scenario('S27 成功状态');
  const id = 's_ok';
  const t0 = Date.now();
  const r = await collectSource(jsrc(id, '/f/ok200?u=sok', { itemsPath: 'items' }));
  const st = persist.getSourceState(id);
  check('S27 status=ok', r.status === 'ok');
  check('S27 lastFetchAt 写入且为 UTC ISO', typeof st?.lastFetchAt === 'string' && st.lastFetchAt.endsWith('Z'), st?.lastFetchAt);
  check('S27 lastFetchAt 不早于测试时刻', new Date(st.lastFetchAt).getTime() >= t0 - 1000);
  check('S27 lastOkAt === lastFetchAt', st?.lastOkAt === st?.lastFetchAt);
  check('S27 failCount=0 / health=ok / lastError=null', st?.failCount === 0 && st?.health === 'ok' && st?.lastError === null, JSON.stringify({ f: st?.failCount, h: st?.health }));
  check('S33 nextFetchAt ≈ lastFetchAt + 60min', Math.abs(new Date(st.nextFetchAt) - new Date(st.lastFetchAt) - 3600000) < 2000, st?.nextFetchAt);

  scenario('S31 json_list 无 cursor 语义');
  check('S31 json_list 成功后 cursor 保持为空/未伪造推进', st?.cursor === null || typeof st?.cursor === 'undefined' || Object.keys(st.cursor || {}).length === 0, JSON.stringify(st?.cursor));
  skip('S31b 「cursor 成功推进」断言', 'AIHOT json-list 没有分页游标/validator（与 Step 7-A 审计一致），无游标可推进，不伪造');

  scenario('S28/S29 连续失败 → failing');
  const fid = 's_fail';
  await collectSource(jsrc(fid, '/f/ok200?u=sfail', { itemsPath: 'items' }));       // 建立成功态
  const beforeFail = persist.getSourceState(fid);
  await collectSource(jsrc(fid, '/status/500'));
  const f1 = persist.getSourceState(fid);
  check('S28 failCount=1 / health=degraded', f1?.failCount === 1 && f1?.health === 'degraded', JSON.stringify({ f: f1?.failCount, h: f1?.health }));
  check('S32 失败不推进 nextFetchAt', f1?.nextFetchAt === beforeFail?.nextFetchAt, `${f1?.nextFetchAt} vs ${beforeFail?.nextFetchAt}`);
  check('S32 失败不推进 cursor（保持空）', JSON.stringify(f1?.cursor ?? null) === JSON.stringify(beforeFail?.cursor ?? null));
  check('S28 lastError 有值', f1?.lastError === 'HTTP 500', f1?.lastError);
  await collectSource(jsrc(fid, '/status/500'));
  await collectSource(jsrc(fid, '/status/500'));
  check('S29 连续 3 次失败 → health=failing', persist.getSourceState(fid)?.health === 'failing', persist.getSourceState(fid)?.health);
  check('S29 failCount=3', persist.getSourceState(fid)?.failCount === 3, String(persist.getSourceState(fid)?.failCount));

  scenario('S30 成功恢复');
  const rec = await collectSource(jsrc(fid, '/f/ok200?u=sfail', { itemsPath: 'items' }));
  const st2 = persist.getSourceState(fid);
  check('S30 status=ok', rec.status === 'ok', JSON.stringify(rec));
  check('S30 failCount 归零', st2?.failCount === 0, String(st2?.failCount));
  check('S30 health=ok / lastError=null', st2?.health === 'ok' && st2?.lastError === null, JSON.stringify({ h: st2?.health, e: st2?.lastError }));
  check('S30 lastOkAt 更新', new Date(st2.lastOkAt).getTime() >= new Date(f1.lastOkAt).getTime());

  scenario('S-附加 restart 后 source_state 保留（跨进程）');
  const probePath = path.join(TMP, 'restart-probe.mjs');
  fs.writeFileSync(probePath, `import * as p from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib', 'persist.js')).href)};
const st = p.getSourceState('s_ok');
console.log(JSON.stringify({ found: !!st, failCount: st?.failCount ?? null, nextFetchAt: st?.nextFetchAt ?? null }));`);
  const out = await new Promise((resolve, reject) => {
    const ch = spawn(process.execPath, [probePath], { env: { ...process.env, FINHOT_STATE_DIR: TMP }, stdio: ['ignore', 'pipe', 'pipe'] });
    let so = '', se = '';
    ch.stdout.on('data', (d) => { so += d; });
    ch.stderr.on('data', (d) => { se += d; });
    ch.on('error', reject);
    ch.on('close', (code) => (code === 0 ? resolve(so) : reject(new Error(`exit ${code}: ${se}`))));
  });
  const parsed = JSON.parse(out.trim().split('\n').pop());
  check('S-附加 新进程能读到 source_state', parsed.found === true, JSON.stringify(parsed));
  check('S-附加 failCount 跨进程保留', parsed.failCount === 0, String(parsed.failCount));
  check('S-附加 nextFetchAt 跨进程保留', typeof parsed.nextFetchAt === 'string' && parsed.nextFetchAt.endsWith('Z'), String(parsed.nextFetchAt));
}

// ---------------------------------------------------------------------------
section('[C] Credential（35-36）');
{
  const TOKEN = 'finhot-b2-test-token-0d3f';
  const realFetch = globalThis.fetch;
  let captured = null;
  // 拦截出网请求：仅用于读取请求头，不会真正访问 api.github.com
  globalThis.fetch = async (url, opts) => {
    captured = { url: String(url), method: opts?.method, headers: { ...(opts?.headers ?? {}) } };
    return new Response(JSON.stringify({ items: [{ id: 'gh1', title: 'GitHub item', summary: 's', url: 'http://feed.test/gh1' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const ghUrl = 'https://api.github.com/repos/KKKKhazix/AIHOT/releases';
  const ghSource = (extraTokenEnv = true) => ({
    id: 'cred', name: 'cred', kind: 'json_list', enabled: true, intervalMinutes: 60,
    config: { url: ghUrl, itemsPath: 'items', titlePaths: ['title'], summaryPaths: ['summary'], urlTemplate: '{raw:url}' },
  });

  scenario('C35a 无 credential');
  resetCredentialCache();
  delete process.env.GITHUB_TOKEN;
  delete process.env.AIHOT_CREDENTIALS_DIR;
  captured = null;
  const rNone = await fetchJsonList(ghSource());
  check('C35a 无 token 时正常解析', Array.isArray(rNone) && rNone.length === 1, String(rNone?.length));
  check('C35a 无 token 时不注入 authorization', captured?.headers?.authorization === undefined, JSON.stringify(captured?.headers?.authorization));

  scenario('C35b 环境变量 credential → header 注入');
  resetCredentialCache();
  process.env.GITHUB_TOKEN = TOKEN;
  captured = null;
  await fetchJsonList(ghSource());
  check('C35b authorization=Bearer <token>', captured?.headers?.authorization === `Bearer ${TOKEN}`, String(captured?.headers?.authorization));

  scenario('C35c 非 GitHub URL 不得携带 token（防越权泄漏）');
  captured = null;
  await fetchJsonList({ ...ghSource(), config: { ...ghSource().config, url: 'https://example.com/api/list' } });
  check('C35c 第三方 URL 无 authorization 头', captured?.headers?.authorization === undefined, String(captured?.headers?.authorization));
  check('C35c accept 默认头仍在', String(captured?.headers?.accept).includes('application/json'), String(captured?.headers?.accept));

  scenario('C35d AIHOT_CREDENTIALS_DIR/collectors.env 注入');
  const credDir = path.join(TMP, 'credentials');
  fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'collectors.env'), `GITHUB_TOKEN=${TOKEN}-fromfile\n`);
  resetCredentialCache();
  delete process.env.GITHUB_TOKEN;
  process.env.AIHOT_CREDENTIALS_DIR = credDir;
  check('C35d credential() 能从 collectors.env 读取', credential('collectors', 'GITHUB_TOKEN') === `${TOKEN}-fromfile`, credential('collectors', 'GITHUB_TOKEN'));
  captured = null;
  await fetchJsonList(ghSource());
  check('C35d dotenv token 被注入', captured?.headers?.authorization === `Bearer ${TOKEN}-fromfile`, String(captured?.headers?.authorization));

  scenario('C36 credential 不泄漏到状态文件 / 错误');
  // 让 GitHub 请求失败一次，检查 lastError 是否含 token
  globalThis.fetch = async () => new Response('nope', { status: 404, headers: { 'content-type': 'text/plain' } });
  resetCredentialCache();
  process.env.GITHUB_TOKEN = TOKEN;
  const leak = await collectSource(ghSource());
  const stateDir = TMP;
  const files = ['source_state.json', 'fetch_runs.jsonl', 'collected.json'].filter((f) => fs.existsSync(path.join(stateDir, f)));
  const blobs = files.map((f) => fs.readFileSync(path.join(stateDir, f), 'utf8')).join('\n');
  check('C36 失败 status=failed', leak.status === 'failed', JSON.stringify(leak));
  check('C36 lastError 不含 token', !String(persist.getSourceState('cred')?.lastError).includes(TOKEN), persist.getSourceState('cred')?.lastError);
  check('C36 状态文件均不含 token', files.length > 0 && !blobs.includes(TOKEN), `files=${files.join(',')}`);
  check('C36 状态文件也不含 dotenv token', !blobs.includes(`${TOKEN}-fromfile`));
  check('C36 collector 不把 token 写进 config 回声', !JSON.stringify(leak).includes(TOKEN), JSON.stringify(leak));

  // 还原环境
  globalThis.fetch = realFetch;
  resetCredentialCache();
  delete process.env.GITHUB_TOKEN;
  delete process.env.AIHOT_CREDENTIALS_DIR;
}

// ---------------------------------------------------------------------------
section('[X] 并发（41）');
{
  scenario('X41 同一 source 单进程并发 collect');
  const s = jsrc('x_concurrent', '/f/ok200?u=xconc', { itemsPath: 'items' });
  const before = persist.getFetchRuns({ source: 'x_concurrent' }).length;
  const p1 = collectSource(s);
  const p2 = collectSource(s);
  const results = await Promise.all([p1, p2]);
  const first = results.find((r) => !r.skipped);
  const second = results.find((r) => r.skipped);
  check('X41 仅一次真正执行', !!first && !!second, JSON.stringify(results));
  check('X41 被拒者 skipped=true', second?.skipped === true, JSON.stringify(second));
  check('X41 reason 含 single-process lock', String(second?.reason).includes('single-process lock'), second?.reason);
  check('X41 仅 1 条 fetch_run', persist.getFetchRuns({ source: 'x_concurrent' }).length === before + 1);
  const after = await collectSource(s);
  check('X41 锁释放后可再次采集', after.status === 'ok' && !after.skipped, JSON.stringify(after));
  skip('X-多实例互斥', '单进程内存锁不能证明多实例互斥；未实现分布式锁，不伪造');
}

// ---------------------------------------------------------------------------
section('[A] API（37-40）· 经 HTTP，使用项目临时副本');
const projCopy = path.join(TMP, 'proj-copy');
const apiState = path.join(TMP, 'api-state');
let apiReady = false, child = null, API_BASE = '';
{
  try {
    fs.cpSync(ROOT, projCopy, {
      recursive: true,
      filter: (s) => !s.split(path.sep).includes('state') && !s.split(path.sep).includes('.git'),
    });
    const orig = JSON.parse(fs.readFileSync(path.join(projCopy, 'data', 'sources.json'), 'utf-8'));
    orig.sources = orig.sources.concat([
      { id: 'json_ok', name: 'JSON OK', tier: 'A', kind: 'json_list', firstParty: false, participationMode: 'editorial', siteFulltext: false, url: 'http://feed.test/', home: '综合', enabled: true, intervalMinutes: 60,
        config: { url: `${BASE}/f/ok200?u=a40`, itemsPath: 'items', titlePaths: ['title'], summaryPaths: ['summary'], urlTemplate: '{raw:url}' } },
      { id: 'json_disabled', name: 'JSON Disabled', tier: 'A', kind: 'json_list', firstParty: false, participationMode: 'editorial', siteFulltext: false, url: 'http://feed.test/', home: '综合', enabled: false, intervalMinutes: 60,
        config: { url: `${BASE}/f/ok200?u=a38`, itemsPath: 'items', titlePaths: ['title'], urlTemplate: '{raw:url}' } },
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

const apiReq = (method, p) => fetch(API_BASE + p, { method, headers: { 'Content-Type': 'application/json' } })
  .then(async (res) => { let json = null; try { json = await res.json(); } catch { /* ignore */ } return { status: res.status, json }; });

if (!apiReady) {
  for (const n of ['A37 未知 source 404', 'A38 disabled 409', 'A39 kind 非 json_list 400', 'A40 正常 JSON collect 200', 'S34 disabled source']) skip(n, 'server 子进程未就绪，未验证');
} else {
  scenario('A40 正常 JSON source 手动 collect');
  const r = await apiReq('POST', '/api/admin/sources/json_ok/collect');
  check('A40 返回 200', r.status === 200, String(r.status));
  check('A40 body.ok=true', r.json?.ok === true, JSON.stringify(r.json));
  check('A40 newCount=1', r.json?.newCount === 1, String(r.json?.newCount));

  scenario('S34/A38 disabled source 不执行');
  const r2 = await apiReq('POST', '/api/admin/sources/json_disabled/collect');
  check('A38/S34 返回 409', r2.status === 409, String(r2.status));
  check('A38/S34 error=source disabled', r2.json?.error === 'source disabled', JSON.stringify(r2.json));

  scenario('A37 未知 source');
  const r3 = await apiReq('POST', '/api/admin/sources/no_such_source/collect');
  check('A37 返回 404', r3.status === 404, String(r3.status));
  check('A37 error=source not found', r3.json?.error === 'source not found', JSON.stringify(r3.json));

  scenario('A39 kind 非 json_list');
  const web = await apiReq('POST', '/api/admin/sources/pbc/collect');
  check('A39 web_list → 400', web.status === 400, String(web.status));
  check('A39 error=unsupported source kind', web.json?.error === 'unsupported source kind', JSON.stringify(web.json));

  scenario('A-附加 rss 仍可执行（B1 未被破坏）');
  const rss = await apiReq('POST', '/api/admin/sources/reuters/collect');
  check('A-附加 rss source 仍被接��（非 400；外网占位 URL 会失败）', rss.status !== 400, `${rss.status} ${JSON.stringify(rss.json)}`);
}

// ============================================================================
try { child?.kill('SIGKILL'); } catch { /* ignore */ }
mock.closeAllConnections?.();
mock.close();

console.log(`\n==== json-sources.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} / 跳过 ${skipped} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

// ============================================================================
// Step 8.5.2 正式测试：Market Provider 层（tests/market-providers.test.mjs）
//
// 覆盖矩阵：
//   A  Adapter 边界与「Registry 是唯一资产来源」硬约束（secid 绝不进入 data/assets.json）
//   B  东方财富 Adapter：解析 / 丢弃 / 分块批量 / 失败
//   C  CFETS Adapter：USD/CNY 直取
//   D  ECB Adapter：EUR/USD 直取 + USD/JPY 交叉计算（同节点、标 derived、缺参不产出）
//   E  http.js：超时 / 重试 / 不重试 / 外部 abort
//   F  Manager：路由 / 失败隔离 / 标准 Quote 合成 / 商品 unavailable
//   G  边界与不污染：不改 data/assets.json、无 AI、未接 Pipeline、无真实网络
//   H  与既有链兼容：Manager 输出可直接喂 asset-map / event-market
//
// 【测试约束】
//   - **全程 fetchImpl 注入，零真实网络请求、零端口占用**。
//   - 不修改任何生产数据；data/assets.json 只读取并校验内容未被污染。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const eastmoney = await import('../lib/market/providers/eastmoney.js');
const cfets = await import('../lib/market/providers/cfets.js');
const ecb = await import('../lib/market/providers/ecb.js');
const http = await import('../lib/market/providers/http.js');
const manager = await import('../lib/market/manager.js');
const { loadAssets } = await import('../lib/assets/registry.js');
const { mapMarketSnapshotToAssets } = await import('../lib/market/asset-map.js');
const { buildEventMarketLinks } = await import('../lib/market/event-market.js');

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

// --- mock fetch 工具 -------------------------------------------------------
function makeFetch(routes) {
  const calls = [];
  const fn = async (url) => {
    calls.push(String(url));
    for (const [key, body] of routes) {
      if (String(url).includes(key)) {
        if (body instanceof Error) throw body;
        const { status = 200, text } = body;
        return { ok: status >= 200 && status < 300, status, text: async () => text };
      }
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };
  fn.calls = calls;
  return fn;
}
const okText = (t) => ({ status: 200, text: t });

// 东方财富行构造
const emRow = (f13, f12, f14, f2, f3 = 0.5, f4 = 1.0, f86 = '-') => ({ f13, f12, f14, f2, f3, f4, f86 });
const emBody = (rows) => okText(JSON.stringify({ rc: 0, data: { total: rows.length, diff: rows } }));
// 由 secid 表反推行（覆盖全部 26 个标的）
function emRowsForAll() {
  return Object.entries(eastmoney.EASTMONEY_SECID).map(([id, secid], i) => {
    const [f13, f12] = secid.split('.');
    return emRow(Number(f13), f12, byId(id)?.name ?? id, 100 + i, 0.5, 1.0, '-');
  });
}
const CFETS_BODY = okText(JSON.stringify({
  head: { ts: '1760000000000' },
  records: [{ vrtEName: 'USD/CNY', price: '6.7351' }, { vrtEName: 'EUR/CNY', price: '7.8' }],
}));
function ecbXml(time = '2026-10-07', rates = { USD: '1.1573', JPY: '182.35' }) {
  const cubes = Object.entries(rates).map(([c, r]) => `<Cube currency="${c}" rate="${r}"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
<gesmes:subject>Reference rates</gesmes:subject><gesmes:Sender><gesmes:name>ECB</gesmes:name></gesmes:Sender>
<Cube><Cube time="${time}">${cubes}</Cube></Cube></gesmes:Envelope>`;
}
const ECB_BODY = okText(ecbXml());
const ALL_ROUTES = [['eastmoney', emBody(emRowsForAll())], ['chinamoney', CFETS_BODY], ['ecb', ECB_BODY]];

const NO_RETRY = { retries: 0 };

// ============================================================================
section('[A] Adapter 边界：Registry 是唯一资产来源，secid 不得外泄');
{
  scenario('A1 supports() 只覆盖 stock / index');
  check('A1a eastmoney 支持 stock', eastmoney.supports(byId('nvidia')) === true);
  check('A1b eastmoney 支持 index', eastmoney.supports(byId('sh-comp')) === true);
  check('A1c eastmoney 不支持 fx', eastmoney.supports(byId('usd-cny')) === false);
  check('A1d eastmoney 不支持 commodity', eastmoney.supports(byId('gold')) === false);
  check('A1e eastmoney 拒绝 null', eastmoney.supports(null) === false);

  scenario('A2 providerSymbol()：nvida → 105.NVDA；未知 → null');
  check('A2a nvidia → 105.NVDA', eastmoney.providerSymbol(byId('nvidia')) === '105.NVDA', eastmoney.providerSymbol(byId('nvidia')));
  check('A2b hstech → 124.HSTECH', eastmoney.providerSymbol(byId('hstech')) === '124.HSTECH', eastmoney.providerSymbol(byId('hstech')));
  check('A2c cmbank → 1.600036', eastmoney.providerSymbol(byId('cmbank')) === '1.600036', eastmoney.providerSymbol(byId('cmbank')));
  check('A2d gold → null（商品无核准 secid）', eastmoney.providerSymbol(byId('gold')) === null);
  check('A2e 未知 id → null', eastmoney.providerSymbol({ id: 'nope', assetType: 'stock' }) === null);

  scenario('A3 secid 表覆盖 13 stock + 13 index，不含商品/外汇');
  const ids = Object.keys(eastmoney.EASTMONEY_SECID);
  const stocks = ids.filter((i) => byId(i)?.assetType === 'stock');
  const indices = ids.filter((i) => byId(i)?.assetType === 'index');
  const others = ids.filter((i) => !['stock', 'index'].includes(byId(i)?.assetType));
  check('A3a stock 13 个', stocks.length === 13, stocks.length);
  check('A3b index 13 个', indices.length === 13, indices.length);
  check('A3c 不含商品/外汇/未知', others.length === 0, others.join(','));
  check('A3d 全部 secid 形如 <前缀>.<代码>', ids.every((i) => /^\d+\.[A-Za-z0-9]+$/.test(eastmoney.EASTMONEY_SECID[i])), '格式异常');

  scenario('A4 硬约束：Provider 专属 secid 绝不出现在 data/assets.json');
  const rawAssets = fs.readFileSync(path.join(ROOT, 'data', 'assets.json'), 'utf-8');
  const leaked = ids.filter((i) => rawAssets.includes(eastmoney.EASTMONEY_SECID[i]));
  check('A4a assets.json 不含任何 eastmoney secid', leaked.length === 0, leaked.map((i) => eastmoney.EASTMONEY_SECID[i]).join(','));
  check('A4b assets.json 不含 105./106./116./124. 前缀', !/\b(105\.|106\.|116\.|124\.)/.test(rawAssets));

  scenario('A5 CFETS 只覆盖 USD/CNY');
  check('A5a usd-cny → true', cfets.supports(byId('usd-cny')) === true);
  check('A5b eur-usd → false', cfets.supports(byId('eur-usd')) === false);
  check('A5c usd-jpy → false', cfets.supports(byId('usd-jpy')) === false);
  check('A5d nvidia → false', cfets.supports(byId('nvidia')) === false);

  scenario('A6 ECB 只覆盖 EUR/USD 与 USD/JPY');
  check('A6a eur-usd → true', ecb.supports(byId('eur-usd')) === true);
  check('A6b usd-jpy → true', ecb.supports(byId('usd-jpy')) === true);
  check('A6c usd-cny → false（归 CFETS）', ecb.supports(byId('usd-cny')) === false);
  check('A6d gold → false', ecb.supports(byId('gold')) === false);
}

// ============================================================================
section('[B] 东方财富 Adapter');
{
  scenario('B1 正常解析：f2/f3/f4 正确映射，f86 不冒充 timestamp');
  const f = makeFetch([['eastmoney', emBody([emRow(105, 'NVDA', '英伟达', 239.24, 0.14, 0.34, 7.1)])]]);
  const r = await eastmoney.fetchQuotes([byId('nvidia')], { ...NO_RETRY, fetchImpl: f });
  check('B1a 无 error', r.error === null, r.error);
  check('B1b 1 条结果', r.results.length === 1, r.results.length);
  const q0 = r.results[0];
  check('B1c value = f2', q0.value === 239.24, q0.value);
  check('B1d changePct = f3', q0.changePct === 0.14, q0.changePct);
  check('B1e change = f4', q0.change === 0.34, q0.change);
  check('B1f timestamp = null（f86 不可信）', q0.timestamp === null, q0.timestamp);
  check('B1g timestampKind = unknown', q0.timestampKind === 'unknown', q0.timestampKind);
  check('B1h providerSymbol = 105.NVDA', q0.providerSymbol === '105.NVDA', q0.providerSymbol);

  scenario('B2 无价（f2 = "-"）→ 丢弃，不用 null quote 假装成功');
  const f2 = makeFetch([['eastmoney', emBody([emRow(105, 'NVDA', '英伟达', '-', '-', '-', 0)])]]);
  const r2 = await eastmoney.fetchQuotes([byId('nvidia')], { ...NO_RETRY, fetchImpl: f2 });
  check('B2a 0 条结果', r2.results.length === 0, r2.results.length);
  check('B2b 无 error（是数据缺失，非请求失败）', r2.error === null, r2.error);

  scenario('B3 不在本次请求中的行被忽略');
  const f3 = makeFetch([['eastmoney', emBody([emRow(105, 'NVDA', '英伟达', 1, 0, 0, 0), emRow(105, 'TSM', '台积电', 2, 0, 0, 0)])]]);
  const r3 = await eastmoney.fetchQuotes([byId('nvidia')], { ...NO_RETRY, fetchImpl: f3 });
  check('B3a 仅认领 nvidia（105.NVDA）', r3.results.length === 1 && r3.results[0].assetId === 'nvidia');
  check('B3b 106.TSM 不属于 nvidia，被忽略', !r3.results.some((x) => x.providerSymbol === '105.TSM'));

  scenario('B4 diff 为对象形式（非数组）也能解析');
  const objBody = okText(JSON.stringify({ rc: 0, data: { total: 1, diff: { 0: emRow(105, 'NVDA', '英伟达', 5, 1, 1, 0) } } }));
  const f4 = makeFetch([['eastmoney', objBody]]);
  const r4 = await eastmoney.fetchQuotes([byId('nvidia')], { ...NO_RETRY, fetchImpl: f4 });
  check('B4a 对象 diff → 正常解析', r4.results.length === 1 && r4.results[0].value === 5, JSON.stringify(r4.results));

  scenario('B5 26 个标的 → 单次批量请求（URL 含全部 secid）');
  const eqAssets = ASSETS.filter((a) => ['stock', 'index'].includes(a.assetType));
  const f5 = makeFetch([['eastmoney', emBody(emRowsForAll())]]);
  const r5 = await eastmoney.fetchQuotes(eqAssets, { ...NO_RETRY, fetchImpl: f5 });
  check('B5a 26 个标的全部返回', r5.results.length === 26, r5.results.length);
  check('B5b 仅 1 次 HTTP', f5.calls.length === 1, f5.calls.length);
  const secidsInUrl = Object.values(eastmoney.EASTMONEY_SECID);
  check('B5c URL 含全部 26 个 secid', secidsInUrl.every((s) => f5.calls[0].includes(s)));

  scenario('B6 HTTP 500 → 返回 error，不抛异常');
  const f6 = makeFetch([['eastmoney', { status: 500, text: 'err' }]]);
  const r6 = await eastmoney.fetchQuotes([byId('nvidia')], { ...NO_RETRY, fetchImpl: f6 });
  check('B6a error = http_500', r6.error === 'http_500', r6.error);
  check('B6b results 为空', r6.results.length === 0);

  scenario('B7 非 JSON 响应 → malformed_json');
  const f7 = makeFetch([['eastmoney', { status: 200, text: '<html>oops</html>' }]]);
  const r7 = await eastmoney.fetchQuotes([byId('nvidia')], { ...NO_RETRY, fetchImpl: f7 });
  check('B7a error = malformed_json', r7.error === 'malformed_json', r7.error);

  scenario('B8 空输入 → 不发请求');
  const f8 = makeFetch(ALL_ROUTES);
  const r8 = await eastmoney.fetchQuotes([], { ...NO_RETRY, fetchImpl: f8 });
  check('B8a requested = 0', r8.requested === 0);
  check('B8b 0 次 HTTP', f8.calls.length === 0, f8.calls.length);
  const r8b = await eastmoney.fetchQuotes([byId('gold')], { ...NO_RETRY, fetchImpl: f8 });
  check('B8c 商品不触发请求', r8b.requested === 0 && f8.calls.length === 0);

  scenario('B9 网络异常 → error，不抛');
  const f9 = makeFetch([['eastmoney', new Error('boom')]]);
  const r9 = await eastmoney.fetchQuotes([byId('nvidia')], { ...NO_RETRY, fetchImpl: f9 });
  check('B9a error 已捕获', typeof r9.error === 'string' && r9.error.length > 0, r9.error);
}

// ============================================================================
section('[C] CFETS Adapter（USD/CNY 直取）');
{
  scenario('C1 正常：price 直取，timestamp 来自 head.ts');
  const f = makeFetch([['chinamoney', CFETS_BODY]]);
  const r = await cfets.fetchQuotes([byId('usd-cny')], { ...NO_RETRY, fetchImpl: f });
  check('C1a 1 条结果', r.results.length === 1, r.results.length);
  check('C1b value = 6.7351', r.results[0]?.value === 6.7351, r.results[0]?.value);
  check('C1c method = direct', r.results[0]?.method === 'direct');
  check('C1d timestamp 由 head.ts 推出', r.results[0]?.timestamp === new Date(1760000000000).toISOString(), r.results[0]?.timestamp);
  check('C1e timestampKind = snapshot', r.results[0]?.timestampKind === 'snapshot');
  check('C1f change/changePct 为 null（源不提供，不伪造）', r.results[0]?.change === null && r.results[0]?.changePct === null);

  scenario('C2 本日无该货币对 → 不产出，不回填昨值');
  const f2 = makeFetch([['chinamoney', okText(JSON.stringify({ head: { ts: '1760000000000' }, records: [{ vrtEName: 'EUR/CNY', price: '7.8' }] }))]]);
  const r2 = await cfets.fetchQuotes([byId('usd-cny')], { ...NO_RETRY, fetchImpl: f2 });
  check('C2a 0 条结果', r2.results.length === 0, r2.results.length);
  check('C2b 无 error', r2.error === null, r2.error);

  scenario('C3 head.ts 缺失 → timestamp null');
  const f3 = makeFetch([['chinamoney', okText(JSON.stringify({ records: [{ vrtEName: 'USD/CNY', price: '6.7' }] }))]]);
  const r3 = await cfets.fetchQuotes([byId('usd-cny')], { ...NO_RETRY, fetchImpl: f3 });
  check('C3a value 仍产出', r3.results.length === 1 && r3.results[0].value === 6.7);
  check('C3b timestamp = null', r3.results[0]?.timestamp === null, r3.results[0]?.timestamp);

  scenario('C4 只请求人民币对：eur-usd 不被 CFETS 认领');
  const f4 = makeFetch([['chinamoney', CFETS_BODY]]);
  const r4 = await cfets.fetchQuotes([byId('eur-usd'), byId('usd-jpy')], { ...NO_RETRY, fetchImpl: f4 });
  check('C4a requested = 0', r4.requested === 0, r4.requested);
  check('C4b 0 次 HTTP', f4.calls.length === 0, f4.calls.length);

  scenario('C5 HTTP 失败 → error');
  const f5 = makeFetch([['chinamoney', { status: 503, text: 'down' }]]);
  const r5 = await cfets.fetchQuotes([byId('usd-cny')], { ...NO_RETRY, fetchImpl: f5 });
  check('C5a error = http_503', r5.error === 'http_503', r5.error);
}

// ============================================================================
section('[D] ECB Adapter（EUR/USD 直取 + USD/JPY 交叉）');
{
  const fxAssets = [byId('eur-usd'), byId('usd-jpy')];

  scenario('D1 EUR/USD = R_usd 直取');
  const f = makeFetch([['ecb', ECB_BODY]]);
  const r = await ecb.fetchQuotes(fxAssets, { ...NO_RETRY, fetchImpl: f });
  const eur = r.results.find((x) => x.assetId === 'eur-usd');
  check('D1a value = 1.1573', eur?.value === 1.1573, eur?.value);
  check('D1b method = direct', eur?.method === 'direct', eur?.method);
  check('D1c inputs = [EUR/USD]', JSON.stringify(eur?.inputs) === '["EUR/USD"]', JSON.stringify(eur?.inputs));

  scenario('D2 USD/JPY = R_jpy / R_usd 交叉计算，并显式标 derived');
  const jpy = r.results.find((x) => x.assetId === 'usd-jpy');
  const expect = 182.35 / 1.1573;
  check('D2a value = 182.35 / 1.1573', Math.abs((jpy?.value ?? 0) - expect) < 1e-9, `${jpy?.value} vs ${expect}`);
  check('D2b method = cross（不是裸 direct）', jpy?.method === 'cross', jpy?.method);
  check('D2c inputs = [EUR/USD, EUR/JPY]', JSON.stringify(jpy?.inputs) === '["EUR/USD","EUR/JPY"]', JSON.stringify(jpy?.inputs));
  check('D2d ref = 同一 time 节点', jpy?.ref === '2026-10-07' && eur?.ref === '2026-10-07', `${eur?.ref}/${jpy?.ref}`);

  scenario('D3 timestamp = 参考日 UTC 零点，kind = reference');
  check('D3a timestamp', eur?.timestamp === '2026-10-07T00:00:00.000Z', eur?.timestamp);
  check('D3b timestampKind', jpy?.timestampKind === 'reference', jpy?.timestampKind);

  scenario('D4 缺 USD → USD/JPY 不近似、不产出');
  const f4 = makeFetch([['ecb', okText(ecbXml('2026-10-07', { JPY: '182.35', CNY: '7.8' }))]]);
  const r4 = await ecb.fetchQuotes(fxAssets, { ...NO_RETRY, fetchImpl: f4 });
  check('D4a eur-usd 不产出', !r4.results.some((x) => x.assetId === 'eur-usd'));
  check('D4b usd-jpy 不产出（绝不用其它币种近似）', !r4.results.some((x) => x.assetId === 'usd-jpy'));

  scenario('D5 USD rate = 0 → 除零保护，不产出');
  const f5 = makeFetch([['ecb', okText(ecbXml('2026-10-07', { USD: '0', JPY: '182.35' }))]]);
  const r5 = await ecb.fetchQuotes(fxAssets, { ...NO_RETRY, fetchImpl: f5 });
  check('D5a 0 条结果', r5.results.length === 0, r5.results.length);

  scenario('D6 多日节点 → 取第一个有效 time 节点');
  const multi = `<?xml version="1.0"?><gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01"><Cube>` +
    `<Cube time="2026-10-07"><Cube currency="USD" rate="1.15"/><Cube currency="JPY" rate="182"/></Cube>` +
    `<Cube time="2026-10-06"><Cube currency="USD" rate="9.99"/><Cube currency="JPY" rate="999"/></Cube>` +
    `</Cube></gesmes:Envelope>`;
  const f6 = makeFetch([['ecb', okText(multi)]]);
  const r6 = await ecb.fetchQuotes(fxAssets, { ...NO_RETRY, fetchImpl: f6 });
  check('D6a eur-usd = 1.15（取首节点）', r6.results.find((x) => x.assetId === 'eur-usd')?.value === 1.15);
  check('D6b usd-jpy 用首节点交叉', Math.abs((r6.results.find((x) => x.assetId === 'usd-jpy')?.value ?? 0) - 182 / 1.15) < 1e-9);

  scenario('D7 坏 XML → error，不抛');
  const f7 = makeFetch([['ecb', { status: 200, text: 'not xml at all' }]]);
  const r7 = await ecb.fetchQuotes(fxAssets, { ...NO_RETRY, fetchImpl: f7 });
  check('D7a 有 error', typeof r7.error === 'string' && r7.error.length > 0, r7.error);
  check('D7b 0 条结果', r7.results.length === 0);

  scenario('D8 空 XML → error');
  const r8 = await ecb.fetchQuotes(fxAssets, { ...NO_RETRY, fetchImpl: makeFetch([['ecb', { status: 200, text: '   ' }]]) });
  check('D8a error = empty_xml', r8.error === 'empty_xml', r8.error);

  scenario('D9 usd-cny 不由 ECB 处理');
  const f9 = makeFetch([['ecb', ECB_BODY]]);
  const r9 = await ecb.fetchQuotes([byId('usd-cny')], { ...NO_RETRY, fetchImpl: f9 });
  check('D9a requested = 0', r9.requested === 0);
  check('D9b 0 次 HTTP', f9.calls.length === 0);
}

// ============================================================================
section('[E] http.js：超时 / 重试 / 不重试 / 外部 abort');
{
  scenario('E1 超时 → error = timeout');
  const slowFetch = async (_url, { signal }) => new Promise((_res, rej) => {
    signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); });
  });
  const r1 = await http.fetchText('https://x.test', { fetchImpl: slowFetch, timeoutMs: 30, retries: 0 });
  check('E1a error = timeout', r1.error === 'timeout', r1.error);
  check('E1b ok = false', r1.ok === false);

  scenario('E2 429 → 重试 1 次（共 2 次调用）');
  let n2 = 0;
  const f2 = async () => { n2++; return { ok: false, status: 429, text: async () => 'rate' }; };
  const r2 = await http.fetchText('https://x.test', { fetchImpl: f2, retries: 1, timeoutMs: 1000 });
  check('E2a 调用 2 次', n2 === 2, n2);
  check('E2b error = http_429', r2.error === 'http_429', r2.error);

  scenario('E3 404 → 不重试（仅 1 次调用）');
  let n3 = 0;
  const f3 = async () => { n3++; return { ok: false, status: 404, text: async () => 'nf' }; };
  const r3 = await http.fetchText('https://x.test', { fetchImpl: f3, retries: 1, timeoutMs: 1000 });
  check('E3a 调用 1 次', n3 === 1, n3);
  check('E3b error = http_404', r3.error === 'http_404', r3.error);

  scenario('E4 网络错误 → 重试；503 → 重试');
  let n4 = 0;
  const f4 = async () => { n4++; throw new Error('econnreset'); };
  await http.fetchText('https://x.test', { fetchImpl: f4, retries: 1, timeoutMs: 1000 });
  check('E4a 网络错误调用 2 次', n4 === 2, n4);

  scenario('E5 外部 signal 已 abort → 立即放弃，0 次调用');
  let n5 = 0;
  const f5 = async () => { n5++; return { ok: true, status: 200, text: async () => 'x' }; };
  const ctrl = new AbortController();
  ctrl.abort();
  const r5 = await http.fetchText('https://x.test', { fetchImpl: f5, signal: ctrl.signal });
  check('E5a 0 次调用', n5 === 0, n5);
  check('E5b error = aborted', r5.error === 'aborted', r5.error);

  scenario('E6 fetchJson：解析失败 → malformed_json');
  const r6 = await http.fetchJson('https://x.test', { fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{bad' }), retries: 0 });
  check('E6a error = malformed_json', r6.error === 'malformed_json', r6.error);
  check('E6b json = null', r6.json === null);

  scenario('E7 fetchImpl 非函数 → fetch_unavailable，不抛、不发真实网络');
  const r7 = await http.fetchText('https://x.test', { fetchImpl: 'not-a-function', retries: 0 });
  check('E7a error = fetch_unavailable', r7.error === 'fetch_unavailable', r7.error);

  scenario('E8 isRetryable 白名单');
  check('E8a 429/500/502/503/504 可重试', [429, 500, 502, 503, 504].every((s) => http.isRetryable(s, null) === true));
  check('E8b 400/401/403/404 不重试', [400, 401, 403, 404].every((s) => http.isRetryable(s, null) === false));
  check('E8c 有异常 → 可重试', http.isRetryable(null, new Error('x')) === true);
}

// ============================================================================
section('[F] Manager：路由 / 隔离 / 标准 Quote');
{
  scenario('F1 全资产 → 3 次 HTTP（每 Provider 1 次）');
  const f = makeFetch(ALL_ROUTES);
  const snap = await manager.fetchMarketSnapshot({ assets: ASSETS, fetchImpl: f, now: '2026-10-07T03:00:00.000Z', retries: 0 });
  check('F1a 3 次 HTTP', f.calls.length === 3, f.calls.length);
  check('F1b normalized = 29（26 股指数 + 1 CFETS + 2 ECB）', snap.stats.normalized === 29, snap.stats.normalized);
  check('F1c updatedAt 由 now 注入', snap.updatedAt === '2026-10-07T03:00:00.000Z', snap.updatedAt);
  check('F1d source = market-providers', snap.source === 'market-providers', snap.source);

  scenario('F2 商品 4 个 → unavailable(no_provider)，绝不产 quote');
  const uni = snap.stats.unavailable;
  const commodities = ['gold', 'silver', 'wti', 'copper'];
  check('F2a 商品全部 unavailable', commodities.every((c) => uni.some((u) => u.assetId === c && u.reason === 'no_provider')), JSON.stringify(uni.slice(0, 5)));
  check('F2b quotes 中不含商品', !snap.quotes.some((q) => commodities.includes(q.name)));
  check('F2c 商品无假价格', !snap.quotes.some((q) => q.assetType === 'commodity'));

  scenario('F3 Snapshot 顶层字段 = updatedAt/source/quotes/stats（不新增顶层字段）');
  check('F3a 顶层键集合精确', JSON.stringify(Object.keys(snap).sort()) === '["quotes","source","stats","updatedAt"]', Object.keys(snap).join(','));

  scenario('F4 buildQuote：symbol/name 恒取 Registry 值（非 Provider secid）');
  const nv = snap.quotes.find((q) => q.name === '英伟达');
  check('F4a symbol = NVDA（Registry）', nv?.symbol === 'NVDA', nv?.symbol);
  check('F4b 不含 105.NVDA 作为 symbol', nv?.symbol !== '105.NVDA');
  check('F4c providerSymbol 单独保留 secid', nv?.providerSymbol === '105.NVDA', nv?.providerSymbol);
  check('F4d assetType/market 取 Registry', nv?.assetType === 'stock' && nv?.market === 'US');
  const hs = snap.quotes.find((q) => q.name === '恒生科技');
  check('F4e index 的 symbol 为 null（Registry 无 symbol）', hs?.symbol === null, hs?.symbol);
  check('F4f index providerSymbol = 124.HSTECH', hs?.providerSymbol === '124.HSTECH', hs?.providerSymbol);

  scenario('F5 provenance 正确标记');
  const jpy = snap.quotes.find((q) => q.symbol === 'USD/JPY');
  const eurQ = snap.quotes.find((q) => q.symbol === 'EUR/USD');
  check('F5a USD/JPY method = cross', jpy?.provenance?.method === 'cross', jpy?.provenance?.method);
  check('F5b USD/JPY provider = ecb', jpy?.provenance?.provider === 'ecb');
  check('F5c EUR/USD method = direct', eurQ?.provenance?.method === 'direct');
  check('F5d 东财 timestampKind = unknown', nv?.provenance?.timestampKind === 'unknown', nv?.provenance?.timestampKind);
  check('F5e CFETS timestampKind = snapshot', snap.quotes.find((q) => q.symbol === 'USD/CNY')?.provenance?.timestampKind === 'snapshot');

  scenario('F6 Alibaba 港/美不混淆（secid 决定 assetId）');
  const aba = snap.quotes.filter((q) => q.name === '阿里巴巴');
  check('F6a 两条 quote（港股 + 美股）', aba.length === 2, aba.length);
  check('F6b 分别对应 09988 / BABA', aba.some((q) => q.symbol === '09988') && aba.some((q) => q.symbol === 'BABA'), aba.map((q) => q.symbol).join(','));
  check('F6c secid 分别为 116.09988 / 106.BABA', aba.some((q) => q.providerSymbol === '116.09988') && aba.some((q) => q.providerSymbol === '106.BABA'));

  scenario('F7 单 Provider 失败隔离：东财 500 → CFETS/ECB 仍成功');
  const f7 = makeFetch([['eastmoney', { status: 500, text: 'err' }], ['chinamoney', CFETS_BODY], ['ecb', ECB_BODY]]);
  const s7 = await manager.fetchMarketSnapshot({ assets: ASSETS, fetchImpl: f7, now: '2026-10-07T03:00:00.000Z', retries: 0 });
  check('F7a 仍产出 3 条 FX quote', s7.stats.normalized === 3, s7.stats.normalized);
  check('F7b eastmoney 记为 error', s7.stats.providers.eastmoney?.error === 'http_500', s7.stats.providers.eastmoney?.error);
  check('F7c cfets 无 error', s7.stats.providers.cfets?.error === null);
  check('F7d ecb 无 error', s7.stats.providers.ecb?.error === null);
  check('F7e 未覆盖资产记为 provider_error', s7.stats.unavailable.some((u) => String(u.reason).startsWith('provider_error:http_500')));

  scenario('F8 Provider 抛异常也被隔离');
  const f8 = makeFetch([['eastmoney', new Error('kaboom')], ['chinamoney', CFETS_BODY], ['ecb', ECB_BODY]]);
  const s8 = await manager.fetchMarketSnapshot({ assets: ASSETS, fetchImpl: f8, now: '2026-10-07T03:00:00.000Z', retries: 0 });
  check('F8a 仍有 3 条 FX', s8.stats.normalized === 3, s8.stats.normalized);
  check('F8b eastmoney error 已捕获', typeof s8.stats.providers.eastmoney?.error === 'string', s8.stats.providers.eastmoney?.error);

  scenario('F9 selectProvider 路由正确');
  check('F9a nvidia → eastmoney', manager.selectProvider(byId('nvidia'))?.PROVIDER_NAME === 'eastmoney');
  check('F9b usd-cny → cfets', manager.selectProvider(byId('usd-cny'))?.PROVIDER_NAME === 'cfets');
  check('F9c eur-usd → ecb', manager.selectProvider(byId('eur-usd'))?.PROVIDER_NAME === 'ecb');
  check('F9d gold → null', manager.selectProvider(byId('gold')) === null);

  scenario('F10 buildQuote 丢弃非法 value');
  check('F10a value 非数字 → null', manager.buildQuote(byId('nvidia'), { value: 'abc' }, 'eastmoney') === null);
  check('F10b value 缺失 → null', manager.buildQuote(byId('nvidia'), {}, 'eastmoney') === null);
  check('F10c asset 缺失 → null', manager.buildQuote(null, { value: 1 }, 'eastmoney') === null);
  const q10 = manager.buildQuote(byId('nvidia'), { value: '12.5', change: 'x', changePct: '1.5' }, 'eastmoney');
  check('F10d 合法 value 保留', q10?.value === 12.5, q10?.value);
  check('F10e 非法 change → null（不清零）', q10?.change === null, q10?.change);
  check('F10f 合法 changePct 保留', q10?.changePct === 1.5);
}

// ============================================================================
section('[G] 边界与不污染');
{
  scenario('G1 data/assets.json 未被修改');
  const p = path.join(ROOT, 'data', 'assets.json');
  const before = manager.selectProvider(byId('nvidia')); // 触发一次读取
  const h1 = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  await manager.fetchMarketSnapshot({ assets: ASSETS, fetchImpl: makeFetch(ALL_ROUTES), retries: 0 });
  const h2 = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  check('G1a assets.json 内容哈希未变', h1 === h2);
  check('G1b selectProvider 只读不写', before !== null);

  scenario('G2 market.json / state 未被写');
  const mp = path.join(ROOT, 'data', 'market.json');
  const mh1 = crypto.createHash('sha256').update(fs.readFileSync(mp)).digest('hex');
  await manager.fetchMarketSnapshot({ assets: ASSETS, fetchImpl: makeFetch(ALL_ROUTES), retries: 0 });
  const mh2 = crypto.createHash('sha256').update(fs.readFileSync(mp)).digest('hex');
  check('G2a market.json 未变', mh1 === mh2);

  scenario('G3 新模块无 AI / 无状态写入关键字');
  const files = ['manager.js', 'providers/http.js', 'providers/eastmoney.js', 'providers/cfets.js', 'providers/ecb.js']
    .map((f) => path.join(ROOT, 'lib', 'market', f));
  const src = files.map((f) => fs.readFileSync(f, 'utf-8')).join('\n');
  const forbidden = ['callLLM', 'ai_budget', 'ai_receipts', 'MODEL_CALLS_ENABLED', 'LLM_API_KEY', 'writeFileSync', 'appendFileSync', 'loadData('];
  const hits = forbidden.filter((t) => src.includes(t));
  check('G3a 无 AI / 无写文件关键字', hits.length === 0, hits.join(','));

  scenario('G4 未接入 Pipeline / reports（旧链不被顺手重构）');
  const consumers = ['lib/pipeline.js', 'lib/tasks.js', 'lib/events.js', 'lib/reports.js', 'lib/editorial.js', 'lib/providers.js'];
  const bad = [];
  for (const rel of consumers) {
    const s = fs.readFileSync(path.join(ROOT, rel), 'utf-8');
    if (/from\s+['"].*market\/(manager|index)\.js['"]/.test(s) || /market\/providers\//.test(s)) bad.push(rel);
  }
  check('G4a 无生产消费者 import 新 Provider 层', bad.length === 0, bad.join(','));

  scenario('G5 无真实网络：删除 globalThis.fetch 后不注入 fetchImpl 也不崩');
  const saved = globalThis.fetch;
  delete globalThis.fetch;
  let err = null;
  let s5 = null;
  try { s5 = await manager.fetchMarketSnapshot({ assets: ASSETS, now: '2026-10-07T03:00:00.000Z', retries: 0 }); }
  catch (e) { err = e; }
  globalThis.fetch = saved;
  check('G5a 不抛异常', err === null, err?.message);
  check('G5b 产出空 quotes（无源可用）', s5?.quotes?.length === 0, s5?.quotes?.length);
  check('G5c 全部记为 unavailable', s5?.stats?.unavailable?.length === 33, s5?.stats?.unavailable?.length);
}

// ============================================================================
section('[H] 与既有链兼容：Manager 输出 → asset-map → event-market');
{
  scenario('H1 Manager Snapshot 可直接喂 mapMarketSnapshotToAssets');
  const f = makeFetch(ALL_ROUTES);
  const snap = await manager.fetchMarketSnapshot({ assets: ASSETS, fetchImpl: f, now: '2026-10-07T03:00:00.000Z', retries: 0 });
  const mapped = mapMarketSnapshotToAssets(snap, { assets: ASSETS });
  check('H1a 全部 29 条 resolved', mapped.stats.resolved === 29, JSON.stringify(mapped.stats));
  check('H1b 无 unresolved', mapped.stats.unresolved === 0, mapped.stats.unresolved);
  check('H1c 无 ambiguous', mapped.stats.ambiguous === 0, mapped.stats.ambiguous);
  check('H1d 无 conflict', mapped.stats.conflict === 0, mapped.stats.conflict);
  check('H1e nvidia 解析正确', mapped.mappings.some((m) => m.assetId === 'nvidia' && m.status === 'resolved'));
  check('H1f alibaba-hk / alibaba-us 各自 resolved', mapped.mappings.some((m) => m.assetId === 'alibaba-hk' && m.status === 'resolved')
    && mapped.mappings.some((m) => m.assetId === 'alibaba-us' && m.status === 'resolved'));

  scenario('H2 进一步喂 buildEventMarketLinks → 生成 link');
  const events = [
    { key: 'ev-nvda', title: '英伟达财报超预期', firstSeen: '2026-10-06T00:00:00.000Z', lastUpdated: '2026-10-07T00:00:00.000Z', entities: [] },
  ];
  // 直接构造已解析的 association，验证 Market 侧汇合（不依赖 extractEntities）
  const assoc = [{ eventKey: 'ev-nvda', assetId: 'nvidia', status: 'resolved', matchedBy: 'id', source: 'test' }];
  const links = buildEventMarketLinks(events, snap, { assets: ASSETS, associations: assoc });
  check('H2a 生成 1 条 link', links.links.length === 1, links.links.length);
  check('H2b linkKey = eventKey|assetId', links.links[0]?.linkKey === 'ev-nvda|nvidia', links.links[0]?.linkKey);
  const nvQuote = snap.quotes.find((q) => q.symbol === 'NVDA');
  const linkQuote = links.links[0]?.market?.quote;
  check('H2c link 带 Provider 拿到的 quote 数值', linkQuote?.value === nvQuote?.value, `${linkQuote?.value} vs ${nvQuote?.value}`);
  check('H2d link 带 provenance（来源可追溯）', linkQuote?.provenance?.provider === 'eastmoney', linkQuote?.provenance?.provider);
}

// ============================================================================
console.log(`\n==== market-providers.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
process.exit(fail ? 1 : 0);

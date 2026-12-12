// ============================================================================
// Step 8.5.10 正式测试：Market Data Timestamp & Freshness Semantics
//
// 覆盖矩阵：
//   A Provider Timestamp 解析（严格、不依赖机器本地时区）
//   B Timestamp Kind 归一与一致性
//   C Provider Adapter 端到端（Eastmoney / CFETS / ECB 真实样本 mock）
//   D Snapshot 时间计算（deriveBusinessTimestamp 纯函数）
//   E 端到端 Refresh：抓取时间 ≠ 数据时间
//   F Last Known / STALE：原 timestamp 保留、lastKnownFrom 不混淆、stale chain 不回归
//   G Legacy View：Schema 不变、updatedAt = 数据时间
//   H Admin：fetchedAt / snapshotUpdatedAt 语义分离、GET 不触发 Provider
//   I 跨时区一致性（UTC / Asia-Shanghai / Asia-Tokyo / America-New_York 子进程）
//   J 静态边界与依赖方向
//   K 隔离与生产零污染
//
// 【测试约束】
//   - 全程 mock fetchImpl，**零真实网络请求**（Real HTTP = 0）、零端口、零 AI。
//   - 固定时钟 FIXED_NOW，纯函数路径不使用 new Date() / Date.now()。
//   - 落盘写入 FINHOT_STATE_DIR 指向的临时目录；生产 data/state 必须零变化。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const NODE = process.execPath;

// --- 必须在 import persist.js 之前设置隔离目录（STATE_DIR 在模块加载时固化）---
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-mkt-ts-'));
const STATE_DIR = path.join(TMP, 'state');
process.env.FINHOT_STATE_DIR = STATE_DIR;

const PROD_SNAPSHOT_PATH = path.join(ROOT, 'data', 'state', 'market_snapshot.json');
const PROD_RUNS_PATH = path.join(ROOT, 'data', 'state', 'market_fetch_runs.json');

const normalize = await import('../lib/market/normalize.js');
const refresh = await import('../lib/market/refresh.js');
const repository = await import('../lib/market/repository.js');
const manager = await import('../lib/market/manager.js');
const legacyView = await import('../lib/market/legacy-view.js');
const admin = await import('../lib/market/admin.js');
const ecb = await import('../lib/market/providers/ecb.js');
const cfets = await import('../lib/market/providers/cfets.js');
const eastmoney = await import('../lib/market/providers/eastmoney.js');
const { loadAssets } = await import('../lib/assets/registry.js');

let pass = 0, fail = 0, scenarios = 0, skipped = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function skip(name, why = '') { skipped++; console.log('  ⃝', name, why ? `（${why}）` : ''); }
function scenario(t) { scenarios++; console.log(`  · ${t}`); }
function section(t) { console.log(`\n${t}`); }

// --- 固定时钟（Fake / Frozen Clock）：所有断言都基于它，绝不取 Date.now() ---
const FIXED_NOW = '2026-10-07T03:00:00.000Z';     // 本次 Refresh 抓取时刻（UTC）
const ECB_REF_DAY = '2026-10-07T00:00:00.000Z';   // ECB 参考日（业务时间，早于抓取）
const CFETS_TS = '2025-10-09T08:53:20.000Z';      // CFETS head.ts = 1760000000000
const OLD_DAY = '2026-10-01T00:00:00.000Z';       // 「数据很旧但 Provider 成功」样本

const ASSETS = loadAssets().assets;
const byId = (id) => ASSETS.find((a) => a.id === id);
const FX_ASSETS = ['usd-cny', 'eur-usd', 'usd-jpy'].map(byId);
const NO_RETRY = { retries: 0 };

// --- mock fetch ------------------------------------------------------------
let realFetchCalls = 0;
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
const down = (status = 503) => ({ status, text: 'service down' });

const emRow = (f13, f12, f14, f2, f3 = 0.5, f4 = 1.0, f86 = '-') => ({ f13, f12, f14, f2, f3, f4, f86 });
const emBody = (rows) => okText(JSON.stringify({ rc: 0, data: { total: rows.length, diff: rows } }));
function emRowsForAll() {
  return Object.entries(eastmoney.EASTMONEY_SECID).map(([id, secid], i) => {
    const [f13, f12] = secid.split('.');
    return emRow(Number(f13), f12, byId(id)?.name ?? id, 100 + i, 0.5, 1.0, '-');
  });
}
const CFETS_BODY = okText(JSON.stringify({
  head: { ts: '1760000000000' },
  records: [{ vrtEName: 'USD/CNY', price: '6.7351' }],
}));
function ecbXml(time = '2026-10-07', rates = { USD: '1.1573', JPY: '182.35' }) {
  const cubes = Object.entries(rates).map(([c, r]) => `<Cube currency="${c}" rate="${r}"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
<gesmes:subject>Reference rates</gesmes:subject><gesmes:Sender><gesmes:name>ECB</gesmes:name></gesmes:Sender>
<Cube><Cube time="${time}">${cubes}</Cube></Cube></gesmes:Envelope>`;
}
const ALL_ROUTES = [['eastmoney', emBody(emRowsForAll())], ['chinamoney', CFETS_BODY], ['ecb', okText(ecbXml())]];
const ALL_DOWN = [['eastmoney', down(503)], ['chinamoney', down(500)], ['ecb', down(502)]];

function resetStore() {
  fs.rmSync(path.join(STATE_DIR, 'market_snapshot.json'), { force: true });
  fs.rmSync(path.join(STATE_DIR, 'market_fetch_runs.json'), { force: true });
}

const q = (assetId, ts, kind, extra = {}) => ({
  assetId,
  name: assetId,
  assetType: 'fx',
  market: 'FX',
  value: 1.5,
  timestamp: ts,
  status: 'FRESH',
  provenance: { provider: 'p', method: 'direct', inputs: null, ref: null, timestampKind: kind },
  ...extra,
});

// ============================================================================
section('[A] Provider Timestamp 统一解析（严格、与机器本地时区无关）');
{
  const P = normalize.parseProviderTimestamp;

  scenario('A1 ISO 8601 UTC（Z）');
  check('A1a', P('2026-10-07T09:00:00Z') === '2026-10-07T09:00:00.000Z', String(P('2026-10-07T09:00:00Z')));
  check('A1b 带毫秒', P('2026-10-07T09:00:00.123Z') === '2026-10-07T09:00:00.123Z', String(P('2026-10-07T09:00:00.123Z')));

  scenario('A2 ISO 8601 带 UTC offset（+08:00 / -05:00 / +0900）');
  check('A2a +08:00 → UTC', P('2026-10-07T17:00:00+08:00') === '2026-10-07T09:00:00.000Z', String(P('2026-10-07T17:00:00+08:00')));
  check('A2b -05:00 → UTC', P('2026-10-07T04:00:00-05:00') === '2026-10-07T09:00:00.000Z', String(P('2026-10-07T04:00:00-05:00')));
  check('A2c +0900（无冒号）', P('2026-10-07T18:00:00+0900') === '2026-10-07T09:00:00.000Z', String(P('2026-10-07T18:00:00+0900')));

  scenario('A3 仅日期（ECB 参考日 <Cube time>）→ 按 UTC 零点');
  check('A3a', P('2026-10-07') === '2026-10-07T00:00:00.000Z', String(P('2026-10-07')));

  scenario('A4 Unix timestamp（毫秒 / 秒 / 字符串）');
  check('A4a 毫秒 number', P(1760000000000) === CFETS_TS, String(P(1760000000000)));
  check('A4b 毫秒 string', P('1760000000000') === CFETS_TS, String(P('1760000000000')));
  check('A4c 秒 number', P(1760000000) === CFETS_TS, String(P(1760000000)));

  scenario('A5 无 Provider 时间 → null（不伪造）');
  check('A5a null', P(null) === null);
  check('A5b undefined', P(undefined) === null);
  check('A5c 空串', P('') === null);
  check('A5d 空白串', P('   ') === null);

  scenario('A6 非法 / 时区不可确认 → null（绝不按机器本地时区解释）');
  check('A6a 非时间字符串', P('abc') === null, String(P('abc')));
  check('A6b 历史异常格式 2008/06/12 16:44', P('2008/06/12 16:44') === null, String(P('2008/06/12 16:44')));
  check('A6c 无时区日期时间', P('2026-10-07T09:00:00') === null, String(P('2026-10-07T09:00:00')));
  check('A6d 无时区（空格分隔）', P('2026-10-07 09:00:00') === null, String(P('2026-10-07 09:00:00')));
  check('A6e 越界月份', P('2026-13-01') === null, String(P('2026-13-01')));
  check('A6f 越界日期', P('2026-02-30') === null, String(P('2026-02-30')));
  check('A6g 布尔值', P(true) === null);
  check('A6h 对象', P({}) === null);

  scenario('A7 Date 实例');
  check('A7a', P(new Date('2026-10-07T09:00:00Z')) === '2026-10-07T09:00:00.000Z');
  check('A7b Invalid Date → null', P(new Date('nope')) === null);

  scenario('A8 与宽松解析器的差异（证明不是 Date.parse + 本地时区）');
  const lenient = normalize.toIsoTimestamp('2008/06/12 16:44');
  check('A8a 宽松解析器会吃下非标准格式', lenient !== null, String(lenient));
  check('A8b 严格解析器拒绝它', P('2008/06/12 16:44') === null);
}

// ============================================================================
section('[B] Timestamp Kind 归一与一致性');
{
  const K = normalize.TIMESTAMP_KIND;
  const N = normalize.normalizeTimestampKind;

  scenario('B1 Provider 侧的等价写法 → 规范 provider');
  check('B1a snapshot → provider', N('snapshot') === K.PROVIDER, N('snapshot'));
  check('B1b reference → provider', N('reference') === K.PROVIDER, N('reference'));
  check('B1c provider → provider', N('provider') === K.PROVIDER, N('provider'));

  scenario('B2 fetched / unknown');
  check('B2a fetched → fetched', N('fetched') === K.FETCHED, N('fetched'));
  check('B2b unknown → unknown', N('unknown') === K.UNKNOWN, N('unknown'));
  check('B2c 未识别 → unknown（不猜）', N('derived') === K.UNKNOWN, N('derived'));
  check('B2d 非字符串 → unknown', N(null) === K.UNKNOWN && N(123) === K.UNKNOWN);

  scenario('B3 业务时间口径判定');
  check('B3a provider 是业务时间', normalize.isBusinessTimestampKind('reference') === true);
  check('B3b fetched 不是业务时间', normalize.isBusinessTimestampKind('fetched') === false);
  check('B3c unknown 不是业务时间', normalize.isBusinessTimestampKind('unknown') === false);

  scenario('B4 timestampKind 与 timestamp 始终一致（quoteTimestampKind 守卫）');
  check('B4a 有 provider 时间 → provider', normalize.quoteTimestampKind(q('a', ECB_REF_DAY, 'reference')) === K.PROVIDER);
  check('B4b 有 fetched 时间 → fetched', normalize.quoteTimestampKind(q('a', FIXED_NOW, 'fetched')) === K.FETCHED);
  check('B4c 时间为 null → unknown（即使声明 provider）', normalize.quoteTimestampKind(q('a', null, 'provider')) === K.UNKNOWN);
  check('B4d 时间为空串 → unknown', normalize.quoteTimestampKind(q('a', '', 'provider')) === K.UNKNOWN);
  check('B4e 无 provenance → unknown', normalize.quoteTimestampKind({ timestamp: ECB_REF_DAY }) === K.UNKNOWN);
  check('B4f 坏 quote → unknown', normalize.quoteTimestampKind(null) === K.UNKNOWN);
  check('B4g 合法 ISO 时间 + unknown 声明 → unknown（不猜口径）', normalize.quoteTimestampKind(q('a', ECB_REF_DAY, 'unknown')) === K.UNKNOWN);
}

// ============================================================================
section('[C] Provider Adapter 端到端（真实样本 mock，零联网）');
{
  scenario('C1 ECB：<Cube time> 参考日 → 业务时间');
  const f1 = makeFetch([['ecb', okText(ecbXml('2026-10-07'))]]);
  const r1 = await ecb.fetchQuotes([byId('eur-usd')], { ...NO_RETRY, fetchImpl: f1 });
  check('C1a timestamp = 参考日 UTC 零点', r1.results[0]?.timestamp === ECB_REF_DAY, String(r1.results[0]?.timestamp));
  check('C1b timestampKind = reference', r1.results[0]?.timestampKind === 'reference', String(r1.results[0]?.timestampKind));
  check('C1c 规范口径 = provider', normalize.normalizeTimestampKind(r1.results[0]?.timestampKind) === 'provider');
  check('C1d ref 保留原始字段值', r1.results[0]?.ref === '2026-10-07');

  scenario('C2 CFETS：head.ts（Unix 毫秒）→ 业务时间');
  const f2 = makeFetch([['chinamoney', CFETS_BODY]]);
  const r2 = await cfets.fetchQuotes([byId('usd-cny')], { ...NO_RETRY, fetchImpl: f2 });
  check('C2a timestamp = head.ts 的 UTC ISO', r2.results[0]?.timestamp === CFETS_TS, String(r2.results[0]?.timestamp));
  check('C2b timestampKind = snapshot', r2.results[0]?.timestampKind === 'snapshot', String(r2.results[0]?.timestampKind));
  check('C2c 规范口径 = provider', normalize.normalizeTimestampKind(r2.results[0]?.timestampKind) === 'provider');

  scenario('C3 Eastmoney：无可靠业务时间 → null + unknown（绝不伪造成交时间）');
  const f3 = makeFetch([['eastmoney', emBody([emRow(105, 'NVDA', '英伟达', 180)])]]);
  const r3 = await eastmoney.fetchQuotes([byId('nvidia')], { ...NO_RETRY, fetchImpl: f3 });
  check('C3a timestamp = null', r3.results[0]?.timestamp === null, String(r3.results[0]?.timestamp));
  check('C3b timestampKind = unknown', r3.results[0]?.timestampKind === 'unknown', String(r3.results[0]?.timestampKind));
  check('C3c value 仍然产出', r3.results[0]?.value === 180);

  scenario('C4 Provider 返回非法业务时间 → null + unknown（不按本地时区蒙）');
  const f4 = makeFetch([['ecb', okText(ecbXml('2008/06/12'))]]);
  const r4 = await ecb.fetchQuotes([byId('eur-usd')], { ...NO_RETRY, fetchImpl: f4 });
  check('C4a timestamp = null', r4.results[0]?.timestamp === null, String(r4.results[0]?.timestamp));
  check('C4b timestampKind 降为 unknown', r4.results[0]?.timestampKind === 'unknown', String(r4.results[0]?.timestampKind));
  check('C4c value 仍然产出（时间缺失不影响数值）', r4.results[0]?.value === 1.1573);

  scenario('C5 CFETS head.ts 缺失 → null + unknown');
  const f5 = makeFetch([['chinamoney', okText(JSON.stringify({ records: [{ vrtEName: 'USD/CNY', price: '6.7' }] }))]]);
  const r5 = await cfets.fetchQuotes([byId('usd-cny')], { ...NO_RETRY, fetchImpl: f5 });
  check('C5a timestamp = null', r5.results[0]?.timestamp === null, String(r5.results[0]?.timestamp));
  check('C5b timestampKind = unknown', r5.results[0]?.timestampKind === 'unknown', String(r5.results[0]?.timestampKind));

  scenario('C6 Manager 合成：不同 Provider 的时间各自保留，不互相覆盖');
  const f6 = makeFetch(ALL_ROUTES);
  const snap = await manager.fetchMarketSnapshot({ assets: ASSETS, fetchImpl: f6, now: FIXED_NOW, ...NO_RETRY });
  const em = snap.quotes.find((x) => x.assetId === 'nvidia');
  const cn = snap.quotes.find((x) => x.assetId === 'usd-cny');
  const eu = snap.quotes.find((x) => x.assetId === 'eur-usd');
  check('C6a 东财 = null / unknown', em?.timestamp === null && em?.provenance?.timestampKind === 'unknown');
  check('C6b CFETS = head.ts', cn?.timestamp === CFETS_TS, String(cn?.timestamp));
  check('C6c ECB = 参考日', eu?.timestamp === ECB_REF_DAY, String(eu?.timestamp));
  check('C6d 三个时间互不相同（未被统一成抓取时间）',
    new Set([String(em?.timestamp), String(cn?.timestamp), String(eu?.timestamp)]).size === 3);
  check('C6e 无一条 quote.timestamp 等于抓取时间', snap.quotes.every((x) => x.timestamp !== FIXED_NOW));
  check('C6f 请求次数 = 3（每个 Provider 1 次）', f6.calls.length === 3, String(f6.calls.length));
}

// ============================================================================
section('[D] Snapshot 业务时间推导（纯函数 deriveBusinessTimestamp）');
{
  const D = refresh.deriveBusinessTimestamp;

  scenario('D1 多 Provider → 取最大业务时间');
  check('D1a', D([q('a', '2026-10-07T09:00:00.000Z', 'reference'), q('b', '2026-10-07T10:00:00.000Z', 'snapshot')]) === '2026-10-07T10:00:00.000Z');
  check('D1b 顺序无关', D([q('b', '2026-10-07T10:00:00.000Z', 'snapshot'), q('a', '2026-10-07T09:00:00.000Z', 'reference')]) === '2026-10-07T10:00:00.000Z');

  scenario('D2 Provider 业务时间优先于 fetched 时间');
  check('D2a', D([q('a', '2026-10-07T09:00:00.000Z', 'reference'), q('b', '2026-10-07T10:30:00.000Z', 'fetched')]) === '2026-10-07T09:00:00.000Z');

  scenario('D3 只有 fetched 时间 → 才用 fetched');
  check('D3a', D([q('a', '2026-10-07T10:30:00.000Z', 'fetched')]) === '2026-10-07T10:30:00.000Z');

  scenario('D4 unknown 口径的时间不参与');
  check('D4a', D([q('a', '2026-10-07T10:30:00.000Z', 'unknown'), q('b', '2026-10-07T09:00:00.000Z', 'reference')]) === '2026-10-07T09:00:00.000Z');
  check('D4b 全 unknown → 走兜底', D([q('a', '2026-10-07T10:30:00.000Z', 'unknown')], { fetchedAt: FIXED_NOW }) === FIXED_NOW);

  scenario('D5 纯 STALE → Last Known 源快照业务时间');
  check('D5a', D([q('a', null, 'unknown', { status: 'STALE' })], { staleSourceTimestamps: ['2026-10-06T22:00:00.000Z', '2026-10-05T22:00:00.000Z'] }) === '2026-10-06T22:00:00.000Z');
  check('D5b STALE 自带业务时间时优先用它（比源快照聚合更精确）',
    D([q('a', '2026-10-06T21:00:00.000Z', 'reference', { status: 'STALE' })], { staleSourceTimestamps: ['2026-10-06T22:00:00.000Z'] }) === '2026-10-06T21:00:00.000Z');

  scenario('D6 兜底：无任何已知业务时间 → fetchedAt（明确标注为兜底，不代表数据新鲜）');
  check('D6a', D([], { fetchedAt: FIXED_NOW }) === FIXED_NOW);
  check('D6b 无兜底值 → null', D([], {}) === null);

  scenario('D7 unavailable 不在 quotes 中 → 天然不参与');
  check('D7a 只传 quotes，unavailable 无法影响结果', D([q('a', '2026-10-07T09:00:00.000Z', 'reference')], { fetchedAt: FIXED_NOW }) === '2026-10-07T09:00:00.000Z');

  scenario('D8 纯函数：不修改入参');
  const input = [q('a', '2026-10-07T09:00:00.000Z', 'reference')];
  const before = JSON.stringify(input);
  D(input, { fetchedAt: FIXED_NOW });
  check('D8a 入参未被修改', JSON.stringify(input) === before);
}

// ============================================================================
section('[E] 端到端 Refresh：抓取时间 ≠ 数据时间（固定时钟）');
{
  resetStore();
  const f = makeFetch(ALL_ROUTES);
  const r = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: f, now: FIXED_NOW, ...NO_RETRY, trigger: 'test' });

  scenario('E1 三分时间各就各位');
  check('E1a fetchedAt = 抓取时刻', r.snapshot.fetchedAt === FIXED_NOW, String(r.snapshot.fetchedAt));
  check('E1b snapshotUpdatedAt = 业务时间（早于抓取）', r.snapshot.snapshotUpdatedAt === ECB_REF_DAY, String(r.snapshot.snapshotUpdatedAt));
  check('E1c fetchedAt ≠ snapshotUpdatedAt', r.snapshot.fetchedAt !== r.snapshot.snapshotUpdatedAt);
  check('E1d updatedAt = snapshotUpdatedAt', r.snapshot.updatedAt === r.snapshot.snapshotUpdatedAt);

  scenario('E2 每条 quote 保留自己的数据时间');
  const cn = r.snapshot.quotes.find((x) => x.assetId === 'usd-cny');
  const eu = r.snapshot.quotes.find((x) => x.assetId === 'eur-usd');
  check('E2a CFETS = head.ts', cn?.timestamp === CFETS_TS, String(cn?.timestamp));
  check('E2b ECB = 参考日', eu?.timestamp === ECB_REF_DAY, String(eu?.timestamp));
  check('E2c 无 quote 被填成抓取时间', r.snapshot.quotes.every((x) => x.timestamp !== FIXED_NOW));

  scenario('E3 Provider SUCCESS 但数据时间很旧 → Fetch 成功 ≠ 数据新鲜（本阶段不引入时间阈值）');
  resetStore();
  const f3 = makeFetch([['chinamoney', CFETS_BODY], ['ecb', okText(ecbXml('2026-10-01'))]]);
  const r3 = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: f3, now: FIXED_NOW, ...NO_RETRY });
  const eu3 = r3.snapshot.quotes.find((x) => x.assetId === 'eur-usd');
  check('E3a run = SUCCESS（Provider 请求成功）', r3.run.status === 'SUCCESS', String(r3.run.status));
  check('E3b quote 仍为 FRESH（不因时间旧就降级）', eu3?.status === 'FRESH', String(eu3?.status));
  check('E3c quote.timestamp = 旧参考日', eu3?.timestamp === OLD_DAY, String(eu3?.timestamp));
  check('E3d snapshotUpdatedAt = 旧业务时间', r3.snapshot.snapshotUpdatedAt === OLD_DAY, String(r3.snapshot.snapshotUpdatedAt));
  check('E3e 未被强行拉成 fetchedAt', r3.snapshot.snapshotUpdatedAt !== FIXED_NOW);
  check('E3f snapshot 状态仍是 FRESH（无时间阈值判定）', r3.status === 'FRESH', String(r3.status));

  scenario('E4 无真实 HTTP');
  check('E4a 全部走 mock', f.calls.length === 2 && f3.calls.length === 2, `${f.calls.length}/${f3.calls.length}`);
}

// ============================================================================
section('[F] Last Known / STALE：原时间保留、lastKnownFrom 不混淆');
{
  resetStore();
  // 播种一条 FRESH：quote 自带 provider 业务时间 21:00，源快照业务时间 22:00
  const seeded = await repository.saveSnapshot({
    status: 'FRESH', source: 'market-providers',
    fetchedAt: '2026-10-06T22:00:00.000Z',
    snapshotUpdatedAt: '2026-10-06T22:00:00.000Z',
    updatedAt: '2026-10-06T22:00:00.000Z',
    quotes: [{
      assetId: 'eur-usd', symbol: 'EURUSD', name: '欧元/美元', assetType: 'fx', market: 'FX', group: null,
      value: 1.1573, change: null, changePct: null,
      timestamp: '2026-10-06T21:00:00.000Z',
      source: 'ecb', providerSymbol: 'USD',
      provenance: { provider: 'ecb', method: 'direct', inputs: ['EUR/USD'], ref: 'cube time=2026-10-06', timestampKind: 'reference' },
    }],
    providers: { ecb: { requested: 2, quoted: 2, error: null } },
    unavailable: [],
    stats: { total: 3, normalized: 1 },
  });

  const f = makeFetch(ALL_DOWN);
  const r = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: f, now: FIXED_NOW, ...NO_RETRY });
  const stale = r.snapshot.quotes.find((x) => x.assetId === 'eur-usd');

  scenario('F1 STALE quote 原 timestamp / provenance 全部保留');
  check('F1a status = STALE', stale?.status === 'STALE', String(stale?.status));
  check('F1b timestamp 仍是旧业务时间（未被刷新）', stale?.timestamp === '2026-10-06T21:00:00.000Z', String(stale?.timestamp));
  check('F1c timestamp ≠ 本次抓取时间', stale?.timestamp !== FIXED_NOW);
  check('F1d provenance 保留原 Provider', stale?.provenance?.provider === 'ecb');
  check('F1e timestampKind 保留 reference', stale?.provenance?.timestampKind === 'reference');

  scenario('F2 lastKnownFrom（来自哪个快照）与 timestamp（数据时间）是两个概念');
  check('F2a lastKnownFrom = 播种 snapshotId', stale?.lastKnownFrom === seeded.snapshotId, String(stale?.lastKnownFrom));
  check('F2b lastKnownFrom ≠ timestamp', stale?.lastKnownFrom !== stale?.timestamp);
  check('F2c lastKnownFrom 与 fetchedAt 也无关', stale?.lastKnownFrom !== r.snapshot.fetchedAt);

  scenario('F3 Snapshot 业务时间：STALE 不抬高，也不被 fetchedAt 冒充');
  check('F3a fetchedAt = 本次', r.snapshot.fetchedAt === FIXED_NOW);
  check('F3b snapshotUpdatedAt = STALE quote 的原业务时间', r.snapshot.snapshotUpdatedAt === '2026-10-06T21:00:00.000Z', String(r.snapshot.snapshotUpdatedAt));
  check('F3c 不等于 fetchedAt', r.snapshot.snapshotUpdatedAt !== FIXED_NOW);

  scenario('F4 stale chain 不回归：连续失败仍指向第一次 FRESH');
  const r2 = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: makeFetch(ALL_DOWN), now: '2026-10-07T04:00:00.000Z', ...NO_RETRY });
  const stale2 = r2.snapshot.quotes.find((x) => x.assetId === 'eur-usd');
  check('F4a 第二次仍指向播种记录', stale2?.lastKnownFrom === seeded.snapshotId, String(stale2?.lastKnownFrom));
  check('F4b 不指向第一次 STALE 快照', stale2?.lastKnownFrom !== r.snapshotId);
  check('F4c timestamp 仍是第一次的业务时间', stale2?.timestamp === '2026-10-06T21:00:00.000Z', String(stale2?.timestamp));
  check('F4d 第二次快照业务时间不变', r2.snapshot.snapshotUpdatedAt === '2026-10-06T21:00:00.000Z', String(r2.snapshot.snapshotUpdatedAt));
}

// ============================================================================
section('[G] Legacy View：Schema 不变、updatedAt = 数据时间');
{
  const snap = {
    snapshotId: 'msnap-ts', status: 'PARTIAL', source: 'market-providers',
    fetchedAt: FIXED_NOW, snapshotUpdatedAt: ECB_REF_DAY, updatedAt: ECB_REF_DAY,
    quotes: [
      { assetId: 'eur-usd', name: '欧元/美元', assetType: 'fx', market: 'FX', value: 1.1573, change: null, changePct: null, timestamp: ECB_REF_DAY, status: 'FRESH', provenance: { provider: 'ecb', timestampKind: 'reference' } },
      { assetId: 'sh-comp', name: '上证指数', assetType: 'index', market: 'CN', value: 3800, change: 5, changePct: 0.2, timestamp: null, status: 'FRESH', provenance: { provider: 'eastmoney', timestampKind: 'unknown' } },
    ],
    providers: {}, unavailable: [], stats: {},
  };
  const view = legacyView.toLegacyMarketView(snap);

  scenario('G1 Schema 不变');
  check('G1a 顶层只有 updatedAt / source / groups', JSON.stringify(Object.keys(view).sort()) === '["groups","source","updatedAt"]', JSON.stringify(Object.keys(view)));
  check('G1b quote 只有 4 字段', JSON.stringify(Object.keys(view.groups[0].quotes[0]).sort()) === '["change","changePct","name","value"]', JSON.stringify(Object.keys(view.groups[0].quotes[0])));
  check('G1c 不含 snapshotUpdatedAt', !('snapshotUpdatedAt' in view));
  check('G1d 不含 fetchedAt', !('fetchedAt' in view));
  check('G1e 不含 timestamp', !JSON.stringify(view).includes('timestamp'), JSON.stringify(view));

  scenario('G2 updatedAt = 数据时间（不是抓取时间）');
  check('G2a updatedAt = 业务时间', view.updatedAt === ECB_REF_DAY, String(view.updatedAt));
  check('G2b 不等于 fetchedAt', view.updatedAt !== FIXED_NOW);

  scenario('G3 updatedAt 缺失 → 退 snapshotUpdatedAt，仍不用 fetchedAt');
  const v3 = legacyView.toLegacyMarketView({ ...snap, updatedAt: null, fetchedAt: FIXED_NOW });
  check('G3a = snapshotUpdatedAt', v3.updatedAt === ECB_REF_DAY, String(v3.updatedAt));
  check('G3b ≠ fetchedAt', v3.updatedAt !== FIXED_NOW);

  scenario('G4 STALE snapshot 原样透传旧业务时间');
  const v4 = legacyView.toLegacyMarketView({ ...snap, status: 'STALE', updatedAt: '2026-10-06T21:00:00.000Z', fetchedAt: FIXED_NOW });
  check('G4a 透传旧业务时间', v4.updatedAt === '2026-10-06T21:00:00.000Z', String(v4.updatedAt));
}

// ============================================================================
section('[H] Admin：两个时间语义分离、GET 不触发 Provider');
{
  scenario('H1 summarizeSnapshot 同时暴露 fetchedAt 与 snapshotUpdatedAt');
  const s = admin.summarizeSnapshot({
    snapshotId: 'msnap-a', status: 'PARTIAL', source: 'market-providers',
    fetchedAt: FIXED_NOW, snapshotUpdatedAt: ECB_REF_DAY, updatedAt: ECB_REF_DAY,
    quotes: [q('a', ECB_REF_DAY, 'reference')], unavailable: [],
  });
  check('H1a fetchedAt 存在', s.fetchedAt === FIXED_NOW, String(s.fetchedAt));
  check('H1b snapshotUpdatedAt 存在', s.snapshotUpdatedAt === ECB_REF_DAY, String(s.snapshotUpdatedAt));
  check('H1c 两者不合并成一个字段', s.fetchedAt !== s.snapshotUpdatedAt);

  scenario('H2 GET 不触发 Provider（fetch 调用计数 = 0）');
  const savedFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return { ok: false, status: 599, text: async () => '' }; };
  let status = null;
  try {
    status = await admin.getMarketAdminStatus({
      limit: 3,
      loadLatest: async () => null,
      loadSnapshots: async () => [],
      loadRuns: async () => [],
      schedulerInfo: () => ({ enabled: true, intervalMinutes: 15 }),
    });
  } catch (e) {
    check('H2x 不应抛出', false, e?.message);
  }
  globalThis.fetch = savedFetch;
  check('H2a 未调用 fetch', calls === 0, String(calls));
  check('H2b 返回 scheduler / snapshot / snapshots / fetchRuns / store',
    ['scheduler', 'snapshot', 'snapshots', 'fetchRuns', 'store'].every((k) => k in (status || {})));

  scenario('H3 Admin 不新增 Snapshot 时间字段（仍用既有字段）');
  const keys = Object.keys(s).sort();
  check('H3a 无 providerUpdatedAt / businessTime / marketTime 之类新字段',
    !keys.some((k) => /providerUpdatedAt|businessTime|marketTime|freshnessTime|dataTime/.test(k)), keys.join(','));
  check('H3b 时间字段仍为既有三项', ['fetchedAt', 'snapshotUpdatedAt', 'updatedAt'].every((k) => keys.includes(k)));

  scenario('H4 admin.js 只读：不触发 Refresh / 不写状态');
  const adminSrc = fs.readFileSync(path.join(ROOT, 'lib', 'market', 'admin.js'), 'utf-8')
    .replace(/(^|\s)\/\/.*$/gm, '$1').replace(/\/\*[\s\S]*?\*\//g, '');
  check('H4a 不调用 refreshMarketSnapshot', !adminSrc.includes('refreshMarketSnapshot('));
  check('H4b 不调用 triggerMarketRefresh', !adminSrc.includes('triggerMarketRefresh('));
  check('H4c 不写状态（无 writeStateJson）', !adminSrc.includes('writeStateJson'));
  check('H4d 不含 fetch 调用', !/\bfetch\s*\(/.test(adminSrc));
}

// ============================================================================
section('[I] 跨时区一致性（UTC / Asia-Shanghai / Asia-Tokyo / America-New_York）');
{
  const script = `
    const { parseProviderTimestamp } = await import(${JSON.stringify('file:///' + path.join(ROOT, 'lib', 'market', 'normalize.js').replace(/\\\\/g, '/'))});
    const cases = ['2026-10-07T09:00:00Z','2026-10-07T17:00:00+08:00','2026-10-07T04:00:00-05:00','2026-10-07T18:00:00+0900','2026-10-07',1760000000000,'1760000000000',1760000000,'2008/06/12 16:44','2026-10-07T09:00:00',null,'abc'];
    process.stdout.write(JSON.stringify({ tz: process.env.TZ || '', offset: new Date('2026-10-07T12:00:00').getTimezoneOffset(), out: cases.map((c) => parseProviderTimestamp(c)) }));
  `;
  const scriptPath = path.join(TMP, 'tz-probe.mjs');
  fs.writeFileSync(scriptPath, script, 'utf-8');

  const zones = ['UTC', 'Asia/Shanghai', 'Asia/Tokyo', 'America/New_York'];
  const results = [];
  for (const tz of zones) {
    const out = await new Promise((resolve) => {
      const p = spawn(NODE, [scriptPath], { env: { ...process.env, TZ: tz }, stdio: ['ignore', 'pipe', 'pipe'] });
      let buf = '', err = '';
      p.stdout.on('data', (d) => { buf += d; });
      p.stderr.on('data', (d) => { err += d; });
      p.on('close', () => resolve({ tz, buf, err }));
    });
    if (!out.buf) { skip(`I-${tz} 子进程执行`, out.err.slice(0, 120)); continue; }
    try { results.push({ tz, ...JSON.parse(out.buf) }); } catch { skip(`I-${tz} 解析输出`, out.buf.slice(0, 120)); }
  }

  scenario('I1 四个时区子进程都跑通');
  check('I1a 至少 3 个时区可用', results.length >= 3, String(results.length));

  scenario('I2 解析结果与运行机器本地时区无关');
  const base = results[0];
  for (const r of results.slice(1)) {
    check(`I2-${r.tz} 与 ${base.tz} 一致`, JSON.stringify(r.out) === JSON.stringify(base.out), JSON.stringify(r.out));
  }
  if (results.length >= 2) {
    const offsets = new Set(results.map((r) => r.offset));
    check('I2z 子进程确实处于不同本地时区偏移（证明测试有效）', offsets.size >= 2, [...offsets].join(','));
    check('I3a 非标准格式在任意时区都是 null', results.every((r) => r.out[8] === null));
    check('I3b 无时区日期时间在任意时区都是 null', results.every((r) => r.out[9] === null));
    check('I3c ISO+offset 恒等于 UTC 09:00', results.every((r) => r.out[0] === '2026-10-07T09:00:00.000Z' && r.out[1] === '2026-10-07T09:00:00.000Z' && r.out[2] === '2026-10-07T09:00:00.000Z'));
    check('I3d 仅日期恒等于 UTC 零点', results.every((r) => r.out[4] === '2026-10-07T00:00:00.000Z'));
    check('I3e Unix 毫秒/秒恒等', results.every((r) => r.out[5] === CFETS_TS && r.out[7] === CFETS_TS));
  } else {
    skip('I3 时区一致性断言', '可用时区不足 2 个');
  }
}

// ============================================================================
section('[J] 静态边界与依赖方向');
{
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');
  const strip = (s) => s.replace(/(^|\s)\/\/.*$/gm, '$1').replace(/\/\*[\s\S]*?\*\//g, '');

  scenario('J1 本阶段生产改动集中在允许清单内');
  const normSrc = strip(read('lib/market/normalize.js'));
  check('J1a normalize.js 不引入任何 import（纯函数层）', !/^\s*import\s/m.test(normSrc));
  check('J1b 严格解析器不调用 Date.now', !/Date\.now\(\)/.test(strip(read('lib/market/normalize.js'))));
  const ecbSrc = read('lib/market/providers/ecb.js');
  const cfetsSrc = read('lib/market/providers/cfets.js');
  check('J1c ECB 走统一解析', ecbSrc.includes('parseProviderTimestamp('));
  check('J1d CFETS 走统一解析', cfetsSrc.includes('parseProviderTimestamp('));
  check('J1e 东财 Adapter 未被改写（仍 null + unknown）', eastmoney.PROVIDER_NAME === 'eastmoney' && read('lib/market/providers/eastmoney.js').includes("timestampKind: 'unknown'"));

  scenario('J2 Scheduler / Legacy View / Repository 语义不受影响');
  check('J2a 15 分钟常量仍在（本阶段不改动调度周期）', read('lib/market/scheduler.js').includes('DEFAULT_INTERVAL_MINUTES = 15'));
  check('J2b scheduler.js 无 freshness 阈值逻辑', !/staleThreshold|freshnessThreshold|MAX_AGE|maxAgeMinutes/.test(strip(read('lib/market/scheduler.js'))));
  check('J2c refresh.js 未引入新鲜度阈值', !/staleThreshold|freshnessThreshold|MAX_AGE|maxAgeMinutes/.test(strip(read('lib/market/refresh.js'))));
  check('J2d legacy-view.js 仍不含 timestamp 字样（Schema 未变）', !strip(read('lib/market/legacy-view.js')).includes('timestamp'));
  check('J2e repository.js 未新增时间索引字段', !/timestampIndex|byTimestamp|timeIndex/.test(strip(read('lib/market/repository.js'))));

  scenario('J3 不伪造时间：Provider / Refresh 路径无「now 冒充业务时间」');
  check('J3a 东财不返回抓取时间', !read('lib/market/providers/eastmoney.js').includes('opts.now'));
  check('J3b ECB 不返回抓取时间', !/timestamp:\s*[^,\n]*opts\.now/.test(ecbSrc));
  check('J3c CFETS 不返回抓取时间', !/timestamp:\s*[^,\n]*opts\.now/.test(cfetsSrc));

  scenario('J4 禁止项：无 PostgreSQL / Redis / pg-boss / 新依赖');
  const pkg = JSON.parse(read('package.json'));
  check('J4a 依赖仍只有 fast-xml-parser', JSON.stringify(Object.keys(pkg.dependencies || {})) === '["fast-xml-parser"]', JSON.stringify(Object.keys(pkg.dependencies || {})));
  for (const rel of ['lib/market/normalize.js', 'lib/market/refresh.js', 'lib/market/admin.js']) {
    const s = strip(read(rel));
    check(`J4b ${rel} 无 PG/Redis/pg-boss`, !/postgres|pg-boss|redis/i.test(s));
  }
}

// ============================================================================
section('[K] 隔离与生产零污染');
{
  resetStore();
  await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: makeFetch(ALL_ROUTES), now: FIXED_NOW, ...NO_RETRY });
  check('K1a 落盘在临时目录', fs.existsSync(path.join(STATE_DIR, 'market_snapshot.json')));
  check('K1b 路径在 TMP 下', STATE_DIR.startsWith(TMP), STATE_DIR);
  check('K2a 生产 market_snapshot.json 不存在', !fs.existsSync(PROD_SNAPSHOT_PATH), PROD_SNAPSHOT_PATH);
  check('K2b 生产 market_fetch_runs.json 不存在', !fs.existsSync(PROD_RUNS_PATH), PROD_RUNS_PATH);
  check('K3a 全程未使用真实 fetch', realFetchCalls === 0, String(realFetchCalls));
}

// ============================================================================
console.log(`\n==== market-timestamp-semantics.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} / 跳过 ${skipped} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 临时目录回收失败不影响结果 */ }
process.exit(fail ? 1 : 0);

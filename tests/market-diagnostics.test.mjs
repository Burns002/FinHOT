// ============================================================================
// Step 8.5.12 正式测试：Market Data Quality Diagnostics & Explainability
//
// 覆盖矩阵：
//   A FRESH            status=FRESH + freshness=FRESH → provider_fresh
//   B Data Stale       status=FRESH + freshness=STALE → provider_data_stale（**不是** Provider 失败）
//   C Unknown          timestampKind=unknown → no_business_timestamp（Eastmoney 同款）
//   D Last Known       status=STALE + lastKnownFrom → last_known_*（availability 与 freshness 两维分离）
//   E Unavailable      无值 → unavailable；不可用 ≠ 陈旧
//   F Future timestamp 业务时间晚于参照时刻 → future_timestamp（与 no_business_timestamp 可分）
//   G Snapshot Summary 混合 FRESH/STALE/UNKNOWN/UNAVAILABLE 统计正确
//   H Immutability     诊断函数不得修改 quote / snapshot
//   I Purity           静态检查：不得 import repository / providers / scheduler / server / tasks / pipeline
//   J No Network       fetch = 0；诊断层不触发任何 Provider
//   K Legacy View      Schema 不变、诊断字段不外泄；日报链路正常
//   L Admin            派生 quality 摘要；不含 Quote 明细 / 原始 reason 文本
//   M 隔离与生产零污染
//
// 【测试约束】
//   - 全程 mock fetchImpl，**零真实网络请求**（Real HTTP = 0）、零端口、零 AI。
//   - 固定时钟 FIXED_NOW；now 由调用方注入，诊断层自身不取 Date.now()。
//   - 落盘写入 FINHOT_STATE_DIR 指向的临时目录；生产 data/state 必须零变化。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// --- 必须在 import persist.js 之前设置隔离目录（STATE_DIR 在模块加载时固化）---
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-mkt-diag-'));
const STATE_DIR = path.join(TMP, 'state');
process.env.FINHOT_STATE_DIR = STATE_DIR;

const PROD_SNAPSHOT_PATH = path.join(ROOT, 'data', 'state', 'market_snapshot.json');
const PROD_RUNS_PATH = path.join(ROOT, 'data', 'state', 'market_fetch_runs.json');

const diag = await import('../lib/market/diagnostics.js');
const freshness = await import('../lib/market/freshness.js');
const refresh = await import('../lib/market/refresh.js');
const legacyView = await import('../lib/market/legacy-view.js');
const service = await import('../lib/market/service.js');
const admin = await import('../lib/market/admin.js');
const reports = await import('../lib/reports.js');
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

// --- 固定时钟（Fake / Frozen Clock）---
const FIXED_NOW = '2026-10-07T03:00:00.000Z';
const NOW_MS = Date.parse(FIXED_NOW);
const H = 3600e3;
const at = (deltaMs) => new Date(NOW_MS + deltaMs).toISOString();

const ASSETS = loadAssets().assets;
const byId = (id) => ASSETS.find((a) => a.id === id);
const FX_ASSETS = ['usd-cny', 'eur-usd', 'usd-jpy'].map(byId);
const NO_RETRY = { retries: 0 };

// --- mock fetch ------------------------------------------------------------
let realFetchCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (...args) => { realFetchCalls++; return realFetch(...args); };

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

const emRow = (f13, f12, f14, f2, f3 = 0.5, f4 = 1.0) => ({ f13, f12, f14, f2, f3, f4, f86: '-' });
const emBody = (rows) => okText(JSON.stringify({ rc: 0, data: { total: rows.length, diff: rows } }));
function emRowsForAll() {
  return Object.entries(eastmoney.EASTMONEY_SECID).map(([id, secid], i) => {
    const [f13, f12] = secid.split('.');
    return emRow(Number(f13), f12, byId(id)?.name ?? id, 100 + i);
  });
}
const cfetsBody = (tsMs) => okText(JSON.stringify({
  head: { ts: String(tsMs) },
  records: [{ vrtEName: 'USD/CNY', price: '6.7351' }],
}));
function ecbXml(time = '2026-10-07', rates = { USD: '1.1573', JPY: '182.35' }) {
  const cubes = Object.entries(rates).map(([c, r]) => `<Cube currency="${c}" rate="${r}"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
<gesmes:subject>Reference rates</gesmes:subject><gesmes:Sender><gesmes:name>ECB</gesmes:name></gesmes:Sender>
<Cube><Cube time="${time}">${cubes}</Cube></Cube></gesmes:Envelope>`;
}

const FRESH_ROUTES = [['chinamoney', cfetsBody(NOW_MS - 2 * H)], ['ecb', okText(ecbXml('2026-10-07'))]];
const OLD_ROUTES = [['chinamoney', cfetsBody(NOW_MS - 120 * H)], ['ecb', okText(ecbXml('2026-09-28'))]];
const ALL_ROUTES = [['eastmoney', emBody(emRowsForAll())], ...FRESH_ROUTES];
const FX_DOWN = [['chinamoney', down(500)], ['ecb', down(502)]];

function resetStore() {
  fs.rmSync(path.join(STATE_DIR, 'market_snapshot.json'), { force: true });
  fs.rmSync(path.join(STATE_DIR, 'market_fetch_runs.json'), { force: true });
}

// 合成 quote（纯函数层用）
const q = (assetId, ts, kind, extra = {}) => ({
  assetId,
  name: assetId,
  assetType: 'fx',
  market: 'FX',
  value: 1.5,
  timestamp: ts,
  status: 'FRESH',
  provenance: { provider: 'ecb', method: 'direct', inputs: null, ref: null, timestampKind: kind },
  ...extra,
});
const pick = (quotes, assetId) => quotes.find((x) => x?.assetId === assetId);

const { AVAILABILITY: A, QUALITY_REASON: QR, UNAVAILABLE_KIND: UK, FRESHNESS_STATUS } = { ...diag, ...freshness };

console.log('==== market-diagnostics.test：Step 8.5.12 数据质量诊断与可解释性 ====');

// ============================================================================
section('[A] 本次取到 + 数据新鲜 → provider_fresh');
{
  scenario('A1 纯函数：provider 时间在窗口内');
  const d = diag.explainQuoteQuality(q('usd-cny', at(-2 * H), 'provider'), { now: FIXED_NOW });
  check('A1a availability = CURRENT', d.availability === A.CURRENT, d.availability);
  check('A1b freshness = FRESH', d.freshness === FRESHNESS_STATUS.FRESH, d.freshness);
  check('A1c reasonCode = provider_fresh', d.reasonCode === QR.PROVIDER_FRESH, d.reasonCode);
  check('A1d fromCurrentFetch = true', d.fromCurrentFetch === true);
  check('A1e provider 取自 provenance（不复制整个 provenance）', d.provider === 'ecb');
  check('A1f lastKnownFrom = null（本次取到的值没有回退来源）', d.lastKnownFrom === null);
  check('A1g available = true', d.available === true);
  check('A1h ageMs = 2h', d.ageMs === 2 * H, String(d.ageMs));
  check('A1i tier/windowMs 来自 8.5.11 Policy（本层不重算）', d.tier === 'daily' && d.windowMs === 96 * H);

  scenario('A2 端到端：CFETS/ECB 真实样本（参考日=今天）');
  resetStore();
  const r = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: makeFetch(FRESH_ROUTES), now: FIXED_NOW, ...NO_RETRY });
  const snap = r.snapshot;
  const fx = snap.quotes.filter((x) => x.assetType === 'fx');
  const ds = fx.map((x) => diag.explainQuoteQuality(x, { now: snap.fetchedAt }));
  check('A2a 每条 fx 都能被解释', ds.length === fx.length && ds.length > 0, String(ds.length));
  check('A2b 全部 reasonCode = provider_fresh', ds.every((d) => d.reasonCode === QR.PROVIDER_FRESH), JSON.stringify(ds.map((d) => d.reasonCode)));
  check('A2c run 状态 = SUCCESS（诊断不改 Provider 结论）', r.run.status === 'SUCCESS', r.run.status);
  check('A2d snapshot 状态 = FRESH', snap.status === 'FRESH', snap.status);
}

// ============================================================================
section('[B] 本次取到 + 数据已过期 → provider_data_stale（**不是** Provider 失败）');
{
  scenario('B1 纯函数：provider 时间超窗口');
  const d = diag.explainQuoteQuality(q('usd-cny', at(-120 * H), 'provider'), { now: FIXED_NOW });
  check('B1a availability = CURRENT（本次确实取到了）', d.availability === A.CURRENT, d.availability);
  check('B1b freshness = STALE', d.freshness === FRESHNESS_STATUS.STALE, d.freshness);
  check('B1c reasonCode = provider_data_stale', d.reasonCode === QR.PROVIDER_DATA_STALE, d.reasonCode);
  check('B1d 不是 unavailable', d.reasonCode !== QR.UNAVAILABLE && d.available === true);
  check('B1e ageMs = 120h', d.ageMs === 120 * H, String(d.ageMs));

  scenario('B2 端到端：Provider 全部成功（HTTP 200），但 ECB 参考日是 9 天前');
  resetStore();
  const fetchMock = makeFetch(OLD_ROUTES);
  const r = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: fetchMock, now: FIXED_NOW, ...NO_RETRY });
  const snap = r.snapshot;
  const ds = snap.quotes.filter((x) => x.assetType === 'fx').map((x) => diag.explainQuoteQuality(x, { now: snap.fetchedAt }));
  check('B2a 每个 Provider 都返回 200（无网络错误）', fetchMock.calls.length === 2 && !snap.stats.providers.cfets.error && !snap.stats.providers.ecb.error);
  check('B2b run 状态仍是 SUCCESS（Provider 没失败）', r.run.status === 'SUCCESS', r.run.status);
  check('B2c snapshot 状态仍是 FRESH（不是 STALE/UNAVAILABLE）', snap.status === 'FRESH', snap.status);
  check('B2d 诊断结论 = provider_data_stale', ds.every((d) => d.reasonCode === QR.PROVIDER_DATA_STALE), JSON.stringify(ds.map((d) => d.reasonCode)));
  check('B2e run.error = null（没有 Provider 报错）', r.run.error === null, String(r.run.error));
  check('B2f 诊断文案明确「非 Provider 失败」', /非 Provider 失败/.test(diag.describeQualityReason(QR.PROVIDER_DATA_STALE)));
  check('B2g 数据时间早于抓取时间（两维分离未回归）', Date.parse(snap.snapshotUpdatedAt) < Date.parse(snap.fetchedAt));
}

// ============================================================================
section('[C] 无可靠业务时间 → no_business_timestamp（Eastmoney 同款，不判陈旧）');
{
  scenario('C1 纯函数：timestamp=null + kind=unknown');
  const em = {
    assetId: 'nvidia', name: 'NVIDIA', assetType: 'stock', market: 'US', value: 180,
    timestamp: null, status: 'FRESH',
    provenance: { provider: 'eastmoney', method: 'direct', inputs: null, ref: null, timestampKind: 'unknown' },
  };
  const d = diag.explainQuoteQuality(em, { now: FIXED_NOW });
  check('C1a availability = CURRENT', d.availability === A.CURRENT, d.availability);
  check('C1b freshness = UNKNOWN', d.freshness === FRESHNESS_STATUS.UNKNOWN, d.freshness);
  check('C1c 不是 STALE（无时间 ≠ 陈旧）', d.freshness !== FRESHNESS_STATUS.STALE);
  check('C1d 不是 FRESH（无时间 ≠ 新鲜）', d.freshness !== FRESHNESS_STATUS.FRESH);
  check('C1e reasonCode = no_business_timestamp', d.reasonCode === QR.NO_BUSINESS_TIMESTAMP, d.reasonCode);
  check('C1f ageMs = null（不存在业务年龄）', d.ageMs === null);
  check('C1g timestampKind = unknown', d.timestampKind === 'unknown', d.timestampKind);
  check('C1h provider = eastmoney', d.provider === 'eastmoney');

  scenario('C2 端到端：Eastmoney 真实样本（f86 不可信 → 恒无业务时间）');
  resetStore();
  const r = await refresh.refreshMarketSnapshot({ assets: ASSETS, fetchImpl: makeFetch(ALL_ROUTES), now: FIXED_NOW, ...NO_RETRY });
  const emQuotes = r.snapshot.quotes.filter((x) => x.provenance?.provider === 'eastmoney');
  const ds = emQuotes.map((x) => diag.explainQuoteQuality(x, { now: r.snapshot.fetchedAt }));
  check('C2a 东财 quote 全部 timestamp = null', emQuotes.every((x) => x.timestamp === null));
  check('C2b 全部 reasonCode = no_business_timestamp', ds.every((d) => d.reasonCode === QR.NO_BUSINESS_TIMESTAMP), JSON.stringify([...new Set(ds.map((d) => d.reasonCode))]));
  check('C2c 没有一条被误判为陈旧', ds.every((d) => d.freshness !== FRESHNESS_STATUS.STALE));
  check('C2d 东财 quote 仍然 available', ds.every((d) => d.available === true));

  scenario('C3 时间口径 = fetched → non_business_timestamp（不冒充业务时间）');
  const d3 = diag.explainQuoteQuality(q('usd-cny', at(-1 * H), 'fetched'), { now: FIXED_NOW });
  check('C3a reasonCode = non_business_timestamp', d3.reasonCode === QR.NON_BUSINESS_TIMESTAMP, d3.reasonCode);
  check('C3b freshness = UNKNOWN', d3.freshness === FRESHNESS_STATUS.UNKNOWN, d3.freshness);
  check('C3c 与 no_business_timestamp 可分（§13）', QR.NON_BUSINESS_TIMESTAMP !== QR.NO_BUSINESS_TIMESTAMP);

  scenario('C4 时间不可解析 → unparseable_timestamp');
  const d4 = diag.explainQuoteQuality(q('usd-cny', 'not-a-time', 'provider'), { now: FIXED_NOW });
  check('C4a reasonCode = unparseable_timestamp', d4.reasonCode === QR.UNPARSEABLE_TIMESTAMP, d4.reasonCode);
  check('C4b freshness = UNKNOWN', d4.freshness === FRESHNESS_STATUS.UNKNOWN, d4.freshness);
}

// ============================================================================
section('[D] Last Known 回退：availability 与 freshness 两维并存');
{
  scenario('D1 回退值仍在窗口内 → last_known_fresh');
  const lk = q('usd-cny', at(-2 * H), 'provider', { status: 'STALE', lastKnownFrom: 'msnap-001' });
  const d = diag.explainQuoteQuality(lk, { now: FIXED_NOW });
  check('D1a availability = LAST_KNOWN', d.availability === A.LAST_KNOWN, d.availability);
  check('D1b fromCurrentFetch = false', d.fromCurrentFetch === false);
  check('D1c lastKnownFrom 保留', d.lastKnownFrom === 'msnap-001');
  check('D1d freshness 仍可 = FRESH（值旧来源但数据新）', d.freshness === FRESHNESS_STATUS.FRESH, d.freshness);
  check('D1e reasonCode = last_known_fresh', d.reasonCode === QR.LAST_KNOWN_FRESH, d.reasonCode);

  scenario('D2 回退值本身已超窗口 → last_known_data_stale（两维皆旧，但不合并）');
  const lk2 = q('usd-cny', at(-120 * H), 'provider', { status: 'STALE', lastKnownFrom: 'msnap-001' });
  const d2 = diag.explainQuoteQuality(lk2, { now: FIXED_NOW });
  check('D2a availability = LAST_KNOWN', d2.availability === A.LAST_KNOWN);
  check('D2b freshness = STALE', d2.freshness === FRESHNESS_STATUS.STALE, d2.freshness);
  check('D2c reasonCode = last_known_data_stale', d2.reasonCode === QR.LAST_KNOWN_DATA_STALE, d2.reasonCode);
  check('D2d 与 provider_data_stale 可分（来源不同）', QR.LAST_KNOWN_DATA_STALE !== QR.PROVIDER_DATA_STALE);
  check('D2e lastKnownFrom 与 timestamp 是两个字段（不混淆）', d2.lastKnownFrom === 'msnap-001' && d2.timestamp === at(-120 * H));

  scenario('D3 回退值无业务时间 → last_known_unknown');
  const lk3 = q('nvidia', null, 'unknown', { assetType: 'stock', status: 'STALE', lastKnownFrom: 'msnap-002', provenance: { provider: 'eastmoney', timestampKind: 'unknown' } });
  const d3 = diag.explainQuoteQuality(lk3, { now: FIXED_NOW });
  check('D3a reasonCode = last_known_unknown', d3.reasonCode === QR.LAST_KNOWN_UNKNOWN, d3.reasonCode);
  check('D3b freshness = UNKNOWN', d3.freshness === FRESHNESS_STATUS.UNKNOWN, d3.freshness);

  scenario('D4 端到端：第二次刷新 CFETS/ECB 全挂 → 回退 Last Known');
  resetStore();
  const r1 = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: makeFetch(FRESH_ROUTES), now: FIXED_NOW, ...NO_RETRY });
  const firstId = r1.snapshotId;
  const r2 = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: makeFetch(FX_DOWN), now: at(1 * H), ...NO_RETRY });
  const s2 = r2.snapshot;
  const ds2 = s2.quotes.map((x) => diag.explainQuoteQuality(x, { now: s2.fetchedAt }));
  check('D4a 第二次全部走 Last Known', ds2.length > 0 && ds2.every((d) => d.availability === A.LAST_KNOWN), JSON.stringify(ds2.map((d) => d.availability)));
  check('D4b lastKnownFrom 指向第一次快照', ds2.every((d) => d.lastKnownFrom === firstId), JSON.stringify(ds2.map((d) => d.lastKnownFrom)));
  check('D4c reasonCode = last_known_fresh（回退值 1 小时前，仍在 96h 内）', ds2.every((d) => d.reasonCode === QR.LAST_KNOWN_FRESH), JSON.stringify([...new Set(ds2.map((d) => d.reasonCode))]));
  check('D4d run 状态 = PROVIDER_FAILED（Provider 确实失败了）', r2.run.status === 'PROVIDER_FAILED', r2.run.status);
  check('D4e 但 quote 仍 available（回退有值）', ds2.every((d) => d.available === true));

  scenario('D5 stale chain 不回归：连续第三次仍指向第一次');
  const r3 = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: makeFetch(FX_DOWN), now: at(2 * H), ...NO_RETRY });
  const ds3 = r3.snapshot.quotes.map((x) => diag.explainQuoteQuality(x, { now: r3.snapshot.fetchedAt }));
  check('D5a lastKnownFrom 仍是第一次快照', ds3.every((d) => d.lastKnownFrom === firstId), JSON.stringify(ds3.map((d) => d.lastKnownFrom)));
  check('D5b timestamp 未被刷新成抓取时间', ds3.every((d) => Date.parse(d.timestamp) < Date.parse(r3.snapshot.fetchedAt)));

  scenario('D6 第 5 天回退：回退值本身超窗口 → last_known_data_stale');
  const r4 = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: makeFetch(FX_DOWN), now: at(120 * H), ...NO_RETRY });
  const ds4 = r4.snapshot.quotes.map((x) => diag.explainQuoteQuality(x, { now: r4.snapshot.fetchedAt }));
  check('D6a reasonCode = last_known_data_stale', ds4.every((d) => d.reasonCode === QR.LAST_KNOWN_DATA_STALE), JSON.stringify([...new Set(ds4.map((d) => d.reasonCode))]));
}

// ============================================================================
section('[E] UNAVAILABLE：无值 → 不可用，且不可用 ≠ 陈旧');
{
  scenario('E1 manager 的 unavailable reason 归一');
  check('E1a no_provider', diag.classifyUnavailableReason('no_provider') === UK.NO_PROVIDER);
  check('E1b provider_error:xxx', diag.classifyUnavailableReason('provider_error:timeout') === UK.PROVIDER_ERROR);
  check('E1c provider_no_data', diag.classifyUnavailableReason('provider_no_data') === UK.PROVIDER_NO_DATA);
  check('E1d 未知 → unspecified（不猜）', diag.classifyUnavailableReason('weird') === UK.UNSPECIFIED);
  check('E1e 空 → unspecified', diag.classifyUnavailableReason(null) === UK.UNSPECIFIED);

  scenario('E2 条目诊断');
  const e2 = diag.explainUnavailable({ assetId: 'gold', reason: 'provider_error:timeout' }, { providers: { cfets: { error: 'timeout', requested: 1, quoted: 0 } } });
  check('E2a availability = UNAVAILABLE', e2.availability === A.UNAVAILABLE, e2.availability);
  check('E2b freshness = null（无值 → 不存在新旧这一维）', e2.freshness === null);
  check('E2c 不是 STALE（不可用 ≠ 陈旧）', e2.freshness !== FRESHNESS_STATUS.STALE);
  check('E2d reasonCode = unavailable', e2.reasonCode === QR.UNAVAILABLE, e2.reasonCode);
  check('E2e provider 由 stats 精确反查（未新增落盘字段）', e2.provider === 'cfets', String(e2.provider));
  check('E2f unavailableKind = provider_error', e2.unavailableKind === UK.PROVIDER_ERROR);

  scenario('E3 provider 归属：无法唯一确定时不猜');
  const e3 = diag.explainUnavailable({ assetId: 'silver', reason: 'provider_no_data' }, { providers: { cfets: { requested: 1, quoted: 0, error: null } } });
  check('E3a provider_no_data 不猜 provider', e3.provider === null, String(e3.provider));
  check('E3b kind 仍正确', e3.unavailableKind === UK.PROVIDER_NO_DATA);
  const e3b = diag.explainUnavailable({ assetId: 'x', reason: 'provider_error:boom' }, { providers: { cfets: { error: 'other' } } });
  check('E3c error 串不匹配 → 不归属', e3b.provider === null, String(e3b.provider));

  scenario('E4 不输出原始报错文本 / URL（§17）');
  const e4 = diag.explainUnavailable({ assetId: 'gold', reason: 'provider_error:https://api.example.com/x?token=SECRET' }, { providers: {} });
  check('E4a 诊断对象不含 token', !JSON.stringify(e4).includes('SECRET'), JSON.stringify(e4));
  check('E4b 诊断对象不含 URL', !JSON.stringify(e4).includes('api.example.com'));

  scenario('E5 端到端：冷启动无 Last Known → unavailable 计数进入 quality');
  resetStore();
  const r = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: makeFetch(FX_DOWN), now: FIXED_NOW, ...NO_RETRY });
  const qs = diag.summarizeSnapshotQuality(r.snapshot, { now: r.snapshot.fetchedAt });
  check('E5a snapshot.status = UNAVAILABLE', r.snapshot.status === 'UNAVAILABLE', r.snapshot.status);
  check('E5b quality.unavailable = 3', qs.unavailable === 3, String(qs.unavailable));
  check('E5c quality.available = 0', qs.available === 0, String(qs.available));
  check('E5d freshness 全为 0（无值就无新旧）', qs.fresh === 0 && qs.stale === 0 && qs.unknown === 0, JSON.stringify(qs));
  check('E5e unavailableKinds = provider_error', JSON.stringify(qs.unavailableKinds) === JSON.stringify({ provider_error: 3 }), JSON.stringify(qs.unavailableKinds));
}

// ============================================================================
section('[F] Future Timestamp：与 no_business_timestamp 必须可分（§13）');
{
  scenario('F1 业务时间晚于参照时刻');
  const d = diag.explainQuoteQuality(q('usd-cny', at(5 * H), 'provider'), { now: FIXED_NOW });
  check('F1a freshness = UNKNOWN', d.freshness === FRESHNESS_STATUS.UNKNOWN, d.freshness);
  check('F1b reasonCode = future_timestamp', d.reasonCode === QR.FUTURE_TIMESTAMP, d.reasonCode);
  check('F1c 与 no_business_timestamp 不同码', QR.FUTURE_TIMESTAMP !== QR.NO_BUSINESS_TIMESTAMP);
  check('F1d ageMs = null（不产出负年龄）', d.ageMs === null, String(d.ageMs));

  scenario('F2 缺参照时刻 → no_reference_time（不借用 Date.now）');
  const d2 = diag.explainQuoteQuality(q('usd-cny', at(-2 * H), 'provider'), {});
  check('F2a reasonCode = no_reference_time', d2.reasonCode === QR.NO_REFERENCE_TIME, d2.reasonCode);

  scenario('F3 未注入 now 但 Snapshot 已落盘 freshness → 沿用已判定结论');
  const persisted = q('usd-cny', at(-2 * H), 'provider', { freshness: 'FRESH' });
  const d3 = diag.explainQuoteQuality(persisted, {});
  check('F3a freshness 沿用落盘值', d3.freshness === FRESHNESS_STATUS.FRESH, d3.freshness);
  check('F3b reasonCode 落在同一套词表内', d3.reasonCode === QR.PROVIDER_FRESH, d3.reasonCode);
  const persistedOld = q('usd-cny', at(-2 * H), 'provider', { freshness: 'STALE' });
  check('F3c 落盘 STALE → provider_data_stale', diag.explainQuoteQuality(persistedOld, {}).reasonCode === QR.PROVIDER_DATA_STALE);
}

// ============================================================================
section('[G] Snapshot 级派生统计（混合状态）');
{
  scenario('G1 手工混合：CURRENT-FRESH / CURRENT-STALE / LAST_KNOWN / UNKNOWN + UNAVAILABLE');
  const snap = {
    fetchedAt: FIXED_NOW,
    quotes: [
      q('a', at(-1 * H), 'provider'),                                                        // provider_fresh
      q('b', at(-120 * H), 'provider'),                                                      // provider_data_stale
      q('c', at(-2 * H), 'provider', { status: 'STALE', lastKnownFrom: 'msnap-1' }),          // last_known_fresh
      q('d', at(-200 * H), 'provider', { status: 'STALE', lastKnownFrom: 'msnap-1' }),        // last_known_data_stale
      { ...q('e', null, 'unknown', { assetType: 'stock', provenance: { provider: 'eastmoney', timestampKind: 'unknown' } }) }, // no_business_timestamp
    ],
    unavailable: [{ assetId: 'f', reason: 'no_provider' }],
    stats: { providers: {} },
  };
  const s = diag.summarizeSnapshotQuality(snap, { now: FIXED_NOW });
  check('G1a total = 6（5 quote + 1 unavailable）', s.total === 6, String(s.total));
  check('G1b available = 5', s.available === 5, String(s.available));
  check('G1c unavailable = 1', s.unavailable === 1, String(s.unavailable));
  check('G1d fresh = 2', s.fresh === 2, String(s.fresh));
  check('G1e stale = 2', s.stale === 2, String(s.stale));
  check('G1f unknown = 1', s.unknown === 1, String(s.unknown));
  check('G1g fresh+stale+unknown = available', s.fresh + s.stale + s.unknown === s.available);
  check('G1h availability.current = 3（a/b/e 本次取到，含无时间的东财）', s.availability.current === 3, String(s.availability.current));
  check('G1i availability.lastKnown = 2', s.availability.lastKnown === 2, String(s.availability.lastKnown));
  check('G1j availability.unavailable = 1', s.availability.unavailable === 1, String(s.availability.unavailable));
  check('G1k reasons 分布正确', JSON.stringify(s.reasons) === JSON.stringify({
    provider_fresh: 1, provider_data_stale: 1, last_known_fresh: 1, last_known_data_stale: 1, no_business_timestamp: 1,
  }), JSON.stringify(s.reasons));
  check('G1l unavailableKinds = no_provider', JSON.stringify(s.unavailableKinds) === JSON.stringify({ no_provider: 1 }), JSON.stringify(s.unavailableKinds));
  check('G1m 不复制 Quote（摘要里无 quotes 数组）', !('quotes' in s));

  scenario('G2 缺省参照时刻用 snapshot.fetchedAt');
  const s2 = diag.summarizeSnapshotQuality({ fetchedAt: FIXED_NOW, quotes: [q('a', at(-1 * H), 'provider')], unavailable: [] });
  check('G2a 仍能得到 provider_fresh', JSON.stringify(s2.reasons) === JSON.stringify({ provider_fresh: 1 }), JSON.stringify(s2.reasons));

  scenario('G3 非法输入 → 空统计（不抛）');
  const s3 = diag.summarizeSnapshotQuality(null);
  check('G3a total = 0', s3.total === 0);
  check('G3b unavailable = 0', s3.unavailable === 0);
  const s4 = diag.summarizeSnapshotQuality({ quotes: 'not-array' });
  check('G3c 非数组 quotes 不崩', s4.total === 0);
}

// ============================================================================
section('[H] Immutability：诊断不得修改输入');
{
  const snapshot = {
    fetchedAt: FIXED_NOW,
    quotes: [q('a', at(-1 * H), 'provider'), q('b', at(-200 * H), 'provider', { status: 'STALE', lastKnownFrom: 'msnap-1' })],
    unavailable: [{ assetId: 'f', reason: 'no_provider' }],
    stats: { providers: { ecb: { requested: 1, quoted: 1, error: null } } },
  };
  const before = JSON.stringify(snapshot);

  for (const qq of snapshot.quotes) diag.explainQuoteQuality(qq, { now: FIXED_NOW });
  for (const u of snapshot.unavailable) diag.explainUnavailable(u, { providers: snapshot.stats.providers });
  diag.summarizeSnapshotQuality(snapshot, { now: FIXED_NOW });

  check('H1a snapshot 未被修改', JSON.stringify(snapshot) === before);
  check('H1b quote 未被追加诊断字段', !('reasonCode' in snapshot.quotes[0]) && !('availability' in snapshot.quotes[0]));
  check('H1c quote.timestamp 未变', snapshot.quotes[1].timestamp === at(-200 * H));
  check('H1d unavailable 条目未被修改', JSON.stringify(snapshot.unavailable) === JSON.stringify([{ assetId: 'f', reason: 'no_provider' }]));

  scenario('H2 端到端：refresh 后再次诊断，Snapshot 序列化不变');
  resetStore();
  const r = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: makeFetch(OLD_ROUTES), now: FIXED_NOW, ...NO_RETRY });
  const snapBefore = JSON.stringify(r.snapshot);
  diag.summarizeSnapshotQuality(r.snapshot, { now: r.snapshot.fetchedAt });
  r.snapshot.quotes.forEach((x) => diag.explainQuoteQuality(x, { now: r.snapshot.fetchedAt }));
  check('H2a 端到端 Snapshot 未被诊断层改写', JSON.stringify(r.snapshot) === snapBefore);
  check('H2b 落盘的 Snapshot 不含 reasonCode', !fs.readFileSync(path.join(STATE_DIR, 'market_snapshot.json'), 'utf8').includes('reasonCode'));
}

// ============================================================================
section('[I] Purity：静态依赖方向与禁止项');
{
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const src = read('lib/market/diagnostics.js');
  const code = strip(src);

  scenario('I1 依赖方向：只依赖 normalize.js + freshness.js');
  const imports = [...code.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
  check('I1a import 数量 = 2', imports.length === 2, imports.join(','));
  check('I1b 只 import ./normalize.js 与 ./freshness.js', imports.every((s) => ['./normalize.js', './freshness.js'].includes(s)), imports.join(','));

  scenario('I2 禁止 import（§6/§22）');
  for (const bad of ['repository', 'providers/', 'scheduler', 'server', 'tasks', 'pipeline', 'persist', 'legacy-view', 'manager']) {
    check(`I2 不 import ${bad}`, !new RegExp(`from\\s+'[^']*${bad}`).test(code));
  }

  scenario('I3 不取时钟 / 不做 I/O / 不联网');
  check('I3a 无 Date.now()', !/Date\.now\s*\(/.test(code));
  check('I3b 无 new Date()（参照时刻一律注入）', !/new Date\s*\(\s*\)/.test(code));
  check('I3c 无 fetch', !/\bfetch\s*\(/.test(code));
  check('I3d 无 fs / readStateJson / writeStateJson', !/\bfs\.|readStateJson|writeStateJson/.test(code));

  scenario('I4 不读原始响应 / 不持久化 request 敏感信息');
  for (const bad of ['headers', 'rawResponse', 'cookie', 'authorization', 'apiKey']) {
    check(`I4 不出现 ${bad}`, !new RegExp(bad, 'i').test(code));
  }

  scenario('I5 不复制 provenance 成重复字段（§7）');
  for (const bad of ['sourceProvider', 'sourceMethod', 'sourceRef', 'providerOrigin', 'origin:']) {
    check(`I5 无 ${bad}`, !new RegExp(bad, 'i').test(code));
  }

  scenario('I6 reasonCode 词表：稳定、少量、无动态文本');
  const codes = Object.values(diag.QUALITY_REASON);
  check('I6a 数量 ≤ 15', codes.length <= 15, String(codes.length));
  check('I6b 全部小写下划线（机器可读）', codes.every((c) => /^[a-z][a-z0-9_]*$/.test(c)), codes.join(','));
  check('I6c 无重复', new Set(codes).size === codes.length);
  check('I6d 每个 code 都有中文文案', codes.every((c) => typeof diag.describeQualityReason(c) === 'string'));
  check('I6e 未知 code → null', diag.describeQualityReason('nope') === null);
  check('I6f 已冻结', Object.isFrozen(diag.QUALITY_REASON) && Object.isFrozen(diag.AVAILABILITY));
}

// ============================================================================
section('[J] No Network：诊断层零请求');
{
  const before = realFetchCalls;
  const snap = {
    fetchedAt: FIXED_NOW,
    quotes: [q('a', at(-1 * H), 'provider'), q('b', null, 'unknown')],
    unavailable: [{ assetId: 'c', reason: 'no_provider' }],
  };
  diag.summarizeSnapshotQuality(snap, { now: FIXED_NOW });
  snap.quotes.forEach((x) => diag.explainQuoteQuality(x, { now: FIXED_NOW }));
  snap.unavailable.forEach((x) => diag.explainUnavailable(x));
  check('J1 诊断过程 fetch = 0', realFetchCalls === before, String(realFetchCalls - before));

  scenario('J2 端到端全链路均走 mock（本套件 Real HTTP 计数）');
  check('J2a 真实 fetch 从未被调用', realFetchCalls === 0, String(realFetchCalls));
  check('J2b 依赖仍只有 fast-xml-parser', JSON.stringify(Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).dependencies || {})) === '["fast-xml-parser"]');
}

// ============================================================================
section('[K] Legacy View / 日报链路：诊断不外泄、业务结果不变');
{
  scenario('K1 Legacy View Schema 不变');
  const snap = {
    fetchedAt: FIXED_NOW,
    snapshotUpdatedAt: at(-2 * H),
    updatedAt: at(-2 * H),
    source: 'market-providers',
    quotes: [
      { assetId: 'usd-cny', name: '美元/人民币', assetType: 'fx', market: 'FX', value: 6.7, change: 0.1, changePct: 1.5, timestamp: at(-2 * H), status: 'FRESH', freshness: 'STALE', provenance: { provider: 'cfets', timestampKind: 'provider' } },
    ],
    unavailable: [],
  };
  const view = legacyView.toLegacyMarketView(snap);
  check('K1a 顶层键仍为 updatedAt/source/groups', JSON.stringify(Object.keys(view)) === '["updatedAt","source","groups"]', JSON.stringify(Object.keys(view)));
  check('K1b 不含 snapshotUpdatedAt/fetchedAt', !('snapshotUpdatedAt' in view) && !('fetchedAt' in view));
  const flat = JSON.stringify(view);
  check('K1c 不含 freshness', !flat.includes('freshness'));
  check('K1d 不含 reason/reasonCode', !flat.includes('reason'));
  check('K1e 不含 timestamp', !flat.includes('timestamp'));
  check('K1f quote 字段仍为 4 个', JSON.stringify(Object.keys(view.groups[0].quotes[0])) === '["name","value","change","changePct"]', JSON.stringify(Object.keys(view.groups[0].quotes[0])));

  scenario('K2 端到端：Refresh → resolveMarketView → buildDailyReport');
  resetStore();
  const r = await refresh.refreshMarketSnapshot({ assets: ASSETS, fetchImpl: makeFetch(ALL_ROUTES), now: FIXED_NOW, ...NO_RETRY });
  const view2 = (await service.resolveMarketView(null)).view;
  const rep = reports.buildDailyReport(
    { market: view2, events: [], selected: [], industries: [], calendar: [] },
    { now: new Date(FIXED_NOW) },
  );
  check('K2a 日报正常产出', rep && typeof rep === 'object');
  check('K2b markets 非空', Array.isArray(rep.markets) && rep.markets.length > 0, JSON.stringify(rep.markets?.length));
  check('K2c markets 仍是 market/quotes 结构', rep.markets.every((g) => Array.isArray(g.quotes) && 'name' in (g.quotes[0] ?? {})));
  check('K2d 日报不含 freshness/reasonCode', !JSON.stringify(rep).includes('reasonCode'));

  scenario('K3 Provider SUCCESS + freshness STALE 不影响日报');
  resetStore();
  await refresh.refreshMarketSnapshot({ assets: ASSETS, fetchImpl: makeFetch([['eastmoney', emBody(emRowsForAll())], ...OLD_ROUTES]), now: FIXED_NOW, ...NO_RETRY });
  const view3 = (await service.resolveMarketView(null)).view;
  const rep3 = reports.buildDailyReport(
    { market: view3, events: [], selected: [], industries: [], calendar: [] },
    { now: new Date(FIXED_NOW) },
  );
  check('K3a 日报不崩', rep3 && typeof rep3 === 'object');
  check('K3b markets 未丢失', Array.isArray(rep3.markets) && rep3.markets.length > 0, String(rep3.markets?.length));
  check('K3c 空 market view 也不崩', Array.isArray(reports.buildDailyReport({ market: { updatedAt: null, source: null, groups: [] }, events: [], selected: [], industries: [], calendar: [] }, { now: new Date(FIXED_NOW) }).markets));
}

// ============================================================================
section('[L] Admin：派生 quality 摘要');
{
  scenario('L1 summarizeSnapshot 增加 quality');
  resetStore();
  await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: makeFetch(FRESH_ROUTES), now: FIXED_NOW, ...NO_RETRY });
  const status = await admin.getMarketAdminStatus();
  check('L1a snapshot.quality 存在', status.snapshot && typeof status.snapshot.quality === 'object');
  check('L1b quality 含 total/available/fresh/stale/unknown', ['total', 'available', 'fresh', 'stale', 'unknown'].every((k) => k in status.snapshot.quality));
  check('L1c quality 含 availability 细分', typeof status.snapshot.quality.availability === 'object');
  check('L1d quality 含 reasonCode 分布', typeof status.snapshot.quality.reasons === 'object');

  scenario('L2 Admin 不暴露 Quote 明细 / 原始 reason 文本（§16/§17）');
  const flat = JSON.stringify(status);
  check('L2a 不含 provenance 明细', !flat.includes('"inputs"'));
  check('L2b 不含 providerSymbol', !flat.includes('providerSymbol'));
  check('L2c 不含原始报错文本 provider_error:', !flat.includes('provider_error:'));
  check('L2d 不含 token/secret', !/token=|secret=|api_key=/i.test(flat));
  check('L2e quality 里没有 quotes 数组', !('quotes' in status.snapshot.quality));

  scenario('L3 GET 不触发 Provider（只读）');
  const runsBefore = (await admin.getMarketAdminStatus()).fetchRuns.length;
  await admin.getMarketAdminStatus();
  const runsAfter = (await admin.getMarketAdminStatus()).fetchRuns.length;
  check('L3a GET 不产生新 FetchRun', runsBefore === runsAfter, `${runsBefore} → ${runsAfter}`);
  check('L3b real fetch 仍为 0', realFetchCalls === 0, String(realFetchCalls));

  scenario('L4 quality 与既有 freshness 聚合并存（两维不互相顶替）');
  check('L4a freshness 聚合仍在', typeof status.snapshot.freshness === 'object');
  check('L4b freshCount（可用性）仍在', 'freshCount' in status.snapshot);
  check('L4c quality.fresh 与 freshCount 语义不同源但可共存', typeof status.snapshot.quality.fresh === 'number' && typeof status.snapshot.freshCount === 'number');
}

// ============================================================================
section('[M] 隔离与生产零污染');
{
  check('M1a 落盘在临时目录', fs.existsSync(path.join(STATE_DIR, 'market_snapshot.json')));
  check('M1b 路径在 TMP 下', STATE_DIR.startsWith(TMP), STATE_DIR);
  check('M2a 生产 market_snapshot.json 不存在', !fs.existsSync(PROD_SNAPSHOT_PATH), PROD_SNAPSHOT_PATH);
  check('M2b 生产 market_fetch_runs.json 不存在', !fs.existsSync(PROD_RUNS_PATH), PROD_RUNS_PATH);
  check('M3a 全程未使用真实 fetch', realFetchCalls === 0, String(realFetchCalls));
  check('M3b 无 AI 调用（诊断层不含 AI 依赖）', !/openai|anthropic|llm/i.test(fs.readFileSync(path.join(ROOT, 'lib/market/diagnostics.js'), 'utf8')));
}

// ============================================================================
console.log(`\n==== market-diagnostics.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} / 跳过 ${skipped} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 临时目录回收失败不影响结果 */ }
process.exit(fail ? 1 : 0);

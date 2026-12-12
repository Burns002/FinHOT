// ============================================================================
// Step 8.5.11 正式测试：Market Freshness Policy & Data Quality
//
// 覆盖矩阵：
//   A 档位解析（provider 优先 → assetType 兜底 → 无档位 UNKNOWN）
//   B 判定基础（无时间 / fetched 口径 / 非法时间 / 未来时间 / 缺参照时刻 / 边界值）
//   C 分档窗口（intraday 24h / daily 96h，不用全局 15 分钟阈值）
//   D Provider 端到端（Eastmoney / CFETS / ECB 真实样本 mock）
//   E Freshness 与 Provider / FetchRun / Snapshot 状态分离（SUCCESS + STALE 合法）
//   F Last Known / STALE：原 timestamp 保留、stale chain 不回归
//   G Legacy View：Schema 不变、freshness 不外泄
//   H Admin：两个维度分别展示、GET 不触发 Provider
//   I 跨时区一致性（UTC / Asia-Shanghai / Asia-Tokyo / America-New_York 子进程）
//   J 静态边界与依赖方向
//   K 隔离与生产零污染
//
// 【测试约束】
//   - 全程 mock fetchImpl，**零真实网络请求**（Real HTTP = 0）、零端口、零 AI。
//   - 固定时钟 FIXED_NOW；所有 now 由调用方注入，纯函数路径不取 Date.now()。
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-mkt-fresh-'));
const STATE_DIR = path.join(TMP, 'state');
process.env.FINHOT_STATE_DIR = STATE_DIR;

const PROD_SNAPSHOT_PATH = path.join(ROOT, 'data', 'state', 'market_snapshot.json');
const PROD_RUNS_PATH = path.join(ROOT, 'data', 'state', 'market_fetch_runs.json');

const freshness = await import('../lib/market/freshness.js');
const normalize = await import('../lib/market/normalize.js');
const refresh = await import('../lib/market/refresh.js');
const legacyView = await import('../lib/market/legacy-view.js');
const admin = await import('../lib/market/admin.js');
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

// --- 固定时钟（Fake / Frozen Clock）：所有断言都基于它 ---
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

// 场景路由：ECB 参考日「今天」+ CFETS head.ts「2 小时前」→ 均应 FRESH
const FRESH_ROUTES = [['chinamoney', cfetsBody(NOW_MS - 2 * H)], ['ecb', okText(ecbXml('2026-10-07'))]];
// 场景路由：ECB 参考日「9 天前」+ CFETS head.ts「120 小时前」→ 均应 STALE（超过 daily 96h）
const OLD_ROUTES = [['chinamoney', cfetsBody(NOW_MS - 120 * H)], ['ecb', okText(ecbXml('2026-09-28'))]];
const ALL_ROUTES = [['eastmoney', emBody(emRowsForAll())], ...FRESH_ROUTES];
const ALL_DOWN = [['eastmoney', down(503)], ['chinamoney', down(500)], ['ecb', down(502)]];

function resetStore() {
  fs.rmSync(path.join(STATE_DIR, 'market_snapshot.json'), { force: true });
  fs.rmSync(path.join(STATE_DIR, 'market_fetch_runs.json'), { force: true });
}

// 合成 quote（只用于纯函数层判定测试；真实链路见 D/E/F 节）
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

console.log('==== market-freshness.test：Step 8.5.11 Quote 级新鲜度策略 ====');

// ============================================================================
section('[A] 档位解析（provider 优先 → assetType 兜底）');
{
  const { resolveFreshnessPolicy, FRESHNESS_TIER, FRESHNESS_WINDOW_MS, FRESHNESS_STATUS, FRESHNESS_REASON } = freshness;

  scenario('A1 Provider 决定档位（源方更新频率）');
  check('A1a eastmoney → intraday', resolveFreshnessPolicy(q('a', at(-H), 'provider', { assetType: 'stock', provenance: { provider: 'eastmoney', timestampKind: 'provider' } })).tier === FRESHNESS_TIER.INTRADAY);
  check('A1b cfets → daily', resolveFreshnessPolicy(q('b', at(-H), 'provider')).tier === FRESHNESS_TIER.DAILY);
  check('A1c ecb → daily（日频参考日，绝不按 15 分钟判）', resolveFreshnessPolicy(q('c', at(-H), 'provider')).tier === FRESHNESS_TIER.DAILY);
  check('A1d provider 优先于 assetType（fx 资产若走东财仍按东财档位）',
    resolveFreshnessPolicy(q('d', at(-H), 'provider', { assetType: 'fx', provenance: { provider: 'eastmoney', timestampKind: 'provider' } })).source === 'provider');

  scenario('A2 Provider 未登记 → 按 assetType 兜底');
  const noProvider = (assetType) => resolveFreshnessPolicy({ assetType, provenance: { provider: 'unknown-provider' } });
  check('A2a index → intraday', noProvider('index').tier === FRESHNESS_TIER.INTRADAY);
  check('A2b stock → intraday', noProvider('stock').tier === FRESHNESS_TIER.INTRADAY);
  check('A2c fx → daily', noProvider('fx').tier === FRESHNESS_TIER.DAILY);
  check('A2d commodity → daily', noProvider('commodity').tier === FRESHNESS_TIER.DAILY);
  check('A2e 兜底来源标记 assetType', noProvider('fx').source === 'assetType');

  scenario('A3 无法定档 → null（不猜窗口）');
  check('A3a 未知 assetType → tier null', resolveFreshnessPolicy({ assetType: 'weird', provenance: {} }).tier === null);
  check('A3b 空对象 → tier null', resolveFreshnessPolicy({}).tier === null);
  check('A3c null → tier null', resolveFreshnessPolicy(null).tier === null);

  scenario('A4 窗口常量：两档且互不相同（不是全局 15 分钟）');
  check('A4a intraday = 24h', FRESHNESS_WINDOW_MS.intraday === 24 * H, String(FRESHNESS_WINDOW_MS.intraday));
  check('A4b daily = 96h', FRESHNESS_WINDOW_MS.daily === 96 * H, String(FRESHNESS_WINDOW_MS.daily));
  check('A4c 两档不同', FRESHNESS_WINDOW_MS.intraday !== FRESHNESS_WINDOW_MS.daily);
  check('A4d 不存在 15 分钟窗口', Object.values(FRESHNESS_WINDOW_MS).every((v) => v !== 15 * 60e3));
  check('A4e 枚举齐备', FRESHNESS_STATUS.FRESH === 'FRESH' && FRESHNESS_STATUS.STALE === 'STALE' && FRESHNESS_STATUS.UNKNOWN === 'UNKNOWN');
  check('A4f 理由词表含「无业务时间」', FRESHNESS_REASON.NO_BUSINESS_TIMESTAMP === 'no_business_timestamp');
}

// ============================================================================
section('[B] 判定基础：UNKNOWN 不得被误判为 STALE 或 FRESH');
{
  const { evaluateQuoteFreshness, FRESHNESS_STATUS: S, FRESHNESS_REASON: R } = freshness;

  scenario('B1 无业务时间（东财同款：timestamp=null, kind=unknown）');
  const em = { assetId: 'nvidia', assetType: 'stock', market: 'US', value: 3, timestamp: null, provenance: { provider: 'eastmoney', timestampKind: 'unknown' } };
  const r1 = evaluateQuoteFreshness(em, { now: FIXED_NOW });
  check('B1a freshness = UNKNOWN', r1.freshness === S.UNKNOWN, r1.freshness);
  check('B1b 不是 STALE（无时间 ≠ 陈旧）', r1.freshness !== S.STALE);
  check('B1c 不是 FRESH（无时间 ≠ 新鲜）', r1.freshness !== S.FRESH);
  check('B1d reason = no_business_timestamp', r1.reason === R.NO_BUSINESS_TIMESTAMP, r1.reason);
  check('B1e ageMs = null（不存在年龄）', r1.ageMs === null);

  scenario('B2 fetched 口径不参与新鲜度判断（§10）');
  const fq = q('usd-cny', at(-1 * H), 'fetched');
  const r2 = evaluateQuoteFreshness(fq, { now: FIXED_NOW });
  check('B2a freshness = UNKNOWN', r2.freshness === S.UNKNOWN, r2.freshness);
  check('B2b reason = non_business_kind', r2.reason === R.NON_BUSINESS_KIND, r2.reason);
  const fq2 = q('usd-cny', at(-100 * H), 'fetched');
  check('B2c 即使 fetch 时间很旧也不升为 STALE（口径不对）', evaluateQuoteFreshness(fq2, { now: FIXED_NOW }).freshness === S.UNKNOWN);

  scenario('B3 有 timestamp 但口径 unknown → UNKNOWN');
  check('B3a unknown 口径', evaluateQuoteFreshness(q('x', at(-1 * H), 'unknown'), { now: FIXED_NOW }).freshness === S.UNKNOWN);
  check('B3b 未声明 kind', evaluateQuoteFreshness(q('x', at(-1 * H), undefined), { now: FIXED_NOW }).freshness === S.UNKNOWN);

  scenario('B4 时间存在但不可解析 / 空串 / 非法');
  check('B4a 非法字符串 → unparseable', evaluateQuoteFreshness(q('x', 'not-a-time', 'provider'), { now: FIXED_NOW }).reason === R.UNPARSEABLE_TIMESTAMP);
  check('B4b 空串 → no_business_timestamp', evaluateQuoteFreshness(q('x', '   ', 'provider'), { now: FIXED_NOW }).reason === R.NO_BUSINESS_TIMESTAMP);
  check('B4c NaN → unparseable', evaluateQuoteFreshness(q('x', NaN, 'provider'), { now: FIXED_NOW }).reason === R.UNPARSEABLE_TIMESTAMP);
  check('B4d Unix 毫秒（数字）可判定', evaluateQuoteFreshness(q('usd-cny', NOW_MS - 2 * H, 'snapshot'), { now: FIXED_NOW }).freshness === 'FRESH');
  check('B4e Unix 毫秒（数字串）走统一解析后同样可判定', evaluateQuoteFreshness(q('usd-cny', String(NOW_MS - 2 * H), 'snapshot'), { now: FIXED_NOW }).freshness === 'FRESH');

  scenario('B5 未来时间 / 缺参照时刻 / 非对象');
  check('B5a 业务时间晚于 now → UNKNOWN（不猜）', evaluateQuoteFreshness(q('x', at(+5 * H), 'provider'), { now: FIXED_NOW }).reason === R.FUTURE_TIMESTAMP);
  check('B5b 缺 now → no_reference_now', evaluateQuoteFreshness(q('x', at(-H), 'provider'), {}).reason === R.NO_REFERENCE_NOW);
  check('B5c null quote → not_a_quote', evaluateQuoteFreshness(null, { now: FIXED_NOW }).reason === R.NOT_A_QUOTE);
  check('B5d 数组 quote → not_a_quote', evaluateQuoteFreshness([], { now: FIXED_NOW }).reason === R.NOT_A_QUOTE);

  scenario('B6 无适用档位 → UNKNOWN（不套默认窗口）');
  const noTier = { assetType: 'bond', market: 'XX', value: 1, timestamp: at(-H), provenance: { provider: 'some-new-provider', timestampKind: 'provider' } };
  const r6 = evaluateQuoteFreshness(noTier, { now: FIXED_NOW });
  check('B6a freshness = UNKNOWN', r6.freshness === S.UNKNOWN, r6.freshness);
  check('B6b reason = no_policy_tier', r6.reason === R.NO_POLICY_TIER, r6.reason);

  scenario('B7 判定不修改原对象（纯函数）');
  const src = q('eur-usd', at(-H), 'provider');
  const snapshotJson = JSON.stringify(src);
  evaluateQuoteFreshness(src, { now: FIXED_NOW });
  check('B7a timestamp 未被改写', JSON.stringify(src) === snapshotJson);
  check('B7b 未追加 freshness 字段', src.freshness === undefined);
}

// ============================================================================
section('[C] 分档窗口：intraday 24h / daily 96h（含边界）');
{
  const { evaluateQuoteFreshness, FRESHNESS_STATUS: S, FRESHNESS_REASON: R } = freshness;
  const daily = (ts) => q('eur-usd', ts, 'provider');                                        // ecb → daily
  const intraday = (ts) => q('nvidia', ts, 'provider', { assetType: 'stock', market: 'US', provenance: { provider: 'eastmoney', timestampKind: 'provider' } });

  scenario('C1 daily 档（ECB / CFETS）');
  check('C1a 年龄 0 → FRESH', evaluateQuoteFreshness(daily(FIXED_NOW), { now: FIXED_NOW }).freshness === S.FRESH);
  check('C1b 95h → FRESH', evaluateQuoteFreshness(daily(at(-95 * H)), { now: FIXED_NOW }).freshness === S.FRESH);
  check('C1c 96h（= 窗口）→ FRESH', evaluateQuoteFreshness(daily(at(-96 * H)), { now: FIXED_NOW }).freshness === S.FRESH);
  check('C1d 97h → STALE', evaluateQuoteFreshness(daily(at(-97 * H)), { now: FIXED_NOW }).freshness === S.STALE);
  check('C1e 周末间隔 72h（周五→周一）仍 FRESH（不做交易日历也能容忍）', evaluateQuoteFreshness(daily(at(-72 * H)), { now: FIXED_NOW }).freshness === S.FRESH);
  const c1f = evaluateQuoteFreshness(daily(at(-97 * H)), { now: FIXED_NOW });
  check('C1f STALE 带 ageMs', c1f.ageMs === 97 * H && c1f.reason === R.BEYOND_WINDOW, String(c1f.ageMs));

  scenario('C2 intraday 档（股票 / 指数）');
  check('C2a 23h → FRESH', evaluateQuoteFreshness(intraday(at(-23 * H)), { now: FIXED_NOW }).freshness === S.FRESH);
  check('C2b 24h（= 窗口）→ FRESH', evaluateQuoteFreshness(intraday(at(-24 * H)), { now: FIXED_NOW }).freshness === S.FRESH);
  check('C2c 25h → STALE', evaluateQuoteFreshness(intraday(at(-25 * H)), { now: FIXED_NOW }).freshness === S.STALE);

  scenario('C3 同一年龄在不同档位结论不同（证明不是全局阈值）');
  const age48 = at(-48 * H);
  check('C3a 48h 在 daily 档 = FRESH', evaluateQuoteFreshness(daily(age48), { now: FIXED_NOW }).freshness === S.FRESH);
  check('C3b 48h 在 intraday 档 = STALE', evaluateQuoteFreshness(intraday(age48), { now: FIXED_NOW }).freshness === S.STALE);

  scenario('C4 批量打标：只追加字段，不改既有语义');
  const list = [daily(at(-H)), intraday(at(-48 * H)), { assetId: 'z', timestamp: null, provenance: { provider: 'eastmoney', timestampKind: 'unknown' } }];
  const marked = freshness.annotateQuotesFreshness(list, { now: FIXED_NOW });
  check('C4a 返回新数组（不改原对象）', marked !== list && list[0].freshness === undefined);
  check('C4b 第 1 条 FRESH', marked[0].freshness === S.FRESH);
  check('C4c 第 2 条 STALE', marked[1].freshness === S.STALE);
  check('C4d 第 3 条 UNKNOWN', marked[2].freshness === S.UNKNOWN);
  check('C4e timestamp 原样保留', marked[0].timestamp === list[0].timestamp);
  check('C4f 非数组输入 → []', JSON.stringify(freshness.annotateQuotesFreshness(null, { now: FIXED_NOW })) === '[]');

  scenario('C5 聚合（派生，不落盘）');
  const sum = freshness.summarizeQuoteFreshness(marked);
  check('C5a total = 3', sum.total === 3, String(sum.total));
  check('C5b fresh/stale/unknown = 1/1/1', sum.fresh === 1 && sum.stale === 1 && sum.unknown === 1, JSON.stringify(sum));
  const legacySum = freshness.summarizeQuoteFreshness([{ value: 1 }, { value: 2 }]);
  check('C5c 无 freshness 字段的历史 quote 计入 unknown（不假装已判定）', legacySum.unknown === 2 && legacySum.fresh === 0, JSON.stringify(legacySum));
  check('C5d 空输入不崩', freshness.summarizeQuoteFreshness(null).total === 0);
}

// ============================================================================
section('[D] Provider 端到端（真实样本 mock，零联网）');
{
  resetStore();
  const f = makeFetch(FRESH_ROUTES);
  const r = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: f, now: FIXED_NOW, ...NO_RETRY });
  const quotes = r.snapshot.quotes;

  scenario('D1 数据都很新 → 全部 FRESH');
  check('D1a 3 条 quote', quotes.length === 3, String(quotes.length));
  check('D1b ECB 参考日 3h → FRESH', pick(quotes, 'eur-usd')?.freshness === 'FRESH', pick(quotes, 'eur-usd')?.freshness);
  check('D1c USD/JPY（交叉值）同样 FRESH', pick(quotes, 'usd-jpy')?.freshness === 'FRESH');
  check('D1d CFETS 2h → FRESH', pick(quotes, 'usd-cny')?.freshness === 'FRESH');
  check('D1e 每条都有 freshness 字段', quotes.every((x) => typeof x.freshness === 'string'));

  resetStore();
  const f2 = makeFetch(OLD_ROUTES);
  const r2 = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: f2, now: FIXED_NOW, ...NO_RETRY });
  const q2 = r2.snapshot.quotes;

  scenario('D2 源方成功但数据很旧 → freshness = STALE');
  check('D2a eur-usd（参考日 9 天前）→ STALE', pick(q2, 'eur-usd')?.freshness === 'STALE', pick(q2, 'eur-usd')?.freshness);
  check('D2b usd-jpy → STALE', pick(q2, 'usd-jpy')?.freshness === 'STALE');
  check('D2c usd-cny（120h）→ STALE', pick(q2, 'usd-cny')?.freshness === 'STALE');
  check('D2d timestamp 仍是源方原值（未被改成抓取时间）', pick(q2, 'eur-usd')?.timestamp === '2026-09-28T00:00:00.000Z', pick(q2, 'eur-usd')?.timestamp);
  check('D2e fetchedAt 仍是本次抓取时刻', r2.snapshot.fetchedAt === FIXED_NOW);
  check('D2f fetchedAt ≠ 数据时间', r2.snapshot.fetchedAt !== r2.snapshot.snapshotUpdatedAt);

  scenario('D3 东财（无可靠业务时间）→ UNKNOWN，且不是 STALE');
  resetStore();
  const f3 = makeFetch(ALL_ROUTES);
  const r3 = await refresh.refreshMarketSnapshot({ assets: ASSETS, fetchImpl: f3, now: FIXED_NOW, ...NO_RETRY });
  const emQuotes = r3.snapshot.quotes.filter((x) => x?.provenance?.provider === 'eastmoney');
  check('D3a 东财 quote 数量 > 0', emQuotes.length > 0, String(emQuotes.length));
  check('D3b 全部 UNKNOWN', emQuotes.every((x) => x.freshness === 'UNKNOWN'), [...new Set(emQuotes.map((x) => x.freshness))].join(','));
  check('D3c 无一条被误判 STALE', emQuotes.every((x) => x.freshness !== 'STALE'));
  check('D3d 东财 timestamp 仍为 null', emQuotes.every((x) => x.timestamp === null));
  check('D3e 东财 status 仍为 FRESH（本次取到值）', emQuotes.every((x) => x.status === 'FRESH'));
  check('D3f f86 未被启用（Adapter 未改）', emQuotes.every((x) => x.provenance?.timestampKind === 'unknown'));
}

// ============================================================================
section('[E] Freshness 与 Provider / FetchRun / Snapshot 状态分离');
{
  resetStore();
  const f = makeFetch(OLD_ROUTES);
  const r = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: f, now: FIXED_NOW, ...NO_RETRY });

  scenario('E1 Provider 成功 ≠ 数据新鲜');
  check('E1a run.status = SUCCESS（请求没失败就不许改成 FAILED）', r.run.status === 'SUCCESS', r.run.status);
  check('E1b run.error = null', r.run.error === null, String(r.run.error));
  check('E1c 无 Provider 报错', Object.values(r.run.providers ?? {}).every((p) => !p?.error), JSON.stringify(r.run.providers));
  check('E1d snapshot.status = FRESH（值都取到了）', r.snapshot.status === 'FRESH', r.snapshot.status);
  check('E1e quote.status = FRESH', r.snapshot.quotes.every((x) => x.status === 'FRESH'));
  check('E1f 但 quote.freshness = STALE（数据确实旧）', r.snapshot.quotes.every((x) => x.freshness === 'STALE'));
  check('E1g 两个维度可同时读且不互相覆盖', r.snapshot.quotes.every((x) => x.status === 'FRESH' && x.freshness === 'STALE'));

  scenario('E2 新鲜度不影响 Snapshot 四态判定逻辑（8.5.6 语义不变）');
  check('E2a deriveSnapshotStatus 对「无 stale / 无 unavailable」仍返回 FRESH',
    refresh.deriveSnapshotStatus({ quotes: r.snapshot.quotes, unavailable: [], stats: { providers: {} } }) === 'FRESH');
  const mixed = [{ status: 'FRESH', freshness: 'STALE' }, { status: 'STALE', freshness: 'STALE' }];
  check('E2b 含 last-known stale → PARTIAL（仍只看 status）',
    refresh.deriveSnapshotStatus({ quotes: mixed, unavailable: [], stats: { providers: {} } }) === 'PARTIAL');
  check('E2c 全 stale → STALE',
    refresh.deriveSnapshotStatus({ quotes: [{ status: 'STALE', freshness: 'FRESH' }], unavailable: [], stats: { providers: {} } }) === 'STALE');

  scenario('E3 15 分钟 Scheduler 周期不是新鲜度阈值');
  const schedSrc = fs.readFileSync(path.join(ROOT, 'lib', 'market', 'scheduler.js'), 'utf-8');
  check('E3a scheduler.js 仍为 15 分钟周期', schedSrc.includes('DEFAULT_INTERVAL_MINUTES = 15'));
  check('E3b freshness.js 不含 15 分钟常量', !/15\s*\*\s*60/.test(fs.readFileSync(path.join(ROOT, 'lib', 'market', 'freshness.js'), 'utf-8')));
}

// ============================================================================
section('[F] Last Known / STALE：原时间保留、stale chain 不回归');
{
  resetStore();
  const f1 = makeFetch(FRESH_ROUTES);
  const r1 = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: f1, now: FIXED_NOW, ...NO_RETRY });
  const firstTs = pick(r1.snapshot.quotes, 'eur-usd')?.timestamp;
  const firstSnapId = r1.snapshotId;

  scenario('F1 首次刷新：FRESH + FRESH');
  check('F1a status = FRESH', pick(r1.snapshot.quotes, 'eur-usd')?.status === 'FRESH');
  check('F1b freshness = FRESH', pick(r1.snapshot.quotes, 'eur-usd')?.freshness === 'FRESH');

  const f2 = makeFetch(ALL_DOWN);
  const r2 = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: f2, now: at(5 * 24 * H), ...NO_RETRY });
  const s2 = pick(r2.snapshot.quotes, 'eur-usd');

  scenario('F2 源方全挂：Last Known 回退，原 timestamp 保留');
  check('F2a status = STALE（值来自 Last Known）', s2?.status === 'STALE');
  check('F2b lastKnownFrom 指向首次快照', s2?.lastKnownFrom === firstSnapId, String(s2?.lastKnownFrom));
  check('F2c timestamp 仍为原值（未被本次抓取刷新）', s2?.timestamp === firstTs, String(s2?.timestamp));
  check('F2d lastKnownFrom ≠ timestamp（两个概念不混淆）', s2?.lastKnownFrom !== s2?.timestamp);
  check('F2e 5 天后该旧数据 freshness = STALE', s2?.freshness === 'STALE', s2?.freshness);
  check('F2f fetchedAt 是本次抓取时间（不是数据时间）', r2.snapshot.fetchedAt === at(5 * 24 * H));

  const f3 = makeFetch(ALL_DOWN);
  const r3 = await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: f3, now: at(10 * 24 * H), ...NO_RETRY });
  const s3 = pick(r3.snapshot.quotes, 'eur-usd');

  scenario('F3 stale chain 防护不回归（第 3 次仍指向首次 FRESH）');
  check('F3a lastKnownFrom 仍为首次快照', s3?.lastKnownFrom === firstSnapId, String(s3?.lastKnownFrom));
  check('F3b timestamp 仍未变', s3?.timestamp === firstTs);
  check('F3c freshness 仍 STALE', s3?.freshness === 'STALE');
  check('F3d 第 2 次 STALE 快照未被当作 Last Known 源', s3?.lastKnownFrom !== r2.snapshotId);
}

// ============================================================================
section('[G] Legacy View：Schema 不变、freshness 不外泄');
{
  resetStore();
  const f = makeFetch(ALL_ROUTES);
  const r = await refresh.refreshMarketSnapshot({ assets: ASSETS, fetchImpl: f, now: FIXED_NOW, ...NO_RETRY });
  const view = legacyView.toLegacyMarketView(r.snapshot);

  scenario('G1 Legacy View 结构');
  check('G1a 顶层键 = updatedAt/source/groups', JSON.stringify(Object.keys(view)) === '["updatedAt","source","groups"]', JSON.stringify(Object.keys(view)));
  check('G1b quote 键仍为 4 个', view.groups.every((g) => g.quotes.every((x) => JSON.stringify(Object.keys(x)) === '["name","value","change","changePct"]')));
  check('G1c JSON 中不含 freshness', !JSON.stringify(view).includes('freshness'));
  const actualGroups = view.groups.map((g) => g.market);
  const expectedOrder = legacyView.LEGACY_GROUP_ORDER.filter((g) => actualGroups.includes(g));
  check('G1d 分组顺序沿用 LEGACY_GROUP_ORDER（无 quote 的分组不产出）', JSON.stringify(actualGroups) === JSON.stringify(expectedOrder), JSON.stringify(actualGroups));
  check('G1e 至少含 A股/港股/美股/外汇', ['A股', '港股', '美股', '外汇'].every((g) => actualGroups.includes(g)), JSON.stringify(actualGroups));

  scenario('G2 投影不修改 Snapshot（纯函数）');
  const before = JSON.stringify(r.snapshot.quotes.map((x) => x.freshness));
  legacyView.toLegacyMarketView(r.snapshot);
  check('G2a freshness 未被投影改写', JSON.stringify(r.snapshot.quotes.map((x) => x.freshness)) === before);
}

// ============================================================================
section('[H] Admin：两个维度分别展示、GET 不触发 Provider');
{
  resetStore();
  const f = makeFetch(OLD_ROUTES);
  await refresh.refreshMarketSnapshot({ assets: FX_ASSETS, fetchImpl: f, now: FIXED_NOW, ...NO_RETRY });
  const callsBefore = f.calls.length;

  const st = await admin.getMarketAdminStatus({ limit: 3 });
  const snap = st.snapshot;

  scenario('H1 Admin 同时给出「值从哪来」与「数据多新」');
  check('H1a 有 freshness 聚合', snap && typeof snap.freshness === 'object', JSON.stringify(snap?.freshness));
  check('H1b freshness.total = quoteCount', snap?.freshness?.total === snap?.quoteCount, `${snap?.freshness?.total}/${snap?.quoteCount}`);
  check('H1c freshCount = 3（本次都取到值）', snap?.freshCount === 3, String(snap?.freshCount));
  check('H1d freshness.fresh = 0（但数据都超窗口）', snap?.freshness?.fresh === 0, String(snap?.freshness?.fresh));
  check('H1e freshness.stale = 3', snap?.freshness?.stale === 3, String(snap?.freshness?.stale));
  check('H1f 两个维度不互相覆盖（freshCount 与 freshness.fresh 不等）', snap?.freshCount !== snap?.freshness?.fresh);
  check('H1g fetchedAt 与 snapshotUpdatedAt 仍分别返回', typeof snap?.fetchedAt === 'string' && typeof snap?.snapshotUpdatedAt === 'string');

  scenario('H2 GET 不触发 Provider / 不触发 Refresh');
  check('H2a mock fetch 调用数未增加', f.calls.length === callsBefore, `${f.calls.length}/${callsBefore}`);
  check('H2b 未产生新的 FetchRun', (st.fetchRuns || []).length === 1, String((st.fetchRuns || []).length));

  scenario('H3 历史 Snapshot（无 freshness 字段）计入 unknown');
  const legacy = admin.summarizeSnapshot({ snapshotId: 'old', quotes: [{ value: 1 }, { value: 2 }], unavailable: [] });
  check('H3a unknown = 2', legacy?.freshness?.unknown === 2, JSON.stringify(legacy?.freshness));
  check('H3b fresh = 0', legacy?.freshness?.fresh === 0);
}

// ============================================================================
section('[I] 跨时区一致性（UTC / Asia-Shanghai / Asia-Tokyo / America-New_York）');
{
  const url = 'file:///' + path.join(ROOT, 'lib', 'market', 'freshness.js').replace(/\\/g, '/');
  const cases = [
    { assetId: 'eur-usd', assetType: 'fx', market: 'FX', value: 1, timestamp: at(-95 * H), provenance: { provider: 'ecb', timestampKind: 'provider' } },
    { assetId: 'eur-usd', assetType: 'fx', market: 'FX', value: 1, timestamp: at(-97 * H), provenance: { provider: 'ecb', timestampKind: 'provider' } },
    { assetId: 'usd-cny', assetType: 'fx', market: 'FX', value: 1, timestamp: String(NOW_MS - 2 * H), provenance: { provider: 'cfets', timestampKind: 'snapshot' } },
    { assetId: 'nvidia', assetType: 'stock', market: 'US', value: 1, timestamp: null, provenance: { provider: 'eastmoney', timestampKind: 'unknown' } },
    { assetId: 'nvidia', assetType: 'stock', market: 'US', value: 1, timestamp: at(-25 * H), provenance: { provider: 'eastmoney', timestampKind: 'snapshot' } },
  ];
  const script = `
    const m = await import(${JSON.stringify(url)});
    const cases = ${JSON.stringify(cases)};
    const now = ${JSON.stringify(FIXED_NOW)};
    process.stdout.write(JSON.stringify({
      tz: process.env.TZ || '',
      offset: new Date('2026-10-07T12:00:00').getTimezoneOffset(),
      out: cases.map((c) => m.evaluateQuoteFreshness(c, { now })),
    }));
  `;
  const scriptPath = path.join(TMP, 'tz-freshness.mjs');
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

  scenario('I2 判定与运行机器本地时区无关');
  const base = results[0];
  for (const r of results.slice(1)) {
    check(`I2-${r.tz} 与 ${base.tz} 一致`, JSON.stringify(r.out) === JSON.stringify(base.out), JSON.stringify(r.out));
  }
  if (results.length >= 2) {
    const offsets = new Set(results.map((r) => r.offset));
    check('I2z 子进程确实处于不同本地时区偏移（证明测试有效）', offsets.size >= 2, [...offsets].join(','));
    if (base) {
      check('I3a 95h → FRESH（各时区一致）', base.out[0].freshness === 'FRESH', base.out[0].freshness);
      check('I3b 97h → STALE（各时区一致）', base.out[1].freshness === 'STALE', base.out[1].freshness);
      check('I3c CFETS Unix 毫秒 → FRESH', base.out[2].freshness === 'FRESH', base.out[2].freshness);
      check('I3d 东财无时间 → UNKNOWN', base.out[3].freshness === 'UNKNOWN', base.out[3].freshness);
      check('I3e intraday 25h → STALE', base.out[4].freshness === 'STALE', base.out[4].freshness);
      check('I3f ageMs 跨时区恒等', base.out[1].ageMs === 97 * H, String(base.out[1].ageMs));
    }
  } else {
    skip('I3 时区一致性断言', '可用时区不足 2 个');
  }
}

// ============================================================================
section('[J] 静态边界与依赖方向');
{
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');
  const strip = (s) => s.replace(/(^|\s)\/\/.*$/gm, '$1').replace(/\/\*[\s\S]*?\*\//g, '');

  scenario('J1 freshness.js 是纯函数叶子（无 I/O、无时钟、无日历）');
  const src = read('lib/market/freshness.js');
  const srcStripped = strip(src);
  check('J1a 只 import normalize.js', (srcStripped.match(/^\s*import .*$/gm) || []).length === 1 && srcStripped.includes("from './normalize.js'"), (srcStripped.match(/^\s*import .*$/gm) || []).join('|'));
  check('J1b 不 import repository / refresh / scheduler / persist', !/from '\.\/?(repository|refresh|scheduler|admin)/.test(srcStripped));
  check('J1c 不使用 Date.now()', !/Date\.now\(\)/.test(srcStripped));
  check('J1d 不使用 new Date()', !/new Date\(/.test(srcStripped));
  check('J1e 不发起网络 / 不写文件', !/\bfetch\(|fs\.|writeStateJson/.test(srcStripped));
  check('J1f 无交易日历 / 节假日 / DST 逻辑', !/tradingDay|isWeekend|holiday|dst|marketOpen|交易日历/i.test(srcStripped));

  scenario('J2 8.5.10 时间语义未被改写');
  check('J2a refresh.js 仍调用 deriveBusinessTimestamp', strip(read('lib/market/refresh.js')).includes('deriveBusinessTimestamp('));
  check('J2b refresh.js 只用打标函数，不含窗口常量', strip(read('lib/market/refresh.js')).includes('annotateQuotesFreshness(') && !/FRESHNESS_WINDOW_MS/.test(strip(read('lib/market/refresh.js'))));
  check('J2c normalize.js 仍无 import（纯函数层）', !/^\s*import\s/m.test(strip(read('lib/market/normalize.js'))));
  check('J2d 东财 Adapter 未改（仍 null + unknown）', read('lib/market/providers/eastmoney.js').includes("timestampKind: 'unknown'"));
  check('J2e ECB / CFETS 仍走统一解析', read('lib/market/providers/ecb.js').includes('parseProviderTimestamp(') && read('lib/market/providers/cfets.js').includes('parseProviderTimestamp('));
  check('J2f Provider 目录无新文件', fs.readdirSync(path.join(ROOT, 'lib', 'market', 'providers')).sort().join(',') === 'cfets.js,eastmoney.js,ecb.js,http.js', fs.readdirSync(path.join(ROOT, 'lib', 'market', 'providers')).sort().join(','));

  scenario('J3 Scheduler 未被本阶段改动');
  const sched = strip(read('lib/market/scheduler.js'));
  check('J3a scheduler.js 不含 freshness 判定', !/freshness|evaluateQuoteFreshness/i.test(sched));
  check('J3b 仍为 15 分钟刷新频率', sched.includes('DEFAULT_INTERVAL_MINUTES = 15'));
  check('J3c 无自动加速 / 降频 / 按 stale 重试', !/autoRetry|retryOnStale|adaptive|dynamicInterval/i.test(sched));

  scenario('J4 禁止项：无 PostgreSQL / Redis / pg-boss / 新依赖 / AI');
  const pkg = JSON.parse(read('package.json'));
  check('J4a 依赖仍只有 fast-xml-parser', JSON.stringify(Object.keys(pkg.dependencies || {})) === '["fast-xml-parser"]', JSON.stringify(Object.keys(pkg.dependencies || {})));
  for (const rel of ['lib/market/freshness.js', 'lib/market/refresh.js', 'lib/market/admin.js']) {
    check(`J4b ${rel} 无 PG/Redis/pg-boss/AI`, !/postgres|pg-boss|redis|openai|anthropic/i.test(strip(read(rel))));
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
console.log(`\n==== market-freshness.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} / 跳过 ${skipped} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 临时目录回收失败不影响结果 */ }
process.exit(fail ? 1 : 0);

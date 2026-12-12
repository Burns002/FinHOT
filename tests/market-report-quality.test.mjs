// ============================================================================
// Step 8.5.15 — Daily Report Market Provenance / Quality 专项测试
//
// 目标：验证 Daily Report 现在能诚实表达 Market 数据质量，且**不破坏** Legacy View
// 与 markets 结构（principle 1：独立 quality 通道，不污染 view.groups）。
//
// 覆盖（指令 §十）：
//   A  FRESH / CURRENT / freshness=FRESH
//   B  STALE / LAST_KNOWN
//   C  CURRENT + freshness=STALE（≠ LAST_KNOWN）
//   D  PARTIAL（混合 CURRENT / LAST_KNOWN / UNAVAILABLE）
//   E  unavailable 不静默消失
//   F  timestamp / timestampKind 保持真实值（不伪造）
//   G  Legacy View 回归（groups schema 不变）
//   H  Daily Report 回归（markets 不变 + 新增 marketQuality）
//   I  seed / empty 的 quality（UNKNOWN，诚实表达静态数据）
//   J  Pipeline / Tasks 一致性（同一 resolveMarketView / 同一 quality 派生）
//
// 严格边界：真实 Provider HTTP = 0；AI = 0；新依赖 = 0；data/** 只读；
//           测试临时 state 用 FINHOT_STATE_DIR 隔离。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-mrq-'));
process.env.FINHOT_STATE_DIR = TMP;

const market = await import('../lib/market/index.js');
const { deriveMarketQuality, resolveMarketView, toLegacyMarketView } = market;
const { buildDailyReport } = await import('../lib/reports.js');
const { runPipeline } = await import('../lib/pipeline.js');

let scenarios = 0, pass = 0, fail = 0;
const failures = [];
function section(t) { console.log(`\n${t}`); }
function scenario(t) { scenarios++; console.log(`\n  [${scenarios}] ${t}`); }
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`    ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`    ✗ ${name}  → ${extra}`); }
}

// ---------------------------------------------------------------------------
// 构造工具
// ---------------------------------------------------------------------------
function mkQuote(over = {}) {
  return {
    assetId: over.assetId ?? 'a1',
    name: over.name ?? '测试资产',
    assetType: over.assetType ?? 'index',
    market: over.market ?? 'CN',
    value: over.value ?? 100,
    change: over.change ?? 1,
    changePct: over.changePct ?? 1.0,
    timestamp: over.timestamp ?? null,
    timestampKind: over.timestampKind ?? 'unknown',
    status: over.status ?? 'FRESH',
    freshness: over.freshness ?? 'FRESH',
    lastKnownFrom: over.lastKnownFrom ?? null,
    // 注意：diagnostics.quoteTimestampKind 读 provenance.timestampKind（非顶层），故此处同步设置
    provenance: { provider: 'eastmoney', method: 'cross', inputs: [], ref: null, timestampKind: over.timestampKind ?? 'unknown' },
    ...over.extra,
  };
}

function mkSnapshot(over = {}) {
  return {
    snapshotId: over.snapshotId ?? 'msnap-x',
    status: over.status ?? 'FRESH',
    source: 'market-providers',
    // 省略 fetchedAt → deriveMarketQuality 使用「持久化 freshness」，结果确定可测
    fetchedAt: over.fetchedAt ?? null,
    snapshotUpdatedAt: over.snapshotUpdatedAt ?? '2026-10-07T09:00:00.000Z',
    updatedAt: over.updatedAt ?? '2026-10-07T09:00:00.000Z',
    quotes: over.quotes ?? [],
    unavailable: over.unavailable ?? [],
    providers: over.providers ?? {},
    stats: over.stats ?? {},
  };
}

const ctx = { now: new Date('2026-10-07T12:00:00.000Z') };

// ---------------------------------------------------------------------------
section('[A] 全新行情：FRESH / CURRENT / freshness=FRESH');
{
  scenario('A1 deriveMarketQuality（FRESH 全 CURRENT）');
  const s = mkSnapshot({
    status: 'FRESH',
    quotes: [
      mkQuote({ assetId: 'a1', name: '上证指数', status: 'FRESH', freshness: 'FRESH' }),
      mkQuote({ assetId: 'a2', name: '恒生指数', status: 'FRESH', freshness: 'FRESH' }),
    ],
  });
  const qy = deriveMarketQuality(s);
  check('A1a snapshotStatus = FRESH', qy.snapshotStatus === 'FRESH', qy.snapshotStatus);
  check('A1b counts.current = 2', qy.counts.current === 2, JSON.stringify(qy.counts));
  check('A1c counts.lastKnown = 0', qy.counts.lastKnown === 0);
  check('A1d counts.fresh = 2', qy.counts.fresh === 2);
  check('A1e counts.stale = 0', qy.counts.stale === 0);
  check('A1f hasLastKnown = false', qy.hasLastKnown === false);
  check('A1g hasFreshnessStale = false', qy.hasFreshnessStale === false);
  check('A1h hasUnavailable = false', qy.hasUnavailable === false);
  check('A1i 每条 quote availability = CURRENT', qy.quotes.every((q) => q.availability === 'CURRENT'));
  check('A1j 每条 quote freshness = FRESH', qy.quotes.every((q) => q.freshness === 'FRESH'));
  check('A1k unavailable 列表为空', qy.unavailable.length === 0);
}

// ---------------------------------------------------------------------------
section('[B] Last Known：STALE / LAST_KNOWN');
{
  scenario('B1 deriveMarketQuality（STALE 全 LAST_KNOWN）');
  const s = mkSnapshot({
    status: 'STALE',
    quotes: [
      mkQuote({
        assetId: 'a1', name: '上证指数', status: 'STALE', freshness: 'STALE',
        lastKnownFrom: 'msnap-old', timestamp: '2026-10-01T09:00:00.000Z', timestampKind: 'provider',
      }),
    ],
  });
  const qy = deriveMarketQuality(s);
  check('B1a snapshotStatus = STALE', qy.snapshotStatus === 'STALE', qy.snapshotStatus);
  check('B1b counts.lastKnown = 1', qy.counts.lastKnown === 1, JSON.stringify(qy.counts));
  check('B1c counts.current = 0', qy.counts.current === 0);
  check('B1d hasLastKnown = true', qy.hasLastKnown === true);
  check('B1e hasFreshnessStale = true', qy.hasFreshnessStale === true);
  check('B1f quote[0].availability = LAST_KNOWN', qy.quotes[0].availability === 'LAST_KNOWN', qy.quotes[0].availability);
  check('B1g quote[0].lastKnownFrom = msnap-old', qy.quotes[0].lastKnownFrom === 'msnap-old', qy.quotes[0].lastKnownFrom);
  check('B1h quote[0].freshness = STALE', qy.quotes[0].freshness === 'STALE');
}

// ---------------------------------------------------------------------------
section('[C] Provider 成功但数据过期：CURRENT + freshness=STALE（≠ LAST_KNOWN）');
{
  scenario('C1 不能误判为 LAST_KNOWN');
  const s = mkSnapshot({
    status: 'FRESH',
    quotes: [
      mkQuote({
        assetId: 'a1', name: '上证指数', status: 'FRESH', freshness: 'STALE',
        timestamp: '2026-01-01T00:00:00.000Z', timestampKind: 'provider',
      }),
    ],
  });
  const qy = deriveMarketQuality(s);
  check('C1a snapshotStatus = FRESH（本次取到）', qy.snapshotStatus === 'FRESH', qy.snapshotStatus);
  check('C1b quote[0].availability = CURRENT（不是 LAST_KNOWN）', qy.quotes[0].availability === 'CURRENT', qy.quotes[0].availability);
  check('C1c quote[0].freshness = STALE', qy.quotes[0].freshness === 'STALE', qy.quotes[0].freshness);
  check('C1d hasLastKnown = false（与 LAST_KNOWN 区分开）', qy.hasLastKnown === false);
  check('C1e hasFreshnessStale = true', qy.hasFreshnessStale === true);
  check('C1f reasonCode = provider_data_stale（源成功但数据旧）', qy.quotes[0].reasonCode === 'provider_data_stale', qy.quotes[0].reasonCode);
}

// ---------------------------------------------------------------------------
section('[D] Partial：混合 CURRENT / LAST_KNOWN / UNAVAILABLE');
{
  scenario('D1 计数与标记正确');
  const s = mkSnapshot({
    status: 'PARTIAL',
    quotes: [
      mkQuote({ assetId: 'a1', name: '上证指数', status: 'FRESH', freshness: 'FRESH' }),
      mkQuote({ assetId: 'a2', name: '恒生指数', status: 'STALE', freshness: 'STALE', lastKnownFrom: 'msnap-old' }),
    ],
    unavailable: [{ assetId: 'a3', reason: 'provider_no_data' }],
  });
  const qy = deriveMarketQuality(s);
  check('D1a snapshotStatus = PARTIAL', qy.snapshotStatus === 'PARTIAL', qy.snapshotStatus);
  check('D1b counts.current = 1', qy.counts.current === 1, JSON.stringify(qy.counts));
  check('D1c counts.lastKnown = 1', qy.counts.lastKnown === 1);
  check('D1d counts.unavailable = 1（含 unavailable 数组）', qy.counts.unavailable === 1, JSON.stringify(qy.counts));
  check('D1e hasLastKnown = true', qy.hasLastKnown === true);
  check('D1f hasUnavailable = true', qy.hasUnavailable === true);
  check('D1g quotes 只含 2 条（unavailable 不在 quotes 里）', qy.quotes.length === 2, qy.quotes.length);
  check('D1h unavailable 列表保留 a3', qy.unavailable.length === 1 && qy.unavailable[0].assetId === 'a3', JSON.stringify(qy.unavailable));
}

// ---------------------------------------------------------------------------
section('[E] unavailable 不静默消失');
{
  scenario('E1 缺失资产信息保留在 quality.unavailable');
  const s = mkSnapshot({
    status: 'UNAVAILABLE',
    quotes: [],
    unavailable: [
      { assetId: 'a3', reason: 'provider_no_data' },
      { assetId: 'a4', reason: 'no_provider' },
    ],
  });
  const qy = deriveMarketQuality(s);
  check('E1a hasUnavailable = true', qy.hasUnavailable === true);
  check('E1b unavailable.length = 2', qy.unavailable.length === 2, qy.unavailable.length);
  check('E1c unavailableKind 正确（provider_no_data / no_provider）',
    qy.unavailable[0].unavailableKind === 'provider_no_data' && qy.unavailable[1].unavailableKind === 'no_provider',
    JSON.stringify(qy.unavailable.map((u) => u.unavailableKind)));
  check('E1d availability = UNAVAILABLE', qy.unavailable.every((u) => u.availability === 'UNAVAILABLE'));
  const view = toLegacyMarketView(s);
  check('E1e Legacy View 无该资产（quotes 空）→ 日报不会假装它有值', view.groups.every((g) => g.quotes.length === 0));
}

// ---------------------------------------------------------------------------
section('[F] timestamp / timestampKind 保持真实值（禁止伪造）');
{
  scenario('F1 不把 fetchedAt 当 quote.timestamp');
  const s = mkSnapshot({
    status: 'FRESH', fetchedAt: '2026-10-07T12:00:00.000Z',
    quotes: [
      mkQuote({ assetId: 'a1', name: '上证指数', timestamp: '2026-10-07T09:30:00.000Z', timestampKind: 'provider' }),
    ],
  });
  const qy = deriveMarketQuality(s);
  check('F1a quote.timestamp 保留真实业务时间', qy.quotes[0].timestamp === '2026-10-07T09:30:00.000Z', qy.quotes[0].timestamp);
  check('F1b quote.timestampKind = provider', qy.quotes[0].timestampKind === 'provider', qy.quotes[0].timestampKind);
  check('F1c dataTimes.snapshotUpdatedAt 来自 Snapshot（非伪造）', qy.dataTimes.snapshotUpdatedAt === '2026-10-07T09:00:00.000Z', qy.dataTimes.snapshotUpdatedAt);
  check('F1d dataTimes.fetchedAt 保留抓取时间（仅作标注，非业务时间）', qy.dataTimes.fetchedAt === '2026-10-07T12:00:00.000Z');
  check('F1e quoteTimes 含真实业务时间', qy.dataTimes.quoteTimes.includes('2026-10-07T09:30:00.000Z'));
}

// ---------------------------------------------------------------------------
section('[G] Legacy View 回归（groups schema 完全不变）');
{
  scenario('G1 toLegacyMarketView 输出结构');
  const s = mkSnapshot({
    status: 'FRESH',
    quotes: [
      mkQuote({ assetId: 'a1', name: '上证指数', value: 3000, change: 10, changePct: 0.33, timestamp: '2026-10-07T09:00:00.000Z', timestampKind: 'provider', status: 'FRESH', freshness: 'FRESH' }),
    ],
  });
  const view = toLegacyMarketView(s);
  check('G1a 顶层键 = updatedAt/source/groups', JSON.stringify(Object.keys(view).sort()) === JSON.stringify(['groups', 'source', 'updatedAt']), JSON.stringify(Object.keys(view)));
  check('G1b group 仅 market/quotes', view.groups.every((g) => JSON.stringify(Object.keys(g).sort()) === JSON.stringify(['market', 'quotes'])));
  check('G1c quote 仅 4 字段 name/value/change/changePct',
    JSON.stringify(Object.keys(view.groups[0].quotes[0]).sort()) === JSON.stringify(['change', 'changePct', 'name', 'value']),
    JSON.stringify(Object.keys(view.groups[0].quotes[0])));
  check('G1d status/freshness/availability 不泄漏进 Legacy View', !JSON.stringify(view).includes('freshness') && !JSON.stringify(view).includes('LAST_KNOWN'));
}

// ---------------------------------------------------------------------------
section('[H] Daily Report 回归（markets 不变 + 新增 marketQuality）');
{
  scenario('H1 buildDailyReport 透传 marketQuality');
  const s = mkSnapshot({
    status: 'FRESH',
    quotes: [mkQuote({ assetId: 'a1', name: '上证指数', value: 3000, change: 10, changePct: 0.33 })],
  });
  const view = toLegacyMarketView(s);
  const qy = deriveMarketQuality(s);
  const daily = buildDailyReport(
    { market: view, marketQuality: qy, events: [], selected: [], industries: [], calendar: [] },
    ctx,
  );
  check('H1a daily.marketQuality 透传', daily.marketQuality === qy);
  check('H1b markets 仍是 market/quotes 结构', daily.markets.every((g) => Array.isArray(g.quotes) && 'name' in (g.quotes[0] ?? {})));
  check('H1c quote 字段仍为 name/value/changePct（未污染）',
    JSON.stringify(Object.keys(daily.markets[0].quotes[0]).sort()) === JSON.stringify(['changePct', 'name', 'value']),
    JSON.stringify(Object.keys(daily.markets[0].quotes[0])));
  check('H1d daily 不含独立 quality 之外的脏字段', daily.markets[0].quotes[0].status === undefined);

  scenario('H2 向后兼容：未传 marketQuality → null');
  const daily2 = buildDailyReport(
    { market: view, events: [], selected: [], industries: [], calendar: [] },
    ctx,
  );
  check('H2a marketQuality = null', daily2.marketQuality === null);
  check('H2b markets 仍正常', Array.isArray(daily2.markets) && daily2.markets[0].quotes.length === 1);
}

// ---------------------------------------------------------------------------
section('[I] seed / empty 的 quality（诚实表达静态数据）');
{
  scenario('I1 resolveMarketView(seed) 的 quality');
  const seed = {
    updatedAt: '2024-01-01T00:00:00.000Z',
    source: 'seed',
    groups: [
      { market: 'A股', quotes: [{ name: '上证指数', value: 3000, change: 1, changePct: 0.03 }] },
      { market: '港股', quotes: [{ name: '恒生指数', value: 18000, change: -5, changePct: -0.02 }] },
    ],
  };
  const r = await resolveMarketView(seed);
  check('I1a 返回 view', r.view && Array.isArray(r.view.groups));
  check('I1b 返回 quality 对象', r.quality && typeof r.quality === 'object');
  check('I1c quality.from = seed', r.quality.from === 'seed', r.quality.from);
  check('I1d snapshotStatus = null（seed 无状态）', r.quality.snapshotStatus === null);
  // Step 8.5.17：unknown 拆成 availabilityUnknown（值从哪来）与 freshnessUnknown（数据多新）
  check('I1e seed 报价全部 UNKNOWN availability（counts.availabilityUnknown）',
    r.quality.counts.availabilityUnknown === r.quality.quotes.length && r.quality.quotes.length === 2,
    JSON.stringify(r.quality.counts));
  check('I1f seed 报价 freshness = UNKNOWN', r.quality.quotes.every((q) => q.freshness === 'UNKNOWN'));
  check('I1g seed 绝不为 CURRENT / FRESH',
    r.quality.counts.current === 0 && r.quality.counts.lastKnown === 0 && r.quality.counts.fresh === 0,
    JSON.stringify(r.quality.counts));
  check('I1h seed 两维 UNKNOWN 同数（counts.freshnessUnknown）',
    r.quality.counts.freshnessUnknown === r.quality.counts.availabilityUnknown,
    JSON.stringify(r.quality.counts));
  check('I1i seed reasonCode = seed_static（8.5.17 纳入正式词表）',
    r.quality.quotes.every((q) => q.reasonCode === 'seed_static'),
    JSON.stringify(r.quality.quotes.map((q) => q.reasonCode)));

  scenario('I2 empty（无 snapshot 无 seed groups）');
  const r2 = await resolveMarketView({ groups: [] });
  check('I2a from = empty', r2.quality.from === 'empty', r2.quality.from);
  check('I2b snapshotStatus = null', r2.quality.snapshotStatus === null);
  check('I2c 0 条 quote', r2.quality.quotes.length === 0);
}

// ---------------------------------------------------------------------------
section('[J] Pipeline / Tasks 一致性（同一 resolveMarketView / 同一 quality 派生）');
{
  scenario('J1 runPipeline 使用 resolveMarketView 并产出 marketQuality');
  const r = await runPipeline();
  check('J1a state.marketQuality 存在', r.state.marketQuality && typeof r.state.marketQuality === 'object');
  check('J1b daily.marketQuality === state.marketQuality（同一派生结果）', r.state.daily.marketQuality === r.state.marketQuality);
  check('J1c 隔离态下无 Snapshot → 来自 seed', r.state.marketQuality.from === 'seed', r.state.marketQuality.from);
  check('J1d markets 结构未变（仍是 name/value/changePct）',
    r.state.daily.markets.every((g) => g.quotes.every((q) => JSON.stringify(Object.keys(q).sort()) === JSON.stringify(['changePct', 'name', 'value']))));
}

// ---------------------------------------------------------------------------
console.log(`\n==== market-report-quality.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) { console.log('失败项：'); for (const f of failures) console.log('  -', f); }
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

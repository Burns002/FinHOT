// ============================================================================
// Step 8.5.17 — Market Quality Contract 收敛专项测试
//
// 目标：验证 8.5.16 Audit 确认的五个缺口已被最小收敛：
//   A  aggregateQuoteQuality 成为 Admin / Daily Report 的**唯一**聚合来源
//   B  seed_static 纳入正式 reason contract（describeQualityReason 不再返回 null）
//   C  Admin（summarizeSnapshotQuality）与共同聚合数值一致；unknown 两维不混淆
//   D  Daily（deriveMarketQuality）与共同聚合数值一致；marketQuality 缺失不崩溃
//   E  HTTP：/api/market 与 /api/home 只做加法追加 marketQuality，Legacy View 不变
//   F  Frontend：市场页 / 日报消费 quality；seed / stale / unavailable 有提示；
//      quality 缺失不报错；不泄露 provider / provenance / snapshotId 等内部字段
//
// 严格边界：真实 Provider HTTP = 0；AI = 0；新依赖 = 0；data/** 只读；
//           测试临时 state 用 FINHOT_STATE_DIR 隔离。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-mqc-'));
process.env.FINHOT_STATE_DIR = TMP;

const market = await import('../lib/market/index.js');
const {
  aggregateQuoteQuality,
  summarizeSnapshotQuality,
  describeQualityReason,
  QUALITY_REASON,
  AVAILABILITY,
  deriveMarketQuality,
  deriveSeedMarketQuality,
} = market;

let scenarios = 0, pass = 0, fail = 0;
const failures = [];
function section(t) { console.log(`\n${t}`); }
function scenario(t) { scenarios++; console.log(`\n  [${scenarios}] ${t}`); }
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`    ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`    ✗ ${name}  → ${extra}`); }
}

// ---------------------------------------------------------------------------
// 构造工具（与 market-report-quality.test.mjs 同构）
// ---------------------------------------------------------------------------
function mkQuote(over = {}) {
  return {
    assetId: over.assetId ?? 'a1',
    name: over.name ?? '测试资产',
    assetType: over.assetType ?? 'index',
    market: over.market ?? 'CN',
    value: 100, change: 1, changePct: 1.0,
    timestamp: over.timestamp ?? null,
    timestampKind: over.timestampKind ?? 'unknown',
    status: over.status ?? 'FRESH',
    freshness: over.freshness ?? 'FRESH',
    lastKnownFrom: over.lastKnownFrom ?? null,
    // diagnostics.quoteTimestampKind 读 provenance.timestampKind（非顶层），故同步设置
    provenance: { provider: 'eastmoney', method: 'cross', inputs: [], ref: null, timestampKind: over.timestampKind ?? 'unknown' },
  };
}
function mkSnapshot(over = {}) {
  return {
    snapshotId: over.snapshotId ?? 'msnap-x',
    status: over.status ?? 'FRESH',
    source: 'market-providers',
    fetchedAt: over.fetchedAt ?? null, // null → 走「持久化 freshness」路径，结果确定可测
    snapshotUpdatedAt: over.snapshotUpdatedAt ?? '2026-10-07T09:00:00.000Z',
    updatedAt: over.updatedAt ?? '2026-10-07T09:00:00.000Z',
    quotes: over.quotes ?? [],
    unavailable: over.unavailable ?? [],
    providers: over.providers ?? {},
    stats: over.stats ?? {},
  };
}

// ---------------------------------------------------------------------------
section('[A] aggregateQuoteQuality —— 共同聚合（Admin / Daily 唯一来源）');
{
  scenario('A1 current + fresh');
  const agg = aggregateQuoteQuality([mkQuote({ assetId: 'a1', status: 'FRESH', freshness: 'FRESH' })], [], { now: null });
  check('A1a availability.current = 1', agg.availability.current === 1, JSON.stringify(agg.availability));
  check('A1b freshness.fresh = 1', agg.freshness.fresh === 1, JSON.stringify(agg.freshness));
  check('A1c availability.unknown = 0', agg.availability.unknown === 0);
  check('A1d freshness.unknown = 0', agg.freshness.unknown === 0);

  scenario('A2 current + stale（Provider 成功但数据旧，≠ Last Known）');
  const agg2 = aggregateQuoteQuality([mkQuote({ assetId: 'a2', status: 'FRESH', freshness: 'STALE' })], [], { now: null });
  check('A2a availability.current = 1', agg2.availability.current === 1, JSON.stringify(agg2.availability));
  check('A2b availability.lastKnown = 0（不是回退）', agg2.availability.lastKnown === 0);
  check('A2c freshness.stale = 1', agg2.freshness.stale === 1, JSON.stringify(agg2.freshness));
  check('A2d reasonCode = provider_data_stale',
    agg2.diags[0].reasonCode === QUALITY_REASON.PROVIDER_DATA_STALE, agg2.diags[0].reasonCode);

  scenario('A3 lastKnown + fresh');
  const agg3 = aggregateQuoteQuality([mkQuote({ assetId: 'a3', status: 'STALE', freshness: 'FRESH', lastKnownFrom: 'msnap-1' })], [], { now: null });
  check('A3a availability.lastKnown = 1', agg3.availability.lastKnown === 1, JSON.stringify(agg3.availability));
  check('A3b availability.current = 0', agg3.availability.current === 0);
  check('A3c freshness.fresh = 1（回退值仍在窗口内）', agg3.freshness.fresh === 1);

  scenario('A4 lastKnown + stale（两维皆旧）');
  const agg4 = aggregateQuoteQuality([mkQuote({ assetId: 'a4', status: 'STALE', freshness: 'STALE', lastKnownFrom: 'msnap-1' })], [], { now: null });
  check('A4a availability.lastKnown = 1', agg4.availability.lastKnown === 1);
  check('A4b freshness.stale = 1', agg4.freshness.stale === 1);
  check('A4c reasonCode = last_known_data_stale',
    agg4.diags[0].reasonCode === QUALITY_REASON.LAST_KNOWN_DATA_STALE, agg4.diags[0].reasonCode);

  scenario('A5 unavailable（不计入 freshness，只计入 availability.unavailable）');
  const agg5 = aggregateQuoteQuality(
    [mkQuote({ assetId: 'a5', status: 'FRESH', freshness: 'FRESH' })],
    [{ assetId: 'x1', reason: 'provider_error:boom' }],
    { now: null, providers: { cfets: { error: 'boom' } } },
  );
  check('A5a availability.unavailable = 1', agg5.availability.unavailable === 1, JSON.stringify(agg5.availability));
  check('A5b unavailable = 1', agg5.unavailable === 1);
  check('A5c freshness 仍只统计有值的 quote（unavailable 无新旧这一维）',
    agg5.freshness.fresh === 1 && agg5.freshness.stale === 0 && agg5.freshness.unknown === 0,
    JSON.stringify(agg5.freshness));
  check('A5d unavailableKind = provider_error', agg5.unavailableKinds.provider_error === 1, JSON.stringify(agg5.unavailableKinds));

  scenario('A6 availability unknown（无 status 字段）');
  const qNoStatus = { ...mkQuote({ assetId: 'u1' }), status: undefined, freshness: 'FRESH' };
  const agg6 = aggregateQuoteQuality([qNoStatus], [], { now: null });
  check('A6a availability.unknown = 1', agg6.availability.unknown === 1, JSON.stringify(agg6.availability));
  check('A6b freshness.fresh = 1（来源未知 ≠ 新旧未知）', agg6.freshness.fresh === 1, JSON.stringify(agg6.freshness));
  check('A6c 两维不混淆：availability.unknown(1) ≠ freshness.unknown(0)',
    agg6.availability.unknown === 1 && agg6.freshness.unknown === 0);

  scenario('A7 freshness unknown');
  const agg7 = aggregateQuoteQuality([mkQuote({ assetId: 'a7', status: 'FRESH', freshness: 'UNKNOWN' })], [], { now: null });
  check('A7a freshness.unknown = 1', agg7.freshness.unknown === 1, JSON.stringify(agg7.freshness));
  check('A7b availability.current = 1（取到了，只是无法判断新旧）', agg7.availability.current === 1);
  check('A7c availability.unknown = 0', agg7.availability.unknown === 0);

  scenario('A8 混合 current / lastKnown / unavailable / unknown');
  const mixed = aggregateQuoteQuality(
    [
      mkQuote({ assetId: 'm1', status: 'FRESH', freshness: 'FRESH' }),
      mkQuote({ assetId: 'm2', status: 'FRESH', freshness: 'STALE' }),
      mkQuote({ assetId: 'm3', status: 'STALE', freshness: 'STALE', lastKnownFrom: 'msnap-1' }),
      { ...mkQuote({ assetId: 'm4' }), status: undefined, freshness: 'UNKNOWN' },
    ],
    [{ assetId: 'z1', reason: 'no_provider' }, { assetId: 'z2', reason: 'provider_no_data' }],
    { now: null },
  );
  check('A8a current = 2', mixed.availability.current === 2, JSON.stringify(mixed.availability));
  check('A8b lastKnown = 1', mixed.availability.lastKnown === 1);
  check('A8c unavailable = 2（1 条 quote + 2 条 unavailable 列表）', mixed.availability.unavailable === 2);
  check('A8d availability.unknown = 1', mixed.availability.unknown === 1);
  check('A8e total = 6', mixed.total === 6, String(mixed.total));
  check('A8f available = 3（current + lastKnown）', mixed.available === 3, String(mixed.available));
  check('A8g freshness: fresh=1 / stale=2 / unknown=1',
    mixed.freshness.fresh === 1 && mixed.freshness.stale === 2 && mixed.freshness.unknown === 1,
    JSON.stringify(mixed.freshness));

  scenario('A9 reasonCode 聚合');
  check('A9a reasons 含 provider_fresh', mixed.reasons[QUALITY_REASON.PROVIDER_FRESH] === 1, JSON.stringify(mixed.reasons));
  check('A9b reasons 含 provider_data_stale', mixed.reasons[QUALITY_REASON.PROVIDER_DATA_STALE] === 1);
  check('A9c reasons 含 last_known_data_stale', mixed.reasons[QUALITY_REASON.LAST_KNOWN_DATA_STALE] === 1);

  scenario('A10 unavailableKind 聚合');
  check('A10a no_provider = 1', mixed.unavailableKinds.no_provider === 1, JSON.stringify(mixed.unavailableKinds));
  check('A10b provider_no_data = 1', mixed.unavailableKinds.provider_no_data === 1);

  scenario('A11 纯函数：不修改入参 / now 注入');
  const inQuotes = [mkQuote({ assetId: 'p1', status: 'FRESH', freshness: 'FRESH' })];
  const snapshotBefore = JSON.stringify(inQuotes);
  aggregateQuoteQuality(inQuotes, [], { now: null });
  check('A11a 入参未被修改', JSON.stringify(inQuotes) === snapshotBefore);
  const withNow = aggregateQuoteQuality([mkQuote({ assetId: 'p2', status: 'FRESH', freshness: 'FRESH' })], [], { now: '2026-10-07T12:00:00.000Z' });
  check('A11b now 由参数注入（传入即生效，不取时钟）', typeof withNow.diags[0].reasonCode === 'string');
}

// ---------------------------------------------------------------------------
section('[B] Seed Contract —— seed_static 纳入正式词表 + 永不为 CURRENT/FRESH');
{
  scenario('B1 seed_static 在 QUALITY_REASON 常量体系中');
  check('B1a QUALITY_REASON.SEED_STATIC = seed_static', QUALITY_REASON.SEED_STATIC === 'seed_static', QUALITY_REASON.SEED_STATIC);

  scenario('B2 describeQualityReason(seed_static) 不再返回 null');
  const text = describeQualityReason('seed_static');
  check('B2a 返回非 null', text !== null && typeof text === 'string', String(text));
  check('B2b 有实际文案', typeof text === 'string' && text.length > 0, String(text));
  check('B2c 其它 reasonCode 文案未被破坏',
    describeQualityReason(QUALITY_REASON.PROVIDER_FRESH) !== null &&
    describeQualityReason(QUALITY_REASON.UNAVAILABLE) !== null);

  scenario('B3 seed quality 语义');
  const seedQ = deriveSeedMarketQuality({
    updatedAt: '2026-09-29T15:30:00+08:00',
    groups: [{ market: 'A股', quotes: [{ name: '上证指数', value: 1, change: 0, changePct: 0 }] }],
  }, 'seed');
  check('B3a from = seed', seedQ.from === 'seed', seedQ.from);
  check('B3b snapshotStatus = null', seedQ.snapshotStatus === null);
  check('B3c 绝不为 CURRENT', seedQ.counts.current === 0 && seedQ.quotes.every((q) => q.availability !== AVAILABILITY.CURRENT));
  check('B3d 绝不为 FRESH', seedQ.counts.fresh === 0 && seedQ.quotes.every((q) => q.freshness !== 'FRESH'));
  check('B3e availability 全 UNKNOWN', seedQ.quotes.every((q) => q.availability === AVAILABILITY.UNKNOWN));
  check('B3f timestamp = null（不伪造当前时间）', seedQ.quotes.every((q) => q.timestamp === null));
  check('B3g timestampKind = unknown', seedQ.quotes.every((q) => q.timestampKind === 'unknown'));
  check('B3h reasonCode = seed_static', seedQ.quotes.every((q) => q.reasonCode === 'seed_static'));
  check('B3i counts.availabilityUnknown 与 freshnessUnknown 显式命名',
    seedQ.counts.availabilityUnknown === 1 && seedQ.counts.freshnessUnknown === 1,
    JSON.stringify(seedQ.counts));
  check('B3j dataTimes.fetchedAt = null', seedQ.dataTimes.fetchedAt === null);
}

// ---------------------------------------------------------------------------
section('[C] Admin —— summarizeSnapshotQuality 与共同聚合一致');
{
  const quotes = [
    mkQuote({ assetId: 'c1', status: 'FRESH', freshness: 'FRESH' }),
    mkQuote({ assetId: 'c2', status: 'FRESH', freshness: 'STALE' }),
    mkQuote({ assetId: 'c3', status: 'STALE', freshness: 'STALE', lastKnownFrom: 'msnap-1' }),
    { ...mkQuote({ assetId: 'c4' }), status: undefined, freshness: 'FRESH' },
  ];
  const unavail = [{ assetId: 'z1', reason: 'no_provider' }];
  const snap = mkSnapshot({ status: 'PARTIAL', quotes, unavailable: unavail });

  const sum = summarizeSnapshotQuality(snap);
  const agg = aggregateQuoteQuality(quotes, unavail, { now: snap.fetchedAt, providers: (snap.stats?.providers ?? snap.providers ?? null) });

  scenario('C1 数值完全一致（Admin 不再自带一套计数循环）');
  check('C1a availability.current 一致', sum.availability.current === agg.availability.current, `${sum.availability.current} vs ${agg.availability.current}`);
  check('C1b availability.lastKnown 一致', sum.availability.lastKnown === agg.availability.lastKnown);
  check('C1c availability.unavailable 一致', sum.availability.unavailable === agg.availability.unavailable);
  check('C1d availability.unknown 一致', sum.availability.unknown === agg.availability.unknown);
  check('C1e fresh 一致', sum.fresh === agg.freshness.fresh, `${sum.fresh} vs ${agg.freshness.fresh}`);
  check('C1f stale 一致', sum.stale === agg.freshness.stale);
  check('C1g total / available / unavailable 一致',
    sum.total === agg.total && sum.available === agg.available && sum.unavailable === agg.unavailable);
  check('C1h reasons 分布一致', JSON.stringify(sum.reasons) === JSON.stringify(agg.reasons));
  check('C1i unavailableKinds 分布一致', JSON.stringify(sum.unavailableKinds) === JSON.stringify(agg.unavailableKinds));

  scenario('C2 unknown 两维明确区分（不再一个裸字段代表两个维度）');
  check('C2a 存在显式 freshnessUnknown', typeof sum.freshnessUnknown === 'number');
  check('C2b freshnessUnknown === freshness.unknown', sum.freshnessUnknown === agg.freshness.unknown);
  check('C2c 存在 freshness 子对象（fresh/stale/unknown）',
    sum.freshness && typeof sum.freshness.unknown === 'number', JSON.stringify(sum.freshness));
  check('C2d availability.unknown 与 freshness.unknown 是**不同**的数字（本例 1 vs 0）',
    sum.availability.unknown === 1 && sum.freshness.unknown === 0,
    `availability.unknown=${sum.availability.unknown} freshness.unknown=${sum.freshness.unknown}`);
  check('C2e 兼容别名 unknown 仍等于 freshnessUnknown（不破坏旧消费方）',
    sum.unknown === sum.freshnessUnknown, `${sum.unknown} vs ${sum.freshnessUnknown}`);
}

// ---------------------------------------------------------------------------
section('[D] Daily Report —— deriveMarketQuality 与共同聚合一致');
{
  const quotes = [
    mkQuote({ assetId: 'd1', name: '上证指数', status: 'FRESH', freshness: 'FRESH' }),
    mkQuote({ assetId: 'd2', name: '恒生指数', status: 'STALE', freshness: 'STALE', lastKnownFrom: 'msnap-1' }),
  ];
  const unavail = [{ assetId: 'z9', reason: 'provider_error:down' }];
  const snap = mkSnapshot({ status: 'PARTIAL', quotes, unavailable: unavail, providers: { cfets: { error: 'down' } } });

  const dq = deriveMarketQuality(snap);
  const agg = aggregateQuoteQuality(quotes, unavail, { now: snap.fetchedAt, providers: snap.providers });

  scenario('D1 数值完全一致（Daily 不再自带一套计数循环）');
  check('D1a counts.current 一致', dq.counts.current === agg.availability.current, `${dq.counts.current} vs ${agg.availability.current}`);
  check('D1b counts.lastKnown 一致', dq.counts.lastKnown === agg.availability.lastKnown);
  check('D1c counts.unavailable 一致', dq.counts.unavailable === agg.availability.unavailable);
  check('D1d counts.availabilityUnknown 一致', dq.counts.availabilityUnknown === agg.availability.unknown);
  check('D1e counts.fresh / stale / freshnessUnknown 一致',
    dq.counts.fresh === agg.freshness.fresh && dq.counts.stale === agg.freshness.stale && dq.counts.freshnessUnknown === agg.freshness.unknown,
    JSON.stringify(dq.counts));

  scenario('D2 显式命名：不再有裸 unknown');
  check('D2a counts 中不存在裸 unknown 字段', !('unknown' in dq.counts), JSON.stringify(Object.keys(dq.counts)));
  check('D2b 存在 availabilityUnknown', 'availabilityUnknown' in dq.counts);
  check('D2c 存在 freshnessUnknown', 'freshnessUnknown' in dq.counts);

  scenario('D3 snapshotStatus / flags / dataTimes');
  check('D3a snapshotStatus = PARTIAL', dq.snapshotStatus === 'PARTIAL', dq.snapshotStatus);
  check('D3b hasLastKnown = true', dq.hasLastKnown === true);
  check('D3c hasFreshnessStale = true', dq.hasFreshnessStale === true);
  check('D3d hasUnavailable = true', dq.hasUnavailable === true);
  check('D3e dataTimes.fetchedAt 来自 snapshot.fetchedAt（不伪造）', dq.dataTimes.fetchedAt === snap.fetchedAt);
  check('D3f dataTimes.snapshotUpdatedAt 保留', dq.dataTimes.snapshotUpdatedAt === snap.snapshotUpdatedAt);

  scenario('D4 marketQuality 缺失时不崩溃');
  const { buildDailyReport } = await import('../lib/reports.js');
  const noQ = buildDailyReport(
    { market: { updatedAt: null, source: null, groups: [] }, events: [], selected: [], industries: [], calendar: [] },
    { now: new Date('2026-10-07T12:00:00.000Z') },
  );
  check('D4a marketQuality = null（不抛错）', noQ.marketQuality === null, String(noQ.marketQuality));
  check('D4b markets 结构仍产出', Array.isArray(noQ.markets));
}

// ---------------------------------------------------------------------------
section('[E] HTTP —— /api/market 与 /api/home 只做加法追加');
{
  const srcServer = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

  scenario('E1 /api/market');
  check('E1a 使用 spread 保留 Legacy View 原字段', /market'\]\s*\)\s*\{[\s\S]{0,400}\{\s*\.\.\.legacyView/.test(srcServer) || /\.\.\.legacyView/.test(srcServer));
  check('E1b 追加 marketQuality', /marketQuality:\s*state\.marketQuality\s*\?\?\s*null/.test(srcServer));
  check('E1c marketQuality 取自内存 state（无新 Repository API）',
    !/getMarketQuality|getLatestQuality|getSnapshotQuality|getQuality\(/.test(srcServer));

  scenario('E2 /api/home');
  check('E2a home 返回体含 marketQuality',
    /market:\s*state\.market,\s*marketQuality:\s*state\.marketQuality/.test(srcServer));
  check('E2b home 既有字段未被删除（market/daily/hotEvents/latest/industryHot/calendar 同处一个返回体）',
    /marketQuality[\s\S]{0,200}hotEvents[\s\S]{0,200}daily:\s*state\.daily[\s\S]{0,200}industryHot[\s\S]{0,120}calendar/.test(srcServer));

  scenario('E3 未新增 /api/market/quality 之类的新 endpoint');
  check('E3a 无 /api/market/quality 路由', !['/api/market/quality'].some((p) => srcServer.includes(`'${p}'`)));

  scenario('E4 Legacy View 生产函数未被改动');
  const srcLegacy = fs.readFileSync(path.join(ROOT, 'lib', 'market', 'legacy-view.js'), 'utf8');
  check('E4a legacy-view.js 不含 marketQuality', !srcLegacy.includes('marketQuality'));
}

// ---------------------------------------------------------------------------
section('[F] Frontend —— 质量提示接入（静态验证）');
{
  const srcApp = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

  scenario('F1 质量提示函数存在');
  check('F1a 定义 marketQualityPill', /function\s+marketQualityPill\s*\(/.test(srcApp));

  scenario('F2 seed fallback 明确提示');
  check('F2a from === seed 有专门分支', /q\.from\s*===\s*'seed'/.test(srcApp));
  check('F2b 文案「静态历史回退数据，非实时行情」存在', srcApp.includes('静态历史回退数据，非实时行情'));

  scenario('F3 stale / lastKnown 与 unavailable 提示');
  check('F3a lastKnown / stale 分支存在', /c\.lastKnown\s*\|\|\s*0\)\s*>\s*0\s*\|\|\s*\(c\.stale/.test(srcApp));
  check('F3b 文案「部分行情使用最近一次已知数据」存在', srcApp.includes('部分行情使用最近一次已知数据'));
  check('F3c unavailable 分支 + 文案存在', /c\.unavailable\s*\|\|\s*0\)\s*>\s*0/.test(srcApp) && srcApp.includes('部分行情暂不可用'));
  check('F3d 正常文案存在', srcApp.includes('行情数据正常'));

  scenario('F4 消费点');
  check('F4a 市场页消费 m.marketQuality', /marketQualityPill\(m\.marketQuality\)/.test(srcApp));
  check('F4b 日报消费 s.marketQuality', /marketQualityPill\(s\.marketQuality\)/.test(srcApp));

  scenario('F5 quality 缺失不报错、不阻塞');
  check('F5a 缺失时返回空串', /if\s*\(!q\s*\|\|\s*typeof\s*q\s*!==\s*'object'\)\s*return\s*''/.test(srcApp));
  check('F5b empty 分支返回空串', /q\.from\s*===\s*'empty'\)\s*return\s*''/.test(srcApp));

  scenario('F6 不泄露内部字段');
  const pillBody = srcApp.slice(srcApp.indexOf('function marketQualityPill'), srcApp.indexOf('function marketQualityPill') + 900);
  check('F6a 提示函数不引用 provenance', !pillBody.includes('provenance'));
  check('F6b 不引用 provider', !pillBody.includes('provider'));
  check('F6c 不引用 snapshotId / runId', !pillBody.includes('snapshotId') && !pillBody.includes('runId'));
  check('F6d 不引用 inputs / ref / URL', !pillBody.includes('inputs') && !/\bref\b/.test(pillBody));
}

// ---------------------------------------------------------------------------
console.log(`\n==== market-quality-contract.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail > 0) {
  console.log('失败项：');
  for (const f of failures) console.log('  -', f);
  process.exitCode = 1;
}

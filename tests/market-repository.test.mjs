// ============================================================================
// Step 8.5.4 正式测试：Market Snapshot Repository（tests/market-repository.test.mjs）
//
// 覆盖矩阵（对齐指令 §26）：
//   A 基本保存（FRESH / PARTIAL / STALE / UNAVAILABLE + 读取最新）
//   B Snapshot 查询（byId / 不存在 / list / limit / 排序）
//   C Last Known（FRESH/PARTIAL 可、UNAVAILABLE 不可、空库 null、quote.timestamp 不刷新）
//   D 幂等（同 snapshotId 两次不产生重复）
//   E Fetch Run（保存 / 查询 / status 过滤 / limit / 排序 / 敏感字段不落盘）
//   F Restart / Reload（新模块实例能读到旧实例写入的数据 → 证明不是内存态）
//   G 数据完整性（changePct=null 不变 0、value=null 不变 0、provenance 保留）
//   H Provider Provenance 与架构边界（Repository 不 import Provider/Report/Scheduler）
//   I Partial Provider（部分成功 + 部分失败诊断同时保留）
//   J Seed fallback（source=seed / status=STALE，原始时间不被当前时间覆盖）
//   K 空状态（无文件 → null / []）
//   L 隔离（FINHOT_STATE_DIR 生效，不污染 data/state）
//
// 【测试约束】
//   - 零真实网络请求、零 AI 调用、零端口占用。
//   - 全程写入 FINHOT_STATE_DIR 指向的临时目录；生产 data/state 必须零变化。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// --- 必须在 import persist.js 之前设置隔离目录（STATE_DIR 在模块加载时固化）---
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-mkt-repo-'));
const STATE_DIR = path.join(TMP, 'state');
process.env.FINHOT_STATE_DIR = STATE_DIR;

const SNAPSHOT_PATH = path.join(STATE_DIR, 'market_snapshot.json');
const RUNS_PATH = path.join(STATE_DIR, 'market_fetch_runs.json');
const PROD_SNAPSHOT_PATH = path.join(ROOT, 'data', 'state', 'market_snapshot.json');
const PROD_RUNS_PATH = path.join(ROOT, 'data', 'state', 'market_fetch_runs.json');

const repo = await import('../lib/market/repository.js');

let pass = 0, fail = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log(`  · ${t}`); }
function section(t) { console.log(`\n${t}`); }

// --- fixture ---------------------------------------------------------------

// 模拟 lib/market/manager.js 的真实 Quote 形态（含 providerSymbol / provenance）
function quote(over = {}) {
  return {
    symbol: 'NVDA',
    name: '英伟达',
    assetType: 'stock',
    market: 'US',
    group: null, // Manager 当前恒为 null；Repository 不得补 group（Projection 才做）
    value: 239.24,
    change: 0.34,
    changePct: 0.14,
    timestamp: null, // 东方财富 f86 语义不可靠 → Manager 置 null
    source: 'eastmoney',
    providerSymbol: '105.NVDA',
    provenance: {
      provider: 'eastmoney',
      method: 'direct',
      inputs: null,
      ref: 'secid=105.NVDA',
      timestampKind: 'unknown',
    },
    ...over,
  };
}

function snapshot(over = {}) {
  return {
    status: 'FRESH',
    source: 'market-providers',
    fetchedAt: '2026-10-07T03:00:00.000Z',
    snapshotUpdatedAt: '2026-10-07T03:00:00.000Z',
    updatedAt: '2026-10-07T03:00:00.000Z',
    quotes: [quote()],
    providers: { eastmoney: { requested: 29, quoted: 29, error: null } },
    unavailable: [],
    stats: { total: 33, normalized: 1, dropped: 0, duplicates: 0, unavailable: [], providers: {} },
    ...over,
  };
}

function resetStore() {
  fs.rmSync(SNAPSHOT_PATH, { force: true });
  fs.rmSync(RUNS_PATH, { force: true });
}

// ============================================================================
section('[A] 基本保存与读取');
{
  resetStore();

  scenario('A1 保存 FRESH Snapshot');
  const r1 = await repo.saveSnapshot(snapshot({ status: 'FRESH', fetchedAt: '2026-10-07T03:00:00.000Z' }));
  check('A1a 返回 snapshotId', typeof r1.snapshotId === 'string' && r1.snapshotId.startsWith('msnap-'), r1.snapshotId);
  check('A1b isNew = true', r1.isNew === true, r1.isNew);

  scenario('A2 保存 PARTIAL Snapshot');
  const r2 = await repo.saveSnapshot(snapshot({ status: 'PARTIAL', fetchedAt: '2026-10-07T04:00:00.000Z' }));
  check('A2a isNew = true', r2.isNew === true);
  check('A2b 与 A1 不同 Id', r2.snapshotId !== r1.snapshotId);

  scenario('A3 保存 STALE Snapshot');
  const r3 = await repo.saveSnapshot(snapshot({ status: 'STALE', fetchedAt: '2026-10-07T05:00:00.000Z' }));
  check('A3a isNew = true', r3.isNew === true);

  scenario('A4 保存 UNAVAILABLE Snapshot（不允许伪造数据，但仍可持久化诊断）');
  const r4 = await repo.saveSnapshot(snapshot({ status: 'UNAVAILABLE', fetchedAt: '2026-10-07T06:00:00.000Z', quotes: [], providers: { eastmoney: { requested: 29, quoted: 0, error: 'timeout' } } }));
  check('A4a isNew = true', r4.isNew === true);

  scenario('A5 getLatestSnapshot 返回最新「有效」Snapshot');
  const latest = await repo.getLatestSnapshot();
  check('A5a 最新有效 = STALE@05:00（UNAVAILABLE 不算有效）', latest?.status === 'STALE', latest?.status);
  check('A5b fetchedAt = 05:00', latest?.fetchedAt === '2026-10-07T05:00:00.000Z', latest?.fetchedAt);

  scenario('A6 持久化文件已生成');
  check('A6a market_snapshot.json 存在', fs.existsSync(SNAPSHOT_PATH));
  const disk = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf-8'));
  check('A6b 落盘 4 条', Array.isArray(disk.items) && disk.items.length === 4, disk.items?.length);
}

// ============================================================================
section('[B] Snapshot 查询与业务去重（8.5.13 Dedup）');
{
  resetStore();

  scenario('B1 相同业务内容重复保存 → 业务去重（仅 fetchedAt 不同不算新 Snapshot）');
  let firstId = null;
  for (let i = 1; i <= 5; i++) {
    const r = await repo.saveSnapshot(snapshot({ status: 'FRESH', fetchedAt: `2026-10-07T0${i}:00:00.000Z` }));
    if (i === 1) {
      firstId = r.snapshotId;
      check('B1a 首次 isNew = true', r.isNew === true, r.isNew);
      check('B1b 首次生成 msnap- id', typeof firstId === 'string' && firstId.startsWith('msnap-'), firstId);
    } else {
      check(`B1c 第 ${i} 次 isNew = false（业务去重）`, r.isNew === false, r.isNew);
      check(`B1d 第 ${i} 次返回同一 snapshotId`, r.snapshotId === firstId, `${r.snapshotId} vs ${firstId}`);
    }
  }

  scenario('B2 去重后只落盘 1 条，且保留首次业务时间');
  const allDedup = await repo.listRecentSnapshots({ limit: 10 });
  check('B2a 去重后仅 1 条', allDedup.length === 1, allDedup.length);
  check('B2b 条目的 fetchedAt = 首次（01:00，不被后续覆盖）', allDedup[0].fetchedAt === '2026-10-07T01:00:00.000Z', allDedup[0].fetchedAt);
  check('B2c snapshotId = 首次 id', allDedup[0].snapshotId === firstId);

  scenario('B3 getSnapshotById 精确命中');
  const got = await repo.getSnapshotById(firstId);
  check('B3a Id 一致', got?.snapshotId === firstId, got?.snapshotId);
  check('B3b fetchedAt = 首次', got?.fetchedAt === '2026-10-07T01:00:00.000Z', got?.fetchedAt);

  scenario('B4 业务内容真的变了 → 新 Snapshot（不误去重）');
  const r2 = await repo.saveSnapshot(snapshot({ status: 'FRESH', fetchedAt: '2026-10-07T06:00:00.000Z', quotes: [quote({ value: 1.23, change: 0, changePct: 0 })] }));
  check('B4a isNew = true（值不同）', r2.isNew === true, r2.isNew);
  check('B4b 与首次不同 Id', r2.snapshotId !== firstId);
  const all2 = await repo.listRecentSnapshots({ limit: 10 });
  check('B4c 现共 2 条', all2.length === 2, all2.length);
  check('B4d 最新在前 06:00', all2[0].fetchedAt === '2026-10-07T06:00:00.000Z', all2[0].fetchedAt);
  check('B4e 次新 01:00', all2[1].fetchedAt === '2026-10-07T01:00:00.000Z', all2[1].fetchedAt);

  scenario('B5 不存在的 snapshotId → null');
  check('B5a 不存在 → null', (await repo.getSnapshotById('msnap-nope-000')) === null);
  check('B5b 空串 → null', (await repo.getSnapshotById('')) === null);
  check('B5c 非字符串 → null', (await repo.getSnapshotById(123)) === null);
  check('B5d 前缀模糊匹配不算命中', (await repo.getSnapshotById('msnap-')) === null);

  scenario('B6 limit 生效');
  const two = await repo.listRecentSnapshots({ limit: 2 });
  check('B6a limit=2 → 2 条', two.length === 2, two.length);
  check('B6b 仍是最新两条', two[0].fetchedAt === '2026-10-07T06:00:00.000Z' && two[1].fetchedAt === '2026-10-07T01:00:00.000Z');

  scenario('B7 limit 非法不崩溃（退默认值）');
  for (const bad of [NaN, -1, 0, 'abc', null, undefined, Infinity, 1.9]) {
    const r = await repo.listRecentSnapshots({ limit: bad });
    check(`B7 limit=${String(bad)} 不崩且返回数组`, Array.isArray(r) && r.length <= 2, r?.length);
  }
  check('B7b 不传参数也不崩', Array.isArray(await repo.listRecentSnapshots()));
}

// ============================================================================
section('[C] Last Known 语义');
{
  resetStore();

  scenario('C1 FRESH 可作为 Last Known');
  await repo.saveSnapshot(snapshot({ status: 'FRESH', fetchedAt: '2026-10-07T01:00:00.000Z' }));
  const lk1 = await repo.getLastKnownSnapshot();
  check('C1a 命中', lk1 !== null);
  check('C1b status=FRESH', lk1?.status === 'FRESH', lk1?.status);

  scenario('C2 PARTIAL 可作为 Last Known（且优先于更早的 FRESH）');
  await repo.saveSnapshot(snapshot({ status: 'PARTIAL', fetchedAt: '2026-10-07T02:00:00.000Z' }));
  const lk2 = await repo.getLastKnownSnapshot();
  check('C2a 取最新 PARTIAL', lk2?.status === 'PARTIAL' && lk2?.fetchedAt === '2026-10-07T02:00:00.000Z', `${lk2?.status}/${lk2?.fetchedAt}`);

  scenario('C3 UNAVAILABLE 不能成为 Last Known');
  await repo.saveSnapshot(snapshot({ status: 'UNAVAILABLE', fetchedAt: '2026-10-07T03:00:00.000Z', quotes: [] }));
  const lk3 = await repo.getLastKnownSnapshot();
  check('C3a 仍回退到 PARTIAL@02:00', lk3?.status === 'PARTIAL' && lk3?.fetchedAt === '2026-10-07T02:00:00.000Z', `${lk3?.status}/${lk3?.fetchedAt}`);

  scenario('C4 REQUESTED / FETCHING / PROVIDER_FAILED 不能成为 Last Known');
  for (const st of ['REQUESTED', 'FETCHING', 'PROVIDER_FAILED']) {
    await repo.saveSnapshot(snapshot({ status: st, fetchedAt: '2026-10-07T03:30:00.000Z', quotes: [] }));
  }
  const lk4 = await repo.getLastKnownSnapshot();
  check('C4a 仍为 PARTIAL@02:00', lk4?.status === 'PARTIAL', lk4?.status);

  scenario('C5 STALE 仅在无 FRESH/PARTIAL 时才作为 Last Known');
  resetStore();
  await repo.saveSnapshot(snapshot({ status: 'STALE', source: 'seed', fetchedAt: '2026-10-06T01:00:00.000Z' }));
  check('C5a 只有 STALE 时可作为 Last Known', (await repo.getLastKnownSnapshot())?.status === 'STALE');
  await repo.saveSnapshot(snapshot({ status: 'FRESH', fetchedAt: '2026-10-07T01:00:00.000Z' }));
  check('C5b 出现 FRESH 后优先返回 FRESH', (await repo.getLastKnownSnapshot())?.status === 'FRESH');

  scenario('C6 无任何可用 Snapshot → null');
  resetStore();
  await repo.saveSnapshot(snapshot({ status: 'UNAVAILABLE', fetchedAt: '2026-10-07T01:00:00.000Z', quotes: [] }));
  check('C6a getLastKnownSnapshot = null', (await repo.getLastKnownSnapshot()) === null);
  check('C6b getLatestSnapshot = null', (await repo.getLatestSnapshot()) === null);

  scenario('C7 Last Known 保留原始 quote.timestamp，不刷新成当前时间');
  resetStore();
  await repo.saveSnapshot(snapshot({
    status: 'FRESH',
    fetchedAt: '2026-10-07T03:00:00.000Z',
    snapshotUpdatedAt: '2026-10-07T03:00:00.000Z',
    updatedAt: '2026-10-07T03:00:00.000Z',
    quotes: [quote({ timestamp: '2026-10-06T21:00:00.000Z', timestampKind: 'provider' })],
  }));
  const lk7 = await repo.getLastKnownSnapshot();
  check('C7a quote.timestamp 保持原值', lk7?.quotes?.[0]?.timestamp === '2026-10-06T21:00:00.000Z', lk7?.quotes?.[0]?.timestamp);
  check('C7b quote.timestamp ≠ fetchedAt', lk7?.quotes?.[0]?.timestamp !== lk7?.fetchedAt);
  check('C7c fetchedAt 保持原值', lk7?.fetchedAt === '2026-10-07T03:00:00.000Z', lk7?.fetchedAt);
  check('C7d 持久化层字段 savedAt 独立存在', typeof lk7?.savedAt === 'string' && lk7.savedAt !== lk7.fetchedAt);
}

// ============================================================================
section('[D] 幂等');
{
  resetStore();
  const s = snapshot({ status: 'FRESH', fetchedAt: '2026-10-07T03:00:00.000Z' });

  scenario('D1 首次保存');
  const d1 = await repo.saveSnapshot({ ...s, snapshotId: 'msnap-fixed-0001' });
  check('D1a isNew = true', d1.isNew === true);
  check('D1b 使用传入 Id', d1.snapshotId === 'msnap-fixed-0001', d1.snapshotId);

  scenario('D2 同一 snapshotId 再保存一次');
  const d2 = await repo.saveSnapshot({ ...s, snapshotId: 'msnap-fixed-0001' });
  check('D2a isNew = false', d2.isNew === false, d2.isNew);
  check('D2b Id 不变', d2.snapshotId === 'msnap-fixed-0001');

  scenario('D3 不产生重复 Snapshot');
  const list = await repo.listRecentSnapshots({ limit: 50 });
  check('D3a 只有 1 条', list.length === 1, list.length);
  const byId = await repo.getSnapshotById('msnap-fixed-0001');
  check('D3b byId 结果稳定', byId?.fetchedAt === '2026-10-07T03:00:00.000Z');

  scenario('D4 不修改传入对象');
  const input = snapshot({ status: 'PARTIAL', fetchedAt: '2026-10-07T04:00:00.000Z' });
  const before = JSON.stringify(input);
  await repo.saveSnapshot(input);
  check('D4a 传入对象零改动', JSON.stringify(input) === before);
  check('D4b 未注入 snapshotId', input.snapshotId === undefined);
}

// ============================================================================
section('[E] Fetch Run');
{
  resetStore();

  scenario('E1 saveFetchRun');
  const id1 = await repo.saveFetchRun({ provider: 'eastmoney', status: 'SUCCESS', fetchedAt: '2026-10-07T01:00:00.000Z', requested: 29, quoted: 29 });
  check('E1a 返回 runId 字符串', typeof id1 === 'string' && id1.startsWith('mrun-'), id1);

  scenario('E2 传入 runId 时不重新生成');
  const id2 = await repo.saveFetchRun({ runId: 'mrun-fixed-0001', provider: 'cfets', status: 'SUCCESS', fetchedAt: '2026-10-07T02:00:00.000Z' });
  check('E2a 沿用传入 runId', id2 === 'mrun-fixed-0001', id2);
  await repo.saveFetchRun({ runId: 'mrun-fixed-0001', provider: 'cfets', status: 'SUCCESS', fetchedAt: '2026-10-07T02:00:00.000Z' });
  const runsNow = await repo.getRecentFetchRuns({ limit: 50 });
  check('E2b 同 runId 不产生重复', runsNow.filter((r) => r.runId === 'mrun-fixed-0001').length === 1, runsNow.length);

  scenario('E3 多 Provider 混合状态');
  await repo.saveFetchRun({ provider: 'ecb', status: 'PROVIDER_FAILED', fetchedAt: '2026-10-07T03:00:00.000Z', error: 'parse_error', httpStatus: 500, requested: 2, quoted: 0 });
  await repo.saveFetchRun({ provider: 'eastmoney', status: 'PARTIAL_SUCCESS', fetchedAt: '2026-10-07T04:00:00.000Z', requested: 29, quoted: 26, failed: 3 });

  scenario('E4 getRecentFetchRuns 时间倒序');
  const runs = await repo.getRecentFetchRuns({ limit: 50 });
  check('E4a 共 4 条', runs.length === 4, runs.length);
  check('E4b 最新在前 04:00', runs[0].fetchedAt === '2026-10-07T04:00:00.000Z', runs[0].fetchedAt);
  check('E4c 最旧在后 01:00', runs[3].fetchedAt === '2026-10-07T01:00:00.000Z', runs[3].fetchedAt);

  scenario('E5 status 过滤');
  const failed = await repo.getRecentFetchRuns({ status: 'PROVIDER_FAILED' });
  check('E5a 过滤后 1 条', failed.length === 1, failed.length);
  check('E5b status 正确', failed[0]?.status === 'PROVIDER_FAILED', failed[0]?.status);
  check('E5c 不传 status 返回全部', (await repo.getRecentFetchRuns({})).length === 4);
  check('E5d 不存在的 status → []', (await repo.getRecentFetchRuns({ status: 'NOPE' })).length === 0);

  scenario('E6 limit 生效');
  check('E6a limit=2 → 2 条', (await repo.getRecentFetchRuns({ limit: 2 })).length === 2);

  scenario('E7 不保存敏感信息（URL / headers / key / token）');
  await repo.saveFetchRun({
    provider: 'eastmoney',
    status: 'PROVIDER_FAILED',
    fetchedAt: '2026-10-07T05:00:00.000Z',
    url: 'https://push2.eastmoney.com/api/qt/ulist.np/get?apikey=SUPERSECRET&fields=f2',
    headers: { Authorization: 'Bearer TOPSECRET', 'X-Api-Key': 'KEY123' },
    apiKey: 'PLAINKEY',
    error: 'GET https://push2.eastmoney.com/api?token=abc123secret&x=1 failed',
  });
  const raw = fs.readFileSync(RUNS_PATH, 'utf-8');
  check('E7a 不落盘 SUPERSECRET', !raw.includes('SUPERSECRET'));
  check('E7b 不落盘 TOPSECRET', !raw.includes('TOPSECRET'));
  check('E7c 不落盘 KEY123 / PLAINKEY', !raw.includes('KEY123') && !raw.includes('PLAINKEY'));
  check('E7d token 值被脱敏', !raw.includes('abc123secret'));
  const last = await repo.getRecentFetchRuns({ limit: 1 });
  check('E7e 不含 url 字段', !('url' in last[0]), Object.keys(last[0]).join(','));
  check('E7f 不含 headers 字段', !('headers' in last[0]));
  check('E7g 不含 apiKey 字段', !('apiKey' in last[0]));
  check('E7h 保留诊断 error（已脱敏）', typeof last[0].error === 'string' && last[0].error.includes('***'), last[0].error);
}

// ============================================================================
section('[F] Restart / Reload（证明不是内存态）');
{
  resetStore();
  const r = await repo.saveSnapshot(snapshot({ status: 'FRESH', fetchedAt: '2026-10-07T03:00:00.000Z' }));
  await repo.saveFetchRun({ provider: 'eastmoney', status: 'SUCCESS', fetchedAt: '2026-10-07T03:00:00.000Z' });

  scenario('F1 新模块实例（模拟重启）');
  const repo2 = await import(`../lib/market/repository.js?restart=${Date.now()}`);
  check('F1a 是不同模块实例', repo2 !== repo);

  const got = await repo2.getSnapshotById(r.snapshotId);
  check('F1b 新实例能读到旧实例写入的 Snapshot', got?.snapshotId === r.snapshotId, got?.snapshotId);
  check('F1c 业务字段完整', got?.quotes?.[0]?.value === 239.24, got?.quotes?.[0]?.value);
  check('F1d getLatestSnapshot 也能读到', (await repo2.getLatestSnapshot())?.snapshotId === r.snapshotId);
  check('F1e Fetch Run 也能读到', (await repo2.getRecentFetchRuns({ limit: 5 })).length === 1);

  scenario('F2 数据确实落盘');
  check('F2a snapshot 文件存在', fs.existsSync(SNAPSHOT_PATH));
  check('F2b runs 文件存在', fs.existsSync(RUNS_PATH));
  check('F2c 文件内容含该 snapshotId', fs.readFileSync(SNAPSHOT_PATH, 'utf-8').includes(r.snapshotId));
}

// ============================================================================
section('[G] 数据完整性（null 不得变成 0）');
{
  resetStore();
  const s = snapshot({
    status: 'PARTIAL',
    fetchedAt: '2026-10-07T03:00:00.000Z',
    quotes: [
      quote({ symbol: 'HSI', name: '恒生指数', assetType: 'index', market: 'HK', value: 19876.54, change: null, changePct: null }),
      quote({ symbol: 'GOLD', name: '黄金', assetType: 'commodity', market: 'GLOBAL', value: null, change: null, changePct: null }),
      quote({ symbol: 'SPX', name: '标普500', assetType: 'index', market: 'US', value: 0, change: 0, changePct: 0 }),
    ],
  });
  const r = await repo.saveSnapshot(s);
  const got = await repo.getSnapshotById(r.snapshotId);

  scenario('G1 changePct = null 保持 null');
  check('G1a 恒生 changePct 仍为 null', got.quotes[0].changePct === null, String(got.quotes[0].changePct));
  check('G1b 恒生 changePct ≠ 0', got.quotes[0].changePct !== 0);
  check('G1c change 仍为 null', got.quotes[0].change === null, String(got.quotes[0].change));

  scenario('G2 value = null 保持 null');
  check('G2a 黄金 value 仍为 null', got.quotes[1].value === null, String(got.quotes[1].value));
  check('G2b 黄金 value ≠ 0', got.quotes[1].value !== 0);
  check('G2c 未被合成 change/changePct', got.quotes[1].change === null && got.quotes[1].changePct === null);

  scenario('G3 真实的 0 仍是 0（不被误当成缺失）');
  check('G3a value=0 保持 0', got.quotes[2].value === 0, String(got.quotes[2].value));
  check('G3b changePct=0 保持 0', got.quotes[2].changePct === 0);

  scenario('G4 group 保持原样（Repository 不做 Projection）');
  check('G4a group 恒为 null', got.quotes.every((q) => q.group === null), JSON.stringify(got.quotes.map((q) => q.group)));

  scenario('G5 顶层业务字段不被改写');
  check('G5a status 仍为 PARTIAL', got.status === 'PARTIAL', got.status);
  check('G5b source 不变', got.source === 'market-providers');
  check('G5c fetchedAt 不变', got.fetchedAt === '2026-10-07T03:00:00.000Z');
}

// ============================================================================
section('[H] Provenance 保留与架构边界');
{
  resetStore();
  const r = await repo.saveSnapshot(snapshot({
    status: 'FRESH',
    quotes: [quote({ provenance: { provider: 'ecb', method: 'cross', inputs: ['EUR/USD', 'EUR/JPY'], ref: 'cube time=2026-10-07', timestampKind: 'derived' } })],
  }));
  const got = await repo.getSnapshotById(r.snapshotId);

  scenario('H1 provenance 完整保留');
  check('H1a provider', got.quotes[0].provenance.provider === 'ecb', got.quotes[0].provenance?.provider);
  check('H1b method=cross（交叉计算标记保留）', got.quotes[0].provenance.method === 'cross');
  check('H1c inputs 保留', JSON.stringify(got.quotes[0].provenance.inputs) === JSON.stringify(['EUR/USD', 'EUR/JPY']));
  check('H1d ref 保留', got.quotes[0].provenance.ref === 'cube time=2026-10-07');
  check('H1e timestampKind 保留', got.quotes[0].provenance.timestampKind === 'derived');
  check('H1f providerSymbol 保留', got.quotes[0].providerSymbol === '105.NVDA', got.quotes[0].providerSymbol);

  scenario('H2 Repository 不参与资产 Join（源码边界静态检查）');
  const rawSrc = fs.readFileSync(path.join(ROOT, 'lib', 'market', 'repository.js'), 'utf-8');
  // 只看代码：先剥行注释、再剥块注释（顺序不能反，避免注释中出现的 /* 误导块剥离）
  const src = rawSrc.replace(/(^|\s)\/\/.*$/gm, '$1').replace(/\/\*[\s\S]*?\*\//g, '');
  const forbidden = [
    'providers/eastmoney', 'providers/cfets', 'providers/ecb', 'market/manager.js',
    'reports.js', 'lib/tasks.js', 'scheduler', 'source-scheduler', 'server.js',
    'callLLM', 'loadData(', 'fetch(', 'http://', 'https://', 'node:http', 'node:https',
    'fs.readFileSync', 'fs.writeFileSync', 'fs.mkdirSync', 'fs.renameSync',
    'GROUP_META', 'A股', '港股', '美股', '大宗商品',
  ];
  const hits = forbidden.filter((t) => src.includes(t));
  check('H2a 无 Provider / Report / Scheduler / 网络 / 裸 fs 依赖', hits.length === 0, hits.join(','));
  check('H2b 唯一存储出口是 ../persist.js', src.includes("from '../persist.js'"));
  check('H2c 不做 Projection（无 group 换算逻辑）', !src.includes('GROUP_META'));

  scenario('H2d import 白名单：只允许 node:crypto 与 ../persist.js');
  const imports = [...rawSrc.matchAll(/^\s*import\s[^;]+;/gm)].map((m) => m[0].trim());
  check('H2d 仅 2 条 import', imports.length === 2, imports.join(' | '));
  check('H2e 含 node:crypto', imports.some((s) => s.includes("'node:crypto'")), imports.join(' | '));
  check('H2f 含 ../persist.js 且无其它 lib 依赖', imports.some((s) => s.includes("'../persist.js'")) && imports.every((s) => s.includes("'node:crypto'") || s.includes("'../persist.js'")), imports.join(' | '));

  scenario('H3 Repository 保存状态但不决定状态');
  check('H3a 源码不含成功率判定逻辑', !/successRate|providerSuccess|computeStatus/.test(src));
  check('H3b 未把 UNAVAILABLE 改写为成功', !/UNAVAILABLE['"]?\s*[:=]\s*['"]?(FRESH|SUCCESS)/.test(src));
}

// ============================================================================
section('[I] Partial Provider：成功数据不因单 Provider 失败被丢弃');
{
  resetStore();
  const s = snapshot({
    status: 'PARTIAL',
    fetchedAt: '2026-10-07T03:00:00.000Z',
    quotes: [
      quote({ symbol: '000001', name: '上证指数', assetType: 'index', market: 'CN', value: 3842.19, providerSymbol: '1.000001' }),
      quote({ symbol: 'USDCNY', name: '美元/人民币', assetType: 'fx', market: 'FX', value: 6.7351, source: 'cfets', providerSymbol: 'USD/CNY', provenance: { provider: 'cfets', method: 'direct', inputs: null, ref: 'ccpr.json', timestampKind: 'provider' } }),
    ],
    providers: {
      eastmoney: { requested: 29, quoted: 29, error: null },
      cfets: { requested: 1, quoted: 1, error: null },
      ecb: { requested: 2, quoted: 0, error: 'parse_error' },
    },
    unavailable: [
      { assetId: 'gold', reason: 'no_provider' },
      { assetId: 'silver', reason: 'no_provider' },
      { assetId: 'wti', reason: 'no_provider' },
      { assetId: 'copper', reason: 'no_provider' },
      { assetId: 'eur-usd', reason: 'provider_error:parse_error' },
    ],
  });
  const r = await repo.saveSnapshot(s);
  const got = await repo.getSnapshotById(r.snapshotId);

  scenario('I1 成功 Provider 的数据保留');
  check('I1a 保留 2 条 quote', got.quotes.length === 2, got.quotes.length);
  check('I1b eastmoney quote 在', got.quotes.some((q) => q.source === 'eastmoney'));
  check('I1c cfets quote 在', got.quotes.some((q) => q.source === 'cfets'));

  scenario('I2 失败 Provider 的诊断信息保留');
  check('I2a ecb.error 保留', got.providers.ecb.error === 'parse_error', got.providers?.ecb?.error);
  check('I2b ecb.quoted = 0', got.providers.ecb.quoted === 0);
  check('I2c unavailable 保留 5 条', got.unavailable.length === 5, got.unavailable?.length);
  check('I2d 商品 reason = no_provider', got.unavailable.filter((u) => u.reason === 'no_provider').length === 4);

  scenario('I3 Snapshot 不被整体丢弃');
  check('I3a status=PARTIAL', got.status === 'PARTIAL');
  check('I3b 可作为 Last Known', (await repo.getLastKnownSnapshot())?.snapshotId === r.snapshotId);
}

// ============================================================================
section('[J] Seed fallback Snapshot（source=seed / status=STALE）');
{
  resetStore();
  const s = snapshot({
    status: 'STALE',
    source: 'seed',
    fetchedAt: '2026-09-01T00:00:00.000Z',
    snapshotUpdatedAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    quotes: [quote({ symbol: null, name: '上证指数', assetType: 'index', market: 'CN', value: 3200.11, timestamp: '2026-08-31T23:59:00.000Z', source: 'seed', providerSymbol: null })],
  });
  const r = await repo.saveSnapshot(s);
  const got = await repo.getSnapshotById(r.snapshotId);

  scenario('J1 标记保留');
  check('J1a source = seed', got.source === 'seed', got.source);
  check('J1b status = STALE（不当成 FRESH/SUCCESS）', got.status === 'STALE', got.status);

  scenario('J2 seed 原始时间不被当前时间覆盖');
  check('J2a updatedAt 保持 seed 原值', got.updatedAt === '2026-09-01T00:00:00.000Z', got.updatedAt);
  check('J2b fetchedAt 保持原值', got.fetchedAt === '2026-09-01T00:00:00.000Z', got.fetchedAt);
  check('J2c quote.timestamp 保持原值', got.quotes[0].timestamp === '2026-08-31T23:59:00.000Z', got.quotes[0].timestamp);
  check('J2d 持久化 savedAt 是唯一新增时间，且不等于业务时间', typeof got.savedAt === 'string' && got.savedAt !== got.fetchedAt && got.savedAt !== got.quotes[0].timestamp);
  check('J2e no fake fresh：seed 时间不是今天', !got.updatedAt.startsWith('2026-10-07'));
}

// ============================================================================
section('[K] 空状态 / 异常输入');
{
  resetStore();

  scenario('K1 无 snapshot 文件');
  check('K1a getLatestSnapshot = null', (await repo.getLatestSnapshot()) === null);
  check('K1b getLastKnownSnapshot = null', (await repo.getLastKnownSnapshot()) === null);
  check('K1c getSnapshotById = null', (await repo.getSnapshotById('msnap-x')) === null);
  check('K1d listRecentSnapshots = []', JSON.stringify(await repo.listRecentSnapshots()) === '[]');

  scenario('K2 无 fetch runs 文件');
  check('K2a getRecentFetchRuns = []', JSON.stringify(await repo.getRecentFetchRuns()) === '[]');

  scenario('K3 空文件（0 字节 / 纯空白）可安全初始化');
  fs.writeFileSync(SNAPSHOT_PATH, '');
  check('K3a 空文件 → getLatestSnapshot = null', (await repo.getLatestSnapshot()) === null);
  const kr = await repo.saveSnapshot(snapshot({ status: 'FRESH' }));
  check('K3b 空文件后可正常写入', kr.isNew === true);

  scenario('K4 JSON 损坏：读返回空，写【不静默覆盖】');
  fs.writeFileSync(SNAPSHOT_PATH, '{ this is not json ');
  check('K4a 损坏 → getLatestSnapshot = null', (await repo.getLatestSnapshot()) === null);
  check('K4b 损坏 → listRecentSnapshots = []', (await repo.listRecentSnapshots()).length === 0);
  let threw = null;
  try { await repo.saveSnapshot(snapshot({ status: 'FRESH' })); } catch (e) { threw = e; }
  check('K4c 损坏时写入显式报错', threw instanceof Error && String(threw.message).includes('MARKET_STORE_CORRUPT'), threw?.message);
  check('K4d 损坏内容未被覆盖', fs.readFileSync(SNAPSHOT_PATH, 'utf-8').includes('this is not json'));

  scenario('K5 非法入参');
  let e1 = null; try { await repo.saveSnapshot(null); } catch (e) { e1 = e; }
  check('K5a saveSnapshot(null) 抛 TypeError', e1 instanceof TypeError, e1?.message);
  let e2 = null; try { await repo.saveFetchRun('x'); } catch (e) { e2 = e; }
  check('K5b saveFetchRun(非对象) 抛 TypeError', e2 instanceof TypeError, e2?.message);
}

// ============================================================================
section('[L] 隔离：FINHOT_STATE_DIR 生效，不污染生产 data/state');
{
  resetStore();
  await repo.saveSnapshot(snapshot({ status: 'FRESH' }));
  await repo.saveFetchRun({ provider: 'eastmoney', status: 'SUCCESS', fetchedAt: '2026-10-07T03:00:00.000Z' });

  scenario('L1 写入落在临时目录');
  check('L1a STATE_DIR 隔离生效', fs.existsSync(SNAPSHOT_PATH) && fs.existsSync(RUNS_PATH));
  check('L1b 临时目录在 TMP 下', SNAPSHOT_PATH.startsWith(TMP), SNAPSHOT_PATH);

  scenario('L2 生产目录未被写入');
  check('L2a data/state/market_snapshot.json 不存在', !fs.existsSync(PROD_SNAPSHOT_PATH), PROD_SNAPSHOT_PATH);
  check('L2b data/state/market_fetch_runs.json 不存在', !fs.existsSync(PROD_RUNS_PATH), PROD_RUNS_PATH);
}

// ============================================================================
section('[M] getLastKnownQuote(s) — 逐资产 Last Known（8.5.6）');
{
  resetStore();

  scenario('M1 逐资产取最近一次 FRESH/PARTIAL 有效 quote');
  // S1（旧 FRESH）：nvidia=100、hsi=19000
  const s1 = await repo.saveSnapshot(snapshot({
    status: 'FRESH', fetchedAt: '2026-10-06T01:00:00.000Z',
    quotes: [
      quote({ assetId: 'nvidia', value: 100 }),
      quote({ assetId: 'hsi', symbol: null, name: '恒生指数', assetType: 'index', market: 'HK', value: 19000 }),
    ],
  }));
  // S2（新 FRESH）：只更新 nvidia=110（hsi 缺席）
  const s2 = await repo.saveSnapshot(snapshot({
    status: 'FRESH', fetchedAt: '2026-10-06T02:00:00.000Z',
    quotes: [quote({ assetId: 'nvidia', value: 110 })],
  }));
  check('M1a nvidia 取 S2 的 110', (await repo.getLastKnownQuote('nvidia'))?.quote?.value === 110);
  check('M1b nvidia.fromSnapshotId = S2', (await repo.getLastKnownQuote('nvidia'))?.fromSnapshotId === s2.snapshotId);
  check('M1c hsi 回退到 S1 的 19000（S2 无 hsi）', (await repo.getLastKnownQuote('hsi'))?.quote?.value === 19000);
  check('M1d hsi.fromSnapshotId = S1', (await repo.getLastKnownQuote('hsi'))?.fromSnapshotId === s1.snapshotId);
  check('M1e 从未有价的资产 → null', (await repo.getLastKnownQuote('gold')) === null);

  scenario('M2 批量接口返回 Map');
  const batch = await repo.getLastKnownQuotes(['nvidia', 'hsi', 'gold']);
  check('M2a 返回 Map', batch instanceof Map);
  check('M2b nvidia / hsi 命中，gold 缺失', batch.has('nvidia') && batch.has('hsi') && !batch.has('gold'));

  scenario('M3 STALE / UNAVAILABLE 不能成为 Last Known（stale chain 防护）');
  // S3：STALE 快照里塞一个 nvidia=999（绝不能被当作 Last Known）
  await repo.saveSnapshot(snapshot({
    status: 'STALE', fetchedAt: '2026-10-06T03:00:00.000Z',
    quotes: [quote({ assetId: 'nvidia', value: 999 })],
  }));
  // S4：UNAVAILABLE 无 quotes
  await repo.saveSnapshot(snapshot({ status: 'UNAVAILABLE', fetchedAt: '2026-10-06T04:00:00.000Z', quotes: [] }));
  check('M3a nvidia 仍取 S2 的 110（STALE 的 999 被忽略）', (await repo.getLastKnownQuote('nvidia'))?.quote?.value === 110);
  check('M3b fromSnapshotId 仍是 S2', (await repo.getLastKnownQuote('nvidia'))?.fromSnapshotId === s2.snapshotId);
  check('M3c UNAVAILABLE 不影响', (await repo.getLastKnownQuote('hsi'))?.quote?.value === 19000);

  scenario('M4 value=null 的 quote 不算有效 Last Known');
  await repo.saveSnapshot(snapshot({
    status: 'FRESH', fetchedAt: '2026-10-06T05:00:00.000Z',
    quotes: [quote({ assetId: 'gold', value: null })],
  }));
  check('M4a gold value=null 不命中', (await repo.getLastKnownQuote('gold')) === null);

  scenario('M5 身份只看 assetId，不用 providerSymbol / name 做 Join');
  // 同一 name「阿里巴巴」两个资产，靠 assetId 区分
  await repo.saveSnapshot(snapshot({
    status: 'FRESH', fetchedAt: '2026-10-06T06:00:00.000Z',
    quotes: [
      quote({ assetId: 'alibaba-hk', symbol: '09988', name: '阿里巴巴', assetType: 'stock', market: 'HK', value: 88, providerSymbol: '116.09988' }),
      quote({ assetId: 'alibaba-us', symbol: 'BABA', name: '阿里巴巴', assetType: 'stock', market: 'US', value: 90, providerSymbol: '106.BABA' }),
    ],
  }));
  check('M5a 同名不同资产靠 assetId 区分（港 88）', (await repo.getLastKnownQuote('alibaba-hk'))?.quote?.value === 88);
  check('M5b（美 90）', (await repo.getLastKnownQuote('alibaba-us'))?.quote?.value === 90);
}

// ============================================================================
console.log(`\n==== market-repository.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 临时目录回收失败不影响结果 */ }
process.exit(fail ? 1 : 0);

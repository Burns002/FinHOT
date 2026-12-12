// ============================================================================
// Step 8.5.13 专项测试：Snapshot Identity / Dedup / History
// （tests/market-snapshot-identity.test.mjs）
//
// 覆盖矩阵（对齐指令 §十二 20+ 类）：
//   A 指纹纯函数确定性（同输入幂等、与对象引用无关）
//   B 排除字段清单（fetchedAt / savedAt / snapshotId / stats / unavailable /
//                    freshness / lastKnownFrom / provenance.{inputs,ref,method} /
//                    providerSymbol / snapshotUpdatedAt / updatedAt）
//   C 包含字段 & 真实业务变化识别（status / value / change / 资产缺失 /
//                    quote 业务时间 / provenance.provider 不同 → 不同指纹）
//   D 数值与时间归一化（value 数值↔字符串、timestamp 带时区ISO↔epoch、
//                    无时区串确定性、null/undefined 归一）
//   E quote 数组顺序稳定（不依赖原始顺序）
//   F 显式 snapshotId 覆盖语义（saveSnapshot 集成）
//   G 业务去重集成（仅执行信息不同 → isNew=false、不新增 history）
//   H 100 上限 + dedup 不消耗配额
//   I primary 最小保护（trim 不删最近一个 FRESH/PARTIAL）
//   J 读取 API 与 dedup 兼容（getLatestSnapshot / getLastKnownSnapshot）
//
// 【测试约束】零真实网络、零 AI、零端口；写入 FINHOT_STATE_DIR 临时目录。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// --- 必须在 import repository.js 之前设置隔离目录 ---
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-mkt-id-'));
const STATE_DIR = path.join(TMP, 'state');
process.env.FINHOT_STATE_DIR = STATE_DIR;

const SNAPSHOT_PATH = path.join(STATE_DIR, 'market_snapshot.json');
const PROD_SNAPSHOT_PATH = path.join(ROOT, 'data', 'state', 'market_snapshot.json');

const repo = await import('../lib/market/repository.js');
const { snapshotFingerprint, saveSnapshot, listRecentSnapshots, getLatestSnapshot, getLastKnownSnapshot } = repo;

let pass = 0, fail = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log(`  · ${t}`); }
function section(t) { console.log(`\n${t}`); }

// --- fixture ---------------------------------------------------------------
function quote(over = {}) {
  return {
    assetId: 'NVDA',
    symbol: 'NVDA',
    name: '英伟达',
    assetType: 'stock',
    market: 'US',
    group: null,
    value: 239.24,
    change: 0.34,
    changePct: 0.14,
    timestamp: null,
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

function resetStore() { fs.rmSync(SNAPSHOT_PATH, { force: true }); }

// ============================================================================
section('[A] 指纹纯函数确定性');
{
  scenario('A1 同一输入两次调用结果相同（幂等）');
  const s = snapshot();
  const a = snapshotFingerprint(s);
  const b = snapshotFingerprint(s);
  check('A1a 两次调用指纹一致', a === b, `${a} vs ${b}`);
  check('A1b 指纹为稳定 hex 串', typeof a === 'string' && /^[0-9a-f]{64}$/.test(a), a);

  scenario('A2 与对象引用无关（两份独立构造的相同内容）');
  const x = snapshot({ quotes: [quote({ value: 100, change: 1, changePct: 2 })] });
  const y = snapshot({ quotes: [quote({ value: 100, change: 1, changePct: 2 })] });
  check('A2a 不同对象引用但同内容 → 同指纹', snapshotFingerprint(x) === snapshotFingerprint(y));

  scenario('A3 指纹不依赖机器本地时区解析（无时区串原样保留）');
  const t = '2008/06/12 16:44';
  const c = snapshotFingerprint(snapshot({ quotes: [quote({ timestamp: t })] }));
  const d = snapshotFingerprint(snapshot({ quotes: [quote({ timestamp: t })] }));
  check('A3a 无时区串两次结果一致（确定性）', c === d, `${c} vs ${d}`);
}

// ============================================================================
section('[B] 排除字段清单（执行信息不得参与身份）');
{
  const base = snapshot();
  const baseFp = snapshotFingerprint(base);

  scenario('B1 仅 fetchedAt 不同 → 同指纹');
  check('B1a', snapshotFingerprint(snapshot({ fetchedAt: '2099-01-01T00:00:00.000Z' })) === baseFp);

  scenario('B2 仅 savedAt 不同 → 同指纹');
  check('B2a', snapshotFingerprint({ ...base, savedAt: '2099-01-01T00:00:00.000Z' }) === baseFp);

  scenario('B3 仅 snapshotId 不同 → 同指纹（自身不参与身份）');
  check('B3a', snapshotFingerprint({ ...base, snapshotId: 'msnap-whatever-xyz' }) === baseFp);
  check('B3b 显式 id 完全不进入指纹', snapshotFingerprint({ ...base, snapshotId: baseFp }) === baseFp);

  scenario('B4 仅 stats 不同 → 同指纹');
  check('B4a', snapshotFingerprint(snapshot({ stats: { total: 999, normalized: 0, dropped: 99, duplicates: 1, unavailable: ['x'], providers: { e: 1 } } })) === baseFp);

  scenario('B5 仅 unavailable 不同 → 同指纹');
  check('B5a', snapshotFingerprint(snapshot({ unavailable: [{ assetId: 'gold', reason: 'no_provider' }, { assetId: 'oil', reason: 'provider_error:x' }] })) === baseFp);

  scenario('B6 仅 freshness 不同 → 同指纹');
  const qF = quote({ freshness: 'STALE' });
  const baseF = snapshot({ quotes: [qF] });
  check('B6a 带 freshness 的 quote 指纹不变', snapshotFingerprint(baseF) === baseFp);

  scenario('B7 仅 lastKnownFrom 不同 → 同指纹');
  const qL = quote({ lastKnownFrom: 'msnap-old-1' });
  check('B7a', snapshotFingerprint(snapshot({ quotes: [qL] })) === baseFp);

  scenario('B8 仅 provenance.inputs / ref / method 不同 → 同指纹（timestampKind 保持 unknown，因为它进指纹）');
  const qP = quote({ provenance: { provider: 'eastmoney', method: 'cross', inputs: ['EUR/USD', 'EUR/JPY'], ref: 'cube time=2026-10-07', timestampKind: 'unknown' } });
  check('B8a inputs/ref/method 不同不影响指纹', snapshotFingerprint(snapshot({ quotes: [qP] })) === baseFp);
  check('B8b 但 provider 相同（provider 进指纹）', qP.provenance.provider === 'eastmoney');
  check('B8c 且 timestampKind 与 base 一致（否则指纹会变）', qP.provenance.timestampKind === 'unknown');

  scenario('B9 仅 providerSymbol 不同 → 同指纹');
  check('B9a', snapshotFingerprint(snapshot({ quotes: [quote({ providerSymbol: 'DIFFERENT.SYM' })] })) === baseFp);

  scenario('B10 仅 snapshotUpdatedAt / updatedAt 不同 → 同指纹');
  check('B10a', snapshotFingerprint(snapshot({ snapshotUpdatedAt: '2099-01-01T00:00:00.000Z', updatedAt: '2099-01-01T00:00:00.000Z' })) === baseFp);
}

// ============================================================================
section('[C] 包含字段 & 真实业务变化识别');
{
  const baseFp = snapshotFingerprint(snapshot());

  scenario('C1 status 不同（FRESH vs PARTIAL）→ 不同指纹');
  check('C1a FRESH ≠ PARTIAL', snapshotFingerprint(snapshot({ status: 'PARTIAL' })) !== baseFp);
  check('C1b FRESH ≠ STALE', snapshotFingerprint(snapshot({ status: 'STALE' })) !== baseFp);

  scenario('C2 value 不同 → 不同指纹');
  check('C2a', snapshotFingerprint(snapshot({ quotes: [quote({ value: 240 })] })) !== baseFp);

  scenario('C3 change 不同 → 不同指纹');
  check('C3a', snapshotFingerprint(snapshot({ quotes: [quote({ change: 0.99 })] })) !== baseFp);

  scenario('C4 changePct 不同 → 不同指纹');
  check('C4a', snapshotFingerprint(snapshot({ quotes: [quote({ changePct: 0.99 })] })) !== baseFp);

  scenario('C5 资产缺失（少一条 quote）→ 不同指纹');
  check('C5a 有 quote ≠ 空 quotes', snapshotFingerprint(snapshot({ quotes: [] })) !== baseFp);

  scenario('C6 quote 业务时间不同（真实时间变了）→ 不同指纹');
  check('C6a', snapshotFingerprint(snapshot({ quotes: [quote({ timestamp: '2026-10-07T03:00:00.000Z' })] })) !== baseFp);

  scenario('C7 provenance.provider 不同 → 不同指纹');
  check('C7a eastmoney ≠ ecb', snapshotFingerprint(snapshot({ quotes: [quote({ provenance: { provider: 'ecb', method: 'direct', inputs: null, ref: 'x', timestampKind: 'unknown' } })] })) !== baseFp);

  scenario('C8 多资产 vs 单资产 → 不同指纹');
  const multi = snapshot({ quotes: [quote({ assetId: 'NVDA' }), quote({ assetId: 'AAPL', value: 1 })] });
  check('C8a', snapshotFingerprint(multi) !== baseFp);
}

// ============================================================================
section('[D] 数值与时间归一化');
{
  scenario('D1 value 数值与字符串视为同一业务值');
  const a = snapshotFingerprint(snapshot({ quotes: [quote({ value: 239.24 })] }));
  const b = snapshotFingerprint(snapshot({ quotes: [quote({ value: '239.24' })] }));
  check('D1a 239.24 === "239.24"', a === b, `${a} vs ${b}`);

  scenario('D2 changePct 数值与字符串归一');
  const c = snapshotFingerprint(snapshot({ quotes: [quote({ changePct: 0.14 })] }));
  const d = snapshotFingerprint(snapshot({ quotes: [quote({ changePct: '0.14' })] }));
  check('D2a 0.14 === "0.14"', c === d);

  scenario('D3 quote 业务时间：带时区 ISO 与 epoch 数字（同一时刻）视为同一');
  const isoMs = Date.parse('2026-10-07T03:00:00.000Z');
  const e = snapshotFingerprint(snapshot({ quotes: [quote({ timestamp: '2026-10-07T03:00:00.000Z' })] }));
  const f = snapshotFingerprint(snapshot({ quotes: [quote({ timestamp: isoMs })] }));
  check('D3a ISO === epoch(ms)', e === f, `${e} vs ${f}`);

  scenario('D4 null / undefined / 空串 归一为稳定占位（不制造差异）');
  const g = snapshotFingerprint(snapshot({ quotes: [quote({ value: null, change: null, changePct: null })] }));
  const h = snapshotFingerprint(snapshot({ quotes: [quote({ value: undefined, change: undefined, changePct: undefined })] }));
  const i = snapshotFingerprint(snapshot({ quotes: [quote({ value: '', change: '', changePct: '' })] }));
  check('D4a null === undefined', g === h);
  check('D4b null === 空串', g === i);
  check('D4c 与正常值不同', g !== snapshotFingerprint(snapshot()));
}

// ============================================================================
section('[E] quote 数组顺序稳定');
{
  scenario('E1 多资产数组顺序不同 → 同指纹');
  const q1 = quote({ assetId: 'AAA', value: 1 });
  const q2 = quote({ assetId: 'BBB', value: 2 });
  const q3 = quote({ assetId: 'CCC', value: 3 });
  const fwd = snapshotFingerprint(snapshot({ quotes: [q1, q2, q3] }));
  const rev = snapshotFingerprint(snapshot({ quotes: [q3, q2, q1] }));
  const shuf = snapshotFingerprint(snapshot({ quotes: [q2, q3, q1] }));
  check('E1a 正序 === 逆序', fwd === rev, `${fwd} vs ${rev}`);
  check('E1b 正序 === 乱序', fwd === shuf);
}

// ============================================================================
section('[F] 显式 snapshotId 覆盖语义（saveSnapshot 集成）');
{
  resetStore();
  const s = snapshot({ status: 'FRESH' });

  scenario('F1 同 snapshotId 再保存 → 覆盖，不走指纹');
  const d1 = await saveSnapshot({ ...s, snapshotId: 'msnap-fixed-x' });
  check('F1a 首次 isNew = true', d1.isNew === true);
  check('F1b 使用传入 Id', d1.snapshotId === 'msnap-fixed-x', d1.snapshotId);
  const d2 = await saveSnapshot({ ...s, snapshotId: 'msnap-fixed-x' });
  check('F2a 再次同 Id isNew = false', d2.isNew === false, d2.isNew);
  check('F2b Id 不变', d2.snapshotId === 'msnap-fixed-x');

  scenario('F3 不同 snapshotId + 相同业务内容 → 两条（显式 id 绕过 dedup）');
  await saveSnapshot({ ...s, snapshotId: 'msnap-fixed-y' });
  const list = await listRecentSnapshots({ limit: 50 });
  check('F3a 两条不同 id 并存', list.length === 2, list.length);
  check('F3b 两个 id 都在', list.some((x) => x.snapshotId === 'msnap-fixed-x') && list.some((x) => x.snapshotId === 'msnap-fixed-y'));
}

// ============================================================================
section('[G] 业务去重集成（仅执行信息不同 → isNew=false、不新增）');
{
  resetStore();
  const s = snapshot({ status: 'FRESH' });

  scenario('G1 相同业务内容、仅 fetchedAt 不同 → 第二次起 dedup');
  const r1 = await saveSnapshot(s);
  check('G1a 首次 isNew = true', r1.isNew === true);
  const r2 = await saveSnapshot(snapshot({ status: 'FRESH', fetchedAt: '2026-10-07T04:00:00.000Z', snapshotUpdatedAt: '2026-10-07T04:00:00.000Z', updatedAt: '2026-10-07T04:00:00.000Z' }));
  check('G1b 第二次 isNew = false', r2.isNew === false, r2.isNew);
  check('G1c 返回首次 snapshotId', r2.snapshotId === r1.snapshotId, `${r2.snapshotId} vs ${r1.snapshotId}`);

  scenario('G2 不新增 history 条目');
  const list = await listRecentSnapshots({ limit: 50 });
  check('G2a 仅 1 条', list.length === 1, list.length);
  check('G2b 保留首次 fetchedAt（未被覆盖）', list[0].fetchedAt === '2026-10-07T03:00:00.000Z', list[0].fetchedAt);

  scenario('G3 不更新已有记录的 savedAt / fetchedAt（命中不改写）');
  const before = JSON.stringify(await repo.getSnapshotById(r1.snapshotId));
  await saveSnapshot(snapshot({ status: 'FRESH', fetchedAt: '2099-01-01T00:00:00.000Z' }));
  const after = JSON.stringify(await repo.getSnapshotById(r1.snapshotId));
  check('G3a 命中后记录零改写', before === after);
}

// ============================================================================
section('[H] 100 上限 + dedup 不消耗配额');
{
  resetStore();

  scenario('H1 保存 100 个不同业务 Snapshot（value 1..100，合法时间递增）');
  const hBase = Date.parse('2026-10-07T00:00:00.000Z');
  for (let i = 1; i <= 100; i++) {
    const r = await saveSnapshot(snapshot({ status: 'FRESH', fetchedAt: new Date(hBase + i * 60000).toISOString(), quotes: [quote({ value: i })] }));
    check(`H1a#${i} isNew=true`, r.isNew === true, r.isNew);
  }
  let list = await listRecentSnapshots({ limit: 200 });
  check('H1b 恰好保留 100 条', list.length === 100, list.length);

  scenario('H2 反复保存重复业务（value=50）→ dedup 命中，不消耗配额');
  for (let k = 0; k < 5; k++) {
    const r = await saveSnapshot(snapshot({ status: 'FRESH', fetchedAt: '2099-01-01T00:00:00.000Z', quotes: [quote({ value: 50 })] }));
    check(`H2a#${k} isNew=false（不新增）`, r.isNew === false, r.isNew);
  }
  list = await listRecentSnapshots({ limit: 200 });
  check('H2b 仍 100 条（dedup 不占配额）', list.length === 100, list.length);

  scenario('H3 新增第 101 个不同业务 → 触发裁剪回 100');
  const r101 = await saveSnapshot(snapshot({ status: 'FRESH', fetchedAt: '2026-10-08T00:00:00.000Z', quotes: [quote({ value: 999 })] }));
  check('H3a 新业务 isNew=true', r101.isNew === true);
  list = await listRecentSnapshots({ limit: 200 });
  check('H3b 裁剪后仍为 100', list.length === 100, list.length);
  check('H3c 最旧一条（value=1）被裁掉', !list.some((s) => s.quotes?.[0]?.value === 1), list.length);
  check('H3d 最新一条（value=999）在', list.some((s) => s.quotes?.[0]?.value === 999));
}

// ============================================================================
section('[I] primary 最小保护（trim 不删最近一个 FRESH/PARTIAL）');
{
  resetStore();

  scenario('I1 构造 1 FRESH + 100 STALE（均非 primary 历史）');
  const freshId = (await saveSnapshot(snapshot({ status: 'FRESH', fetchedAt: '2026-10-07T01:00:00.000Z', quotes: [quote({ value: 0 })] }))).snapshotId;
  const base = Date.parse('2026-10-07T02:00:00.000Z');
  for (let i = 1; i <= 100; i++) {
    const r = await saveSnapshot(snapshot({ status: 'STALE', fetchedAt: new Date(base + i * 60000).toISOString(), quotes: [quote({ value: i })] }));
    check(`I1a#${i} STALE isNew=true`, r.isNew === true, r.isNew);
  }

  scenario('I2 裁剪后 FRESH 仍被保留（primary 保护触发）');
  const list = await listRecentSnapshots({ limit: 200 });
  check('I2a 总长回到 100', list.length === 100, list.length);
  check('I2b 最旧 FRESH 未被裁掉', list.some((s) => s.snapshotId === freshId), `freshId=${freshId}`);
  check('I2c 仍含若干 STALE', list.some((s) => s.status === 'STALE'));
}

// ============================================================================
section('[J] 读取 API 与 dedup 兼容');
{
  resetStore();

  scenario('J1 dedup 下 getLatestSnapshot 返回保留的最新有效记录');
  await saveSnapshot(snapshot({ status: 'FRESH', fetchedAt: '2026-10-07T01:00:00.000Z' }));
  await saveSnapshot(snapshot({ status: 'FRESH', fetchedAt: '2026-10-07T02:00:00.000Z' })); // 相同业务 → dedup
  const latest = await getLatestSnapshot();
  check('J1a 返回非 null', latest !== null);
  check('J1b fetchedAt = 首次（01:00，未被后续覆盖）', latest?.fetchedAt === '2026-10-07T01:00:00.000Z', latest?.fetchedAt);

  scenario('J2 getLastKnownSnapshot 与 dedup 一致');
  const lk = await getLastKnownSnapshot();
  check('J2a 非 null', lk !== null);
  check('J2b Id 与 latest 相同', lk?.snapshotId === latest?.snapshotId);

  scenario('J3 生产目录零变化');
  check('J3a 不创建 data/state/market_snapshot.json', !fs.existsSync(PROD_SNAPSHOT_PATH), PROD_SNAPSHOT_PATH);
}

// ============================================================================
console.log(`\n==== market-snapshot-identity.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 临时目录回收失败不影响结果 */ }
process.exit(fail ? 1 : 0);

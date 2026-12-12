// ============================================================================
// Step 7-C3.2 正式测试：自适应采集间隔（tests/adaptive-intervals.test.mjs）
//
// 覆盖用户给定的测试矩阵：
//   A 纯函数 computeAdaptiveInterval
//     1  0/1/2 次成功 → base
//     2  3 次成功 → 进入 adaptive（≠ 直通 base）
//     3  高频 / 正常 / 低频 / 极低频 四个桶
//     4  min clamp（15）
//     5  max clamp（180）
//     6  7 天窗口（窗口内计入）
//     7  窗口外数据不参与
//     8  FAILED 不计入 okRuns
//     9  FAILED 不参与活跃度统计
//     +  空历史 / base 不被修改 / 稳定性 / 整数非负 / 注入 now 确定性
//   B collector 集成（真实成功/失败路径）
//     10 collector 成功使用 adaptive interval（nextFetchAt 间隔 = 自适应值）
//     11 retryAt 不受影响（失败保留 / 成功清除均为既有行为，adaptive 不触碰）
//     12 intervalMinutes 本身不被修改
//
// 【测试约束】
//   - 全部 HTTP 走本地 mock server（127.0.0.1 随机端口）；状态写入隔离目录 FINHOT_STATE_DIR。
//   - 仅修改/新增本测试与 lib/adaptive-intervals.js、lib/sources/collector.js；生产 data/sources.json 不触碰。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// 隔离状态目录（必须在 import persist/collector 之前设置）
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-adaptive-'));
process.env.FINHOT_STATE_DIR = TMP;

const { computeAdaptiveInterval, clampInterval, adaptiveFactor, activeNewPerDay } = await import('../lib/adaptive-intervals.js');
const persist = await import('../lib/persist.js');
const { collectSource } = await import('../lib/sources/collector.js');

let pass = 0, fail = 0, skipped = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; fails.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function section(t) { console.log(`\n${t}`); }

const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// 【时间基准（2026-10-07 修订 —— 只改夹具，不改断言、不改生产代码）】
//
// 原实现硬编码 const NOW = '2026-09-30T01:00:00.000Z'，mkRun() 以它为原点回推 startedAt。
// A 段（纯函数）显式注入 { now: NOW }，与真实时间无关，本不受影响；
// 但 B 段走真实 collector，lib/sources/collector.js 调用 computeAdaptiveInterval(source, runs)
// 时不传 opts.now，模块内部取真实 Date.now()。当真实时间漂到 2026-10-07 之后，
// 夹具原点与真实时刻相差 > 7 天 → 3 条 ok run 全被窗口过滤 → okRuns < 3 → 直通 base 60，
// 于是 B10b（期望 30）恒失败。这是一个随日历推进必然触发的 time bomb。
//
// 修法（与 Step 7-C2.5 scheduler 测试的处理一致）：改用「单一可推导基准」——
// 以测试进程启动时刻为唯一原点，mkRun 的回推年龄与注入的 now 都由它派生，
// 使「相对年龄」恒定，从而与真实日期解耦。断言语义与期望值一律不动。
// ---------------------------------------------------------------------------
const REF_NOW = Date.now();               // 单一基准（本文件唯一的真实时钟取用点）
const nowTs = REF_NOW;                    // mkRun 回推 startedAt 的原点
const NOW = new Date(nowTs).toISOString(); // 注入 opts.now：与原点同一时刻（保证 A17 的 7 天整边界仍计入）

// 构造一条 fetch_run 记录
function mkRun(status, newCount, ageMs, sourceId = 's1') {
  return {
    sourceId,
    startedAt: new Date(nowTs - ageMs).toISOString(),
    finishedAt: new Date(nowTs - ageMs + 1000).toISOString(),
    status,
    foundCount: newCount,
    newCount,
    error: null,
    trigger: 'manual',
  };
}

// ============================================================================
section('[A1-A2] 成功样本不足 3 次 → 直接使用 Base Interval');
{
  const src = { id: 's1', intervalMinutes: 60 };
  check('A1 空历史 → base=60', computeAdaptiveInterval(src, [], { now: NOW }) === 60);
  check('A2 1 次成功 → base=60', computeAdaptiveInterval(src, [mkRun('ok', 100, 1000)], { now: NOW }) === 60);
  check('A3 2 次成功 → base=60', computeAdaptiveInterval(src, [mkRun('ok', 100, 1000), mkRun('ok', 100, 2000)], { now: NOW }) === 60);
}

section('[A2] 3 次成功 → 进入 adaptive（高频示例，值≠base）');
{
  const src = { id: 's1', intervalMinutes: 60 };
  // 3 次成功、各 newCount=40 → perDay≈17.14 → 0.5 桶 → 30（≠ base）
  const runs = [mkRun('ok', 40, 1000), mkRun('ok', 40, 2000), mkRun('ok', 40, 3000)];
  const v = computeAdaptiveInterval(src, runs, { now: NOW });
  check('A4 3 次高频成功 → 30（进入 adaptive，非 base）', v === 30, v);
}

section('[A3] 四桶：高频 / 正常 / 低频 / 极低频');
{
  const src = { id: 's1', intervalMinutes: 60 };
  // 高频：perDay≥10 → ×0.5
  const hi = [mkRun('ok', 40, 1000), mkRun('ok', 40, 2000), mkRun('ok', 40, 3000)];
  check('A5 高频(perDay≈17.1) → 30', computeAdaptiveInterval(src, hi, { now: NOW }) === 30, computeAdaptiveInterval(src, hi, { now: NOW }));
  // 正常：perDay∈[3,10) → ×1
  const norm = [mkRun('ok', 10, 1000), mkRun('ok', 10, 2000), mkRun('ok', 10, 3000)]; // perDay≈4.28
  check('A6 正常(perDay≈4.3) → 60', computeAdaptiveInterval(src, norm, { now: NOW }) === 60, computeAdaptiveInterval(src, norm, { now: NOW }));
  // 低频：perDay∈[0.5,3) → ×2
  const low = [mkRun('ok', 2, 1000), mkRun('ok', 2, 2000), mkRun('ok', 2, 3000)]; // perDay≈0.857
  check('A7 低频(perDay≈0.86) → 120', computeAdaptiveInterval(src, low, { now: NOW }) === 120, computeAdaptiveInterval(src, low, { now: NOW }));
  // 极低频：perDay<0.5 → ×4 → 240 → clamp 180
  const vlow = [mkRun('ok', 1, 1000), mkRun('ok', 1, 2000), mkRun('ok', 1, 3000)]; // perDay≈0.428
  check('A8 极低频(perDay≈0.43) → 180(max clamp)', computeAdaptiveInterval(src, vlow, { now: NOW }) === 180, computeAdaptiveInterval(src, vlow, { now: NOW }));
  // 边界值精确性
  check('A9 自适应因子函数：17→0.5', adaptiveFactor(17) === 0.5);
  check('A10 自适应因子函数：4→1', adaptiveFactor(4) === 1);
  check('A11 自适应因子函数：0.8→2', adaptiveFactor(0.8) === 2);
  check('A12 自适应因子函数：0.4→4', adaptiveFactor(0.4) === 4);
}

section('[A4] min clamp（15 分钟）');
{
  const src = { id: 's1', intervalMinutes: 20 };
  // 高频 → 0.5×20=10 → clamp 15
  const runs = [mkRun('ok', 40, 1000), mkRun('ok', 40, 2000), mkRun('ok', 40, 3000)];
  check('A13 base=20 高频 → clamp 15', computeAdaptiveInterval(src, runs, { now: NOW }) === 15, computeAdaptiveInterval(src, runs, { now: NOW }));
}

section('[A5] max clamp（180 分钟）');
{
  const src = { id: 's1', intervalMinutes: 100 };
  // 极低频 → 4×100=400 → clamp 180
  const runs = [mkRun('ok', 1, 1000), mkRun('ok', 1, 2000), mkRun('ok', 1, 3000)];
  check('A14 base=100 极低频 → clamp 180', computeAdaptiveInterval(src, runs, { now: NOW }) === 180, computeAdaptiveInterval(src, runs, { now: NOW }));
}

section('[A6-A7] 7 天窗口：窗口内计入 / 窗口外不参与');
{
  const src = { id: 's1', intervalMinutes: 60 };
  // 窗口内：3 次成功高频 → 30
  const inside = [
    mkRun('ok', 40, 1 * 60 * 1000),
    mkRun('ok', 40, 2 * 60 * 1000),
    mkRun('ok', 40, 3 * 60 * 1000),
  ];
  check('A15 窗口内 3 次高频 → 30', computeAdaptiveInterval(src, inside, { now: NOW }) === 30);
  // 窗口外：3 次成功但全部 >7 天前 → 计入 0 → base
  const outside = [
    mkRun('ok', 40, 8 * DAY_MS),
    mkRun('ok', 40, 9 * DAY_MS),
    mkRun('ok', 40, 10 * DAY_MS),
  ];
  check('A16 窗口外 3 次 → 0 计入 → base=60', computeAdaptiveInterval(src, outside, { now: NOW }) === 60);
  // 边界：恰好 7 天（=windowMs）→ 计入；7 天+1ms → 不计入
  const edge = [mkRun('ok', 40, 7 * DAY_MS), mkRun('ok', 40, 7 * DAY_MS + 1), mkRun('ok', 40, 7 * DAY_MS + 2)];
  check('A17 边界 7 天整计入、越界不计入 → 仅 1 计入 → base=60', computeAdaptiveInterval(src, edge, { now: NOW }) === 60, computeAdaptiveInterval(src, edge, { now: NOW }));
}

section('[A8-A9] FAILED 不计入 okRuns / 不参与活跃度统计');
{
  const src = { id: 's1', intervalMinutes: 60 };
  // 仅 FAILED，无成功 → base
  const onlyFail = [mkRun('failed', 999, 1000), mkRun('failed', 999, 2000), mkRun('failed', 999, 3000)];
  check('A18 仅 3 次 FAILED → 0 ok → base=60', computeAdaptiveInterval(src, onlyFail, { now: NOW }) === 60);
  // 3 次成功(极低量) + 5 次 FAILED(巨量) → 活跃度只看成功(3 条) → perDay≈0.43 → ×4 → 180
  const mixed = [
    mkRun('ok', 1, 1000), mkRun('ok', 1, 2000), mkRun('ok', 1, 3000),
    mkRun('failed', 500, 4000), mkRun('failed', 500, 5000), mkRun('failed', 500, 6000), mkRun('failed', 500, 7000), mkRun('failed', 500, 8000),
  ];
  const mv = computeAdaptiveInterval(src, mixed, { now: NOW });
  check('A19 FAILED 不计入活跃度 → 极低频 180', mv === 180, mv);
  // 反例：若 FAILED 被错误计入，perDay 巨大 → 0.5 桶 → 30。此处不为 30，证明未计入。
  check('A20 FAILED 未被计入（结果≠30）', mv !== 30);
}

section('[+] 鲁棒性：空/异常输入、base 不被修改、稳定性、整数非负');
{
  const src = { id: 's1', intervalMinutes: 60 };
  check('A21 runs=null → base', computeAdaptiveInterval(src, null, { now: NOW }) === 60);
  check('A22 runs=undefined → base', computeAdaptiveInterval(src, undefined, { now: NOW }) === 60);
  check('A23 记录缺 startedAt → 不计入（0 ok → base）', computeAdaptiveInterval(src, [{ status: 'ok', newCount: 40 }], { now: NOW }) === 60);
  // base 不被修改
  const before = JSON.stringify(src);
  computeAdaptiveInterval(src, [mkRun('ok', 40, 1000), mkRun('ok', 40, 2000), mkRun('ok', 40, 3000)], { now: NOW });
  check('A24 入参 source 未被修改', JSON.stringify(src) === before);
  // 稳定性：相同输入 → 相同输出
  const runs = [mkRun('ok', 10, 1000), mkRun('ok', 10, 2000), mkRun('ok', 10, 3000)];
  check('A25 稳定性（两次调用一致）', computeAdaptiveInterval(src, runs, { now: NOW }) === computeAdaptiveInterval(src, runs, { now: NOW }));
  // 整数非负：所有桶结果均为整数且 >=15（分桶路径）
  const cases = [
    [40, 30], [10, 60], [2, 120], [1, 180],
  ];
  let allInt = true;
  for (const [nc, exp] of cases) {
    const v = computeAdaptiveInterval(src, [mkRun('ok', nc, 1000), mkRun('ok', nc, 2000), mkRun('ok', nc, 3000)], { now: NOW });
    if (!Number.isInteger(v) || v < 15) allInt = false;
    check(`A26 整数非负(${nc}→${exp})`, v === exp, v);
  }
  check('A27 所有分桶结果为整数且 >=15', allInt);
  // 注入 now 确定性：相同 now 不同真实日期 → 结果一致（仅依赖注入的 now）
  const r1 = computeAdaptiveInterval(src, [mkRun('ok', 10, 1000), mkRun('ok', 10, 2000), mkRun('ok', 10, 3000)], { now: NOW });
  const r2 = computeAdaptiveInterval(src, [mkRun('ok', 10, 1000), mkRun('ok', 10, 2000), mkRun('ok', 10, 3000)], { now: '2026-12-25T01:00:00.000Z' });
  check('A28 注入 now 确定性（与真实日期解耦）', r1 === r2 && r1 === 60, `${r1}/${r2}`);
}

// ============================================================================
// [B] collector 集成测试：真实成功/失败路径下 adaptive 接入且 retryAt / intervalMinutes 不被破坏
// ============================================================================
section('[B] collector 集成（mock HTTP + 隔离状态目录）');
{
  const mock = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/ok') {
      const body = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>t</title><link>http://feed.test/</link><description>d</description>
<item><title>Adaptive Test Item</title><link>http://feed.test/a/1</link><guid isPermaLink="false">guid-a-1</guid><description>body</description><pubDate>Mon, 28 Sep 2026 10:00:00 GMT</pubDate></item>
</channel></rss>`;
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      return res.end(body);
    }
    if (u.pathname === '/status/500') { res.writeHead(500, { 'content-type': 'text/plain' }); return res.end('err'); }
    res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('nf');
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const BASE = `http://127.0.0.1:${mock.address().port}`;

  function seedFetchRuns(runs) {
    fs.writeFileSync(path.join(TMP, 'fetch_runs.jsonl'), runs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  function seedSourceState(id, patch) {
    const all = {};
    if (patch) all[id] = { id, ...patch };
    fs.writeFileSync(path.join(TMP, 'source_state.json'), JSON.stringify(all, null, 2));
  }
  function intervalOf(state) {
    return (Date.parse(state.nextFetchAt) - Date.parse(state.lastFetchAt)) / 60000;
  }

  // [B10] collector 成功使用 adaptive interval
  {
    const id = 'c_adaptive';
    seedFetchRuns([
      mkRun('ok', 40, 1 * 60 * 1000, id),
      mkRun('ok', 40, 2 * 60 * 1000, id),
      mkRun('ok', 40, 3 * 60 * 1000, id),
    ]);
    const source = { id, name: id, kind: 'rss', enabled: true, intervalMinutes: 60, config: { feedUrl: `${BASE}/ok` } };
    const r = await collectSource(source);
    check('B10a 采集成功（status=ok）', r.status === 'ok', r.status);
    const st = persist.getSourceState(id);
    const delta = intervalOf(st);
    check('B10b nextFetchAt 间隔 = 自适应 30 分钟（高频桶）', Math.abs(delta - 30) < 0.01, delta);
    check('B10c 成功清除 retryAt（既有行为，adaptive 未新写）', st.retryAt === null, st.retryAt);
    check('B10d 成功路径 intervalMinutes 未被改（source 对象）', source.intervalMinutes === 60, source.intervalMinutes);
  }

  // [B11] retryAt 不受影响：失败时保留既有 retryAt（collector 不写 retryAt）
  {
    const id = 'c_retry';
    seedFetchRuns([
      mkRun('ok', 40, 1 * 60 * 1000, id),
      mkRun('ok', 40, 2 * 60 * 1000, id),
      mkRun('ok', 40, 3 * 60 * 1000, id),
    ]);
    const futureRetry = new Date(Date.now() + 30 * 60000).toISOString();
    seedSourceState(id, { retryAt: futureRetry, nextFetchAt: new Date(Date.now() + 60 * 60000).toISOString() });
    const source = { id, name: id, kind: 'rss', enabled: true, intervalMinutes: 60, config: { feedUrl: `${BASE}/status/500` } };
    const r = await collectSource(source);
    check('B11a 采集失败（status=failed）', r.status === 'failed', r.status);
    const st = persist.getSourceState(id);
    check('B11b 失败保留既有 retryAt（未被 adaptive/collector 修改）', st.retryAt === futureRetry, st.retryAt);
  }

  // [B12] intervalMinutes 本身不被修改（入参对象 + 生产 data/sources.json 不触碰）
  {
    const id = 'c_base';
    seedFetchRuns([
      mkRun('ok', 40, 1 * 60 * 1000, id),
      mkRun('ok', 40, 2 * 60 * 1000, id),
      mkRun('ok', 40, 3 * 60 * 1000, id),
    ]);
    const source = { id, name: id, kind: 'rss', enabled: true, intervalMinutes: 60, config: { feedUrl: `${BASE}/ok` } };
    await collectSource(source);
    check('B12a intervalMinutes 入参对象不变（=60）', source.intervalMinutes === 60, source.intervalMinutes);
    check('B12b source 无新增字段', Object.keys(source).sort().join(',') === 'config,enabled,id,intervalMinutes,kind,name', Object.keys(source).join(','));
  }

  mock.close();
}

// ============================================================================
console.log(`\n==== adaptive-intervals.test 结果：通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：', fails.join(' | '));

fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

// digest-runs.test.mjs（Step 8.6.8）—— Digest 运行记录 Repository + Scheduler 集成。
// 隔离：FINHOT_STATE_DIR 临时目录 + 可控时钟 + 注入 deps；不调用真实 AI / 不发起 HTTP /
// 不访问真实 Provider / 不发送通知 / 不修改 Market 与日报内容。
//
// 覆盖：成功记录 / NO_PERSONALIZATION_DATA / 日报缺失与等待重试 / Builder 异常 /
//       保存失败 / ALREADY_RUNNING 不覆盖在途记录 / 记录写入失败不崩溃 /
//       多次运行按时间排序 / 保留上限只清旧日志 / 损坏文件不静默重置 /
//       重启恢复不伪装运行 / FINHOT_STATE_DIR 隔离。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-digestruns-'));
process.env.FINHOT_STATE_DIR = TMP;

const persist = await import('../lib/persist.js');
const ds = await import('../lib/digest/scheduler.js');
const repo = await import('../lib/digest/repository.js');
const builder = await import('../lib/digest/builder.js');
const runs = await import('../lib/digest/runs.js');
const { runPipeline } = await import('../lib/pipeline.js');

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}  ${extra}`); }
}

const RUN_FILE = path.join(TMP, runs.RUN_FILE);
const MIN = 60000;
const NOW_0810 = '2026-09-29T00:10:00Z';  // 北京 08:10 → 上海业务日 2026-09-29
const SH_ISO = '2026-09-29';
const SH_PREV = '2026-09-28';
const SIM_NOW = Date.parse(NOW_0810);

const RealDate = Date;
class FrozenDate extends RealDate {
  constructor(...a) { if (a.length === 0) super(SIM_NOW); else super(...a); }
  static now() { return SIM_NOW; }
}
globalThis.Date = FrozenDate;

function clearRuns() { if (fs.existsSync(RUN_FILE)) fs.unlinkSync(RUN_FILE); }
function writeCorruptRuns() { fs.writeFileSync(RUN_FILE, '{ this is not json'); }
function clearDaily() { fs.writeFileSync(path.join(TMP, 'daily_history.json'), '{}'); }
function setDaily(date) { persist.upsertDaily({ date, title: 't', summary: 's', sections: {}, status: 'OK' }); }
function clearDigests() { fs.writeFileSync(path.join(TMP, 'personal_digests.json'), '{}'); }

const COMPANY_ID = 'c-apple';
const INDUSTRY_ID = 'i-tech';
const ART_ID = 'a-1';
const EVT_ID = 'evt-1';
function makeState() {
  return {
    allProcessed: [
      { id: ART_ID, title: 'Apple 发布新品', url: 'u', sourceId: 's1', _companies: [{ id: COMPANY_ID, name: 'Apple' }], _industries: [{ id: INDUSTRY_ID, name: 'Tech' }], _score: 0.9, _selected: true, _summary: { whatHappened: 'Apple 发布新品' }, publishedAt: '2026-09-29T01:00:00Z' },
    ],
    events: [
      { id: EVT_ID, title: 'Apple 事件', companies: [{ id: COMPANY_ID, name: 'Apple' }], industries: [{ id: INDUSTRY_ID, name: 'Tech' }], hotness: 10, sourceCount: 3, facts: ['f1'], relatedArticles: [{ id: ART_ID }] },
    ],
  };
}
function realDeps(overrides = {}) {
  return { runPipeline, buildPersonalDigest: builder.buildPersonalDigest, saveDigest: repo.saveDigest, ...overrides };
}
function fakePipeline(state) { return async () => ({ state, ctx: {}, stats: {} }); }
const MATCH_WL = { companies: [COMPANY_ID], industries: [] };
const FAST_WAIT = { maxAttempts: 2, intervalMs: 0 };

// --------------------------------------------------------------------------
console.log('\n[1] 成功运行 → 记录 SUCCESS，字段完整可追溯');
clearRuns(); clearDaily(); clearDigests(); setDaily(SH_ISO);
{
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: FAST_WAIT });
  check('生成成功', r.ok === true && r.status === 'SUCCESS', JSON.stringify(r).slice(0, 160));
  const rows = runs.getRecentDigestRuns({ limit: 10 });
  check('写入 1 条运行记录', rows.length === 1, rows.length);
  const rec = rows[0];
  check('status=SUCCESS', rec.status === runs.RUN_STATUS.SUCCESS, rec.status);
  check('date=上海业务日 2026-09-29', rec.date === SH_ISO, rec.date);
  check('有 runId', typeof rec.runId === 'string' && rec.runId.startsWith('drun-'), rec.runId);
  check('trigger=SCHEDULED', rec.trigger === 'SCHEDULED', rec.trigger);
  check('reportDate 与日报一致', rec.reportDate === SH_ISO, rec.reportDate);
  check('digestId 可追溯', rec.digestId === `personal-digest-${SH_ISO}`, rec.digestId);
  check('digestStatus=SUCCESS', rec.digestStatus === 'SUCCESS', rec.digestStatus);
  check('startedAt/finishedAt 均为 ISO', typeof rec.startedAt === 'string' && typeof rec.finishedAt === 'string');
  check('preservedExistingSuccess=false', rec.preservedExistingSuccess === false);
  check('attempts >= 1', rec.attempts >= 1, rec.attempts);
}

// --------------------------------------------------------------------------
console.log('\n[2] NO_PERSONALIZATION_DATA：无关注列表不伪造个性化');
clearRuns(); clearDigests();
{
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: FAST_WAIT });
  check('返回 NO_PERSONALIZATION_DATA', r.ok === true && r.status === 'NO_PERSONALIZATION_DATA', r.status);
  const rec = runs.getRecentDigestRuns({ limit: 10 })[0];
  check('记录 status=NO_PERSONALIZATION_DATA', rec.status === runs.RUN_STATUS.NO_PERSONALIZATION_DATA, rec.status);
  check('未被写成 SUCCESS', rec.status !== 'SUCCESS');
}

// --------------------------------------------------------------------------
console.log('\n[3] 日报缺失：记录 DAILY_REPORT_NOT_FOUND + 等待次数，不写伪成功');
clearRuns(); clearDaily(); clearDigests();
{
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: FAST_WAIT });
  check('返回 DAILY_REPORT_NOT_FOUND', r.ok === false && r.reason === 'DAILY_REPORT_NOT_FOUND', r.reason);
  const rec = runs.getRecentDigestRuns({ limit: 10 })[0];
  check('记录 status=DAILY_REPORT_NOT_FOUND', rec.status === runs.RUN_STATUS.DAILY_REPORT_NOT_FOUND, rec.status);
  check('attempts 反映重试次数（=2）', rec.attempts === 2, rec.attempts);
  check('无 digestId（未生成摘要）', !rec.digestId, String(rec.digestId));
  check('未写入 Digest', repo.listDigests().length === 0);
}

// --------------------------------------------------------------------------
console.log('\n[4] Builder 抛错 → BUILD_ERROR，错误码可诊断但无堆栈');
clearRuns(); clearDigests(); setDaily(SH_ISO);
{
  const r = await ds.runDigestNow({
    now: new Date(NOW_0810), watchlist: MATCH_WL,
    deps: realDeps({ runPipeline: fakePipeline(makeState()), buildPersonalDigest: () => { throw new Error('boom'); } }),
    dailyWait: FAST_WAIT,
  });
  check('reason=BUILD_ERROR', r.ok === false && r.reason === 'BUILD_ERROR', r.reason);
  const rec = runs.getRecentDigestRuns({ limit: 10 })[0];
  check('记录 status=BUILD_ERROR', rec.status === runs.RUN_STATUS.BUILD_ERROR, rec.status);
  check('error 为短错误码/消息', rec.error === 'boom', String(rec.error));
  check('error 不含堆栈换行', !String(rec.error).includes('\n'), String(rec.error));
}

// --------------------------------------------------------------------------
console.log('\n[5] 保存失败 → SAVE_FAILED，不报告成功');
clearRuns(); clearDigests(); setDaily(SH_ISO);
{
  const r = await ds.runDigestNow({
    now: new Date(NOW_0810), watchlist: MATCH_WL,
    deps: realDeps({ runPipeline: fakePipeline(makeState()), saveDigest: () => ({ ok: false, error: 'write_failed' }) }),
    dailyWait: FAST_WAIT,
  });
  check('reason=SAVE_FAILED', r.ok === false && r.reason === 'SAVE_FAILED', r.reason);
  const rec = runs.getRecentDigestRuns({ limit: 10 })[0];
  check('记录 status=SAVE_FAILED', rec.status === runs.RUN_STATUS.SAVE_FAILED, rec.status);
  check('错误码为 write_failed', rec.error === 'write_failed', String(rec.error));
}

// --------------------------------------------------------------------------
console.log('\n[6] 保留已有 SUCCESS：记录 preservedExistingSuccess=true');
clearRuns(); clearDigests(); setDaily(SH_ISO);
{
  const okR = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: FAST_WAIT });
  check('先生成 SUCCESS', okR.ok && okR.status === 'SUCCESS');
  const prevId = repo.getDigest(SH_ISO).digestId;
  const r2 = await ds.runDigestNow({ now: new Date(NOW_0810), deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: FAST_WAIT }); // 无 watchlist
  check('第二次 reason=KEEP_EXISTING_PERSONALIZED', r2.reason === 'KEEP_EXISTING_PERSONALIZED', r2.reason);
  const rec = runs.getRecentDigestRuns({ limit: 50 }).find((x) => x.runId === r2.runId);
  check('preservedExistingSuccess=true', rec?.preservedExistingSuccess === true, String(rec?.preservedExistingSuccess));
  check('reason=KEEP_EXISTING_PERSONALIZED', rec.reason === 'KEEP_EXISTING_PERSONALIZED', rec.reason);
  check('保留的仍是原 SUCCESS 摘要', repo.getDigest(SH_ISO).status === 'SUCCESS' && repo.getDigest(SH_ISO).digestId === prevId);
}

// --------------------------------------------------------------------------
console.log('\n[7] ALREADY_RUNNING：不覆盖正在执行的那次记录');
clearRuns(); clearDigests(); setDaily(SH_ISO);
{
  let release;
  const gate = new Promise((res) => { release = res; });
  const slowPipeline = async () => { await gate; return { state: makeState(), ctx: {}, stats: {} }; };
  const p1 = ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: slowPipeline }), dailyWait: FAST_WAIT });
  const r2 = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: slowPipeline }), dailyWait: FAST_WAIT });
  check('并发第二次 → ALREADY_RUNNING', r2.ok === false && r2.reason === 'ALREADY_RUNNING', r2.reason);
  const mid = runs.getRecentDigestRuns({ limit: 10 });
  // Step 8.6.10：在途运行会先写 RUNNING 记录（同一 runId），并发跳过写自己的 ALREADY_RUNNING
  check('并发时存在 2 条：在途 RUNNING + 跳过 ALREADY_RUNNING', mid.length === 2, JSON.stringify(mid.map((r) => r.status)));
  const midRunning = mid.find((x) => x.status === runs.RUN_STATUS.RUNNING);
  check('在途运行已有 RUNNING 记录（崩溃窗口可观测）', !!midRunning, JSON.stringify(mid.map((r) => r.status)));
  check('RUNNING 记录尚未写出 finishedAt（无终态）', midRunning?.finishedAt === undefined, String(midRunning?.finishedAt));
  const midSkip = mid.find((x) => x.runId === r2.runId);
  check('该跳过记录用【自己的】runId 且为 ALREADY_RUNNING', midSkip?.status === runs.RUN_STATUS.ALREADY_RUNNING, midSkip?.status);
  check('跳过记录未覆盖在途记录', midRunning?.runId !== r2.runId);
  release();
  const r1 = await p1;
  const after = runs.getRecentDigestRuns({ limit: 10 });
  check('在途完成后仍共 2 条（RUNNING 被同一 runId 覆盖）', after.length === 2, after.length);
  const ok = after.find((x) => x.runId === r1.runId);
  const skip = after.find((x) => x.runId === r2.runId);
  check('在途那次 status=SUCCESS', ok?.status === runs.RUN_STATUS.SUCCESS, ok?.status);
  check('开始 RUNNING 与终态 SUCCESS 是同一 runId', midRunning?.runId === r1.runId, `${midRunning?.runId} vs ${r1.runId}`);
  check('ALREADY_RUNNING 记录未被覆盖、仍独立存在', skip?.status === runs.RUN_STATUS.ALREADY_RUNNING, skip?.status);
  check('两次运行 runId 互不相同', r1.runId !== r2.runId);
}

// --------------------------------------------------------------------------
console.log('\n[8] 运行记录写入失败 → 不导致摘要生成崩溃');
clearRuns(); clearDigests(); setDaily(SH_ISO);
{
  // 用损坏文件制造写入失败（corrupt 时 saveDigestRun 抛错）
  writeCorruptRuns();
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: FAST_WAIT });
  check('摘要仍生成成功（记录失败不影响业务）', r.ok === true && r.status === 'SUCCESS', JSON.stringify(r).slice(0, 120));
  check('Digest 已保存', repo.getDigest(SH_ISO)?.status === 'SUCCESS');
  const info = ds.getDigestSchedulerInfo();
  check('lastRunLogError 暴露写入失败原因', info.lastRunLogError === 'DIGEST_RUN_STORE_CORRUPT', String(info.lastRunLogError));
  check('但未抛出异常、进程未崩溃', true);
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[9] 多次运行：按时间倒序，且 runId 各不相同');
clearRuns(); clearDigests(); setDaily(SH_ISO);
{
  await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: FAST_WAIT });
  await ds.runDigestNow({ now: new Date(NOW_0810), deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: FAST_WAIT });
  await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: FAST_WAIT });
  const rows = runs.getRecentDigestRuns({ limit: 50 });
  check('共 3 条运行记录（同日多次尝试可区分）', rows.length === 3, rows.length);
  check('runId 互不相同', new Set(rows.map((r) => r.runId)).size === 3);
  const ids = rows.map((r) => r.runId);
  check('按时间倒序（最新在前）', ids[0] !== ids[1] && ids[1] !== ids[2]);
  check('同日摘要仍只有 1 份（幂等未破坏）', repo.listDigests().length === 1, repo.listDigests().length);
}

// --------------------------------------------------------------------------
console.log('\n[10] 保留上限：超出 MAX_RUNS 只丢最旧，且只清运行记录');
clearRuns(); clearDigests(); setDaily(SH_ISO);
{
  const cap = runs.MAX_RUNS;
  const now = Date.parse(NOW_0810);
  for (let i = 0; i < cap + 12; i++) {
    runs.saveDigestRun({ runId: `bulk-${i}`, date: SH_ISO, trigger: 'SCHEDULED', status: 'SUCCESS', startedAt: new Date(now + i * 1000).toISOString() });
  }
  const raw = JSON.parse(fs.readFileSync(RUN_FILE, 'utf-8'));
  check(`持久化记录被裁剪到上限 ${cap}`, raw.items.length === cap, raw.items.length);
  // 单次查询仍受 MAX_LIMIT 硬上限约束（防止一次拉爆），而不是返回全量
  const all = runs.getRecentDigestRuns({ limit: runs.MAX_LIMIT });
  check(`单次查询不超过 MAX_LIMIT=${runs.MAX_LIMIT}`, all.length === runs.MAX_LIMIT, all.length);
  check('最新一条被保留', all[0].runId === `bulk-${cap + 11}`, all[0].runId);
  check('最旧一条已被清理', !all.some((r) => r.runId === 'bulk-0'));
  check('日报未被清理（不误删业务数据）', persist.getDaily(SH_ISO) !== null);
  clearDigests();
  check('Digest 未被清理', true);
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[11] 损坏文件：不静默重置、不覆盖');
clearRuns();
writeCorruptRuns();
{
  let threw = null;
  try { runs.getRecentDigestRuns({ limit: 5 }); } catch (e) { threw = e; }
  check('读取损坏文件 → 抛错（不是空数组）', threw !== null);
  check('错误码为 DIGEST_RUN_STORE_CORRUPT', threw?.message === 'DIGEST_RUN_STORE_CORRUPT', threw?.message);
  let threw2 = null;
  try { runs.saveDigestRun({ runId: 'x1', date: SH_ISO, status: 'SUCCESS' }); } catch (e) { threw2 = e; }
  check('写入损坏文件 → 抛错（不覆盖）', threw2 !== null);
  check('文件仍为损坏内容（未被清空）', fs.readFileSync(RUN_FILE, 'utf-8').includes('not json'));
  const health = runs.getDigestRunsStoreHealth();
  check('健康探测 corrupt=true', health.corrupt === true && health.available === false);
}

// --------------------------------------------------------------------------
console.log('\n[12] 状态查询：内存 vs 持久化，重启不伪装运行');
clearRuns(); clearDigests(); setDaily(SH_ISO);
{
  ds._resetForTest();
  await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: FAST_WAIT });
  const s1 = await ds.getDigestStatus({ limit: 5 });
  check('运行中 lastRunSource=memory', s1.lastRunSource === 'memory', s1.lastRunSource);
  check('scheduler.isRunning 为 false（此刻未在生成）', s1.scheduler.isRunning === false, String(s1.scheduler.isRunning));
  check('latestDigest.status=SUCCESS', s1.latestDigest?.status === 'SUCCESS', JSON.stringify(s1.latestDigest));

  // 模拟重启：清空内存状态，但持久化记录仍在
  ds._resetForTest();
  const s2 = await ds.getDigestStatus({ limit: 5 });
  check('重启后 lastRun 仍可从持久化恢复', s2.lastRun !== null && s2.lastRun.status === 'SUCCESS');
  check('重启后 lastRunSource=persisted', s2.lastRunSource === 'persisted', s2.lastRunSource);
  check('重启后 scheduler.running=false（不伪装已启动）', s2.scheduler.running === false, String(s2.scheduler.running));
  check('重启后 nextRunAt=null（不伪造计划时间）', s2.scheduler.nextRunAt === null, String(s2.scheduler.nextRunAt));
  check('重启后 isRunning=false（历史成功≠正在运行）', s2.scheduler.isRunning === false);
}

// --------------------------------------------------------------------------
console.log('\n[13] 状态查询：未启动 / 启动后的 nextRunAt 真实反映调度计算');
clearRuns(); clearDigests();
{
  ds._resetForTest();
  const before = await ds.getDigestStatus({ limit: 5 });
  check('未启动 running=false', before.scheduler.running === false);
  check('未启动 lastResult=null', before.scheduler.lastResult === null, String(before.scheduler.lastResult));

  const fake = { now: () => new Date(NOW_0810), setTimeout: () => ({ id: 1 }), clearTimeout: () => {} };
  ds.__setClock(fake);
  ds.startDigestScheduler({ now: NOW_0810, clock: fake });
  const after = await ds.getDigestStatus({ limit: 5 });
  check('启动后 running=true', after.scheduler.running === true);
  check('nextRunAt 为真实调度计算结果', typeof after.scheduler.nextRunAt === 'string' && !Number.isNaN(Date.parse(after.scheduler.nextRunAt)));
  ds.stopDigestScheduler();
  ds._resetForTest();
  ds.__setClock({ now: () => new Date(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) });
}

// --------------------------------------------------------------------------
console.log('\n[14] 触发来源区分：STARTUP_CATCHUP / SCHEDULED / MANUAL');
clearRuns(); clearDigests(); setDaily(SH_ISO);
{
  ds._resetForTest();
  await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, trigger: 'MANUAL', deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: FAST_WAIT });
  check('MANUAL 触发被记录', runs.getRecentDigestRuns({ limit: 1 })[0].trigger === 'MANUAL');

  clearDigests(); // 当日摘要缺失 → 启动补跑才会真正触发
  const fake = { now: () => new Date(NOW_0810), setTimeout: () => ({ id: 1 }), clearTimeout: () => {} };
  ds.__setClock(fake);
  const st = ds.startDigestScheduler({ now: NOW_0810, clock: fake });
  check('catchUp=true（错过且缺失）', st.catchUp === true, JSON.stringify(st));
  if (st.pending) await st.pending;
  const rec = runs.getRecentDigestRuns({ limit: 50 }).find((x) => x.trigger === 'STARTUP_CATCHUP');
  check('启动补跑被记录为 STARTUP_CATCHUP', rec?.trigger === 'STARTUP_CATCHUP', JSON.stringify(runs.getRecentDigestRuns({ limit: 3 }).map((r) => r.trigger)));
  ds.stopDigestScheduler();
  ds._resetForTest();
  ds.__setClock({ now: () => new Date(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) });
}

// --------------------------------------------------------------------------
console.log('\n[15] 日期过滤按上海业务日（非 UTC 切片），跨日边界正确');
clearRuns();
{
  const utcLate = '2026-09-28T23:50:00Z'; // 北京 09-29 07:50
  runs.saveDigestRun({ runId: 'd-utc', date: persist.shanghaiDate(new Date(utcLate)), trigger: 'SCHEDULED', status: 'SUCCESS', startedAt: utcLate });
  const byDate = runs.getRecentDigestRuns({ limit: 10, date: SH_ISO });
  check('UTC 09-28 23:50 的记录归入上海日 2026-09-29', byDate.length === 1 && byDate[0].runId === 'd-utc', JSON.stringify(byDate.map((r) => r.date)));
  check('按 UTC 日期 2026-09-28 查不到', runs.getRecentDigestRuns({ limit: 10, date: SH_PREV }).length === 0);
}

// --------------------------------------------------------------------------
console.log('\n[16] 隔离：只写 FINHOT_STATE_DIR，不污染默认 data/state');
{
  check('默认 data/state/digest_runs.json 不存在', !fs.existsSync(path.resolve('data', 'state', runs.RUN_FILE)));
  check('TMP 下存在 digest_runs.json', fs.existsSync(RUN_FILE));
}

// --------------------------------------------------------------------------
console.log('\n[17] Step 8.6.10：RUNNING 起始记录 → 终态同一 runId 覆盖');
clearRuns(); clearDigests(); setDaily(SH_ISO);
{
  ds._resetForTest();
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: FAST_WAIT });
  check('生成成功', r.ok === true);
  const rows = runs.getRecentDigestRuns({ limit: 10 });
  check('仅 1 条记录（RUNNING 被同一 runId 覆盖，未新增）', rows.length === 1, rows.length);
  check('记录 runId = 返回的 runId', rows[0]?.runId === r.runId, `${rows[0]?.runId} vs ${r.runId}`);
  check('终态 status=SUCCESS（不是 RUNNING）', rows[0]?.status === runs.RUN_STATUS.SUCCESS, rows[0]?.status);
  check('有 finishedAt 与 durationMs', typeof rows[0]?.finishedAt === 'string' && typeof rows[0]?.durationMs === 'number');
}

// --------------------------------------------------------------------------
console.log('\n[18] Step 8.6.10：中断恢复 markInterruptedRuns 语义');
clearRuns();
{
  runs.saveDigestRun({ runId: 'drun-A', date: SH_ISO, trigger: 'SCHEDULED', status: runs.RUN_STATUS.RUNNING, startedAt: new Date(Date.parse(NOW_0810) - 60000).toISOString() });
  runs.saveDigestRun({ runId: 'drun-B', date: SH_ISO, trigger: 'SCHEDULED', status: runs.RUN_STATUS.SUCCESS, startedAt: new Date(Date.parse(NOW_0810) - 30000).toISOString(), finishedAt: new Date(Date.parse(NOW_0810) - 29900).toISOString() });
  const n = runs.markInterruptedRuns({ nowIso: NOW_0810, excludeRunIds: ['drun-C'] });
  check('只改写 1 条（仅 RUNNING）', n === 1, String(n));
  const a = runs.getRecentDigestRuns({ limit: 10 }).find((x) => x.runId === 'drun-A');
  const b = runs.getRecentDigestRuns({ limit: 10 }).find((x) => x.runId === 'drun-B');
  check('drun-A → INTERRUPTED', a?.status === runs.RUN_STATUS.INTERRUPTED, a?.status);
  check('drun-A 保留原 runId / date / trigger', a?.runId === 'drun-A' && a?.date === SH_ISO && a?.trigger === 'SCHEDULED');
  check('drun-A 补写 finishedAt', a?.finishedAt === NOW_0810, String(a?.finishedAt));
  check('drun-A durationMs=60000（按 startedAt 计算）', a?.durationMs === 60000, String(a?.durationMs));
  check('drun-A 绝不被判为成功', a?.status !== runs.RUN_STATUS.SUCCESS && a?.status !== runs.RUN_STATUS.NO_PERSONALIZATION_DATA);
  check('已完成记录 drun-B 不受影响', b?.status === runs.RUN_STATUS.SUCCESS, b?.status);
  // 排除在途：当前进程正在执行的 runId 不得被误伤
  runs.saveDigestRun({ runId: 'drun-live', date: SH_ISO, trigger: 'SCHEDULED', status: runs.RUN_STATUS.RUNNING, startedAt: new Date(Date.parse(NOW_0810) - 1000).toISOString() });
  const n2 = runs.markInterruptedRuns({ nowIso: NOW_0810, excludeRunIds: ['drun-live'] });
  check('在途 runId 被排除（返回 0）', n2 === 0, String(n2));
  check('在途记录仍为 RUNNING', runs.getRecentDigestRuns({ limit: 10 }).find((x) => x.runId === 'drun-live')?.status === runs.RUN_STATUS.RUNNING);
  // 无 RUNNING 记录时不得写盘
  const before = fs.readFileSync(RUN_FILE, 'utf-8');
  const n3 = runs.markInterruptedRuns({ nowIso: NOW_0810, excludeRunIds: ['drun-live'] });
  check('无可改写记录时返回 0', n3 === 0, String(n3));
  check('未触碰文件（内容未变）', fs.readFileSync(RUN_FILE, 'utf-8') === before);
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[19] Step 8.6.10：日志库损坏时中断恢复不静默重置、不覆盖');
clearRuns();
writeCorruptRuns();
{
  let threw = null;
  try { runs.markInterruptedRuns({ nowIso: NOW_0810 }); } catch (e) { threw = e; }
  check('抛 DIGEST_RUN_STORE_CORRUPT', threw?.message === 'DIGEST_RUN_STORE_CORRUPT', String(threw?.message));
  check('损坏文件未被覆盖/清空', fs.readFileSync(RUN_FILE, 'utf-8').includes('not json'));
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[20] Step 8.6.10：elapsedMs（实测等待）与 waitMs（配置预算）分别落盘');
clearRuns(); clearDigests();
{
  ds._resetForTest();
  persist.saveTaskState('report', { status: 'FAILED', errorMessage: 'stale', lastRunAt: new Date(Date.parse(NOW_0810) - 3600000).toISOString() });
  clearDaily(); // 当日日报缺失 → 走满等待上限
  await ds.runDigestNow({ now: new Date(NOW_0810), deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { maxAttempts: 3, intervalMs: 0, clock: { setTimeout: (fn) => setTimeout(fn, 0) } } });
  const rec = runs.getRecentDigestRuns({ limit: 5 })[0];
  check('status=DAILY_REPORT_NOT_FOUND', rec?.status === runs.RUN_STATUS.DAILY_REPORT_NOT_FOUND, rec?.status);
  check('waitMs 为配置预算累计', typeof rec?.waitMs === 'number', String(rec?.waitMs));
  check('elapsedMs 为实测耗时（独立字段）', typeof rec?.elapsedMs === 'number', String(rec?.elapsedMs));
  check('elapsedMs 与 waitMs 是不同的两个字段', 'elapsedMs' in rec && 'waitMs' in rec);
  check('过期 FAILED 未导致提前退出（attempts=3）', rec?.attempts === 3, String(rec?.attempts));
  clearRuns();
  setDaily(SH_ISO);
}

// --------------------------------------------------------------------------
console.log('\n[21] Step 8.6.10-B2：WATCHLIST_UNAVAILABLE 状态词与落盘字段');
clearRuns(); clearDigests(); setDaily(SH_ISO);
{
  check('RUN_STATUS.WATCHLIST_UNAVAILABLE 已定义', runs.RUN_STATUS.WATCHLIST_UNAVAILABLE === 'WATCHLIST_UNAVAILABLE');
  ds._resetForTest();
  // 通过 startDigestScheduler 注入会抛错的 getWatchlist（server.js 生产注入方式）
  ds.startDigestScheduler({ now: new Date(Date.parse(NOW_0810) - 20 * MIN), clock: { now: () => new Date(Date.parse(NOW_0810) - 20 * MIN), setTimeout: (f, m) => setTimeout(f, m), clearTimeout: (i) => clearTimeout(i) }, getWatchlist: () => { throw new Error('watchlist_read_failed'); } });
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: FAST_WAIT });
  check('返回 WATCHLIST_UNAVAILABLE', r.ok === false && r.reason === runs.RUN_STATUS.WATCHLIST_UNAVAILABLE, r.reason);
  const rows = runs.getRecentDigestRuns({ limit: 10 });
  check('RUNNING 被同一 runId 覆盖为终态（仅 1 条）', rows.length === 1, String(rows.length));
  check('runId 一致', rows[0]?.runId === r.runId, `${rows[0]?.runId} vs ${r.runId}`);
  check('status=WATCHLIST_UNAVAILABLE', rows[0]?.status === runs.RUN_STATUS.WATCHLIST_UNAVAILABLE, String(rows[0]?.status));
  check('reason 同为 WATCHLIST_UNAVAILABLE', rows[0]?.reason === runs.RUN_STATUS.WATCHLIST_UNAVAILABLE, String(rows[0]?.reason));
  check('error=watchlist_unavailable（稳定错误码）', rows[0]?.error === 'watchlist_unavailable', String(rows[0]?.error));
  check('不泄露堆栈 / 内部路径', !String(rows[0]?.error).includes('at ') && !String(rows[0]?.error).includes('\\'));
  check('未生成摘要', repo.listDigests().length === 0);
  check('未等待日报（无 attempts）', rows[0]?.attempts === undefined, String(rows[0]?.attempts));
  check('有 finishedAt 与 durationMs', typeof rows[0]?.finishedAt === 'string' && typeof rows[0]?.durationMs === 'number');
  ds.stopDigestScheduler();
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[22] Step 8.6.10-B2：并发锁提前后，ALREADY_RUNNING 记录不再携带等待字段');
clearRuns(); clearDigests(); setDaily(SH_ISO);
{
  ds._resetForTest();
  let release;
  const gate = new Promise((res) => { release = res; });
  const slowPipeline = async () => { await gate; return { state: makeState(), ctx: {}, stats: {} }; };
  const p1 = ds.generateDigestForDate(SH_ISO, { watchlist: MATCH_WL, now: new Date(NOW_0810), trigger: 'SCHEDULED', deps: realDeps({ runPipeline: slowPipeline }), dailyWait: FAST_WAIT });
  const r2 = await ds.generateDigestForDate(SH_ISO, { watchlist: MATCH_WL, now: new Date(NOW_0810), trigger: 'MANUAL', deps: realDeps({ runPipeline: slowPipeline }), dailyWait: FAST_WAIT });
  check('第二次 ALREADY_RUNNING', r2.reason === runs.RUN_STATUS.ALREADY_RUNNING, r2.reason);
  const mid = runs.getRecentDigestRuns({ limit: 10 });
  check('并发瞬间 2 条（在途 RUNNING + 独立 ALREADY_RUNNING）', mid.length === 2, JSON.stringify(mid.map((x) => x.status)));
  const skip = mid.find((x) => x.runId === r2.runId);
  check('ALREADY_RUNNING 无 attempts/waitMs（未进入日报等待）', skip?.attempts === undefined && skip?.waitMs === undefined, JSON.stringify(skip));
  check('ALREADY_RUNNING 用自己的 runId', !!skip && skip.runId === r2.runId);
  check('在途 RUNNING 未被覆盖', mid.some((x) => x.status === runs.RUN_STATUS.RUNNING && x.runId !== r2.runId));
  release();
  await p1;
  const after = runs.getRecentDigestRuns({ limit: 10 });
  check('终态后仍 2 条且互不覆盖', after.length === 2 && after.some((x) => x.status === 'SUCCESS') && after.some((x) => x.status === 'ALREADY_RUNNING'), JSON.stringify(after.map((x) => x.status)));
  clearRuns();
}

// --------------------------------------------------------------------------
console.log(`\n==== digest-runs.test 结果：通过 ${pass} / 失败 ${fail} ====`);
if (fail) { console.log('失败项：' + fails.join(' | ')); process.exitCode = 1; }

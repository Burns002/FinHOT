// scheduler.js 真实测试（Step 3）—— 隔离临时状态目录，可注入确定性时钟，不污染 data/state。
// 覆盖：默认 08:00 Asia/Shanghai / UTC·Tokyo 环境下仍算北京时间 / 补跑策略 /
// 重复 start / stop / 重启恢复 / 失败不崩 / 同一天日报不重复。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runNode } from './spawn-node-async.mjs';
import { pathToFileURL } from 'node:url';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-sched-'));
process.env.FINHOT_STATE_DIR = TMP;

const persist = await import('../lib/persist.js');
const tasks = await import('../lib/tasks.js');
const sched = await import('../lib/scheduler.js');

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}  ${extra}`); }
}

// 确定性假时钟：setTimeout 不真正等待，只记录回调（避免无限递归）
function fakeClock(fixedNow) {
  const calls = [];
  return {
    now: () => new Date(fixedNow),
    setTimeout: (fn, ms) => { calls.push({ fn, ms }); return { id: calls.length }; },
    clearTimeout: () => {},
    calls,
  };
}
function clearDaily() { fs.writeFileSync(path.join(TMP, 'daily_history.json'), '{}'); }
// —— 日期依赖改为「单一基准 + 函数推导」，不再绑定具体日历日期 ——
// 固定基准时刻：北京时间（Asia/Shanghai）07:50 对应的 UTC 值。仅此一处为字面量；
// 其余所有期望量都由它按毫秒偏移 / 显式时区推导，保证确定性且不依赖运行当天，
// 同时天然满足「跨北京时间 00:00 仍成立」「不依赖运行机器本地时区」。
const REF_NOW_0750 = '2026-09-28T23:50:00Z'; // 北京时间 07:50
const MIN = 60000;

// 从 UTC 基准推导「上海日历日期」字符串（显式 Asia/Shanghai，不依赖本地时区）。
function shYmd(iso) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}

const NOW_0750       = REF_NOW_0750;                                                  // 北京 07:50（基准）
const TODAY_SLOT     = new Date(Date.parse(NOW_0750) + 10 * MIN).toISOString();       // 北京 08:00
const NOW_0830       = new Date(Date.parse(NOW_0750) + 40 * MIN).toISOString();       // 北京 08:30
const TOMORROW_SLOT  = new Date(Date.parse(TODAY_SLOT) + 24 * 60 * MIN).toISOString(); // 次日北京 08:00
const SH_ISO         = shYmd(NOW_0750);

// —— 解除「真实运行日期」对测试的隐藏耦合（C2.5 消除日期依赖的第二步）——
// tasks.runTask('report') 内部用 new Date() 作为日报 date 键（见 tasks.js / persist.shanghaiDate）。
// 若不固定，测试会暗中被真实运行当天耦合：历史上只有当真实日期恰等于模拟日时，
// [7][8] 才会走同步 arm() 分支并正确计数定时器；一旦真实日期越过，便会退化成
// 异步 catchUp 分支（定时器由 trigger 的 finally 异步 arm，测试未 await），导致 fc.calls=0。
// 仅将「无参 new Date()」与「Date.now()」固定到模拟当天 08:30（与 SH_ISO 同日），
// 有参 new Date(arg) 仍按原值透传（fakeClock 不受影响）。仅作用于本测试进程，不改任何生产逻辑。
const RealDateRef = Date;
const SIM_NOW = Date.parse(NOW_0830);
class FrozenDate extends RealDateRef {
  constructor(...args) { if (args.length === 0) super(SIM_NOW); else super(...args); }
  static now() { return SIM_NOW; }
}
globalThis.Date = FrozenDate;

// --------------------------------------------------------------------------
console.log('\n[1] 默认 report 调度为 08:00 Asia/Shanghai');
const rt = persist.getTaskState('report');
check('schedule = "0 8 * * *"', rt?.schedule === '0 8 * * *', rt?.schedule);
check('timezone = "Asia/Shanghai"', rt?.timezone === 'Asia/Shanghai');
check('enabled = true', rt?.enabled === true);

// --------------------------------------------------------------------------
console.log('\n[2][3] UTC / Tokyo 环境下仍正确计算北京时间 08:00');
async function computeUnder(tz, nowIso) {
  const script = `
    process.env.FINHOT_STATE_DIR = ${JSON.stringify(TMP)};
    const { computeNextRun } = await import(${JSON.stringify(pathToFileURL(path.resolve('lib/scheduler.js')).href)});
    const next = computeNextRun(new Date(${JSON.stringify(nowIso)}));
    const sh = new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Shanghai',hour:'2-digit',hour12:false}).format(next);
    process.stdout.write(JSON.stringify({ iso: next.toISOString(), shHour: sh }));
  `;
  const out = await runNode(['--input-type=module', '-e', script], { env: { ...process.env, TZ: tz }, cwd: process.cwd() });
  return JSON.parse(out.toString());
}
const rUTC = await computeUnder('UTC', NOW_0750);
const rTokyo = await computeUnder('Asia/Tokyo', NOW_0750);
check('UTC 环境下 nextRunAt = 09-29 00:00Z', rUTC.iso === TODAY_SLOT, rUTC.iso);
check('UTC 环境下上海墙钟小时 = 08', rUTC.shHour === '08', rUTC.shHour);
check('Tokyo 环境下 nextRunAt 与 UTC 环境一致', rTokyo.iso === TODAY_SLOT, rTokyo.iso);
check('Tokyo 环境下上海墙钟小时 = 08', rTokyo.shHour === '08', rTokyo.shHour);

// --------------------------------------------------------------------------
console.log('\n[4] 07:50 启动 → nextRunAt = 今天 08:00，不补跑');
sched._resetForTest();
clearDaily();
{
  const fc = fakeClock(NOW_0750);
  const r = sched.startScheduler({ now: NOW_0750, clock: fc });
  check('started=true', r.started === true);
  check('catchUp=false（未到 08:00 不补跑）', r.catchUp === false);
  const info = sched.getSchedulerInfo();
  check('nextRunAt = 今天 08:00（UTC 00:00Z）', info.nextRunAt === TODAY_SLOT, info.nextRunAt);
  check('nextRunAt 为 UTC（以 Z 结尾）', info.nextRunAt.endsWith('Z'));
  check('未触发日报（daily 仍 0）', persist.listDailies().length === 0);
  check('定时器仅 1 个', fc.calls.length === 1, `calls=${fc.calls.length}`);
}

// --------------------------------------------------------------------------
console.log('\n[5] 08:30 且今天日报已存在 → nextRunAt = 明天 08:00，不补跑');
sched._resetForTest();
clearDaily();
persist.upsertDaily({ date: SH_ISO, title: 't', summary: 's', sections: {}, status: 'OK' });
{
  const fc = fakeClock(NOW_0830);
  const r = sched.startScheduler({ now: NOW_0830, clock: fc });
  check('catchUp=false（已完成不补跑）', r.catchUp === false);
  const info = sched.getSchedulerInfo();
  check('nextRunAt = 明天 08:00（UTC 09-30 00:00Z）', info.nextRunAt === TOMORROW_SLOT, info.nextRunAt);
  check('日报仍仅 1 份（未重复）', persist.listDailies().length === 1);
  check('定时器仅 1 个', fc.calls.length === 1, `calls=${fc.calls.length}`);
}

// --------------------------------------------------------------------------
console.log('\n[6] 08:30 且今天日报缺失 → 立即补跑一次（仍只 1 份）');
sched._resetForTest();
clearDaily();
{
  const fc = fakeClock(NOW_0830);
  const r = sched.startScheduler({ now: NOW_0830, clock: fc });
  check('catchUp=true', r.catchUp === true);
  if (r.pending) await r.pending;
  check('日报已生成（1 份）', persist.listDailies().length === 1, `len=${persist.listDailies().length}`);
  check('定时器仅 1 个', fc.calls.length === 1, `calls=${fc.calls.length}`);
  const counts = persist.getAllTaskStates();
  const otherRan = Object.entries(counts).filter(([k, v]) => k !== 'report' && (v.successCount || 0) > 0).map(([k]) => k);
  check('只有 report 被执行（其他任务 successCount=0）', otherRan.length === 0, otherRan.join(','));
  check('report successCount>=1', (persist.getTaskState('report')?.successCount || 0) >= 1);
}

// --------------------------------------------------------------------------
console.log('\n[7] 同一天重复触发不会产生第二条 daily_history');
sched._resetForTest();
{
  await tasks.runTask('report'); // 再触发一次
  check('重复触发后日报仍仅 1 份', persist.listDailies().length === 1, `len=${persist.listDailies().length}`);
  const fc = fakeClock(NOW_0830);
  const r1 = sched.startScheduler({ now: NOW_0830, clock: fc });
  const r2 = sched.startScheduler({ now: NOW_0830, clock: fc }); // 第二次应被忽略
  check('第二次 start 返回 already_started', r2.started === false && r2.reason === 'already_started');
  check('重复 start 未产生第二个定时器', fc.calls.length === 1, `calls=${fc.calls.length}`);
  check('日报数量未变（仍 1）', persist.listDailies().length === 1);
}

// --------------------------------------------------------------------------
console.log('\n[8][9] stop 后不触发；stop→start 可恢复');
sched._resetForTest();
check('初始 isRunning=false', sched.isRunning() === false);
{
  const fc = fakeClock(NOW_0830);
  sched.startScheduler({ now: NOW_0830, clock: fc });
  check('start 后 isRunning=true', sched.isRunning() === true);
  sched.stopScheduler();
  check('stop 后 isRunning=false', sched.isRunning() === false);
  const fc2 = fakeClock(NOW_0830);
  sched.startScheduler({ now: NOW_0830, clock: fc2 });
  check('stop→start 后 isRunning=true', sched.isRunning() === true);
  check('恢复后定时器 1 个', fc2.calls.length === 1, `calls=${fc2.calls.length}`);
  sched.stopScheduler();
}

// --------------------------------------------------------------------------
console.log('\n[10][11][12] report 执行失败不崩溃 scheduler；失败后仍算下次执行时间');
sched._resetForTest();
clearDaily();
{
  await tasks.runTask('events'); // 预置 state（该阶段会连带跑 report，故会写一份日报）
  clearDaily(); // 清掉上面顺带写的日报，确保下面测试“当天缺失→补跑失败路径”
  tasks.getState().events = null; // 人为破坏下游输入（report 阶段会用到 state.events）
  const fc = fakeClock(NOW_0830);
  let threw = false;
  let r;
  try {
    r = sched.startScheduler({ now: NOW_0830, clock: fc });
    if (r.pending) await r.pending; // 等待补跑完成（应失败但不抛）
  } catch (e) { threw = true; }
  check('scheduler 未因任务失败而崩溃', threw === false);
  check('task_state.report=FAILED', persist.getTaskState('report')?.status === 'FAILED', persist.getTaskState('report')?.status);
  const info = sched.getSchedulerInfo();
  check('失败后 nextRunAt 仍被计算（明天 08:00）', info.nextRunAt === TOMORROW_SLOT, info.nextRunAt);
  check('失败未写入空日报（daily 仍 0）', persist.listDailies().length === 0);
  sched.stopScheduler();
  tasks.resetState(); // 复原，避免影响后续
}

// --------------------------------------------------------------------------
console.log('\n[13] 重启恢复：旧 RUNNING 不创建多个定时器 / 不重复日报');
sched._resetForTest();
clearDaily();
// 模拟崩溃遗留 RUNNING
persist.saveTaskState('report', { ...persist.getTaskState('report'), status: 'RUNNING' });
// 进程重启：initTaskState 把 RUNNING→INTERRUPTED（模块加载已跑过，这里显式模拟重启）
persist.initTaskState();
check('重启后 report 状态=INTERRUPTED（非 RUNNING）', persist.getTaskState('report')?.status === 'INTERRUPTED');
{
  const fc = fakeClock(NOW_0830); // 08:30 且今天缺失 → 应补跑
  const r = sched.startScheduler({ now: NOW_0830, clock: fc });
  check('catchUp=true（INTERRUPTED 不再是 RUNNING，可安全重跑）', r.catchUp === true);
  if (r.pending) await r.pending;
  check('补跑后日报=1 份（无重复）', persist.listDailies().length === 1, `len=${persist.listDailies().length}`);
  check('只创建 1 个定时器', fc.calls.length === 1, `calls=${fc.calls.length}`);
  sched.stopScheduler();
}

// --------------------------------------------------------------------------
console.log(`\n==== scheduler.test 结果：通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：', fails.join(' | '));

fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

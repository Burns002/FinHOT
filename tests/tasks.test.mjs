// tasks.js 真实测试（Step 2）—— 隔离临时状态目录，不污染 data/state。
// 重点验证：1) 重跑 score 不重采集  2) 日报 date 幂等不重复  3) 单进程锁  4) 失败降级不写空日报  5) 失败后恢复。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-tasks-'));
process.env.FINHOT_STATE_DIR = TMP;

const persist = await import('../lib/persist.js');
const tasks = await import('../lib/tasks.js');

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}  ${extra}`); }
}

// --------------------------------------------------------------------------
console.log('\n[t1] pipeline 组合任务跑通');
const r1 = await tasks.runTask('pipeline');
check('pipeline ok', r1.ok === true, JSON.stringify(r1));
const s1 = tasks.getState();
check('events 已生成 (>0)', (s1.events?.length || 0) > 0, `events=${s1.events?.length}`);
check('selected 已生成 (>0)', (s1.selected?.length || 0) > 0, `selected=${s1.selected?.length}`);
check('dailyDate 已设置', !!s1.dailyDate, s1.dailyDate);
check('daily_history 仅 1 条', persist.listDailies().length === 1, `len=${persist.listDailies().length}`);
check('task_state.pipeline=SUCCESS', persist.getTaskState('pipeline')?.status === 'SUCCESS');
check('pipeline successCount=1', persist.getTaskState('pipeline')?.successCount === 1);

// --------------------------------------------------------------------------
console.log('\n[t2] 只重跑 score：不得重新采集（rawArticles 引用不变 + 日报仍 1 条）');
const rawBefore = tasks.getState().rawArticles;
const r2 = await tasks.runTask('score');
check('score ok', r2.ok === true, JSON.stringify(r2));
const s2 = tasks.getState();
check('rawArticles 同一引用（未重采集）', s2.rawArticles === rawBefore, '引用已变 => ingest 被重跑');
check('daily_history 仍 1 条（幂等）', persist.listDailies().length === 1);
check('task_state.score=SUCCESS', persist.getTaskState('score')?.status === 'SUCCESS');
check('score 后 events 重新计算（数量不变但有值）', (s2.events?.length || 0) > 0);

// --------------------------------------------------------------------------
console.log('\n[t3] report 重复运行：同一天仍只有 1 份正式日报');
const before = persist.listDailies()[0];
const r3a = await tasks.runTask('report');
const r3b = await tasks.runTask('report');
check('report 连续两次均 ok', r3a.ok && r3b.ok);
check('daily_history 仍 1 条', persist.listDailies().length === 1);
const after = persist.listDailies()[0];
check('覆盖写更新 updatedAt', after.updatedAt >= before.updatedAt, `${before.updatedAt} -> ${after.updatedAt}`);
check('覆盖写保留首次 createdAt', after.createdAt === before.createdAt);

// --------------------------------------------------------------------------
console.log('\n[t4] 单进程锁：RUNNING 中重入被跳过');
persist.saveTaskState('events', { ...persist.getTaskState('events'), status: 'RUNNING' });
const r4 = await tasks.runTask('events');
check('RUNNING 重入被跳过', r4.ok === false && r4.skipped === true, JSON.stringify(r4));
persist.saveTaskState('events', { ...persist.getTaskState('events'), status: 'IDLE' }); // 复位，便于后续

// --------------------------------------------------------------------------
console.log('\n[t5] 失败降级：events=null 时 report 失败，且不写空日报');
const sc = tasks.getState();
const realEvents = sc.events;
sc.events = null; // 人为破坏下游输入
const lenBeforeFail = persist.listDailies().length;
const r5 = await tasks.runTask('report');
check('report 失败 ok=false', r5.ok === false, JSON.stringify(r5));
check('task_state.report=FAILED', persist.getTaskState('report')?.status === 'FAILED');
check('未写入新日报（数量不变）', persist.listDailies().length === lenBeforeFail);
check('run_log 有 FAILED 记录', persist.getRunLog({ status: 'FAILED', task: 'report' }).length >= 1);

// --------------------------------------------------------------------------
console.log('\n[t6] 失败后恢复：重算 events 再 report 成功');
sc.events = realEvents; // 还原
const r6a = await tasks.runTask('events');
check('events 重算 ok', r6a.ok === true);
const r6b = await tasks.runTask('report');
check('report 恢复成功', r6b.ok === true, JSON.stringify(r6b));
check('日报存在且仍仅 1 条', persist.listDailies().length === 1);
check('task_state.report 回到 SUCCESS', persist.getTaskState('report')?.status === 'SUCCESS');

// --------------------------------------------------------------------------
console.log('\n[t7] 独立调用中间阶段（首跑自动构建上游，仅采集一次）');
tasks.resetState();
const r7 = await tasks.runTask('events'); // 首次无缓存，应自动 ingest→...→events
check('events 独立首跑成功', r7.ok === true, JSON.stringify(r7));
check('首跑后 selected/events 均有值', (tasks.getState().events?.length || 0) > 0 && (tasks.getState().selected?.length || 0) > 0);

// --------------------------------------------------------------------------
console.log(`\n==== tasks.test 结果：通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：', fails.join(' | '));

fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

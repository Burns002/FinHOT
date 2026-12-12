// tasks.js 日报日期语义测试（Step 8.6.2）—— 隔离临时状态目录，不污染 data/state。
// 重点验证：长驻进程下，runTask('report') 复用缓存 currentState 时，日报业务日期
// 必须基于「本次 report 执行时间」重新计算，绝不能沿用上一次 pipeline 的 state.now（错挂到前一天）。
//
// 时间注入：复用 scheduler.test.mjs 既有的 FrozenDate 模式（无参 new Date() 返回 SIM，
// 有参 new Date(arg) 透传；不修改生产时区 / 不引入新时间库）。SIM 可在用例间重新赋值，
// 以模拟「pipeline 在某天、report 在跨天后」的时钟推进。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-tasks-date-'));
process.env.FINHOT_STATE_DIR = TMP;

const persist = await import('../lib/persist.js');
const tasks = await import('../lib/tasks.js');

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}  ${extra}`); }
}

// —— 确定性假时钟：可重新指向，模拟跨日推进 ——
const RealDateRef = Date;
let SIM = Date.now(); // 默认指向真实此刻（避免影响 import 阶段其他逻辑）
class FrozenDate extends RealDateRef {
  constructor(...args) { if (args.length === 0) super(SIM); else super(...args); }
  static now() { return SIM; }
}
globalThis.Date = FrozenDate;
function setNow(iso) { SIM = Date.parse(iso); }

// 上海日历日（显式 timeZone，与 persist.shanghaiDate 一致；仅用于断言可读化 / 期望推导）
function shYmd(iso) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}
// 与 persist.shanghaiDate 完全对齐的纯函数，用来预测「给定 UTC 瞬间 → 上海日报键」
function expectedShanghaiKey(iso) { return shYmd(iso); }

function clearDailies() { fs.writeFileSync(path.join(TMP, 'daily_history.json'), '{}'); }
function dailyKeys() { return persist.listDailies().map((d) => d.date).sort(); }
function getDaily(k) { return persist.getDaily(k); }

// 关键时间锚点（北京时间，与审计描述一致）：
const PIPELINE_T = '2026-10-07T15:59:00Z'; // 北京 2026-10-07 23:59（pipeline 执行时刻）
const REPORT_T   = '2026-10-08T00:00:00Z'; // 北京 2026-10-08 08:00（report 执行时刻）
const KEY_1007 = expectedShanghaiKey(PIPELINE_T); // 期望 '2026-10-07'
const KEY_1008 = expectedShanghaiKey(REPORT_T);   // 期望 '2026-10-08'
check('锚点推导：PIPELINE_T → 2026-10-07', KEY_1007 === '2026-10-07', KEY_1007);
check('锚点推导：REPORT_T → 2026-10-08', KEY_1008 === '2026-10-08', KEY_1008);

// --------------------------------------------------------------------------
console.log('\n[Case 1] 同一天：Pipeline(10-07) + Report(10-07) → daily key = 2026-10-07');
clearDailies();
tasks.resetState();
setNow(PIPELINE_T);
await tasks.runTask('pipeline');           // 内部 report 阶段：state.now = 10-07
setNow(PIPELINE_T);
await tasks.runTask('report');             // 复用缓存态，report 按自身执行时间(10-07)算日期
{
  const keys = dailyKeys();
  check('日报仅 1 份', keys.length === 1, `keys=${keys}`);
  check('daily key = 2026-10-07', keys[0] === KEY_1007, `keys=${keys}`);
}

// --------------------------------------------------------------------------
console.log('\n[Case 2] 跨日长驻进程：Pipeline(10-07 23:59) → Report(10-08 08:00)');
console.log('  说明：pipeline 在 10-07 真实生成了 10-07 日报（合法）；scheduler 的 report 在 10-08 必须按自身执行时间生成 10-08 日报，绝不能沿用缓存的 10-07。');
clearDailies();
// 不 resetState：直接复用上面 pipeline 写入的缓存 currentState（长驻进程真实场景）
setNow(REPORT_T);
await tasks.runTask('report');             // 复用缓存：上游 _done 已满足 → 不重跑 ingest；report 刷新 state.now
{
  const rec1008 = getDaily(KEY_1008);
  const rec1007 = getDaily(KEY_1007);
  check('report 在 10-08 执行 → 生成 2026-10-08 日报（修复核心：旧实现会误写为 10-07）', !!rec1008 && rec1008.date === KEY_1008, `1008=${rec1008?.date}`);
  check('report 生成的日报键 = 自身执行日（绝不沿用 pipeline 的 10-07）', rec1008?.date === KEY_1008 && rec1008?.date !== KEY_1007);
  check('10-07 日报（若存在）日期诚实标注为 10-07（来自 pipeline，非错挂）', !rec1007 || rec1007.date === KEY_1007, `1007=${rec1007?.date}`);
  check('report 写入记录的 generatedAt 反映 10-08 执行时间', (rec1008?.sections?.generatedAt || '').startsWith('2026-10-08'), rec1008?.sections?.generatedAt);
}

// --------------------------------------------------------------------------
console.log('\n[Case 3] 连续两天 report：Day1(10-07) + Day2(10-08) → 两份日报分别存在');
clearDailies();
tasks.resetState();
setNow(PIPELINE_T);
await tasks.runTask('report');             // Day1：自动构建上游（ingest 在 10-07）
setNow(REPORT_T);
await tasks.runTask('report');             // Day2：复用缓存，刷新 state.now 到 10-08
{
  const keys = dailyKeys();
  check('日报共 2 份', keys.length === 2, `keys=${keys}`);
  check('包含 2026-10-07', keys.includes(KEY_1007), `keys=${keys}`);
  check('包含 2026-10-08', keys.includes(KEY_1008), `keys=${keys}`);
  check('每份日报的 date 与键一致（无错挂）', getDaily(KEY_1007).date === KEY_1007 && getDaily(KEY_1008).date === KEY_1008);
}

// --------------------------------------------------------------------------
console.log('\n[Case 4] 重复执行同一天 report：10-08 → 10-08 → 仅 1 份（不产生第二个 key）');
clearDailies();
tasks.resetState();
setNow(REPORT_T);
await tasks.runTask('report');
setNow(REPORT_T);
await tasks.runTask('report');
{
  const keys = dailyKeys();
  check('日报仅 1 份', keys.length === 1, `keys=${keys}`);
  check('daily key = 2026-10-08', keys[0] === KEY_1008, `keys=${keys}`);
}

// --------------------------------------------------------------------------
console.log('\n[Case 5] Pipeline 与 Report 互不污染：各自按自身执行时间算日期');
clearDailies();
tasks.resetState();
setNow(PIPELINE_T);
await tasks.runTask('pipeline');           // pipeline 自身 report 阶段写 10-07
setNow(REPORT_T);
await tasks.runTask('report');             // report 独立按 10-08 重算（不读取 pipeline 的 state.now）
{
  const rec1008 = getDaily(KEY_1008);
  const rec1007 = getDaily(KEY_1007);
  check('pipeline 生成的日报 date = 2026-10-07（自身执行时间）', rec1007?.date === KEY_1007, rec1007?.date);
  check('report 生成的日报 date = 2026-10-08（自身执行时间）', rec1008?.date === KEY_1008, rec1008?.date);
  check('二者日期互不污染', rec1007?.date === KEY_1007 && rec1008?.date === KEY_1008);
  check('report 未把自身日报错挂到 pipeline 的 10-07', rec1008?.date !== KEY_1007);
}

// --------------------------------------------------------------------------
console.log(`\n==== tasks-date-semantics.test 结果：通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：', fails.join(' | '));

fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

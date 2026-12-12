// persist.js 测试（Step 1）—— 在隔离临时目录运行，不污染 data/state。
// 覆盖：默认任务、单进程锁、日报幂等、RUNNING→INTERRUPTED 重启恢复、run_log 筛选。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { runNode } from './spawn-node-async.mjs';
import { fileURLToPath } from 'node:url';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-state-'));
process.env.FINHOT_STATE_DIR = TMP;

const p = await import('../lib/persist.js');
const { STATUS, TASK_NAMES } = p;

let passed = 0;
function ok(name, cond) {
  assert.ok(cond, name);
  console.log('  ✓', name);
  passed++;
}

console.log('persist.test — Step 1');

// 1) 初始化产出 8 个默认任务，全部 IDLE
let st = p.initTaskState();
ok('init 产出 8 个细粒度任务', TASK_NAMES.every((n) => st[n]) && Object.keys(st).length === 8);
ok('默认状态均为 IDLE', TASK_NAMES.every((n) => st[n].status === STATUS.IDLE));
ok('report 默认排程 08:00 Asia/Shanghai', st.report.schedule === '0 8 * * *' && st.report.timezone === 'Asia/Shanghai');

// 2) 单进程锁：第一次取到，第二次被拒（不并发）
ok('acquireLock 首次成功', p.acquireLock('score') === true);
ok('acquireLock 重入被拒', p.acquireLock('score') === false);
ok('锁内状态为 RUNNING', p.getTaskState('score').status === STATUS.RUNNING);
p.finishTask('score', { status: STATUS.SUCCESS, duration: 120 });
ok('结束后回到 SUCCESS 且计数+1', p.getTaskState('score').status === STATUS.SUCCESS && p.getTaskState('score').successCount === 1);

// 3) 日报幂等：同日覆盖不新增，不产生 daily1/2/3
p.upsertDaily({ date: '2026-09-29', title: 'A', summary: 's', sections: { top: [] }, status: 'OK' });
p.upsertDaily({ date: '2026-09-29', title: 'A-重跑', summary: 's2', sections: { top: [] }, status: 'OK' });
p.upsertDaily({ date: '2026-09-30', title: 'B', summary: 's', sections: { top: [] }, status: 'OK' });
const dailies = p.listDailies();
ok('同日重跑仅 1 条（覆盖写）', dailies.filter((d) => d.date === '2026-09-29').length === 1);
ok('不同日各 1 条，共 2 条', dailies.length === 2);
ok('重跑后标题被更新为最新', p.getDaily('2026-09-29').title === 'A-重跑');
ok('createdAt 保留首跑时间', !!p.getDaily('2026-09-29').createdAt && !!p.getDaily('2026-09-29').updatedAt);

// 4) 重启恢复（修正 #3）：RUNNING → 重启 → INTERRUPTED，且不产生第二份日报
p.acquireLock('report'); // 模拟 08:00 日报开始
ok('崩溃前 report 为 RUNNING', p.getTaskState('report').status === STATUS.RUNNING);
// 模拟进程崩溃后重新 init（重新从磁盘加载）
const recovered = p.initTaskState();
ok('重启后 RUNNING 变为 INTERRUPTED', recovered.report.status === STATUS.INTERRUPTED);
ok('重启不新增日报（仍仅 2 条）', p.listDailies().length === 2);
ok('INTERRUPTED 带中断时间戳', !!recovered.report.lastInterruptedAt);

// 5) run_log 追加与按状态/任务筛选
p.appendRunLog({ taskId: 'report', taskName: 'report', status: 'SUCCESS', processedCount: 10, successCount: 10 });
p.appendRunLog({ taskId: 'report', taskName: 'report', status: 'FAILED', errorMessage: 'boom' });
const all = p.getRunLog();
ok('run_log 追加 2 条', all.length === 2);
ok('按 status=FAILED 筛选', p.getRunLog({ status: 'FAILED' }).length === 1 && p.getRunLog({ status: 'FAILED' })[0].errorMessage === 'boom');
ok('按 task=report 筛选', p.getRunLog({ task: 'report' }).length === 2);

console.log(`\n全部通过：${passed} 项`);

// ---------------------------------------------------------------------------
// Step 3.5：shanghaiDate 时区无关性测试（修复 Step 3 发现的本地时区依赖 bug）
// 目标：无论进程 TZ 是 UTC/Tokyo/New_York/Shanghai，同一 UTC 瞬间都返回同一上海日历日。
// ---------------------------------------------------------------------------
// Step 8.5.20：跨时区子进程探测由同步 execFileSync 改为异步 runNode，
// 规避本机 execFileSync/spawnSync 固定返回 EBUSY（errno -4082）的环境问题；
// 探针脚本、env、cwd 与断言完全不变。
await (async () => {
  console.log('\npersist.test — Step 3.5 时区无关性（shanghaiDate）');

  // 探针模块：在子进程（不同 TZ）中导入 persist，对一批 UTC 瞬间计算上海日历日。
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const persistAbs = path.join(testDir, '..', 'lib', 'persist.js');
  const probeSrc = `import * as p from ${JSON.stringify('file://' + persistAbs)};
const cases = JSON.parse(process.env.CASES);
const out = cases.map((iso) => [iso, p.shanghaiDate(new Date(iso))]);
console.log(JSON.stringify(out));`;
  const probeFile = path.join(TMP, 'tzprobe.mjs');
  fs.writeFileSync(probeFile, probeSrc);

  // 期望结果：上海日历日 = UTC 瞬间 + 8h（北京时间）后的日期
  const EXPECT = {
    '2026-09-28T23:50:00Z': '2026-09-29', // 北京 09-29 07:50（头条示例，旧实现在 +8 下错成 09-28）
    '2026-09-28T15:59:59Z': '2026-09-28', // 北京 09-28 23:59:59（上海 00:00 前）
    '2026-09-28T16:00:00Z': '2026-09-29', // 北京 09-29 00:00:00（上海 00:00 边界）
    '2026-09-29T00:00:00Z': '2026-09-29', // 北京 09-29 08:00
    '2026-09-29T07:59:59Z': '2026-09-29', // 北京 09-29 15:59:59（上海 07:59:59）
    '2026-09-29T15:59:59Z': '2026-09-29', // 北京 09-29 23:59:59（上海 23:59:59）
    '2026-09-29T16:00:00Z': '2026-09-30', // 北京 09-30 00:00:00（跨日）
  };
  const CASES = Object.keys(EXPECT);

  const TZ_ENVS = ['UTC', 'Asia/Tokyo', 'America/New_York', 'Asia/Shanghai'];
  const resultsByTz = {};
  for (const tz of TZ_ENVS) {
    const out = await runNode([probeFile], {
      env: { ...process.env, TZ: tz, CASES: JSON.stringify(CASES), FINHOT_STATE_DIR: path.join(TMP, 'tz-' + tz.replace(/\//g, '_')) },
    });
    const map = Object.fromEntries(JSON.parse(out));
    resultsByTz[tz] = map;
    for (const iso of CASES) {
      ok(`TZ=${tz}: ${iso} → ${EXPECT[iso]}`, map[iso] === EXPECT[iso]);
    }
  }
  // 跨时区一致性：同一 UTC 瞬间在所有环境下必须得到完全相同日期
  for (const iso of CASES) {
    const vals = TZ_ENVS.map((tz) => resultsByTz[tz][iso]);
    ok(`跨时区一致：${iso}（${TZ_ENVS.join('/')} 结果相同）`, new Set(vals).size === 1 && vals[0] === EXPECT[iso]);
  }
  // 修复后，进程本地时区为 Shanghai 时，凌晨瞬间不再回退一天（直接验证，不等离子进程）
  ok('直接：TZ=Asia/Shanghai 时 2026-09-28T23:50:00Z → 2026-09-29', p.shanghaiDate(new Date('2026-09-28T23:50:00Z')) === '2026-09-29');

  fs.rmSync(TMP, { recursive: true, force: true });
})();

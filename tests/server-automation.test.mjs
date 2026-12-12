// server-automation.test.mjs（Step 4）—— 验证 server.js 已把 persist / scheduler / tasks
// 正确接线为“自动化管理 API”，且不牵连任何未来功能（notification/market/digest/watchlist/
// AI budget/alerts/PostgreSQL/pg-boss）。使用隔离临时状态目录 + 临时端口，不污染 data/state。
//
// 覆盖：
//   GET  /api/admin/automation            → scheduler 状态 + 全部 task 状态（启动前 running=false）
//   POST /api/admin/automation/start       → 启动 scheduler
//   POST /api/admin/automation/stop         → 停止 scheduler
//   POST /api/admin/automation/run/report   → 手动触发 runTask('report')
//   GET  /api/admin/automation/runs        → 运行日志（含过滤）
//   GET  /api/admin/automation/daily       → 日报历史（按 date 幂等）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-srv-'));
process.env.FINHOT_STATE_DIR = TMP;

const persist = await import('../lib/persist.js');
const app = await import('../server.js'); // isMain=false，不会自动 listen/rebuild

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}  ${extra}`); }
}

// 预置“今天日报已存在”，使 startScheduler 不会在测试中触发补跑（保持确定性、避免真实管线常驻）。
const today = persist.shanghaiDate(new Date());
persist.upsertDaily({ date: today, title: 't', summary: 's', sections: {}, status: 'OK' });

// 在临时端口上启动 server（复用其 requestListener；自动化路由不依赖 CACHE）。
await new Promise((r) => app.server.listen(0, r));
const PORT = app.server.address().port;

function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const r = http.request({
      method, hostname: '127.0.0.1', port: PORT, path: p,
      headers: { 'Content-Type': 'application/json' },
    }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        let json = null; try { json = JSON.parse(d); } catch {}
        resolve({ status: res.statusCode, json });
      });
    });
    r.on('error', reject);
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}

// --------------------------------------------------------------------------
console.log('\n[1] 启动前：scheduler 未运行，task 状态齐全');
{
  const r = await req('GET', '/api/admin/automation');
  check('GET automation 返回 200', r.status === 200, r.status);
  check('scheduler.running=false（未启动）', r.json.scheduler?.running === false);
  const taskNames = Object.keys(r.json.tasks || {});
  check('返回全部 8 个 task 状态', taskNames.length === 8, taskNames.length);
  check('task.report 默认 08:00 Asia/Shanghai', r.json.tasks?.report?.schedule === '0 8 * * *');
  check('task.report.enabled=true', r.json.tasks?.report?.enabled === true);
}

// --------------------------------------------------------------------------
console.log('\n[2] POST start → scheduler 运行，nextRunAt 为 UTC 且未来');
{
  const r = await req('POST', '/api/admin/automation/start');
  check('start 返回 200', r.status === 200, r.status);
  check('start 后 running=true', r.json.running === true);
  check('nextRunAt 为 UTC（Z 结尾）', typeof r.json.scheduler?.nextRunAt === 'string' && r.json.scheduler.nextRunAt.endsWith('Z'), r.json.scheduler?.nextRunAt);
  check('nextRunAt 在未来', new Date(r.json.scheduler?.nextRunAt).getTime() > Date.now());
  check('GET 反映 running=true', (await req('GET', '/api/admin/automation')).json.scheduler?.running === true);
}

// --------------------------------------------------------------------------
console.log('\n[3] POST run/report → 触发 runTask(report)，日报按 date 幂等');
let reportOk = null;
{
  const r = await req('POST', '/api/admin/automation/run/report');
  check('run/report 返回 200', r.status === 200, r.status);
  check('result.task=report', r.json.task === 'report');
  check('result 含布尔 ok', typeof r.json.ok === 'boolean');
  reportOk = r.json.ok;
  const dailies = persist.listDailies();
  check('日报仍仅 1 份（date 幂等覆盖）', dailies.length === 1, `len=${dailies.length}`);
  check('日报 date=今天', dailies[0]?.date === today, dailies[0]?.date);
  check('返回当日 daily 摘要', r.json.daily && r.json.daily.date === today);
}

// --------------------------------------------------------------------------
console.log('\n[4] GET runs → 运行日志含 report 记录');
{
  const r = await req('GET', '/api/admin/automation/runs');
  check('runs 返回数组', Array.isArray(r.json));
  check('runs 至少含 1 条 report', r.json.some((x) => x.taskName === 'report'), JSON.stringify(r.json));
  const reportLog = r.json.filter((x) => x.taskName === 'report');
  // 设计上 run_log 会先写一条 RUNNING 起始标记，再写 SUCCESS/FAILED 终态；故检查“存在终态记录”且“最近一条为终态（未卡在 RUNNING）”。
  check('report 运行日志含终态记录（SUCCESS/FAILED）', reportLog.some((x) => ['SUCCESS', 'FAILED'].includes(x.status)), JSON.stringify(reportLog));
  check('report 最近一次运行日志为终态（未卡在 RUNNING）', ['SUCCESS', 'FAILED'].includes(reportLog[reportLog.length - 1].status), JSON.stringify(reportLog));
  // task_state.report 同为终态
  const ts = (await req('GET', '/api/admin/automation')).json.tasks?.report;
  check('task_state.report 为终态', ['SUCCESS', 'FAILED'].includes(ts?.status), ts?.status);
  // 过滤：?task=report
  const rf = await req('GET', '/api/admin/automation/runs?task=report');
  check('?task=report 过滤生效', Array.isArray(rf.json) && rf.json.every((x) => x.taskName === 'report'));
}

// --------------------------------------------------------------------------
console.log('\n[5] GET daily → 日报历史（含 ?date 取单日）');
{
  const r = await req('GET', '/api/admin/automation/daily');
  check('daily 返回数组', Array.isArray(r.json));
  check('daily 含今天', r.json.some((x) => x.date === today));
  const one = await req('GET', `/api/admin/automation/daily?date=${today}`);
  check('?date=今天 返回单日对象', one.json && one.json.date === today, JSON.stringify(one.json));
  const none = await req('GET', '/api/admin/automation/daily?date=2000-01-01');
  check('?date=不存在 返回 null', none.json === null);
}

// --------------------------------------------------------------------------
console.log('\n[6] stop → running=false；stop→start 可恢复');
{
  const r = await req('POST', '/api/admin/automation/stop');
  check('stop 后 running=false', r.json.running === false, r.json.running);
  check('GET 反映 running=false', (await req('GET', '/api/admin/automation')).json.scheduler?.running === false);
  const r2 = await req('POST', '/api/admin/automation/start');
  check('再次 start 后 running=true', r2.json.running === true);
  const r3 = await req('POST', '/api/admin/automation/stop');
  check('再次 stop 后 running=false', r3.json.running === false);
}

// --------------------------------------------------------------------------
console.log('\n[7] 边界：未接线的未来端点不应存在（404）');
{
  const r = await req('GET', '/api/admin/automation/notification');
  check('notification 等未来功能未接线（404）', r.status === 404, r.status);
}

app.server.close();
app.stopAutomation(); // 清理真实定时器
fs.rmSync(TMP, { recursive: true, force: true });

console.log(`\n==== server-automation.test 结果：通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：', fails.join(' | '));
if (!reportOk) console.log('（提示：run/report 返回 ok=false，说明 report 管线本环境未跑通，但接线/日志/幂等已验证）');

process.exit(fail ? 1 : 0);

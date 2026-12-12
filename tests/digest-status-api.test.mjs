// digest-status-api.test.mjs（Step 8.6.8）—— Digest 运行状态 HTTP API 集成测试。
// 隔离：FINHOT_STATE_DIR 临时目录 + 临时端口；不访问外网 / 不调用 AI / 不触发采集 / 不发送通知。
//
// 覆盖：状态查询 / 历史限量 / 非法 limit / 存储损坏返回明确错误（不是空历史）/
//       错误响应不泄露内部路径或堆栈 / API 不触发生成 / 未知端点 404 /
//       生产 Scheduler 注入后端 Watchlist 读取函数（源码断言）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-digestapi-'));
process.env.FINHOT_STATE_DIR = TMP;

const app = await import('../server.js'); // isMain=false，不会自动 listen/rebuild
const runs = await import('../lib/digest/runs.js');

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}  ${extra}`); }
}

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
        resolve({ status: res.statusCode, json, raw: d });
      });
    });
    r.on('error', reject);
    if (body !== undefined) r.write(JSON.stringify(body));
    r.end();
  });
}

const RUN_FILE = path.join(TMP, runs.RUN_FILE);
function clearRuns() { if (fs.existsSync(RUN_FILE)) fs.unlinkSync(RUN_FILE); }
function writeCorrupt() { fs.writeFileSync(RUN_FILE, '{ this is not json'); }
// 错误响应不得泄露内部路径 / 堆栈 / 环境变量
function noLeak(raw) {
  const s = String(raw);
  return !s.includes(TMP) && !s.includes('node_modules') && !/\n\s+at /.test(s) && !s.includes('Error:') && !s.includes('data\\state');
}
function seed(n) {
  const base = Date.parse('2026-09-29T00:10:00Z');
  for (let i = 0; i < n; i++) {
    runs.saveDigestRun({
      runId: `seed-${i}`, date: '2026-09-29', trigger: 'SCHEDULED', status: i % 2 ? 'SUCCESS' : 'NO_PERSONALIZATION_DATA',
      startedAt: new Date(base + i * 1000).toISOString(), finishedAt: new Date(base + i * 1000 + 50).toISOString(),
      durationMs: 50, attempts: 1, digestId: 'personal-digest-2026-09-29', digestStatus: i % 2 ? 'SUCCESS' : 'NO_PERSONALIZATION_DATA',
    });
  }
}

// --------------------------------------------------------------------------
console.log('\n[1] GET /api/admin/digest —— 状态结构完整且语义真实');
clearRuns(); seed(2);
{
  const r = await req('GET', '/api/admin/digest?limit=5');
  check('返回 200', r.status === 200, r.status);
  const j = r.json || {};
  check('含 scheduler 段', !!j.scheduler && typeof j.scheduler === 'object');
  check('scheduler.running 为真实布尔值', typeof j.scheduler.running === 'boolean', String(j.scheduler.running));
  check('含 isRunning（在途锁）', typeof j.scheduler.isRunning === 'boolean');
  check('含 lastResult / lastError / lastTrigger / lastRunId', 'lastResult' in j.scheduler && 'lastError' in j.scheduler && 'lastTrigger' in j.scheduler && 'lastRunId' in j.scheduler);
  check('含 lastRun 与 lastRunSource', 'lastRun' in j && 'lastRunSource' in j);
  check('lastRun 为最近一条记录', j.lastRun?.runId === 'seed-1', j.lastRun?.runId);
  check('含 latestDigest 段', 'latestDigest' in j);
  check('含 store 健康段', !!j.store && j.store.available === true && j.store.corrupt === false);
  check('runs 为数组（可用时）', Array.isArray(j.runs) && j.runs.length === 2, JSON.stringify(j.runs).slice(0, 80));
}

// --------------------------------------------------------------------------
console.log('\n[2] GET /api/admin/digest/runs —— 限量查询');
clearRuns(); seed(25);
{
  const r = await req('GET', '/api/admin/digest/runs?limit=5');
  check('返回 200', r.status === 200);
  check('返回 5 条（限量生效）', r.json.items.length === 5, r.json.items.length);
  check('total 与返回条数一致', r.json.total === 5, r.json.total);
  check('最新在前', r.json.items[0].runId === 'seed-24', r.json.items[0].runId);

  const d = await req('GET', '/api/admin/digest/runs');
  check('不带 limit → 默认 20 条', d.json.items.length === 20, d.json.items.length);
}

// --------------------------------------------------------------------------
console.log('\n[3] 非法 limit：退默认值，不崩溃、不返回全量');
{
  for (const bad of ['0', '-3', 'abc', 'NaN', '']) {
    const r = await req('GET', `/api/admin/digest/runs?limit=${bad}`);
    const n = r.json?.items?.length;
    check(`limit=${bad || '(空)'} → 默认 ${runs.DEFAULT_LIMIT} 条且 200`, r.status === 200 && n === runs.DEFAULT_LIMIT, `${r.status}/${n}`);
  }
  clearRuns(); seed(runs.MAX_LIMIT + 25); // 先造够数据，才能真正验证硬上限
  const big = await req('GET', `/api/admin/digest/runs?limit=9999`);
  check(`超大 limit 被压到 MAX_LIMIT=${runs.MAX_LIMIT}`, big.json.items.length === runs.MAX_LIMIT, big.json.items.length);
}

// --------------------------------------------------------------------------
console.log('\n[4] 存储损坏：历史查询返回明确 500，而不是空历史');
clearRuns(); writeCorrupt();
{
  const r = await req('GET', '/api/admin/digest/runs?limit=5');
  check('返回 500', r.status === 500, r.status);
  check('错误码为 digest_run_store_unavailable', r.json?.error === 'digest_run_store_unavailable', JSON.stringify(r.json));
  check('reason 为稳定错误码', r.json?.reason === 'DIGEST_RUN_STORE_CORRUPT', String(r.json?.reason));
  check('未返回空数组冒充无历史', !Array.isArray(r.json?.items));
  check('不泄露内部路径 / 堆栈', noLeak(r.raw));
}

// --------------------------------------------------------------------------
console.log('\n[5] 存储损坏：状态查询仍可用，但明确标记 runs=null（不是 []）');
{
  const r = await req('GET', '/api/admin/digest?limit=5');
  check('返回 200（调度状态本身可读）', r.status === 200, r.status);
  check('store.corrupt=true', r.json?.store?.corrupt === true, JSON.stringify(r.json?.store));
  check('runs=null（表达不可用，而非空历史）', r.json?.runs === null, JSON.stringify(r.json?.runs));
  check('scheduler 段仍真实返回', typeof r.json?.scheduler?.running === 'boolean');
  check('不泄露内部路径 / 堆栈', noLeak(r.raw));
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[6] API 只读：不触发生成、不产生新运行记录');
clearRuns(); seed(3);
{
  const before = fs.existsSync(RUN_FILE) ? JSON.parse(fs.readFileSync(RUN_FILE, 'utf-8')).items.length : 0;
  await req('GET', '/api/admin/digest?limit=10');
  await req('GET', '/api/admin/digest/runs?limit=10');
  const after = JSON.parse(fs.readFileSync(RUN_FILE, 'utf-8')).items.length;
  check('查询未新增运行记录', before === after, `${before} → ${after}`);
  const digests = path.join(TMP, 'personal_digests.json');
  check('查询未生成摘要文件（只读）', !fs.existsSync(digests));
}

// --------------------------------------------------------------------------
console.log('\n[7] 未知端点 → 404（不回显内部细节）');
{
  const r = await req('GET', '/api/admin/digest/unknown');
  check('返回 404', r.status === 404, r.status);
  check('错误为 unknown digest endpoint', r.json?.error === 'unknown digest endpoint', JSON.stringify(r.json));
  check('不泄露内部路径 / 堆栈', noLeak(r.raw));
}

// --------------------------------------------------------------------------
console.log('\n[8] 生产启动注入后端 Watchlist 读取函数（源码断言，非运行时猜测）');
{
  const src = fs.readFileSync(path.resolve('server.js'), 'utf-8');
  check('startDigestScheduler 传入 getWatchlist', /startDigestScheduler\(\{[^}]*getWatchlist/s.test(src));
  check('注入的是后端读取函数 loadBackendWatchlist', /getWatchlist:\s*\(\)\s*=>\s*loadBackendWatchlist\(\)/.test(src));
}

// --------------------------------------------------------------------------
console.log('\n[9] Step 8.6.10：摘要库损坏 → 状态查询仍 200，但明确 digestStore.corrupt（不是「无摘要」）');
{
  const f = path.join(TMP, 'personal_digests.json');
  fs.writeFileSync(f, '{ this is not json');
  const r = await req('GET', '/api/admin/digest?limit=3');
  check('返回 200（调度状态本身可读）', r.status === 200, r.status);
  check('digestStore.corrupt=true', r.json?.digestStore?.corrupt === true, JSON.stringify(r.json?.digestStore));
  check('digestStore.available=false', r.json?.digestStore?.available === false);
  check('latestDigest=null（绝不伪造摘要）', r.json?.latestDigest === null, JSON.stringify(r.json?.latestDigest));
  check('不泄露内部路径 / 堆栈', noLeak(r.raw));
  // 对照：摘要库可用但当日确实没有摘要
  fs.writeFileSync(f, '{}');
  const r2 = await req('GET', '/api/admin/digest?limit=3');
  check('可用库 → digestStore.available=true / corrupt=false', r2.json?.digestStore?.available === true && r2.json?.digestStore?.corrupt === false, JSON.stringify(r2.json?.digestStore));
  check('latestDigest=null（这才是真实的「无摘要」）', r2.json?.latestDigest === null);
  fs.unlinkSync(f);
}

// --------------------------------------------------------------------------
console.log('\n[10] Step 8.6.10：RUNNING / INTERRUPTED 记录原样暴露，不被改写成成功');
clearRuns();
{
  runs.saveDigestRun({ runId: 'drun-run-1', date: '2026-09-29', trigger: 'SCHEDULED', status: 'RUNNING', startedAt: '2026-09-29T00:05:00Z' });
  runs.saveDigestRun({ runId: 'drun-int-1', date: '2026-09-29', trigger: 'SCHEDULED', status: 'INTERRUPTED', startedAt: '2026-09-29T00:04:00Z', finishedAt: '2026-09-29T00:09:00Z', durationMs: 300000 });
  const r = await req('GET', '/api/admin/digest/runs?limit=10');
  check('返回 200', r.status === 200, r.status);
  const items = r.json?.items || [];
  check('RUNNING 记录原样返回', items.some((x) => x.runId === 'drun-run-1' && x.status === 'RUNNING'), JSON.stringify(items.map((x) => x.status)));
  check('INTERRUPTED 记录原样返回（未标成功）', items.some((x) => x.runId === 'drun-int-1' && x.status === 'INTERRUPTED'));
  const st = await req('GET', '/api/admin/digest?limit=3');
  check('状态查询 lastRun 取最近一条', st.json?.lastRun?.runId === 'drun-run-1', st.json?.lastRun?.runId);
  check('不泄露内部路径 / 堆栈', noLeak(st.raw));
  seed(2); // 恢复可用历史（隔离校验要求 TMP 下存在运行记录文件）
}

// --------------------------------------------------------------------------
console.log('\n[11] 隔离：未污染默认 data/state');
{
  check('默认 data/state/digest_runs.json 不存在', !fs.existsSync(path.resolve('data', 'state', runs.RUN_FILE)));
  check('TMP 下存在 digest_runs.json', fs.existsSync(RUN_FILE));
}

// --------------------------------------------------------------------------
console.log(`\n==== digest-status-api.test 结果：通过 ${pass} / 失败 ${fail} ====`);
if (fail) { console.log('失败项：' + fails.join(' | ')); process.exitCode = 1; }
app.server.close();

// watchlist-api.test.mjs（Step 8.6.7）—— Watchlist HTTP API 集成测试。
// 隔离：FINHOT_STATE_DIR 临时目录 + 临时端口；不访问外网 / 不调用 AI / 不发送通知。
// 覆盖：GET 列表 / 增删公司 / 增删行业 / 缺失 id / 错误 id 类型 / 非法实体 /
//       重复添加 / 删除不存在 / 整体覆盖 / 文件损坏 / 错误响应不泄露内部路径或堆栈 /
//       生产 Scheduler 注入后端读取函数（源码断言）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-wlapi-'));
process.env.FINHOT_STATE_DIR = TMP;

const app = await import('../server.js'); // isMain=false，不会自动 listen/rebuild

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

const FILE = path.join(TMP, 'watchlist.json');
function clearFile() { if (fs.existsSync(FILE)) fs.unlinkSync(FILE); }
function writeCorrupt() { fs.writeFileSync(FILE, '{ this is not json'); }
// 错误响应不得泄露内部路径 / 堆栈
function noLeak(raw) {
  const s = String(raw);
  return !s.includes(TMP) && !s.includes('\\node_modules\\') && !/\n\s+at /.test(s) && !s.includes('Error:');
}

// --------------------------------------------------------------------------
console.log('\n[1] GET /api/watchlist → 默认空列表');
clearFile();
{
  const r = await req('GET', '/api/watchlist');
  check('返回 200', r.status === 200, r.status);
  check('companies=[]', Array.isArray(r.json?.companies) && r.json.companies.length === 0, JSON.stringify(r.json));
  check('industries=[]', Array.isArray(r.json?.industries) && r.json.industries.length === 0);
}

// --------------------------------------------------------------------------
console.log('\n[2] 添加公司 / 重复添加幂等 / 删除公司 / 删除不存在');
{
  const a = await req('POST', '/api/watchlist/companies', { id: 'nvidia' });
  check('添加 nvidia → 200 且 ok', a.status === 200 && a.json?.ok === true, JSON.stringify(a.json));
  check('watchlist 含 nvidia', a.json?.watchlist?.companies?.includes('nvidia'));
  const dup = await req('POST', '/api/watchlist/companies', { id: 'nvidia' });
  check('重复添加 → 200 且 duplicate=true（幂等）', dup.status === 200 && dup.json?.duplicate === true, JSON.stringify(dup.json));
  check('未产生重复项', (await req('GET', '/api/watchlist')).json.companies.filter((x) => x === 'nvidia').length === 1);
  const rm = await req('DELETE', '/api/watchlist/companies?id=nvidia');
  check('删除 nvidia → 200 且 removed', rm.status === 200 && rm.json?.ok === true, JSON.stringify(rm.json));
  check('删除后列表为空', (await req('GET', '/api/watchlist')).json.companies.length === 0);
  const rm2 = await req('DELETE', '/api/watchlist/companies?id=nvidia');
  check('删除不存在 → 200 且 notFound=true（稳定语义）', rm2.status === 200 && rm2.json?.notFound === true, JSON.stringify(rm2.json));
}

// --------------------------------------------------------------------------
console.log('\n[3] 添加 / 删除行业');
{
  const a = await req('POST', '/api/watchlist/industries', { id: 'ai' });
  check('添加行业 ai → 200', a.status === 200 && a.json?.ok === true, JSON.stringify(a.json));
  check('watchlist 含 ai', a.json?.watchlist?.industries?.includes('ai'));
  const rm = await req('DELETE', '/api/watchlist/industries?id=ai');
  check('删除行业 ai → 200', rm.status === 200 && rm.json?.ok === true);
  check('删除后行业为空', (await req('GET', '/api/watchlist')).json.industries.length === 0);
}

// --------------------------------------------------------------------------
console.log('\n[4] 请求体校验：缺失 id / 错误 id 类型 / 非法实体');
{
  const noId = await req('POST', '/api/watchlist/companies', {});
  check('缺失 id → 400 invalid_id', noId.status === 400 && noId.json?.error === 'invalid_id', JSON.stringify(noId.json));
  const numId = await req('POST', '/api/watchlist/companies', { id: 123 });
  check('id 为数字 → 400 invalid_id', numId.status === 400 && numId.json?.error === 'invalid_id', JSON.stringify(numId.json));
  const emptyId = await req('POST', '/api/watchlist/companies', { id: '' });
  check('id 为空串 → 400 invalid_id', emptyId.status === 400 && emptyId.json?.error === 'invalid_id');
  const unknown = await req('POST', '/api/watchlist/companies', { id: 'not-a-real-company' });
  check('实体不存在 → 400 unknown_entity', unknown.status === 400 && unknown.json?.error === 'unknown_entity', JSON.stringify(unknown.json));
  check('非法实体未被写入', (await req('GET', '/api/watchlist')).json.companies.length === 0);
  const unknownInd = await req('POST', '/api/watchlist/industries', { id: 'not-a-real-industry' });
  check('行业实体不存在 → 400 unknown_entity', unknownInd.status === 400 && unknownInd.json?.error === 'unknown_entity');
  check('错误响应不泄露内部路径/堆栈', noLeak(unknown.raw) && noLeak(noId.raw) && noLeak(numId.raw));
}

// --------------------------------------------------------------------------
console.log('\n[5] 不允许写入非公司/行业的实体类型');
{
  const bad = await req('POST', '/api/watchlist/foos', { id: 'nvidia' });
  check('未知子路径 → 404', bad.status === 404, bad.status);
  const bad2 = await req('GET', '/api/watchlist/companies/extra');
  check('多余路径 → 404', bad2.status === 404, bad2.status);
}

// --------------------------------------------------------------------------
console.log('\n[6] 整体覆盖 POST /api/watchlist（批量 / 迁移）');
{
  const r = await req('POST', '/api/watchlist', { companies: ['tsmc', 'smci'], industries: ['semi'] });
  check('批量写入 → 200 ok', r.status === 200 && r.json?.ok === true, JSON.stringify(r.json));
  const g = await req('GET', '/api/watchlist');
  check('companies = [tsmc, smci]', g.json.companies.join(',') === 'tsmc,smci', JSON.stringify(g.json));
  check('industries = [semi]', g.json.industries.join(',') === 'semi');
  const badType = await req('POST', '/api/watchlist', { companies: 'tsmc' });
  check('companies 非数组 → 400 invalid_companies', badType.status === 400 && badType.json?.error === 'invalid_companies', JSON.stringify(badType.json));
  const badEnt = await req('POST', '/api/watchlist', { companies: ['nope'], industries: [] });
  check('批量含非法实体 → 400 unknown_entity', badEnt.status === 400 && badEnt.json?.error === 'unknown_entity');
  check('批量失败未破坏既有数据（仍为 tsmc,smci）', (await req('GET', '/api/watchlist')).json.companies.join(',') === 'tsmc,smci');
}

// --------------------------------------------------------------------------
console.log('\n[7] 文件损坏 → 明确错误，不静默覆盖，不泄露细节');
clearFile();
await req('POST', '/api/watchlist/companies', { id: 'nvidia' });
writeCorrupt();
{
  const g = await req('GET', '/api/watchlist');
  check('损坏文件 GET → 500 watchlist_unavailable', g.status === 500 && g.json?.error === 'watchlist_unavailable', JSON.stringify(g.json));
  check('损坏响应不泄露路径/堆栈', noLeak(g.raw));
  const a = await req('POST', '/api/watchlist/companies', { id: 'tsmc' });
  check('损坏文件写入 → 5xx watchlist_write_failed', a.status >= 500 && a.json?.error === 'watchlist_write_failed', JSON.stringify(a.json));
  let stillCorrupt = false;
  try { JSON.parse(fs.readFileSync(FILE, 'utf-8')); } catch { stillCorrupt = true; }
  check('文件仍损坏（未被静默覆盖）', stillCorrupt === true);
  clearFile();
}

// --------------------------------------------------------------------------
console.log('\n[8] 生产 Scheduler 已注入后端 Watchlist 读取函数（源码证据）');
{
  const src = fs.readFileSync(path.resolve('server.js'), 'utf-8');
  check('startDigestScheduler 传入 getWatchlist', /startDigestScheduler\(\{[\s\S]{0,200}getWatchlist/.test(src));
  check('注入的是后端 Watchlist 读取函数（loadBackendWatchlist）', src.includes('loadBackendWatchlist'));
}

// --------------------------------------------------------------------------
console.log('\n[9] 隔离：默认 data/state 未被污染');
{
  check('默认 data/state/watchlist.json 不存在', !fs.existsSync(path.resolve('data', 'state', 'watchlist.json')));
}

app.server.close();
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n==== watchlist-api.test 结果：通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：', fails.join(' | '));
process.exit(fail ? 1 : 0);

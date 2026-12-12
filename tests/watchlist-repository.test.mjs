// watchlist-repository.test.mjs（Step 8.6.7）—— 后端 Watchlist 持久化单元测试。
// 隔离：FINHOT_STATE_DIR 临时目录；不访问网络 / 不调用 AI / 不发送通知 / 不改 data/*。
// 覆盖：默认空列表 / 增删 / 去重 / 删除不存在 / 非法类型 / 非法 id / 重启保留 /
//       整体覆盖 / 文件损坏不覆盖 / 写入失败可识别 / FINHOT_STATE_DIR 隔离。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runNode } from './spawn-node-async.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-wlrepo-'));
process.env.FINHOT_STATE_DIR = TMP;

const wl = await import('../lib/watchlist/repository.js');
const persist = await import('../lib/persist.js');

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}  ${extra}`); }
}
const FILE = path.join(TMP, 'watchlist.json');
function clearFile() { if (fs.existsSync(FILE)) fs.unlinkSync(FILE); }
function writeCorrupt() { fs.writeFileSync(FILE, '{ this is not json'); }
function raw() { return JSON.parse(fs.readFileSync(FILE, 'utf-8')); }

// --------------------------------------------------------------------------
console.log('\n[1] 默认（文件缺失）→ 真实空列表，不是伪造关注项');
clearFile();
{
  const d = wl.getWatchlist();
  check('companies 为空数组', Array.isArray(d.companies) && d.companies.length === 0);
  check('industries 为空数组', Array.isArray(d.industries) && d.industries.length === 0);
  check('updatedAt=null', d.updatedAt === null);
  const r = wl.readWatchlist();
  check('readWatchlist ok=true 且 status=missing', r.ok === true && r.status === 'missing', r.status);
}

// --------------------------------------------------------------------------
console.log('\n[2] 添加公司 / 去重 / 添加行业');
clearFile();
{
  const a = wl.addEntity('companies', 'nvidia');
  check('addEntity companies nvidia → ok', a.ok === true && a.added === true, JSON.stringify(a));
  check('列表含 nvidia', wl.getWatchlist().companies.includes('nvidia'));
  check('updatedAt 已写入', typeof wl.getWatchlist().updatedAt === 'string');
  const dup = wl.addEntity('companies', 'nvidia');
  check('重复添加幂等（added=false, duplicate=true）', dup.ok === true && dup.added === false && dup.duplicate === true, JSON.stringify(dup));
  check('仍只有 1 个公司', wl.getWatchlist().companies.length === 1);
  const ind = wl.addEntity('industries', 'ai');
  check('添加行业 ai → ok', ind.ok === true && ind.added === true);
  check('行业列表含 ai', wl.getWatchlist().industries.includes('ai'));
  check('添加行业不影响公司列表', wl.getWatchlist().companies.includes('nvidia'));
}

// --------------------------------------------------------------------------
console.log('\n[3] 删除公司 / 删除不存在的实体');
{
  const r = wl.removeEntity('companies', 'nvidia');
  check('removeEntity 已存在 → removed=true', r.ok === true && r.removed === true, JSON.stringify(r));
  check('公司列表已移除 nvidia', !wl.getWatchlist().companies.includes('nvidia'));
  check('行业列表保留（更新时保留其他有效关注项）', wl.getWatchlist().industries.includes('ai'));
  const miss = wl.removeEntity('companies', 'not-exist');
  check('删除不存在 → ok 且 notFound=true（稳定语义，非错误）', miss.ok === true && miss.removed === false && miss.notFound === true, JSON.stringify(miss));
  check('删除不存在不破坏数据', wl.getWatchlist().industries.includes('ai'));
}

// --------------------------------------------------------------------------
console.log('\n[4] 非法类型 / 非法 id');
{
  check('非法 type → invalid_type', wl.addEntity('foos', 'nvidia').error === 'invalid_type');
  check('非法 type（remove）→ invalid_type', wl.removeEntity('foos', 'nvidia').error === 'invalid_type');
  check('id 为空串 → invalid_id', wl.addEntity('companies', '').error === 'invalid_id');
  check('id 非字符串 → invalid_id', wl.addEntity('companies', 123).error === 'invalid_id');
  check('非法操作未写入文件', wl.getWatchlist().companies.length === 0);
}

// --------------------------------------------------------------------------
console.log('\n[5] 重启后数据保留（重新读取文件）');
{
  wl.setWatchlist({ companies: ['tsmc', 'smci'], industries: ['semi'] });
  const before = wl.getWatchlist();
  const after = wl.getWatchlist(); // 模拟重启后再次读取（模块每次都从文件读）
  check('重启后 companies 保留', after.companies.join(',') === before.companies.join(','), JSON.stringify(after));
  check('重启后 industries 保留', after.industries.includes('semi'));
  check('持久化文件中含实体', JSON.stringify(raw()).includes('tsmc'));
}

// --------------------------------------------------------------------------
console.log('\n[6] 整体覆盖 setWatchlist（批量 / 迁移）');
{
  const r = wl.setWatchlist({ companies: ['nvidia'], industries: ['ai', 'ai'] });
  check('setWatchlist ok', r.ok === true, JSON.stringify(r));
  const d = wl.getWatchlist();
  check('覆盖后 companies=[nvidia]', d.companies.length === 1 && d.companies[0] === 'nvidia');
  check('industries 去重后 =[ai]', d.industries.length === 1 && d.industries[0] === 'ai');
  check('非法 body → invalid_body', wl.setWatchlist(null).error === 'invalid_body');
  check('非法 companies → invalid_companies', wl.setWatchlist({ companies: 'nvidia' }).error === 'invalid_companies');
  check('非法 industries 元素 → invalid_industries', wl.setWatchlist({ industries: [1] }).error === 'invalid_industries');
}

// --------------------------------------------------------------------------
console.log('\n[7] 文件损坏：读取报错语义明确，且【绝不】被静默覆盖');
clearFile();
wl.addEntity('companies', 'nvidia');
writeCorrupt();
{
  const r = wl.readWatchlist();
  check('readWatchlist → ok=false, error=corrupt_file', r.ok === false && r.error === 'corrupt_file', JSON.stringify(r));
  check('损坏时 getWatchlist 仍返回安全空结构（不崩）', Array.isArray(wl.getWatchlist().companies));
  const a = wl.addEntity('companies', 'tsmc');
  check('损坏文件上 addEntity → corrupt_file（拒绝写入）', a.ok === false && a.error === 'corrupt_file', JSON.stringify(a));
  const s = wl.setWatchlist({ companies: ['tsmc'], industries: [] });
  check('损坏文件上 setWatchlist → corrupt_file（拒绝覆盖）', s.ok === false && s.error === 'corrupt_file');
  let stillCorrupt = false;
  try { JSON.parse(fs.readFileSync(FILE, 'utf-8')); } catch { stillCorrupt = true; }
  check('文件仍损坏（未被静默覆盖）', stillCorrupt === true);
}

// --------------------------------------------------------------------------
console.log('\n[8] 写入失败可被识别（STATE_DIR 为常规文件 → writeStateJson 抛错）');
{
  const badDir = path.join(TMP, 'not-a-dir');
  fs.writeFileSync(badDir, 'i am a file, not a directory');
  const script = `
    process.env.FINHOT_STATE_DIR = ${JSON.stringify(badDir)};
    const wl = await import(${JSON.stringify(pathToFileURL(path.resolve('lib/watchlist/repository.js')).href)});
    const r = wl.addEntity('companies', 'nvidia');
    process.stdout.write(JSON.stringify(r));
  `;
  const out = await runNode(['--input-type=module', '-e', script], { env: { ...process.env }, cwd: process.cwd() });
  const r = JSON.parse(out.toString());
  check('写入失败 → ok=false', r.ok === false, JSON.stringify(r));
  check('错误类型为 write_failed / corrupt_file 之一', ['write_failed', 'corrupt_file'].includes(r.error), r.error);
}

// --------------------------------------------------------------------------
console.log('\n[9] 隔离：未污染默认 data/state');
{
  check('默认 data/state/watchlist.json 不存在（FINHOT_STATE_DIR 隔离生效）',
    !fs.existsSync(path.resolve('data', 'state', 'watchlist.json')));
  check('TMP 下存在 watchlist.json', fs.existsSync(FILE));
}

// --------------------------------------------------------------------------
console.log(`\n==== watchlist-repository.test 结果：通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：', fails.join(' | '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

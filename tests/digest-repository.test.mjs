// Personal Digest Repository 测试（Step 8.6.3）—— 隔离临时状态目录，不污染 data/state。
// 覆盖：缺失文件初始化 / 同日期 upsert 不重复 / 不同日期分别保存 / 损坏文件不静默覆盖 /
// 写入失败可识别 / FINHOT_STATE_DIR 隔离 / 覆盖策略。
//
// 不修改 persist.js；复用其通用原语与 FINHOT_STATE_DIR 隔离机制。不调用 AI / 不发起 HTTP。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runNode } from './spawn-node-async.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-digest-repo-'));
process.env.FINHOT_STATE_DIR = TMP;

const persist = await import('../lib/persist.js');
const repo = await import('../lib/digest/repository.js');
const builder = await import('../lib/digest/builder.js');

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}  ${extra}`); }
}

const FILE = 'personal_digests.json';
const filePath = persist.stateFilePath(FILE);

// 用 builder 产出两个不同日期的合法 digest（复用真实字段形状）
const dA = builder.buildPersonalDigest({
  articles: [{ id: 'a1', title: 'x', _companies: [{ id: 'nvidia' }], _score: 1, _summary: {} }],
  events: [{ id: 'evt-1', title: 'x', hotness: 1, companies: [{ id: 'nvidia' }] }],
  watchlist: { companies: ['nvidia'], industries: [] },
  execTime: new Date('2026-10-08T08:00:00+08:00'),
});
const dB = builder.buildPersonalDigest({
  articles: [{ id: 'b1', title: 'y', _companies: [{ id: 'byd' }], _score: 1, _summary: {} }],
  events: [{ id: 'evt-2', title: 'y', hotness: 1, companies: [{ id: 'byd' }] }],
  watchlist: { companies: ['byd'], industries: [] },
  execTime: new Date('2026-10-09T08:00:00+08:00'),
});
check('dA.date = 2026-10-08', dA.date === '2026-10-08', dA.date);
check('dB.date = 2026-10-09', dB.date === '2026-10-09', dB.date);
check('digestId 含日期', dA.digestId === 'personal-digest-2026-10-08' && dB.digestId === 'personal-digest-2026-10-09', `${dA.digestId}/${dB.digestId}`);

// --------------------------------------------------------------------------
console.log('\n[1] 缺失文件可初始化（save 后 get / list 可用）');
{
  check('save 前 getDigest 返回 null', repo.getDigest(dA.date) === null);
  check('save 前 listDigests 为空', repo.listDigests().length === 0);
  const r = repo.saveDigest(dA);
  check('save 返回 ok', r.ok === true, JSON.stringify(r));
  check('getDigest 取回同对象', repo.getDigest(dA.date)?.digestId === dA.digestId);
  check('listDigests 长度 1', repo.listDigests().length === 1);
  check('存储文件已落盘', fs.existsSync(filePath));
}

// --------------------------------------------------------------------------
console.log('\n[2] 同日期 upsert 不产生重复记录（覆盖策略）');
{
  // 同日期、不同内容（stats 变化）再次保存
  const dA2 = { ...dA, stats: { ...dA.stats, articleCount: 999 }, generatedAt: new Date('2026-10-08T20:00:00+08:00').toISOString() };
  const r = repo.saveDigest(dA2);
  check('再次 save 返回 ok', r.ok === true, JSON.stringify(r));
  check('listDigests 仍仅 1 份（同日期不重复）', repo.listDigests().length === 1, String(repo.listDigests().length));
  check('getDigest 返回覆盖后的内容（articleCount=999）', repo.getDigest(dA.date).stats.articleCount === 999, String(repo.getDigest(dA.date).stats.articleCount));
  check('digestId 不变（同一逻辑摘要）', repo.getDigest(dA.date).digestId === dA.digestId);
}

// --------------------------------------------------------------------------
console.log('\n[3] 不同日期分别保存');
{
  const r = repo.saveDigest(dB);
  check('save dB 返回 ok', r.ok === true, JSON.stringify(r));
  check('listDigests 长度 2（两日期各自独立）', repo.listDigests().length === 2, String(repo.listDigests().length));
  check('两份日期均可取回', repo.getDigest(dA.date)?.digestId === dA.digestId && repo.getDigest(dB.date)?.digestId === dB.digestId);
  check('listDigests 按日期降序', repo.listDigests()[0].date === dB.date && repo.listDigests()[1].date === dA.date, JSON.stringify(repo.listDigests().map(d => d.date)));
}

// --------------------------------------------------------------------------
console.log('\n[4] 损坏文件按现有规范处理（不静默覆盖）');
{
  // 直接写入损坏内容到存储文件
  fs.writeFileSync(filePath, '{ this is not valid json');
  const before = fs.readFileSync(filePath, 'utf-8');
  check('readStateJson 识别为 corrupt', persist.readStateJson(FILE).status === 'corrupt');
  const r = repo.saveDigest(dA);
  check('saveDigest 返回 corrupt_file 错误（不覆盖）', r.ok === false && r.error === 'corrupt_file', JSON.stringify(r));
  check('原损坏文件保持不被覆盖', fs.readFileSync(filePath, 'utf-8') === before);
  // 恢复干净状态，便于后续用例
  fs.rmSync(filePath, { force: true });
  check('清理后 readStateJson 回到 missing', persist.readStateJson(FILE).status === 'missing');
}

// --------------------------------------------------------------------------
console.log('\n[5] 非法 digest（缺 digestId）被拒绝');
{
  const r = repo.saveDigest({ date: '2026-10-10' });
  check('saveDigest 返回 invalid_digest', r.ok === false && r.error === 'invalid_digest', JSON.stringify(r));
}

// --------------------------------------------------------------------------
console.log('\n[6] FINHOT_STATE_DIR 测试隔离有效（不污染默认 data/state）');
{
  // 重新落盘一份，验证写入落点在隔离目录而非默认 data/state
  repo.saveDigest(dA);
  const defaultFile = path.resolve('data', 'state', FILE);
  check('TMP 存储文件存在（写入隔离目录）', fs.existsSync(filePath));
  check('默认 data/state/personal_digests.json 不存在（隔离生效，未污染默认状态）', !fs.existsSync(defaultFile), defaultFile);
}

// --------------------------------------------------------------------------
console.log('\n[7] 写入失败能被调用方识别（STATE_DIR 为常规文件时 writeStateJson 抛错）');
{
  // persist 在模块加载时即捕获 STATE_DIR，无法在同进程改环境变量重导；
  // 故用独立子进程（与 EBUSY 修复同款异步 spawn）以“STATE_DIR=文件”运行 saveDigest。
  const badDirFile = path.join(TMP, 'not-a-dir');
  fs.writeFileSync(badDirFile, 'i am a file, not a directory');
  // Windows 下动态 import() 必须用 file:// URL（盘符绝对路径会被 ESM 拒绝）
  const { pathToFileURL } = await import('node:url');
  const repoUrl = pathToFileURL(path.resolve('lib/digest/repository.js')).href;
  const script = path.join(TMP, 'writefail.mjs');
  fs.writeFileSync(script, `
process.env.FINHOT_STATE_DIR = ${JSON.stringify(badDirFile)};
const repo = await import(${JSON.stringify(repoUrl)});
const r = repo.saveDigest({ digestId: 'personal-digest-2026-10-08', date: '2026-10-08', status: 'SUCCESS' });
process.stdout.write(JSON.stringify(r));
`);
  try {
    const out = await runNode([script]);
    const r = JSON.parse(out);
    check('子进程返回 ok=false', r.ok === false, JSON.stringify(r));
    check('错误类型为 write_failed', r.error === 'write_failed', JSON.stringify(r));
  } catch (e) {
    check('子进程执行未抛未预期错误', false, e?.message || String(e));
  }
}

// --------------------------------------------------------------------------
console.log(`\n=== digest-repository: ${pass} passed, ${fail} failed ===`);
if (fail > 0) { console.log('FAILED:', fails.join(' | ')); process.exit(1); }

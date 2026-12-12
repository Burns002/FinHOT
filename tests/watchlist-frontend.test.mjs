// watchlist-frontend.test.mjs（Step 8.6.7）—— public/watchlist.js 前端助手单元测试。
// 以 Mock fetch / localStorage / window 加载经典脚本（不引入依赖、不启浏览器、不发真实请求）。
// 覆盖：读取后端列表 / 添加 / 删除 / 请求失败抛错（不假装成功）/ 旧 localStorage 迁移与保留 /
//       后端非空不重复导入 / 本地为空不导入 / 迁移失败保留本地 / 本地数据损坏安全降级。

import fs from 'node:fs';
import path from 'node:path';

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}  ${extra}`); }
}

const CODE = fs.readFileSync(path.resolve('public', 'watchlist.js'), 'utf-8');

// 用受控 fetch / localStorage 加载脚本
function load(handler, initialLocal) {
  const store = {};
  if (initialLocal !== undefined) store['finhot_watch'] = initialLocal;
  const localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  };
  const calls = [];
  const mockFetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body });
    const res = handler(url, opts) || { status: 200, body: {} };
    return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.body };
  };
  const window = {};
  const fn = new Function('window', 'localStorage', 'fetch', CODE + '\nreturn window.FinWatch;');
  const FinWatch = fn(window, localStorage, mockFetch);
  return { FinWatch, store, calls, window };
}

// --------------------------------------------------------------------------
console.log('\n[1] fetchList：从后端读取（后端是唯一数据源）');
{
  const { FinWatch } = load(() => ({ status: 200, body: { companies: ['nvidia'], industries: ['ai'], updatedAt: 'T' } }));
  const w = await FinWatch.fetchList();
  check('companies=[nvidia]', w.companies.join(',') === 'nvidia', JSON.stringify(w));
  check('industries=[ai]', w.industries.join(',') === 'ai');
  check('updatedAt 透传', w.updatedAt === 'T');
}
{
  const { FinWatch } = load(() => ({ status: 200, body: {} }));
  const w = await FinWatch.fetchList();
  check('后端缺字段 → 安全降级为 []', Array.isArray(w.companies) && w.companies.length === 0);
}

// --------------------------------------------------------------------------
console.log('\n[2] 请求失败必须抛错（UI 不得假装保存成功）');
{
  const { FinWatch } = load(() => ({ status: 500, body: { error: 'watchlist_unavailable' } }));
  let threw = null;
  try { await FinWatch.fetchList(); } catch (e) { threw = e; }
  check('fetchList 失败 → throw', threw !== null);
  check('错误信息来自后端错误码', threw?.message === 'watchlist_unavailable', threw?.message);
}
{
  const { FinWatch } = load(() => ({ status: 400, body: { error: 'unknown_entity' } }));
  let threw = null;
  try { await FinWatch.add('companies', 'nope'); } catch (e) { threw = e; }
  check('add 未知实体 → throw', threw !== null);
  check('错误为 unknown_entity', threw?.message === 'unknown_entity', threw?.message);
}

// --------------------------------------------------------------------------
console.log('\n[3] add / remove 调用正确的后端接口');
{
  const { FinWatch, calls } = load(() => ({ status: 200, body: { ok: true, watchlist: { companies: ['nvidia'], industries: [] } } }));
  await FinWatch.add('companies', 'nvidia');
  check('add → POST /api/watchlist/companies', calls[0].url === '/api/watchlist/companies' && calls[0].method === 'POST', JSON.stringify(calls[0]));
  check('add 请求体含 {id:"nvidia"}', JSON.parse(calls[0].body).id === 'nvidia');
  await FinWatch.remove('industries', 'ai');
  check('remove → DELETE /api/watchlist/industries', calls[1].url === '/api/watchlist/industries' && calls[1].method === 'DELETE', JSON.stringify(calls[1]));
  check('remove 请求体含 {id:"ai"}', JSON.parse(calls[1].body).id === 'ai');
}

// --------------------------------------------------------------------------
console.log('\n[4] 旧 localStorage 迁移：后端为空 + 本地非空 → 导入后端并清除本地');
{
  const local = JSON.stringify({ companies: ['nvidia'], industries: ['ai'] });
  let bulkBody = null;
  const { FinWatch, store, calls } = load((url, opts) => {
    if (url === '/api/watchlist' && opts.method === 'POST') { bulkBody = JSON.parse(opts.body); return { status: 200, body: { ok: true } }; }
    if (url === '/api/watchlist') return { status: 200, body: { companies: [], industries: [] } }; // 后端为空
    return { status: 200, body: {} };
  }, local);
  const r = await FinWatch.migrateIfNeeded();
  check('migrated=true', r.migrated === true, JSON.stringify(r));
  check('迁移条数=2', r.count === 2, r.count);
  check('bulk 请求带本地数据', bulkBody && bulkBody.companies.includes('nvidia') && bulkBody.industries.includes('ai'), JSON.stringify(bulkBody));
  check('迁移成功后清除 localStorage（避免刷新重复导入）', !('finhot_watch' in store));
  check('调用过 GET 后端列表（后端优先）', calls.some((c) => c.url === '/api/watchlist' && c.method === 'GET'));
}

// --------------------------------------------------------------------------
console.log('\n[5] 后端已有关注项 → 不导入（避免覆盖/重复）');
{
  const local = JSON.stringify({ companies: ['tsmc'], industries: [] });
  let bulkCalled = false;
  const { FinWatch, store } = load((url, opts) => {
    if (url === '/api/watchlist' && opts.method === 'POST') { bulkCalled = true; return { status: 200, body: { ok: true } }; }
    return { status: 200, body: { companies: ['nvidia'], industries: [] } }; // 后端非空
  }, local);
  const r = await FinWatch.migrateIfNeeded();
  check('migrated=false 且 reason=backend_not_empty', r.migrated === false && r.reason === 'backend_not_empty', JSON.stringify(r));
  check('未调用 bulk（不覆盖后端数据）', bulkCalled === false);
  check('本地数据保留（未静默删除）', 'finhot_watch' in store);
}

// --------------------------------------------------------------------------
console.log('\n[6] 本地为空 → 不迁移');
{
  let bulkCalled = false;
  const { FinWatch } = load((url, opts) => {
    if (url === '/api/watchlist' && opts.method === 'POST') { bulkCalled = true; return { status: 200, body: { ok: true } }; }
    return { status: 200, body: { companies: [], industries: [] } };
  }, undefined);
  const r = await FinWatch.migrateIfNeeded();
  check('reason=local_empty', r.migrated === false && r.reason === 'local_empty', JSON.stringify(r));
  check('未调用 bulk', bulkCalled === false);
}

// --------------------------------------------------------------------------
console.log('\n[7] 迁移失败 → 抛错且保留本地数据（绝不静默丢弃）');
{
  const local = JSON.stringify({ companies: ['nvidia'], industries: [] });
  const { FinWatch, store } = load((url, opts) => {
    if (url === '/api/watchlist' && opts.method === 'POST') return { status: 500, body: { error: 'watchlist_write_failed' } };
    return { status: 200, body: { companies: [], industries: [] } };
  }, local);
  let threw = null;
  try { await FinWatch.migrateIfNeeded(); } catch (e) { threw = e; }
  check('迁移失败 → throw', threw !== null);
  check('失败后本地数据仍保留', 'finhot_watch' in store && JSON.parse(store['finhot_watch']).companies.includes('nvidia'));
}

// --------------------------------------------------------------------------
console.log('\n[8] readLocal：本地数据缺失 / 损坏 → 安全降级为空');
{
  const { FinWatch } = load(() => ({ status: 200, body: {} }), undefined);
  check('无本地数据 → 空列表', FinWatch.readLocal().companies.length === 0);
  const broken = load(() => ({ status: 200, body: {} }), '{ not json');
  const r = broken.FinWatch.readLocal();
  check('损坏 JSON → 空列表且不抛错', Array.isArray(r.companies) && r.companies.length === 0);
}

// --------------------------------------------------------------------------
console.log(`\n==== watchlist-frontend.test 结果：通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：', fails.join(' | '));
process.exit(fail ? 1 : 0);

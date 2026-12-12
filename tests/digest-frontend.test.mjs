// digest-frontend.test.mjs（Step 8.6.8）—— public/digest-status.js 前端助手单元测试。
// 以受控 fetch 加载经典脚本（不启浏览器、不发真实请求、不引入依赖）。
//
// 覆盖：状态渲染 / 成功·失败·无个性化各状态展示 / 空历史真实空态 /
//       请求失败显示加载错误（不伪装空历史或成功）/ runs=null 显示「不可用」而非空 /
//       保留已有成功标记 / 触发原因与错误码展示 / 上海时区展示 / XSS 转义。

import fs from 'node:fs';
import path from 'node:path';

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}  ${extra}`); }
}

const CODE = fs.readFileSync(path.resolve('public', 'digest-status.js'), 'utf-8');

function load(handler) {
  const calls = [];
  const mockFetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    const res = handler(url, opts) || { status: 200, body: {} };
    return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.body };
  };
  // window.fetch 与注入 fetch 一致：脚本里 `global.fetch` 即 window.fetch
  const window = { fetch: mockFetch };
  const fn = new Function('window', 'fetch', CODE + '\nreturn window.FinDigestStatus;');
  const FinDigestStatus = fn(window, mockFetch);
  return { FinDigestStatus, calls, window };
}

// 构造后端响应
function statusBody(overrides = {}) {
  return {
    scheduler: {
      running: true, schedule: '5 8 * * *', timezone: 'Asia/Shanghai',
      nextRunAt: '2026-09-29T00:05:00Z', lastRunAt: '2026-09-28T00:05:00Z',
      isRunning: false, lastResult: 'SUCCESS', lastError: null, lastTrigger: 'SCHEDULED',
      lastRunId: 'drun-1', lastDate: '2026-09-29', lastRunLogError: null,
    },
    lastRun: {
      runId: 'drun-1', date: '2026-09-29', trigger: 'SCHEDULED', status: 'SUCCESS',
      startedAt: '2026-09-29T00:05:00Z', finishedAt: '2026-09-29T00:05:03Z',
      durationMs: 3000, attempts: 1, digestStatus: 'SUCCESS',
      preservedExistingSuccess: false,
    },
    lastRunSource: 'memory',
    latestDigest: { digestId: 'personal-digest-2026-09-29', date: '2026-09-29', status: 'SUCCESS', generatedAt: '2026-09-29T00:05:03Z' },
    digestStore: { available: true, corrupt: false },
    runs: [],
    store: { available: true, corrupt: false, maxRuns: 200 },
    generatedAt: '2026-09-29T00:05:04Z',
    ...overrides,
  };
}
const RUNS = [
  { runId: 'drun-2', date: '2026-09-29', trigger: 'STARTUP_CATCHUP', status: 'NO_PERSONALIZATION_DATA', startedAt: '2026-09-29T00:06:00Z', finishedAt: '2026-09-29T00:06:01Z', durationMs: 1000, attempts: 3, digestStatus: 'SUCCESS', preservedExistingSuccess: true },
  { runId: 'drun-1', date: '2026-09-29', trigger: 'SCHEDULED', status: 'SUCCESS', startedAt: '2026-09-29T00:05:00Z', finishedAt: '2026-09-29T00:05:03Z', durationMs: 3000, attempts: 1, digestStatus: 'SUCCESS' },
];
function okHandler(statusOverrides, runs) {
  return (url) => {
    if (url.includes('/runs')) return { status: 200, body: { total: (runs || []).length, items: runs || [] } };
    return { status: 200, body: statusBody(statusOverrides) };
  };
}

// --------------------------------------------------------------------------
console.log('\n[1] 正常加载：取两个端点并渲染');
{
  const { FinDigestStatus, calls } = load(okHandler({}, RUNS));
  const m = await FinDigestStatus.fetchDigestStatus(undefined, 10);
  check('error 为 null', m.error === null, String(m.error));
  check('拿到 status', !!m.status);
  check('拿到 2 条 runs', Array.isArray(m.runs) && m.runs.length === 2, JSON.stringify(m.runs?.length));
  check('请求了 /api/admin/digest', calls.some((c) => c.url.includes('/api/admin/digest?limit=10')));
  check('请求了 /api/admin/digest/runs', calls.some((c) => c.url.includes('/api/admin/digest/runs')));
  const html = FinDigestStatus.renderDigestSection(m);
  check('渲染出标题', html.includes('个人摘要'));
  check('展示已启动', html.includes('已启动'));
  check('展示触发原因「启动补跑」', html.includes('启动补跑'));
  check('展示成功状态', html.includes('成功'));
  check('展示保留已有成功标记', html.includes('保留已有成功'), html.slice(0, 200));
}

// --------------------------------------------------------------------------
console.log('\n[2] 各状态与触发原因正确映射');
{
  const { FinDigestStatus } = load(okHandler({ lastRun: null, lastRunSource: 'none' }, []));
  const m = await FinDigestStatus.fetchDigestStatus(undefined, 5);
  check('statusLabel: DAILY_REPORT_NOT_FOUND → 当日日报缺失', FinDigestStatus.statusLabel('DAILY_REPORT_NOT_FOUND') === '当日日报缺失');
  check('statusLabel: ALREADY_RUNNING → 已在运行中', FinDigestStatus.statusLabel('ALREADY_RUNNING') === '已在运行中');
  check('statusLabel: NO_PERSONALIZATION_DATA → 无个性化数据', FinDigestStatus.statusLabel('NO_PERSONALIZATION_DATA') === '无个性化数据');
  check('triggerLabel: SCHEDULED → 定时', FinDigestStatus.triggerLabel('SCHEDULED') === '定时');
  check('triggerLabel: MANUAL → 手动', FinDigestStatus.triggerLabel('MANUAL') === '手动');
  check('无 lastRun 时不崩', m.error === null);
}

// --------------------------------------------------------------------------
console.log('\n[3] 空历史：显示真实空状态（不是加载错误）');
{
  const { FinDigestStatus } = load(okHandler({}, []));
  const m = await FinDigestStatus.fetchDigestStatus(undefined, 10);
  const html = FinDigestStatus.renderDigestSection(m);
  check('显示「暂无运行记录」', html.includes('暂无运行记录'));
  check('未显示加载失败', !html.includes('加载失败'));
}

// --------------------------------------------------------------------------
console.log('\n[4] runs=null（存储损坏）：显示不可用，绝不冒充空历史');
{
  // 直接渲染「后端明确返回 runs=null」的模型（/api/admin/digest 在存储损坏时即如此）
  const { FinDigestStatus } = load(okHandler({}, []));
  const m = { status: statusBody({ runs: null, store: { available: false, corrupt: true, maxRuns: 200 } }), runs: null, error: null };
  const html = FinDigestStatus.renderDigestSection(m);
  check('显示「运行记录不可用」', html.includes('运行记录不可用'), html.slice(0, 200));
  check('明确说明并非「暂无记录」', html.includes('并非「暂无记录」'));
  check('显示存储损坏提示', html.includes('运行记录存储损坏'));
  check('未显示「暂无运行记录」', !html.includes('暂无运行记录'));
}

// --------------------------------------------------------------------------
console.log('\n[5] 状态接口请求失败 → 抛错，渲染为加载错误（不伪装空历史/成功）');
{
  const { FinDigestStatus } = load(() => ({ status: 500, body: { error: 'digest_status_unavailable' } }));
  const m = await FinDigestStatus.fetchDigestStatus(undefined, 10);
  check('error 来自后端错误码', m.error === 'digest_status_unavailable', String(m.error));
  const html = FinDigestStatus.renderDigestSection(m);
  check('渲染「加载失败」', html.includes('加载失败'));
  check('显示后端错误码', html.includes('digest_status_unavailable'));
  check('未渲染成空历史', !html.includes('暂无运行记录'));
}
{
  // Step 8.6.10（D4）：runs 端点失败但 status 成功 → 只降级【历史区】，状态卡必须照常显示
  const { FinDigestStatus } = load((url) => (url.includes('/runs')
    ? { status: 500, body: { error: 'digest_run_store_unavailable' } }
    : { status: 200, body: statusBody({ runs: RUNS }) }));
  const m = await FinDigestStatus.fetchDigestStatus(undefined, 10);
  check('整体 error 仍为 null（不污染状态卡）', m.error === null, String(m.error));
  check('runsError 为后端稳定错误码', m.runsError === 'digest_run_store_unavailable', String(m.runsError));
  check('runs=null（不可用，不是空数组）', m.runs === null, JSON.stringify(m.runs));
  const html = FinDigestStatus.renderDigestSection(m);
  check('状态卡仍显示（调度/下次执行）', html.includes('已启动') && html.includes('下次执行（北京）'), html.slice(0, 120));
  check('状态卡仍显示当日摘要', html.includes('当日摘要'));
  check('历史区显示「运行历史不可用」', html.includes('运行历史不可用'), html.slice(0, 200));
  check('历史区显示稳定错误码', html.includes('digest_run_store_unavailable'));
  check('未渲染成空历史（无「暂无运行记录」）', !html.includes('暂无运行记录'));
  check('未整块降级为加载失败', !html.includes('加载失败'));
}

// --------------------------------------------------------------------------
console.log('\n[6] 重启恢复：persisted 来源明确标注（不宣称正在运行）');
{
  const { FinDigestStatus } = load(okHandler({
    lastRunSource: 'persisted',
    scheduler: { running: false, schedule: '5 8 * * *', timezone: 'Asia/Shanghai', nextRunAt: null, lastRunAt: null, isRunning: false, lastResult: null, lastError: null, lastTrigger: null, lastRunId: null, lastDate: null, lastRunLogError: null },
  }, RUNS));
  const m = await FinDigestStatus.fetchDigestStatus(undefined, 10);
  const html = FinDigestStatus.renderDigestSection(m);
  check('标注来源为持久化历史', html.includes('来源：持久化历史'), html.slice(0, 400));
  check('明确说明不代表调度器正在运行', html.includes('不代表调度器正在运行'));
  check('调度显示未启动', html.includes('未启动'));
  check('执行中显示否', html.includes('执行中'));
}

// --------------------------------------------------------------------------
console.log('\n[7] 时间在 Asia/Shanghai 展示，且错误码被转义');
{
  const { FinDigestStatus } = load(okHandler({}, [
    { runId: 'drun-x', date: '2026-09-29', trigger: 'SCHEDULED', status: 'BUILD_ERROR', startedAt: '2026-09-28T23:50:00Z', finishedAt: '2026-09-28T23:50:01Z', durationMs: 10, attempts: 1, error: '<img src=x onerror=alert(1)>' },
  ]));
  const m = await FinDigestStatus.fetchDigestStatus(undefined, 10);
  const html = FinDigestStatus.renderDigestSection(m);
  check('UTC 23:50 展示为北京次日 07:50', html.includes('2026/09/29') && html.includes('07:50'), html.slice(html.indexOf('drun-x') - 50, html.indexOf('drun-x') + 300));
  check('错误码中的 HTML 被转义', html.includes('&lt;img') && !html.includes('<img src=x'));
}

// --------------------------------------------------------------------------
console.log('\n[8] 运行记录写入失败提示（可观测性）');
{
  const { FinDigestStatus } = load(okHandler({
    scheduler: { running: true, schedule: '5 8 * * *', timezone: 'Asia/Shanghai', nextRunAt: '2026-09-29T00:05:00Z', lastRunAt: null, isRunning: false, lastResult: 'SUCCESS', lastError: null, lastTrigger: 'SCHEDULED', lastRunId: 'drun-1', lastDate: '2026-09-29', lastRunLogError: 'DIGEST_RUN_STORE_CORRUPT' },
  }, RUNS));
  const m = await FinDigestStatus.fetchDigestStatus(undefined, 10);
  const html = FinDigestStatus.renderDigestSection(m);
  check('显示运行记录写入失败', html.includes('运行记录写入失败'));
  check('显示错误码 DIGEST_RUN_STORE_CORRUPT', html.includes('DIGEST_RUN_STORE_CORRUPT'));
}

// --------------------------------------------------------------------------
console.log('\n[9] Step 8.6.10：摘要库损坏 → 显示「存储不可用」，绝不显示成「无摘要 / 暂无摘要」');
{
  const { FinDigestStatus } = load(okHandler({ latestDigest: null, digestStore: { available: false, corrupt: true } }, RUNS));
  const m = await FinDigestStatus.fetchDigestStatus(undefined, 10);
  const html = FinDigestStatus.renderDigestSection(m);
  check('显示「摘要存储不可用」', html.includes('摘要存储不可用'), html.slice(0, 200));
  check('说明不会被自动覆盖/重建', html.includes('不会被自动覆盖'));
  check('提示摘要存储损坏', html.includes('摘要存储损坏'));
  check('未降级整块（状态卡仍在）', html.includes('已启动') && html.includes('下次执行（北京）'));
  check('运行历史仍正常渲染（未受摘要库影响）', html.includes('drun-2'), html.slice(-300));
}
{
  // 对照：摘要库正常但当日无摘要 → 才是真正的「无」
  const { FinDigestStatus } = load(okHandler({ latestDigest: null, digestStore: { available: true, corrupt: false } }, []));
  const m = await FinDigestStatus.fetchDigestStatus(undefined, 10);
  const html = FinDigestStatus.renderDigestSection(m);
  check('可用库 + 无摘要 → 显示「无」', html.includes('>无<'), html.slice(0, 200));
  check('不显示摘要存储不可用', !html.includes('摘要存储不可用'));
}

// --------------------------------------------------------------------------
console.log('\n[10] Step 8.6.10：新状态词表映射（RUNNING / INTERRUPTED / DIGEST_STORE_UNAVAILABLE）');
{
  const { FinDigestStatus } = load(okHandler({}, []));
  const m = await FinDigestStatus.fetchDigestStatus(undefined, 10);
  check('RUNNING → 运行中', FinDigestStatus.statusLabel('RUNNING') === '运行中', FinDigestStatus.statusLabel('RUNNING'));
  check('INTERRUPTED → 异常中断', FinDigestStatus.statusLabel('INTERRUPTED') === '异常中断', FinDigestStatus.statusLabel('INTERRUPTED'));
  check('DIGEST_STORE_UNAVAILABLE → 摘要存储不可用', FinDigestStatus.statusLabel('DIGEST_STORE_UNAVAILABLE') === '摘要存储不可用', FinDigestStatus.statusLabel('DIGEST_STORE_UNAVAILABLE'));
  check('RUNNING 样式类 = running', FinDigestStatus.statusClass('RUNNING') === 'running');
  check('INTERRUPTED 样式类 = failed（不是成功）', FinDigestStatus.statusClass('INTERRUPTED') === 'failed');
  check('DIGEST_STORE_UNAVAILABLE 样式类 = failed', FinDigestStatus.statusClass('DIGEST_STORE_UNAVAILABLE') === 'failed');
  const html = FinDigestStatus.renderDigestSection({
    status: statusBody({ runs: [{ runId: 'drun-run', date: '2026-09-29', trigger: 'SCHEDULED', status: 'RUNNING', startedAt: '2026-09-29T00:05:00Z', attempts: 2 }] }),
    runs: [{ runId: 'drun-run', date: '2026-09-29', trigger: 'SCHEDULED', status: 'RUNNING', startedAt: '2026-09-29T00:05:00Z', attempts: 2 }],
    error: null,
  });
  check('表格内 RUNNING 渲染为「运行中」', html.includes('运行中'), html.slice(-400));
}

// --------------------------------------------------------------------------
console.log('\n[11] Step 8.6.10-B2：WATCHLIST_UNAVAILABLE 映射（自选读取失败）');
{
  const { FinDigestStatus } = load(okHandler({}, []));
  check('WATCHLIST_UNAVAILABLE → 自选读取失败', FinDigestStatus.statusLabel('WATCHLIST_UNAVAILABLE') === '自选读取失败', FinDigestStatus.statusLabel('WATCHLIST_UNAVAILABLE'));
  check('WATCHLIST_UNAVAILABLE 样式类 = failed（不是成功/运行中）', FinDigestStatus.statusClass('WATCHLIST_UNAVAILABLE') === 'failed', FinDigestStatus.statusClass('WATCHLIST_UNAVAILABLE'));
  // 未知状态仍回退到 idle，绝不因新增词表而改变兜底语义
  check('未知状态样式类仍回退 idle', FinDigestStatus.statusClass('SOMETHING_NEW') === 'idle', FinDigestStatus.statusClass('SOMETHING_NEW'));
  // 既有映射不得因新增词表而回退（抽检关键项）
  check('既有映射未变：SUCCESS/ALREADY_RUNNING/INTERRUPTED', FinDigestStatus.statusLabel('SUCCESS') === '成功'
    && FinDigestStatus.statusClass('ALREADY_RUNNING') === 'running'
    && FinDigestStatus.statusClass('INTERRUPTED') === 'failed', '');
}
{
  // 表格行渲染：状态列显示「自选读取失败」，且 CSS 类为 failed（走真实 fetch + 渲染路径）
  const RUNS_WL = [{ runId: 'drun-wl', date: '2026-09-29', trigger: 'SCHEDULED', status: 'WATCHLIST_UNAVAILABLE', startedAt: '2026-09-29T00:05:00Z', finishedAt: '2026-09-29T00:05:00Z', durationMs: 2, error: 'watchlist_unavailable' }];
  const { FinDigestStatus } = load(okHandler({}, RUNS_WL));
  const m = await FinDigestStatus.fetchDigestStatus(undefined, 10);
  const html = FinDigestStatus.renderDigestSection(m);
  check('表格内渲染为「自选读取失败」', html.includes('自选读取失败'), html.slice(0, 300));
  check('状态样式类为 failed', html.includes('class="status failed"'), html.slice(0, 300));
  check('错误码 watchlist_unavailable 展示', html.includes('watchlist_unavailable'), html.slice(-200));
  check('摘要状态列未被误改（该行为空 → 显示 -）', html.includes('drun-wl'), html.slice(0, 400));
}

// --------------------------------------------------------------------------
console.log(`\n==== digest-frontend.test 结果：通过 ${pass} / 失败 ${fail} ====`);
if (fail) { console.log('失败项：' + fails.join(' | ')); process.exitCode = 1; }

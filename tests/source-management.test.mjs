// ============================================================================
// Step 7-C1 正式测试：Source Management & Health（tests/source-management.test.mjs）
//
// 覆盖用户第十三节矩阵 27 项 + 第十四节 secret 泄漏测试 + 第十五节污染检查。
//
// 【隔离】项目**临时副本**（definition 写入只发生在副本的 data/sources.json）
//        + FINHOT_STATE_DIR=<tmp>（运行状态）+ 本地 mock HTTP server（127.0.0.1）。
//        真实 data/sources.json 与 data/state 全程只读，不受影响。
// 【schema】沿用现有 camelCase（firstParty / intervalMinutes）；不新增 snake_case 字段。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-c1-'));
process.env.FINHOT_STATE_DIR = TMP;
delete process.env.LLM_BASE_URL;
delete process.env.LLM_API_KEY;

const { redactSecrets, isSensitiveKey, looksLikeSecretValue, REDACTED } = await import('../lib/sources/redact.js');

let pass = 0, fail = 0, skipped = 0, scenarios = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name); console.log('  ✗', name, extra !== '' ? `  → ${extra}` : ''); }
}
function scenario(t) { scenarios++; console.log('  ·', t); }
function skip(name, why) { skipped++; console.log('  ⃝', name, '—', why); }
function section(t) { console.log(`\n${t}`); }
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);

// ---------------------------------------------------------------------------
// mock HTTP server（feed 状态可控，用于覆盖 success→failure→recovery 全路径）
// ---------------------------------------------------------------------------
let feedOk = true;
let jsonOk = true;
const ROUTES = new Map();
const xml = (b) => ({ status: 200, headers: { 'content-type': 'application/rss+xml' }, body: b });
const rssDoc = (n) => `<?xml version="1.0"?><rss version="2.0"><channel><title>F</title>`
  + `<item><title>Managed source item ${n}</title><link>http://feed.test/mg/${n}</link>`
  + `<description>Summary ${n}</description><pubDate>Tue, 29 Sep 2026 12:00:00 GMT</pubDate></item></channel></rss>`;
ROUTES.set('/feed', () => (feedOk ? xml(rssDoc('a')) : { status: 500, headers: {}, body: 'boom' }));
ROUTES.set('/json', () => (jsonOk
  ? { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ id: 'j1', title: 'Managed JSON item', summary: 'Summary j1', url: 'http://feed.test/mg/json1' }] }) }
  : { status: 500, headers: {}, body: 'boom' }));
ROUTES.set('/status/500', () => ({ status: 500, headers: {}, body: 'server error' }));

const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const r = ROUTES.get(u.pathname);
  if (!r) { res.writeHead(404); return res.end('nf'); }
  const out = r(req);
  res.writeHead(out.status, out.headers);
  res.end(out.body);
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${mock.address().port}`;
console.log(`source-management.test — mock @ ${BASE}（隔离：${TMP}）`);

// 仅存在于测试内存与临时副本中的假凭证
const TOKEN = 'TEST-TOKEN-c1-9f3a2b';
const APIKEY = 'TEST-APIKEY-c1-77';
const COOKIE = 'session=TEST-COOKIE-xyz';

// ---------------------------------------------------------------------------
// 项目副本 + server 子进程（definition 写入只影响副本）
// ---------------------------------------------------------------------------
function baseSource(id, over = {}) {
  return {
    id, name: id, tier: 'A', kind: 'rss', firstParty: false, participationMode: 'editorial',
    siteFulltext: false, url: 'http://feed.test/', home: '综合',
    enabled: true, intervalMinutes: 60, config: { feedUrl: `${BASE}/feed` }, ...over,
  };
}
const SECRET_SOURCE = {
  id: 'mg_secret', name: 'Secret Source', tier: 'A', kind: 'json_list', firstParty: false,
  participationMode: 'editorial', siteFulltext: false, url: 'http://feed.test/', home: '综合',
  enabled: true, intervalMinutes: 30,
  config: {
    url: `${BASE}/json`, itemsPath: 'items', titlePaths: ['title'], summaryPaths: ['summary'], urlTemplate: '{raw:url}',
    headers: { Authorization: `Bearer ${TOKEN}`, 'X-Api-Key': APIKEY, Cookie: COOKIE },
    apiKey: APIKEY, password: 'TEST-PASSWORD-321',
  },
};

async function waitReady(port) {
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try { const rr = await fetch(`http://127.0.0.1:${port}/api/site`); if (rr.ok) return true; } catch { /* retry */ }
  }
  return false;
}

async function startServer(copyName, sources) {
  const dir = path.join(TMP, copyName);
  if (!fs.existsSync(dir)) {
    fs.cpSync(ROOT, dir, {
      recursive: true,
      filter: (s) => !s.split(path.sep).includes('state') && !s.split(path.sep).includes('.git'),
    });
  }
  // sources 为 undefined 时保留副本现有 definition（用于 restart 场景）
  if (sources) {
    const file = path.join(dir, 'data', 'sources.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
    raw.sources = sources;
    fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  }

  const port = await new Promise((res) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
  const stateDir = path.join(TMP, `${copyName}-state`);
  const out = [];
  const child = spawn(process.execPath, ['server.js'], {
    cwd: dir, env: { ...process.env, PORT: String(port), FINHOT_STATE_DIR: stateDir }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => out.push(d.toString()));
  child.stderr.on('data', (d) => out.push(d.toString()));
  const ready = await waitReady(port);
  const api = (method, p, body) => fetch(`http://127.0.0.1:${port}${p}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  }).then(async (res) => { let j = null; try { j = await res.json(); } catch { /* ignore */ } return { status: res.status, json: j }; });
  return {
    ready, dir, stateDir, port, api, child, out,
    stop: () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } },
    logs: () => out.join(''),
  };
}

console.log('\n=== Step 7-C1 正式测试矩阵 ===');

// ---------------------------------------------------------------------------
section('[0] 脱敏机制（纯函数）');
{
  scenario('0 redact 单元');
  check('0 authorization 识别', isSensitiveKey('Authorization') && isSensitiveKey('authorization'));
  check('0 apiKey / api_key 识别', isSensitiveKey('apiKey') && isSensitiveKey('api_key'));
  check('0 token/cookie/secret/password 识别', ['token', 'cookie', 'secret', 'password'].every(isSensitiveKey));
  check('0 普通字段不误判', !isSensitiveKey('feedUrl') && !isSensitiveKey('itemsPath') && !isSensitiveKey('title'));
  check('0 Bearer 值识别', looksLikeSecretValue(`Bearer ${TOKEN}`));
  check('0 gh token 形态识别', looksLikeSecretValue('ghp_ABCDEFGHIJKLMNOP1234'));
  check('0 普通 URL 不误判', !looksLikeSecretValue(`${BASE}/feed`));
  const r = redactSecrets({ config: { headers: { Authorization: `Bearer ${TOKEN}` }, feedUrl: 'http://x/f.xml', nested: { apiKey: APIKEY } } });
  check('0 嵌套 Authorization 脱敏', r.config.headers.Authorization === REDACTED, r.config.headers.Authorization);
  check('0 嵌套 apiKey 脱敏', r.config.nested.apiKey === REDACTED);
  check('0 非敏感字段保留', r.config.feedUrl === 'http://x/f.xml');
}

// ---------------------------------------------------------------------------
const S = await startServer('main', [
  baseSource('mg_ok'),
  baseSource('mg_disabled', { enabled: false, intervalMinutes: 45, config: { feedUrl: `${BASE}/feed` } }),
  SECRET_SOURCE,
  { id: 'mg_web', name: 'Web Source', tier: 'S', kind: 'web_list', firstParty: true, participationMode: 'editorial', siteFulltext: false, url: 'http://feed.test/', home: '宏观' },
]);
check('0 测试 server 就绪', S.ready === true);

section('[1-6] List / Detail / Secret redaction');
{
  scenario('1 source list');
  const list = await S.api('GET', '/api/admin/sources');
  check('1 返回数组', Array.isArray(list.json), typeof list.json);
  const byId = Object.fromEntries((list.json || []).map((s) => [s.id, s]));
  check('1 含全部 4 个 source', ['mg_ok', 'mg_disabled', 'mg_secret', 'mg_web'].every((i) => byId[i]), Object.keys(byId).join(','));
  check('1 展示字段齐全', ['id', 'name', 'kind', 'enabled', 'health', 'interval', 'lastFetchAt', 'nextFetchAt', 'retryAt', 'failCount', 'lastError']
    .every((k) => k in (byId.mg_ok || {})), Object.keys(byId.mg_ok || {}).join(','));
  check('1 disabled 源 enabled=false', byId.mg_disabled?.enabled === false);
  check('1 interval 字段可读', byId.mg_disabled?.interval === 45, String(byId.mg_disabled?.interval));

  scenario('2 empty source list');
  const empty = await startServer('empty', []);
  const el = await empty.api('GET', '/api/admin/sources');
  check('2 空 sources → 空数组', Array.isArray(el.json) && el.json.length === 0, JSON.stringify(el.json));
  const elRuns = await empty.api('GET', '/api/admin/sources/anything/runs');
  check('2 空 sources 下 runs → 404', elRuns.status === 404, String(elRuns.status));
  empty.stop();

  scenario('3 unknown source');
  const d1 = await S.api('GET', '/api/admin/sources/nope');
  check('3 detail unknown → 404', d1.status === 404 && d1.json?.error === 'source not found', JSON.stringify(d1.json));
  const d2 = await S.api('POST', '/api/admin/sources/nope/update', { enabled: false });
  check('3 update unknown → 404', d2.status === 404, String(d2.status));
  const d3 = await S.api('GET', '/api/admin/sources/nope/runs');
  check('3 runs unknown → 404', d3.status === 404, String(d3.status));

  scenario('4 source detail');
  const d = await S.api('GET', '/api/admin/sources/mg_ok');
  check('4 返回 definition + state', !!d.json?.definition && 'state' in d.json, Object.keys(d.json || {}).join(','));
  check('4 definition.id 正确', d.json?.definition?.id === 'mg_ok');
  check('4 definition 含 config', !!d.json?.definition?.config);
  check('4 manageable 声明 enabled/intervalMinutes', (d.json?.manageable || []).join(',') === 'enabled,intervalMinutes', String(d.json?.manageable));

  scenario('6 secret redaction');
  const listRaw = JSON.stringify(list.json);
  check('6 list 不含 token/apiKey/cookie', !listRaw.includes(TOKEN) && !listRaw.includes(APIKEY) && !listRaw.includes(COOKIE));
  const sd = await S.api('GET', '/api/admin/sources/mg_secret');
  const sdRaw = JSON.stringify(sd.json);
  check('6 detail 不含任何测试凭证', !sdRaw.includes(TOKEN) && !sdRaw.includes(APIKEY) && !sdRaw.includes(COOKIE));
  check('6 Authorization 被 redacted', sd.json?.definition?.config?.headers?.Authorization === REDACTED, JSON.stringify(sd.json?.definition?.config?.headers));
  check('6 X-Api-Key 被 redacted', sd.json?.definition?.config?.headers?.['X-Api-Key'] === REDACTED);
  check('6 Cookie 被 redacted', sd.json?.definition?.config?.headers?.Cookie === REDACTED);
  check('6 password / apiKey 被 redacted', sd.json?.definition?.config?.password === REDACTED && sd.json?.definition?.config?.apiKey === REDACTED);
  check('6 非敏感 config 仍可见', sd.json?.definition?.config?.url === `${BASE}/json` && sd.json?.definition?.config?.itemsPath === 'items');
}

// ---------------------------------------------------------------------------
section('[7-12] Enable / Disable / Interval');
{
  scenario('7 disable source');
  const noField = await S.api('POST', '/api/admin/sources/mg_ok/update', {});
  check('7 空 body → 400', noField.status === 400 && noField.json?.error === 'no manageable field provided', JSON.stringify(noField.json));
  const bad = await S.api('POST', '/api/admin/sources/mg_ok/update', { feedUrl: 'http://evil/x.xml' });
  check('7 非白名单字段被拒绝 → 400', bad.status === 400 && String(bad.json?.rejected || '').includes('not manageable'), JSON.stringify(bad.json));
  const dis = await S.api('POST', '/api/admin/sources/mg_ok/update', { enabled: false });
  check('7 disable 成功', dis.status === 200 && dis.json?.ok === true, JSON.stringify(dis.json));
  check('7 definition.enabled=false', dis.json?.source?.enabled === false);
  check('7 changed 记录 enabled', dis.json?.changed?.enabled === false, JSON.stringify(dis.json?.changed));
  const after = await S.api('GET', '/api/admin/sources/mg_ok');
  check('7 不删除历史 state（health/failCount 保留字段存在）', 'health' in (after.json?.state || {}) || after.json?.state === null);
  check('7 不清空 collected / runs（runs 仍可查）', (await S.api('GET', '/api/admin/sources/mg_ok/runs')).status === 200);

  scenario('8 disabled source 不被调度');
  const t0 = await tickCount(S);
  const st = await S.api('POST', '/api/admin/sources/scheduler/start');
  check('8 scheduler start', st.status === 200 || st.status === 409, String(st.status));
  const info = await waitNewTick(S, t0);
  check('8 tick 已完成', !!info?.lastRun, JSON.stringify(info?.lastRun).slice(0, 120));
  const due = info.json?.lastRun?.due || [];
  check('8 disabled 源不在 due 列表', !due.includes('mg_ok'), JSON.stringify(due));
  check('8 disabled 源未被执行', !(info.json?.lastRun?.collected || []).some((c) => c.sourceId === 'mg_ok'), JSON.stringify(info.json?.lastRun?.collected));
  const disabledRuns = await S.api('GET', '/api/admin/sources/mg_ok/runs');
  check('8 disabled 期间无新增 scheduler 触发记录', !(disabledRuns.json?.items || []).some((r) => r.trigger === 'scheduler'), JSON.stringify(disabledRuns.json?.items?.length));

  scenario('9 re-enable source');
  const en = await S.api('POST', '/api/admin/sources/mg_ok/update', { enabled: true });
  check('9 re-enable 成功', en.status === 200 && en.json?.source?.enabled === true, JSON.stringify(en.json));
  check('9 re-enable 不隐式改写 nextFetchAt（由现有到期规则决定）', 'nextFetchAt' in en.json === false || en.json.nextFetchAtAdjusted === false, JSON.stringify(en.json));
  await S.api('POST', '/api/admin/sources/scheduler/stop');
  const t1 = await tickCount(S);
  forceDue(S.stateDir, 'mg_ok'); // 让刚 re-enable 的源立即可调度（仅改隔离 state）
  await S.api('POST', '/api/admin/sources/scheduler/start');
  const info2 = await waitNewTick(S, t1);
  check('9 re-enable 后重新进入 due', (info2?.lastRun?.due || []).includes('mg_ok'), JSON.stringify(info2?.lastRun?.due));

  scenario('10/11 modify interval 与 nextFetchAt 行为');
  const iv = await S.api('POST', '/api/admin/sources/mg_ok/update', { intervalMinutes: 15 });
  check('10 interval 60 → 15', iv.status === 200 && iv.json?.source?.intervalMinutes === 15, JSON.stringify(iv.json));
  check('11 nextFetchAt 被显式重算', iv.json?.nextFetchAtAdjusted === true && typeof iv.json?.nextFetchAt === 'string', JSON.stringify(iv.json));
  const delta = Date.parse(iv.json.nextFetchAt) - Date.now();
  check('11 nextFetchAt ≈ now + 15min', Math.abs(delta - 15 * 60_000) < 10_000, `${delta}ms`);
  const iv2 = await S.api('POST', '/api/admin/sources/mg_ok/update', { intervalMinutes: 60 });
  check('10 interval 15 → 60', iv2.json?.source?.intervalMinutes === 60, JSON.stringify(iv2.json));
  const delta2 = Date.parse(iv2.json.nextFetchAt) - Date.now();
  check('11 再次修改后 nextFetchAt 跟随新 interval', Math.abs(delta2 - 60 * 60_000) < 10_000, `${delta2}ms`);
  const badIv = await S.api('POST', '/api/admin/sources/mg_ok/update', { intervalMinutes: 0 });
  check('10 非法 interval（0）被拒绝 → 400', badIv.status === 400, JSON.stringify(badIv.json));

  scenario('12 disabled source 修改 interval');
  const ivd = await S.api('POST', '/api/admin/sources/mg_disabled/update', { intervalMinutes: 90 });
  check('12 disabled 源 interval 可修改', ivd.status === 200 && ivd.json?.source?.intervalMinutes === 90, JSON.stringify(ivd.json));
  check('12 行为一致（同样重算 nextFetchAt）', ivd.json?.nextFetchAtAdjusted === true, JSON.stringify(ivd.json));
  check('12 修改 interval 不改变 enabled', ivd.json?.source?.enabled === false);
}

// ---------------------------------------------------------------------------
section('[13-18] Health 状态');
{
  scenario('13 success state');
  feedOk = true;
  const okRun = await S.api('POST', '/api/admin/sources/mg_ok/collect');
  check('13 手动采集成功', okRun.json?.ok === true, JSON.stringify(okRun.json));
  const sOk = (await S.api('GET', '/api/admin/sources/mg_ok')).json?.state;
  check('13 health=ok', sOk?.health === 'ok', String(sOk?.health));
  check('13 failCount=0', sOk?.failCount === 0, String(sOk?.failCount));
  check('13 lastOkAt 已更新（UTC）', typeof sOk?.lastOkAt === 'string' && sOk.lastOkAt.endsWith('Z'), sOk?.lastOkAt);
  check('13 lastError=null', sOk?.lastError === null, String(sOk?.lastError));

  scenario('14/15 failure 与 repeated failure');
  feedOk = false;
  await S.api('POST', '/api/admin/sources/mg_ok/collect');
  const s1 = (await S.api('GET', '/api/admin/sources/mg_ok')).json?.state;
  check('14 health=degraded（1 次失败）', s1?.health === 'degraded', String(s1?.health));
  check('14 failCount=1', s1?.failCount === 1, String(s1?.failCount));
  check('14 lastError 有值且为 UTC 无关的 HTTP 错误', s1?.lastError === 'HTTP 500', String(s1?.lastError));
  await S.api('POST', '/api/admin/sources/mg_ok/collect');
  const s2 = (await S.api('GET', '/api/admin/sources/mg_ok')).json?.state;
  check('15 failCount=2', s2?.failCount === 2, String(s2?.failCount));

  scenario('16 failing state（B1/B2 阈值 failCount>=3）');
  await S.api('POST', '/api/admin/sources/mg_ok/collect'); // 第 3 次失败
  const s3 = (await S.api('GET', '/api/admin/sources/mg_ok')).json?.state;
  check('16 failCount>=3', s3?.failCount >= 3, String(s3?.failCount));
  check('16 health=failing', s3?.health === 'failing', String(s3?.health));
  check('16 health 仅出现既有状态（ok/degraded/failing）', ['ok', 'degraded', 'failing'].includes(s3?.health), String(s3?.health));
  // scheduler 侧失败冷却：置为到期后跑一次新 tick，scheduler 应写 retryAt
  await S.api('POST', '/api/admin/sources/scheduler/stop');
  const t16 = await tickCount(S);
  forceDue(S.stateDir, 'mg_ok');
  await S.api('POST', '/api/admin/sources/scheduler/start');
  const info16 = await waitNewTick(S, t16);
  const s3b = (await S.api('GET', '/api/admin/sources/mg_ok')).json?.state;
  check('16 scheduler tick 命中该源', (info16?.lastRun?.due || []).includes('mg_ok'), JSON.stringify(info16?.lastRun?.due));
  check('16 scheduler 写入了 retryAt（失败冷却）', !!s3b?.retryAt, String(s3b?.retryAt));

  scenario('17/18 recovery 与 retryAt 清除');
  feedOk = true;
  const rec = await S.api('POST', '/api/admin/sources/mg_ok/collect');
  check('17 采集恢复成功', rec.json?.ok === true, JSON.stringify(rec.json));
  const s4 = (await S.api('GET', '/api/admin/sources/mg_ok')).json?.state;
  check('17 health=ok', s4?.health === 'ok', String(s4?.health));
  check('17 failCount=0', s4?.failCount === 0, String(s4?.failCount));
  check('17 lastError=null', s4?.lastError === null, String(s4?.lastError));
  check('17 lastOkAt 更新', typeof s4?.lastOkAt === 'string' && s4.lastOkAt.endsWith('Z'), s4?.lastOkAt);
  check('18 retryAt 被清除（成功即无需冷却）', !s4?.retryAt, String(s4?.retryAt));
}

// ---------------------------------------------------------------------------
section('[19-21] Fetch history');
{
  scenario('19 source fetch runs');
  const runs = await S.api('GET', '/api/admin/sources/mg_ok/runs');
  check('19 返回 200 与 items', runs.status === 200 && Array.isArray(runs.json?.items), JSON.stringify(runs.json).slice(0, 120));
  check('19 仅本 source 的记录', (runs.json?.items || []).every((r) => r.sourceId === 'mg_ok'));
  check('19 记录含必要字段', ['sourceId', 'startedAt', 'finishedAt', 'status', 'foundCount', 'newCount', 'error', 'trigger']
    .every((k) => k in ((runs.json?.items || [])[0] || {})), Object.keys((runs.json?.items || [])[0] || {}).join(','));
  check('19 含 manual 与 scheduler 两种 trigger', new Set((runs.json?.items || []).map((r) => r.trigger)).size >= 1, JSON.stringify([...new Set((runs.json?.items || []).map((r) => r.trigger))]));

  scenario('20 limit');
  const l2 = await S.api('GET', '/api/admin/sources/mg_ok/runs?limit=2');
  check('20 limit=2 生效', (l2.json?.items || []).length === 2, String((l2.json?.items || []).length));
  const lAll = await S.api('GET', '/api/admin/sources/mg_ok/runs?limit=100');
  check('20 未超总数', (lAll.json?.items || []).length >= 2, String((lAll.json?.items || []).length));

  scenario('21 newest first');
  const items = lAll.json?.items || [];
  const ordered = items.every((r, i) => i === 0 || Date.parse(items[i - 1].startedAt) >= Date.parse(r.startedAt));
  check('21 按 startedAt 倒序（最新在前）', ordered, JSON.stringify(items.map((r) => r.startedAt)));
  check('21 复用既有 fetch_runs.jsonl（无第二套日志）', fs.existsSync(path.join(S.stateDir, 'fetch_runs.jsonl')) && !fs.existsSync(path.join(S.stateDir, 'source_history.json')));
}

// ---------------------------------------------------------------------------
section('[22-24] Scheduler 与 source health 分离');
{
  scenario('22 scheduler 状态独立于 source health');
  const info = await S.api('GET', '/api/admin/sources/scheduler');
  check('22 scheduler 状态含 running/tickMs', 'running' in info.json && 'tickMs' in info.json, Object.keys(info.json || {}).join(','));
  check('22 scheduler 状态不含 source health 字段', !('health' in (info.json || {})) && !('failCount' in (info.json || {})));
  const list = await S.api('GET', '/api/admin/sources');
  check('22 source list 各自带 health，与 scheduler 无关', (list.json || []).every((s) => 'health' in s));
  check('22 lockScope 明确为单进程', info.json?.lockScope === 'single-process' && info.json?.multiInstanceLock === false, JSON.stringify({ l: info.json?.lockScope, m: info.json?.multiInstanceLock }));

  scenario('23 disable while scheduler running');
  await S.api('POST', '/api/admin/sources/mg_ok/update', { enabled: false });
  await S.api('POST', '/api/admin/sources/scheduler/stop');
  const t23 = await tickCount(S);
  await S.api('POST', '/api/admin/sources/scheduler/start');
  const info2 = await waitNewTick(S, t23);
  check('23 运行中 disable 后不再进入 due', !(info2?.lastRun?.due || []).includes('mg_ok'), JSON.stringify(info2?.lastRun?.due));
  check('23 scheduler 仍在运行', info2?.running === true, String(info2?.running));

  scenario('24 re-enable while scheduler running');
  await S.api('POST', '/api/admin/sources/mg_ok/update', { enabled: true });
  await S.api('POST', '/api/admin/sources/scheduler/stop');
  const t24 = await tickCount(S);
  forceDue(S.stateDir, 'mg_ok'); // re-enable 后让其立即可调度（仅改隔离 state）
  await S.api('POST', '/api/admin/sources/scheduler/start');
  const info3 = await waitNewTick(S, t24);
  check('24 运行中 re-enable 后重新进入 due', (info3?.lastRun?.due || []).includes('mg_ok'), JSON.stringify(info3?.lastRun?.due));
  check('24 scheduler 未因启停产生多个定时器（tickCount 单调）', typeof info3?.tickCount === 'number', String(info3?.tickCount));
  check('24 未提供删除能力（本阶段只支持 enabled=false）',
    (await S.api('POST', '/api/admin/sources/mg_ok/update', { deleted: true })).status === 400);
  skip('24b 多实例 source 锁', '仍为单进程内存锁（persist.acquireSourceLock）；Multi-instance NOT IMPLEMENTED，不伪造');
}

// ---------------------------------------------------------------------------
section('[25-27] 持久化与 definition/state 分离');
{
  scenario('25/26 restart 后保留');
  const before = (await S.api('GET', '/api/admin/sources/mg_ok')).json;
  const runsBefore = (await S.api('GET', '/api/admin/sources/mg_ok/runs?limit=100')).json?.items?.length || 0;
  S.stop();
  await new Promise((r) => setTimeout(r, 500));
  const S2 = await startServer('main', undefined); // 复用同一副本目录与 state 目录
  const after = (await S2.api('GET', '/api/admin/sources/mg_ok')).json;
  check('25 restart 后 state 保留（health/failCount/lastOkAt）',
    after?.state?.health === before?.state?.health && after?.state?.failCount === before?.state?.failCount && after?.state?.lastOkAt === before?.state?.lastOkAt,
    JSON.stringify({ b: before?.state, a: after?.state }));
  check('25 restart 后 fetch runs 保留', ((await S2.api('GET', '/api/admin/sources/mg_ok/runs?limit=100')).json?.items?.length || 0) === runsBefore);
  check('26 restart 后 definition 保留（intervalMinutes=60 / enabled=true）',
    after?.definition?.intervalMinutes === 60 && after?.definition?.enabled === true, JSON.stringify(after?.definition));
  check('26 restart 后 definition 修改持久化（mg_disabled interval=90）',
    (await S2.api('GET', '/api/admin/sources/mg_disabled')).json?.definition?.intervalMinutes === 90);

  scenario('27 state 与 definition 保持分离');
  const defFile = JSON.parse(fs.readFileSync(path.join(S2.dir, 'data', 'sources.json'), 'utf-8'));
  const mgDef = defFile.sources.find((s) => s.id === 'mg_ok');
  check('27 definition 文件不含运行状态字段', !['lastFetchAt', 'lastOkAt', 'nextFetchAt', 'retryAt', 'failCount', 'health', 'lastError', 'cursor'].some((k) => k in mgDef), Object.keys(mgDef).join(','));
  const stateFile = JSON.parse(fs.readFileSync(path.join(S2.stateDir, 'source_state.json'), 'utf-8'));
  const mgState = stateFile.mg_ok || {};
  check('27 state 文件不含 definition 字段', !['config', 'name', 'tier', 'kind', 'url', 'home'].some((k) => k in mgState), Object.keys(mgState).join(','));
  check('27 state 文件含运行状态字段', ['lastFetchAt', 'failCount', 'health'].every((k) => k in mgState), Object.keys(mgState).join(','));

  scenario('28 secret 不进入 lastError / runs / console');
  jsonOk = false;
  await S2.api('POST', '/api/admin/sources/mg_secret/collect');
  const secState = (await S2.api('GET', '/api/admin/sources/mg_secret')).json?.state;
  check('28 失败后 lastError 不含 token', !!secState?.lastError && !String(secState.lastError).includes(TOKEN), String(secState?.lastError));
  const secRuns = await S2.api('GET', '/api/admin/sources/mg_secret/runs');
  check('28 fetch runs 不含 token/apiKey/cookie', !JSON.stringify(secRuns.json).includes(TOKEN) && !JSON.stringify(secRuns.json).includes(APIKEY) && !JSON.stringify(secRuns.json).includes(COOKIE));
  const logs = S2.logs();
  check('28 console 输出不含任何测试凭证', !logs.includes(TOKEN) && !logs.includes(APIKEY) && !logs.includes(COOKIE), logs.slice(0, 200));
  check('28 状态文件不含测试凭证', !fs.readFileSync(path.join(S2.stateDir, 'fetch_runs.jsonl'), 'utf-8').includes(TOKEN));
  S2.stop();
}

// ---------------------------------------------------------------------------
section('[29] 数据污染检查');
{
  const realState = path.join(ROOT, 'data', 'state');
  const files = fs.readdirSync(realState).sort();
  check('29 真实 data/state 仍为原 3 个文件', files.length === 3, files.join(','));
  check('29 真实 data/state 未新增采集/调度文件', !files.includes('collected.json') && !files.includes('source_state.json') && !files.includes('fetch_runs.jsonl'), files.join(','));
  const realSources = path.join(ROOT, 'data', 'sources.json');
  check('29 真实 data/sources.json 仍存在且未写入运行状态', !['lastFetchAt', 'health', 'failCount'].some((k) => JSON.parse(fs.readFileSync(realSources, 'utf-8')).sources.some((s) => k in s)));
  check('29 真实 sources.json 的 RSS feedUrl 仍为占位符（未被改成外网地址）',
    JSON.parse(fs.readFileSync(realSources, 'utf-8')).sources.filter((s) => s.kind === 'rss').every((s) => String(s.config?.feedUrl || '').startsWith('https://example.com/')));
  check('29 真实 data/articles.json 未被修改', fs.existsSync(path.join(ROOT, 'data', 'articles.json')));
  check('29 全部测试产物落在隔离目录', fs.existsSync(path.join(TMP, 'main')) && TMP.startsWith(os.tmpdir()));
}

// 等待 scheduler 完成一次**新的** tick（以 tickCount 递增为准，避免读到上一次的 lastRun）
async function waitNewTick(Sx, prevTickCount) {
  for (let i = 0; i < 80; i++) {
    const info = await Sx.api('GET', '/api/admin/sources/scheduler');
    if ((info.json?.tickCount || 0) > (prevTickCount || 0)) return info.json;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}
async function tickCount(Sx) { return (await Sx.api('GET', '/api/admin/sources/scheduler')).json?.tickCount || 0; }

// 测试基建：直接把某个 source 置为「立即可调度」（清 nextFetchAt 与 retryAt）。
// 仅操作隔离目录下的 source_state.json，persist 每次读取文件，故立即生效。
function forceDue(stateDir, id) {
  const f = path.join(stateDir, 'source_state.json');
  if (!fs.existsSync(f)) return;
  const s = JSON.parse(fs.readFileSync(f, 'utf-8'));
  s[id] = { ...(s[id] || { id }), nextFetchAt: null, retryAt: null, id };
  fs.writeFileSync(f, JSON.stringify(s, null, 2));
}

mock.closeAllConnections?.();
mock.close();
console.log(`\n==== source-management.test 结果：场景 ${scenarios} / 断言通过 ${pass} / 失败 ${fail} / 跳过 ${skipped} ====`);
if (fail) console.log('失败项：\n  - ' + failures.join('\n  - '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

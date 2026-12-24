// FinHOT 回归测试入口（零额外依赖；覆盖持久化、调度、采集、行情、自选、简报、推送与告警）
// 用法：npm test 或 node scripts/test.mjs
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 默认运行全部环境无关、可在干净克隆与已有 data/state 环境下稳定通过的回归套件（25 个）
const SUITES = [
  'tests/persist.test.mjs',
  'tests/tasks.test.mjs',
  'tests/tasks-date-semantics.test.mjs',
  'tests/scheduler.test.mjs',
  'tests/server-automation.test.mjs',
  'tests/rss-sources.test.mjs',
  'tests/json-sources.test.mjs',
  'tests/asset-registry.test.mjs',
  'tests/asset-association.test.mjs',
  'tests/event-market.test.mjs',
  'tests/market-providers.test.mjs',
  'tests/market-quality-contract.test.mjs',
  'tests/market-report-quality.test.mjs',
  'tests/frontend-ticker.test.mjs',
  'tests/watchlist-repository.test.mjs',
  'tests/watchlist-api.test.mjs',
  'tests/watchlist-digest.test.mjs',
  'tests/watchlist-frontend.test.mjs',
  'tests/digest-builder.test.mjs',
  'tests/digest-repository.test.mjs',
  'tests/digest-runs.test.mjs',
  'tests/digest-scheduler.test.mjs',
  'tests/digest-status-api.test.mjs',
  'tests/digest-frontend.test.mjs',
  'tests/notify-alerts.test.mjs',
];

let passed = 0;
const failed = [];
const t0 = Date.now();

for (const rel of SUITES) {
  const full = path.join(ROOT, rel);
  const res = spawnSync(process.execPath, [full], {
    cwd: ROOT,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.status === 0) {
    passed++;
    console.log(`[PASS] ${rel}`);
  } else {
    failed.push(rel);
    console.error(`[FAIL] ${rel} (exit ${res.status})`);
    const tail = `${res.stdout || ''}\n${res.stderr || ''}`.trim().split('\n').slice(-12).join('\n');
    if (tail) console.error(tail);
  }
}

const sec = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`\nFinHOT regression suite: ${passed}/${SUITES.length} passed (${sec}s)`);
if (failed.length > 0) {
  console.error(`Failed suites: ${failed.join(', ')}`);
  process.exit(1);
}

// ============================================================================
// FinHOT 推送、告警与 .env/LLM 状态测试（隔离目录，不污染生产 data/state）
// ============================================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-notify-alerts-'));
process.env.FINHOT_STATE_DIR = TMP;

const { loadDotEnv } = await import('../lib/env.js');
const { getLLMStatus } = await import('../lib/providers.js');
const notify = await import('../lib/notify.js');
const alerts = await import('../lib/alerts.js');

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(`${name}${detail ? ' (' + detail + ')' : ''}`); console.log(`  ✗ ${name} ${detail}`); }
}

// 1) .env loader
console.log('\n[1] .env 加载器与环境变量优先级');
{
  const envFile = path.join(TMP, '.env.test');
  fs.writeFileSync(envFile, 'FINHOT_TEST_A=from_file\nFINHOT_TEST_B=from_file\n');
  process.env.FINHOT_TEST_A = 'from_env';
  const r = loadDotEnv(envFile);
  check('加载成功', r.loaded === true && r.count === 1, JSON.stringify(r));
  check('不覆盖已有环境变量', process.env.FINHOT_TEST_A === 'from_env');
  check('注入未设置变量', process.env.FINHOT_TEST_B === 'from_file');
  delete process.env.FINHOT_TEST_A;
  delete process.env.FINHOT_TEST_B;
}

// 2) LLM status redaction
console.log('\n[2] getLLMStatus 脱敏检查');
{
  const prevBase = process.env.LLM_BASE_URL;
  const prevKey = process.env.LLM_API_KEY;
  process.env.LLM_BASE_URL = 'https://api.openai.com/v1';
  process.env.LLM_API_KEY = 'sk-super-secret-value-123';
  const st = getLLMStatus();
  check('enabled=true', st.enabled === true);
  check('仅暴露 host', st.baseHost === 'api.openai.com', st.baseHost);
  check('绝不泄露 API Key', !JSON.stringify(st).includes('sk-super-secret'));
  if (prevBase === undefined) delete process.env.LLM_BASE_URL; else process.env.LLM_BASE_URL = prevBase;
  if (prevKey === undefined) delete process.env.LLM_API_KEY; else process.env.LLM_API_KEY = prevKey;
}

// 3) Notification delivery, dedup, failure & retry
console.log('\n[3] 统一推送层（Telegram / 企业微信 / Email + 幂等 + 失败重试）');
{
  process.env.NOTIFY_TELEGRAM_BOT_TOKEN = '123:TEST_TOKEN';
  process.env.NOTIFY_TELEGRAM_CHAT_ID = '-100999';
  process.env.NOTIFY_WECHAT_WEBHOOK = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=TEST_KEY';
  process.env.NOTIFY_EMAIL_WEBHOOK = 'https://mail.test/send';
  process.env.NOTIFY_EMAIL_FROM = 'FinHOT <no-reply@finhot.test>';
  process.env.NOTIFY_EMAIL_TO = 'user@finhot.test';

  const ch = notify.getConfiguredChannels();
  check('三渠道均识别为已配置', ch.telegram && ch.wechat && ch.email && ch.active.length === 3);

  const calls = [];
  const okFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ errcode: 0 }) };
  };

  const r1 = await notify.sendNotification({
    kind: 'daily_report',
    title: 'FinHOT 财经日报 · 2026-12-13',
    body: '测试正文',
    dedupKey: 'daily_report:2026-12-13',
    fetchImpl: okFetch,
  });
  check('三渠道推送成功', r1.ok === true && r1.results.length === 3 && r1.results.every((x) => x.status === 'SUCCESS'));
  check('发出 3 次请求', calls.length === 3);

  // 幂等：同 dedupKey 不重复发送
  const r2 = await notify.sendNotification({
    kind: 'daily_report',
    title: 'FinHOT 财经日报 · 2026-12-13',
    body: '测试正文',
    dedupKey: 'daily_report:2026-12-13',
    fetchImpl: okFetch,
  });
  check('同 dedupKey 跳过重复推送', r2.results.every((x) => x.status === 'SKIPPED') && calls.length === 3);

  // 失败记录 + 重试恢复
  const failFetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
  const rf = await notify.sendNotification({
    kind: 'test',
    title: '模拟失败',
    body: '失败测试',
    channels: ['wechat'],
    fetchImpl: failFetch,
  });
  check('失败被记录为 FAILED', rf.ok === false && rf.results[0].status === 'FAILED');
  const failedRunId = rf.results[0].id;
  const rr = await notify.retryNotification(failedRunId, { fetchImpl: okFetch });
  check('失败记录重试后恢复 SUCCESS', rr.ok === true && rr.run.status === 'SUCCESS' && rr.run.attempts === 2);

  // 开关关闭后跳过
  notify.updateNotifyConfig({ breakingNewsPush: false });
  const rb = await notify.pushBreakingNews([{ id: 'e1', key: 'th:降息', title: '美联储降息', hotness: 95, sourceCount: 4 }], { fetchImpl: okFetch });
  check('关闭 breakingNewsPush 后跳过推送', rb.skipped === true && rb.pushed === 0);

  // 开启后命中高热度事件推送
  notify.updateNotifyConfig({ breakingNewsPush: true, breakingMinHotness: 60 });
  const rb2 = await notify.pushBreakingNews([{ id: 'e1', key: 'th:降息', title: '美联储降息', hotness: 95, sourceCount: 4 }], { fetchImpl: okFetch });
  check('开启后重大事件成功推送', rb2.candidates === 1 && rb2.pushed === 1);
}

// 4) Alerts engine
console.log('\n[4] 失败告警检测、去重、推送与确认');
{
  let alertPushed = 0;
  const mockFetch = async () => { alertPushed++; return { ok: true, status: 200, json: async () => ({ errcode: 0 }) }; };
  const overrides = {
    threshold: 2,
    tasks: { report: { status: 'FAILED', failureCount: 2, errorMessage: 'boom' } },
    sourceState: { cnbc: { failCount: 3, health: 'error', lastError: 'timeout' } },
    market: { lastStatus: 'FAILED', lastError: 'provider_500', lastRefreshAt: '2026-12-13T00:00:00Z' },
    digest: { lastResult: 'SUCCESS' },
    llm: { budget: { hardCapHit: true, totalTokens: 200000, maxTokensPerDay: 200000, date: '2026-12-13' } },
    notifyRuns: [],
  };
  const ev1 = await alerts.evaluateAlerts({ notify: true, overrides, fetchImpl: mockFetch });
  check('检测到 4 类异常条件', ev1.activeConditions === 4 && ev1.createdCount === 4, JSON.stringify(ev1));
  check('告警已通过推送渠道发送', alertPushed > 0 && ev1.created.every((a) => a.notified === true));

  // 二次评估去重
  const prevPushed = alertPushed;
  const ev2 = await alerts.evaluateAlerts({ notify: true, overrides, fetchImpl: mockFetch });
  check('重复评估按 dedupKey 去重不刷屏', ev2.createdCount === 0 && alertPushed === prevPushed);

  // 确认告警
  const firstId = ev1.created[0].id;
  const ack = alerts.acknowledgeAlert(firstId);
  check('确认告警成功', ack.ok === true && ack.alert.acknowledged === true);
  const sum = alerts.getAlertsSummary();
  check('未确认计数减少为 3', sum.unacknowledgedCount === 3, String(sum.unacknowledgedCount));
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n==== notify-alerts.test 结果：通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：', fails.join(' | '));
process.exit(fail ? 1 : 0);

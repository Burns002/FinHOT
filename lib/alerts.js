// ============================================================================
// FinHOT 失败告警模块（Failure Alerts）
//
// 监控维度：
//   1. 管线/日报任务连续失败（task_state）
//   2. 信源采集连续失败（source_state）
//   3. 行情刷新失败（market_schedule）
//   4. 个人简报生成失败（digest scheduler）
//   5. AI 每日预算硬上限触发（ai_budget）
//   6. 推送投递失败（notify_runs，不含 alert 自身以免递归风暴）
//
// 特性：
//   - 按 (code + 上海日历日) 去重，避免重复告警轰炸；
//   - 持久化在 FINHOT_STATE_DIR/alerts.json（上限 200 条）；
//   - 支持确认（acknowledge）与经 lib/notify.js 推送给管理员。
// ============================================================================

import crypto from 'node:crypto';
import * as persist from './persist.js';
import { getLLMStatus } from './providers.js';
import { sendNotification, listNotifyRuns } from './notify.js';
import { getMarketSchedulerInfo } from './market/scheduler.js';
import { getDigestSchedulerInfo } from './digest/scheduler.js';

const ALERTS_FILE = 'alerts.json';
const MAX_ALERTS = 200;

function isAlertsEnabled() {
  const v = process.env.ALERTS_ENABLED;
  if (v === undefined || v === '') return true;
  return !['0', 'false', 'no', 'off'].includes(String(v).trim().toLowerCase());
}

function getFailThreshold() {
  const n = Number(process.env.ALERT_FAIL_THRESHOLD);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 2;
}

function loadAlerts() {
  const r = persist.readStateJson(ALERTS_FILE);
  if (r.status === 'ok' && r.data && Array.isArray(r.data.items)) return r.data.items;
  return [];
}

function saveAlerts(items) {
  const trimmed = items.length > MAX_ALERTS ? items.slice(-MAX_ALERTS) : items;
  persist.writeStateJson(ALERTS_FILE, { version: 1, items: trimmed });
  return trimmed;
}

export function listAlerts({ limit = 30, unacknowledgedOnly = false } = {}) {
  let items = loadAlerts();
  if (unacknowledgedOnly) items = items.filter((a) => !a.acknowledged);
  const n = Math.min(Math.max(1, Number(limit) || 30), MAX_ALERTS);
  return items.slice(-n).reverse();
}

export function acknowledgeAlert(id) {
  const items = loadAlerts();
  const item = items.find((a) => a.id === id);
  if (!item) return { ok: false, error: 'alert_not_found' };
  item.acknowledged = true;
  item.acknowledgedAt = new Date().toISOString();
  saveAlerts(items);
  return { ok: true, alert: item };
}

// ---------------------------------------------------------------------------
// 规则检测（纯读取当前各模块状态，产出候选告警列表）
// ---------------------------------------------------------------------------
export function detectAlertConditions(overrides = {}) {
  const threshold = overrides.threshold ?? getFailThreshold();
  const today = persist.shanghaiDate();
  const found = [];

  // 1) 任务状态（含日报 report）
  const tasks = overrides.tasks ?? persist.getTaskState();
  for (const [name, t] of Object.entries(tasks || {})) {
    if (t.status === 'FAILED' || (t.failureCount || 0) >= threshold) {
      found.push({
        code: `task_failed:${name}`,
        severity: name === 'report' ? 'critical' : 'warning',
        source: 'tasks',
        message: `任务 ${name} 异常（status=${t.status}，失败次数=${t.failureCount || 0}${t.errorMessage ? `，原因=${t.errorMessage}` : ''}）`,
        dedupKey: `alert:task:${name}:${today}:${t.failureCount || 0}`,
      });
    }
  }

  // 2) 信源采集状态
  const srcStates = overrides.sourceState ?? persist.getSourceState();
  for (const [id, st] of Object.entries(srcStates || {})) {
    if ((st.failCount || 0) >= threshold || st.health === 'error') {
      found.push({
        code: `source_failed:${id}`,
        severity: 'warning',
        source: 'sources',
        message: `信源 ${id} 采集连续失败（failCount=${st.failCount || 0}${st.lastError ? `，原因=${st.lastError}` : ''}）`,
        dedupKey: `alert:source:${id}:${today}:${st.failCount || 0}`,
      });
    }
  }

  // 3) 行情刷新状态
  const mkt = overrides.market ?? getMarketSchedulerInfo();
  if (mkt && mkt.lastStatus === 'FAILED') {
    found.push({
      code: 'market_refresh_failed',
      severity: 'warning',
      source: 'market',
      message: `行情自动刷新失败${mkt.lastError ? `（${mkt.lastError}）` : ''}`,
      dedupKey: `alert:market:${today}:${mkt.lastRefreshAt || 'none'}`,
    });
  }

  // 4) Personal Digest 状态
  const dig = overrides.digest ?? getDigestSchedulerInfo();
  if (dig && (dig.lastResult === 'FAILED' || dig.lastResult === 'DAILY_REPORT_NOT_FOUND')) {
    found.push({
      code: `digest_failed:${dig.lastResult}`,
      severity: 'warning',
      source: 'digest',
      message: `个人简报生成异常（result=${dig.lastResult}${dig.lastError ? `，原因=${dig.lastError}` : ''}）`,
      dedupKey: `alert:digest:${today}:${dig.lastRunId || dig.lastResult}`,
    });
  }

  // 5) AI 每日预算熔断
  const llm = overrides.llm ?? getLLMStatus();
  if (llm?.budget?.hardCapHit) {
    found.push({
      code: 'ai_budget_hard_cap',
      severity: 'critical',
      source: 'ai',
      message: `AI 每日预算已触达硬上限（${llm.budget.totalTokens}/${llm.budget.maxTokensPerDay} tokens），已自动回退启发式`,
      dedupKey: `alert:ai_budget:${llm.budget.date || today}`,
    });
  }

  // 6) 推送失败（仅监控非 alert 类型的推送失败）
  const notifyRuns = overrides.notifyRuns ?? listNotifyRuns({ limit: 10 });
  const recentFailed = (notifyRuns || []).filter((r) => r.kind !== 'alert' && r.status === 'FAILED');
  if (recentFailed.length >= threshold) {
    found.push({
      code: 'notify_delivery_failed',
      severity: 'warning',
      source: 'notify',
      message: `最近推送连续失败 ${recentFailed.length} 次（最近渠道：${recentFailed[0].channel}）`,
      dedupKey: `alert:notify:${today}:${recentFailed[0].id}`,
    });
  }

  return found;
}

// ---------------------------------------------------------------------------
// 执行告警评估 + 落盘 + 可选推送给管理员
// ---------------------------------------------------------------------------
export async function evaluateAlerts({ notify = true, overrides = {}, fetchImpl = fetch } = {}) {
  const enabled = isAlertsEnabled();
  const conditions = detectAlertConditions(overrides);
  const items = loadAlerts();
  const created = [];
  const nowIso = new Date().toISOString();

  for (const c of conditions) {
    if (items.some((x) => x.dedupKey === c.dedupKey)) continue;
    const rec = {
      id: `alt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      code: c.code,
      severity: c.severity,
      source: c.source,
      message: c.message,
      dedupKey: c.dedupKey,
      createdAt: nowIso,
      acknowledged: false,
      acknowledgedAt: null,
      notified: false,
    };
    if (enabled && notify) {
      const r = await sendNotification({
        kind: 'alert',
        title: `[FinHOT 告警/${c.severity.toUpperCase()}] ${c.code}`,
        body: c.message,
        dedupKey: c.dedupKey,
        fetchImpl,
      });
      rec.notified = !!(r.results && r.results.some((x) => x.status === 'SUCCESS'));
    }
    items.push(rec);
    created.push(rec);
  }

  if (created.length) saveAlerts(items);
  return {
    enabled,
    threshold: getFailThreshold(),
    activeConditions: conditions.length,
    createdCount: created.length,
    created,
    unacknowledgedCount: items.filter((a) => !a.acknowledged).length,
  };
}

export function getAlertsSummary({ limit = 20 } = {}) {
  const items = loadAlerts();
  return {
    enabled: isAlertsEnabled(),
    threshold: getFailThreshold(),
    unacknowledgedCount: items.filter((a) => !a.acknowledged).length,
    totalCount: items.length,
    items: items.slice(-Math.min(Math.max(1, Number(limit) || 20), MAX_ALERTS)).reverse(),
  };
}

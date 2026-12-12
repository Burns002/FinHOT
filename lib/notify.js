// ============================================================================
// FinHOT 统一推送层（Notification Layer）
//
// 支持渠道（零依赖，凭据只读环境变量 / .env，绝不落盘、绝不回传前端）：
//   - telegram : NOTIFY_TELEGRAM_BOT_TOKEN + NOTIFY_TELEGRAM_CHAT_ID
//   - wechat   : NOTIFY_WECHAT_WEBHOOK（企业微信群机器人）
//   - email    : NOTIFY_EMAIL_WEBHOOK + NOTIFY_EMAIL_FROM + NOTIFY_EMAIL_TO（+ 可选 NOTIFY_EMAIL_API_KEY）
//
// 支持场景与开关：
//   - daily_report    (dailyReportPush)
//   - personal_digest (personalDigestPush)
//   - breaking_news   (breakingNewsPush)
//   - alert           (始终受告警模块控制)
//   - test            (管理员测试推送)
//
// 幂等与重试：
//   - 同一 (channel, dedupKey) 已 SUCCESS → 跳过，不重复推送；
//   - 失败记录落 notify_runs.json（上限 200 条），支持按 runId 重试。
// ============================================================================

import crypto from 'node:crypto';
import * as persist from './persist.js';
import { redactSecrets } from './sources/redact.js';

const CONFIG_FILE = 'notify_config.json';
const RUNS_FILE = 'notify_runs.json';
const MAX_RUNS = 200;
const DEFAULT_TIMEOUT_MS = 10_000;

export const CHANNELS = Object.freeze(['telegram', 'wechat', 'email']);
export const NOTIFY_KINDS = Object.freeze(['daily_report', 'personal_digest', 'breaking_news', 'alert', 'test']);

function parseBoolEnv(name, fallback = true) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const s = String(v).trim().toLowerCase();
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  return fallback;
}

function parseNumEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function defaultConfig() {
  return {
    dailyReportPush: parseBoolEnv('NOTIFY_DAILY_REPORT', true),
    personalDigestPush: parseBoolEnv('NOTIFY_PERSONAL_DIGEST', true),
    breakingNewsPush: parseBoolEnv('NOTIFY_BREAKING_NEWS', true),
    breakingMinHotness: parseNumEnv('BREAKING_NEWS_MIN_HOTNESS', 60),
    breakingMinScore: parseNumEnv('BREAKING_NEWS_MIN_SCORE', 82),
  };
}

export function getNotifyConfig() {
  const def = defaultConfig();
  const r = persist.readStateJson(CONFIG_FILE);
  if (r.status === 'ok' && r.data && typeof r.data === 'object') {
    return { ...def, ...r.data };
  }
  return def;
}

export function updateNotifyConfig(patch = {}) {
  const cur = getNotifyConfig();
  const next = { ...cur };
  for (const k of ['dailyReportPush', 'personalDigestPush', 'breakingNewsPush']) {
    if (typeof patch[k] === 'boolean') next[k] = patch[k];
  }
  for (const k of ['breakingMinHotness', 'breakingMinScore']) {
    if (patch[k] !== undefined) {
      const n = Number(patch[k]);
      if (Number.isFinite(n) && n > 0) next[k] = n;
    }
  }
  next.updatedAt = new Date().toISOString();
  persist.writeStateJson(CONFIG_FILE, next);
  return next;
}

// ---------------------------------------------------------------------------
// 渠道配置检测（只读环境变量，对外只暴露布尔状态，绝不暴露密钥/Webhook）
// ---------------------------------------------------------------------------
export function getConfiguredChannels() {
  const telegram = !!(process.env.NOTIFY_TELEGRAM_BOT_TOKEN && process.env.NOTIFY_TELEGRAM_CHAT_ID);
  const wechat = !!process.env.NOTIFY_WECHAT_WEBHOOK;
  const email = !!(process.env.NOTIFY_EMAIL_WEBHOOK && process.env.NOTIFY_EMAIL_FROM && process.env.NOTIFY_EMAIL_TO);
  return {
    telegram,
    wechat,
    email,
    active: [telegram && 'telegram', wechat && 'wechat', email && 'email'].filter(Boolean),
  };
}

// ---------------------------------------------------------------------------
// 推送记录持久化（notify_runs.json）
// ---------------------------------------------------------------------------
function loadRuns() {
  const r = persist.readStateJson(RUNS_FILE);
  if (r.status === 'ok' && r.data && Array.isArray(r.data.items)) return r.data.items;
  return [];
}

function saveRuns(items) {
  const trimmed = items.length > MAX_RUNS ? items.slice(-MAX_RUNS) : items;
  persist.writeStateJson(RUNS_FILE, { version: 1, items: trimmed });
  return trimmed;
}

export function listNotifyRuns({ limit = 30, status = null, kind = null } = {}) {
  let items = loadRuns();
  if (status) items = items.filter((x) => x.status === status);
  if (kind) items = items.filter((x) => x.kind === kind);
  const n = Math.min(Math.max(1, Number(limit) || 30), MAX_RUNS);
  return items.slice(-n).reverse();
}

function hasSucceeded(channel, dedupKey) {
  if (!dedupKey) return false;
  return loadRuns().some((x) => x.channel === channel && x.dedupKey === dedupKey && x.status === 'SUCCESS');
}

function safeError(e) {
  const msg = String(e?.message || e || 'unknown_error');
  return String(redactSecrets(msg)).slice(0, 300);
}

// ---------------------------------------------------------------------------
// 渠道发送器
// ---------------------------------------------------------------------------
async function sendTelegram({ title, body }, fetchImpl) {
  const token = process.env.NOTIFY_TELEGRAM_BOT_TOKEN;
  const chatId = process.env.NOTIFY_TELEGRAM_CHAT_ID;
  if (!token || !chatId) throw new Error('telegram_not_configured');
  const text = `${title}\n\n${body}`.slice(0, 4000);
  const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`telegram_http_${res.status}`);
  return { ok: true };
}

async function sendWechat({ title, body }, fetchImpl) {
  const url = process.env.NOTIFY_WECHAT_WEBHOOK;
  if (!url) throw new Error('wechat_not_configured');
  const content = `### ${title}\n${body}`.slice(0, 4000);
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msgtype: 'markdown', markdown: { content } }),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`wechat_http_${res.status}`);
  const j = await res.json().catch(() => null);
  if (j && typeof j.errcode === 'number' && j.errcode !== 0) {
    throw new Error(`wechat_err_${j.errcode}`);
  }
  return { ok: true };
}

async function sendEmail({ title, body }, fetchImpl) {
  const url = process.env.NOTIFY_EMAIL_WEBHOOK;
  const from = process.env.NOTIFY_EMAIL_FROM;
  const to = process.env.NOTIFY_EMAIL_TO;
  const apiKey = process.env.NOTIFY_EMAIL_API_KEY;
  if (!url || !from || !to) throw new Error('email_not_configured');
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      from,
      to: to.split(',').map((s) => s.trim()).filter(Boolean),
      subject: title,
      text: body,
    }),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`email_http_${res.status}`);
  return { ok: true };
}

async function deliverToChannel(channel, msg, fetchImpl = fetch) {
  if (channel === 'telegram') return await sendTelegram(msg, fetchImpl);
  if (channel === 'wechat') return await sendWechat(msg, fetchImpl);
  if (channel === 'email') return await sendEmail(msg, fetchImpl);
  throw new Error(`unsupported_channel_${channel}`);
}

function isKindEnabled(kind, cfg) {
  if (kind === 'daily_report') return !!cfg.dailyReportPush;
  if (kind === 'personal_digest') return !!cfg.personalDigestPush;
  if (kind === 'breaking_news') return !!cfg.breakingNewsPush;
  return true; // alert / test
}

// ---------------------------------------------------------------------------
// 统一发送入口
// ---------------------------------------------------------------------------
export async function sendNotification({
  kind = 'test',
  title = '',
  body = '',
  dedupKey = null,
  channels = null,
  fetchImpl = fetch,
} = {}) {
  const cfg = getNotifyConfig();
  if (!isKindEnabled(kind, cfg)) {
    return { ok: true, skipped: true, reason: 'kind_disabled', results: [] };
  }
  const configured = getConfiguredChannels();
  const targets = Array.isArray(channels) && channels.length
    ? channels.filter((c) => CHANNELS.includes(c))
    : configured.active;

  if (!targets.length) {
    return { ok: false, skipped: true, reason: 'no_channels_configured', results: [] };
  }

  const runs = loadRuns();
  const results = [];
  const nowIso = new Date().toISOString();

  for (const ch of targets) {
    if (dedupKey && hasSucceeded(ch, dedupKey)) {
      results.push({ channel: ch, status: 'SKIPPED', reason: 'already_sent' });
      continue;
    }
    const run = {
      id: `ntf_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      kind,
      channel: ch,
      title: String(title).slice(0, 160),
      bodyPreview: String(body).slice(0, 500),
      dedupKey: dedupKey || null,
      status: 'PENDING',
      attempts: 1,
      createdAt: nowIso,
      lastAttemptAt: nowIso,
      error: null,
    };
    try {
      await deliverToChannel(ch, { title, body }, fetchImpl);
      run.status = 'SUCCESS';
    } catch (e) {
      run.status = 'FAILED';
      run.error = safeError(e);
    }
    runs.push(run);
    results.push({ id: run.id, channel: ch, status: run.status, error: run.error });
  }

  saveRuns(runs);
  const allOk = results.every((r) => r.status === 'SUCCESS' || r.status === 'SKIPPED');
  return { ok: allOk, skipped: false, results };
}

export async function retryNotification(runId, { fetchImpl = fetch } = {}) {
  const runs = loadRuns();
  const idx = runs.findIndex((r) => r.id === runId);
  if (idx < 0) return { ok: false, error: 'notify_run_not_found' };
  const run = runs[idx];
  if (run.status === 'SUCCESS') return { ok: true, alreadySucceeded: true, run };

  run.attempts = (run.attempts || 1) + 1;
  run.lastAttemptAt = new Date().toISOString();
  try {
    await deliverToChannel(run.channel, { title: run.title, body: run.bodyPreview || run.title }, fetchImpl);
    run.status = 'SUCCESS';
    run.error = null;
  } catch (e) {
    run.status = 'FAILED';
    run.error = safeError(e);
  }
  saveRuns(runs);
  return { ok: run.status === 'SUCCESS', run };
}

// ---------------------------------------------------------------------------
// 业务格式化器 + Breaking News 检测
// ---------------------------------------------------------------------------
export function formatDailyReportMessage(daily) {
  if (!daily || daily.status === 'FAILED') return null;
  const top = (daily.top5 || daily.sections?.top5 || []).slice(0, 5);
  const lines = [
    `日期：${daily.date}`,
    daily.overview ? `概览：${daily.overview}` : '',
    '',
    '【今日核心热点】',
    ...top.map((e, i) => `${i + 1}. ${e.title}（热度 ${Math.round(e.hotness || 0)}，${e.sourceCount || 0} 信源）`),
  ].filter((x) => x !== '');
  return {
    title: `FinHOT 财经日报 · ${daily.date}`,
    body: lines.join('\n'),
    dedupKey: `daily_report:${daily.date}`,
  };
}

export function formatPersonalDigestMessage(digest) {
  if (!digest || digest.status !== 'SUCCESS') return null;
  const evs = (digest.sections?.relevantEvents || []).slice(0, 5);
  const arts = (digest.sections?.importantArticles || []).slice(0, 5);
  const lines = [
    `日期：${digest.date}（命中 ${evs.length} 事件 / ${arts.length} 资讯）`,
    '',
    ...(evs.length ? ['【关注事件】', ...evs.map((e, i) => `${i + 1}. ${e.title}`)] : []),
    ...(arts.length ? ['', '【重点资讯】', ...arts.map((a, i) => `${i + 1}. ${a.title}`)] : []),
  ];
  return {
    title: `FinHOT 个人简报 · ${digest.date}`,
    body: lines.join('\n'),
    dedupKey: `personal_digest:${digest.date}`,
  };
}

export function detectBreakingNews(events = [], cfg = getNotifyConfig()) {
  const minHot = cfg.breakingMinHotness || 60;
  const minScore = cfg.breakingMinScore || 82;
  return (events || []).filter((e) => {
    const hot = Number(e?.hotness || 0);
    const maxScore = Math.max(0, ...(e?.relatedArticles || []).map((a) => Number(a?._score || a?.score || 0)));
    return hot >= minHot || maxScore >= minScore;
  });
}

export async function pushBreakingNews(events = [], { fetchImpl = fetch } = {}) {
  const cfg = getNotifyConfig();
  if (!cfg.breakingNewsPush) return { ok: true, skipped: true, reason: 'kind_disabled', pushed: 0 };
  const candidates = detectBreakingNews(events, cfg);
  let pushed = 0;
  const details = [];
  for (const ev of candidates.slice(0, 5)) {
    const key = `breaking:${ev.key || ev.id}`;
    const body = [
      `热度：${Math.round(ev.hotness || 0)} · 独立信源：${ev.sourceCount || 0}`,
      ev.summary || (ev.facts || [])[0] || '',
    ].filter(Boolean).join('\n');
    const r = await sendNotification({
      kind: 'breaking_news',
      title: `[重大事件] ${ev.title}`,
      body,
      dedupKey: key,
      fetchImpl,
    });
    if (r.results?.some((x) => x.status === 'SUCCESS')) pushed++;
    details.push({ eventId: ev.id, key, result: r });
  }
  return { ok: true, candidates: candidates.length, pushed, details };
}

export function getNotifyStatus({ limit = 20 } = {}) {
  return {
    channels: getConfiguredChannels(),
    config: getNotifyConfig(),
    recentRuns: listNotifyRuns({ limit }),
  };
}

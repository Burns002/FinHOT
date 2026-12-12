// ============================================================================
// 采集编排（Step 7-B1 / 7-B2）
//
// 单源采集：source → 按 kind 分派 reader → normalize → identityKey 幂等持久化
//          → 更新 source_state → 写 fetch_run。
//
// 边界（用户明确要求）：
//   - Step 7-B1：只允许 kind === 'rss'；Step 7-B2：增加 kind === 'json_list'。
//     其余类型（web_list / x_search / mp_account / external …）一律返回明确 unsupported。
//   - collector 严禁调用 LLM / AI 预筛；只做 fetch→normalize→dedup→persist。
//   - 单源失败不影响其他源（collectSource 内部 try/catch 隔离）。
//   - 失败时 cursor 不推进、nextFetchAt 不推进；成功后才推进。
//   - 单进程锁防同源重入（persist.acquireSourceLock，与任务锁命名空间隔离）。
// ============================================================================

import * as persist from '../persist.js';
import { fetchRss } from './rss.js';
import { fetchJsonList } from './json-list.js';
import { candidateToArticle } from './normalize.js';
import { computeAdaptiveInterval } from '../adaptive-intervals.js';

// B1/B2 仅开放 rss / json_list；其余留给后续阶段（Step 7-B3...）
const READERS = { rss: fetchRss, json_list: fetchJsonList };
export const SUPPORTED_KINDS = Object.keys(READERS);

// reader 结果归一化：
//   - rss.js（AIHOT rss.ts 语义）返回 { candidates, validator, notModified }
//   - json-list.js（AIHOT json-list.ts 语义）直接返回 Candidate[]
//     —— json_list 没有条件请求、没有分页游标，故 validator 恒为 null、notModified 恒 false，
//        cursor 因此保持原值（不推进也不清空），与该 reader 的真实语义一致。
async function runReader(reader, source) {
  const out = await reader(source);
  if (Array.isArray(out)) return { candidates: out, validator: null, notModified: false };
  return out;
}

// opts.trigger（Step 7-B4）：'manual' | 'scheduler'，仅用于 fetch_run 日志标注，
// 不参与采集/去重/状态逻辑（核心逻辑未改动）。
export async function collectSource(source, opts = {}) {
  if (!source || !source.id) return { ok: false, error: 'invalid source' };
  if (!READERS[source.kind]) {
    return { ok: false, error: `unsupported source kind: ${source.kind || 'unknown'}`, sourceId: source.id };
  }
  if (!persist.acquireSourceLock(source.id)) {
    return { ok: false, skipped: true, reason: 'source already running (single-process lock)', sourceId: source.id };
  }

  const startedAt = new Date().toISOString();
  let foundCount = 0;
  let newCount = 0;
  let status = 'ok';
  let error = null;

  try {
    // 把已持久化的 cursor 合并进 source（fetchRss 用 source.cursor?.rss 做 304 判断）
    const prior = persist.getSourceState(source.id);
    const effective = { ...source, cursor: prior?.cursor ?? source.cursor ?? null };

    const { candidates, validator, notModified } = await runReader(READERS[source.kind], effective);
    foundCount = candidates.length;

    for (const c of candidates) {
      const article = candidateToArticle(c, source.id);
      const r = persist.upsertCollected(article); // identityKey 幂等
      if (r.isNew) newCount++;
    }

    const now = new Date().toISOString();
    // Step 7-C3.2：成功路径的下一次间隔改用自适应值（Base → 历史活跃度 → 钳制）。
    // intervalMinutes 作为人工 Base 只读不写；retryAt 由 scheduler 在失败时处理，此处不受影响。
    const adaptiveMinutes = computeAdaptiveInterval(source, persist.getFetchRuns({ source: source.id }));
    const nextFetchAt = new Date(Date.now() + adaptiveMinutes * 60000).toISOString();
    persist.saveSourceState(source.id, {
      lastFetchAt: now,
      lastOkAt: now,
      lastError: null,
      failCount: 0,
      health: 'ok',
      // Step 7-C1：采集成功意味着「不再需要失败冷却」，清除 scheduler 写入的 retryAt。
      // 这是状态一致性（成功时冷却必然过期），不改变 B1/B2 的 failCount/health/nextFetchAt/cursor 语义。
      retryAt: null,
      nextFetchAt,
      cursor: validator ? { rss: validator } : (prior?.cursor ?? null),
    });
    if (notModified) { foundCount = 0; newCount = 0; } // 304：无新增，但属正常成功
  } catch (err) {
    const msg = err?.message || String(err);
    const prev = persist.getSourceState(source.id) || {};
    const fc = (prev.failCount || 0) + 1;
    // 失败：cursor 不推进、nextFetchAt 不推进（成功后才推进）
    persist.saveSourceState(source.id, {
      lastFetchAt: new Date().toISOString(),
      failCount: fc,
      lastError: msg,
      health: fc >= 3 ? 'failing' : (fc > 0 ? 'degraded' : 'ok'),
      cursor: prev.cursor ?? null,
      nextFetchAt: prev.nextFetchAt ?? null,
    });
    status = 'failed';
    error = msg;
  } finally {
    persist.releaseSourceLock(source.id);
  }

  const finishedAt = new Date().toISOString();
  persist.appendFetchRun({ sourceId: source.id, startedAt, finishedAt, status, foundCount, newCount, error, trigger: opts.trigger || 'manual' });
  return { ok: status === 'ok', sourceId: source.id, status, foundCount, newCount, startedAt, finishedAt, error };
}

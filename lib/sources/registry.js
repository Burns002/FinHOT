// ============================================================================
// Source Definition 注册表（Step 7-C1）
//
// 【Schema 分层（严格按现状，不新增字段）】
//   data/sources.json      —— source **definition**（静态定义）：
//     id / name / tier / kind / firstParty / participationMode / siteFulltext /
//     url / home / enabled / intervalMinutes / config
//     ※ FinHOT 现有 schema 一律 camelCase（firstParty / intervalMinutes），
//       不存在 first_party / interval_minutes（那是 AIHOT PostgreSQL 的列命名，本层不照搬）。
//   data/state/source_state.json —— source **state**（运行状态，由 collector/scheduler 写）：
//     lastFetchAt / lastOkAt / nextFetchAt / retryAt / failCount / health / lastError / cursor
//
// 【本文件职责】只做 definition 的「读 + 白名单更新 + 原子写」。
//   - 运行状态一律不写这里（避免每次 tick 重写 definition）。
//   - 可管理字段白名单：enabled / intervalMinutes（其余字段拒绝，不做隐式支持）。
//   - 不实现 source 删除（Step 7-C1 明确不做）。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
export const SOURCES_FILE = path.join(ROOT, 'data', 'sources.json');

// 允许通过管理接口修改的字段（其余一律拒绝并回报）
export const MANAGEABLE_FIELDS = ['enabled', 'intervalMinutes'];

export function readSourcesFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(SOURCES_FILE, 'utf-8'));
    return { meta: raw.meta ?? null, sources: Array.isArray(raw.sources) ? raw.sources : [] };
  } catch {
    return { meta: null, sources: [] };
  }
}

export function listSourceDefinitions() { return readSourcesFile().sources; }

export function getSourceDefinition(id) {
  return readSourcesFile().sources.find((s) => s && s.id === id) || null;
}

function normalizeEnabled(v) {
  if (typeof v === 'boolean') return v;
  if (v === 'true' || v === 1) return true;
  if (v === 'false' || v === 0) return false;
  return null; // 无法识别 → 拒绝
}

function normalizeInterval(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) return null; // 必须为正整数分钟
  return n;
}

/**
 * 更新 definition（仅白名单字段）。原子写：tmp → rename。
 * 返回 null 表示 source 不存在；否则返回 { source, changed, rejected, previous }。
 */
export function updateSourceDefinition(id, patch = {}) {
  const file = readSourcesFile();
  const idx = file.sources.findIndex((s) => s && s.id === id);
  if (idx < 0) return null;

  const current = file.sources[idx];
  const changed = {};
  const rejected = [];

  for (const [key, raw] of Object.entries(patch || {})) {
    if (!MANAGEABLE_FIELDS.includes(key)) { rejected.push(`${key} (not manageable)`); continue; }
    if (key === 'enabled') {
      const v = normalizeEnabled(raw);
      if (v === null) { rejected.push('enabled (must be boolean)'); continue; }
      if (current.enabled !== v) changed.enabled = v;
      current.enabled = v;
    }
    if (key === 'intervalMinutes') {
      const v = normalizeInterval(raw);
      if (v === null) { rejected.push('intervalMinutes (must be positive integer minutes)'); continue; }
      if (current.intervalMinutes !== v) changed.intervalMinutes = v;
      current.intervalMinutes = v;
    }
  }

  file.sources[idx] = current;
  const payload = JSON.stringify({ meta: file.meta ?? { note: 'FinHOT sources' }, sources: file.sources }, null, 2);
  const tmp = `${SOURCES_FILE}.tmp`;
  fs.writeFileSync(tmp, payload);
  fs.renameSync(tmp, SOURCES_FILE); // 原子替换（同分区 rename 覆盖）

  return { source: current, changed, rejected, previous: { enabled: undefined } };
}

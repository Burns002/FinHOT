// ============================================================================
// FinHOT Watchlist Repository（Step 8.6.7）
//
// 【职责边界】
// - 只负责「关注列表」的持久化：读取 / 添加 / 删除 / 整体覆盖。
// - 复用 persist.js 的通用原语（readStateJson / writeStateJson / stateFilePath），
//   【不修改】persist.js，不引入数据库 / Redis / MQ / 第三方依赖。
// - 受 FINHOT_STATE_DIR 隔离约束（与项目其他状态文件一致）。
//
// 【数据模型】watchlist.json
//   { companies: [稳定实体 id...], industries: [稳定实体 id...], updatedAt: ISO|null }
//   - 只存稳定实体 id（与前端 localStorage 旧结构、builder 输入结构三方同构）；
//   - 默认必须是真实的空列表，绝不伪造关注项；
//   - updatedAt 在每次成功写入时更新（沿用项目「UTC ISO 存储」约定）。
//
// 【错误语义（对齐 persist 的 missing/empty/ok/corrupt）】
// - missing / empty：可安全初始化，read 返回空列表（ok:true）。
// - corrupt：read 返回 ok:false + error:'corrupt_file'；写入类操作一律拒绝，
//   【绝不】静默覆盖损坏文件。
// - write_failed：writeStateJson 抛错被捕获，返回明确错误。
// - invalid_*：类型 / id 非法，返回明确错误，不写入。
//
// 【幂等语义】
// - 重复添加：ok:true + duplicate:true（不产生重复项）。
// - 删除不存在项：ok:true + notFound:true（稳定语义，不是错误）。
// ============================================================================

import * as persist from '../persist.js';

const FILE = 'watchlist.json';
export const WATCH_TYPES = ['companies', 'industries'];

function emptyWatchlist() {
  return { companies: [], industries: [], updatedAt: null };
}

// 归一化并去重（保序）；非法（非字符串数组 / 空串）返回 null
function normalizeList(v) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const x of v) {
    if (typeof x !== 'string' || !x.trim()) return null;
    if (!out.includes(x)) out.push(x);
  }
  return out;
}

// 读取（含 corrupt 判定）。返回 { ok, data, status, error? }
export function readWatchlist() {
  const r = persist.readStateJson(FILE);
  if (r.status === 'corrupt') {
    return { ok: false, error: 'corrupt_file', status: 'corrupt', data: emptyWatchlist() };
  }
  const raw = r.status === 'ok' && r.data && typeof r.data === 'object' ? r.data : {};
  const companies = normalizeList(raw.companies);
  const industries = normalizeList(raw.industries);
  if (companies === null || industries === null) {
    // 文件存在但结构非法：按“损坏”处理，绝不静默覆盖
    return { ok: false, error: 'corrupt_file', status: 'corrupt', data: emptyWatchlist() };
  }
  return {
    ok: true,
    status: r.status,
    data: { companies, industries, updatedAt: raw.updatedAt || null },
  };
}

// 安全读取（调度器用）：始终返回归一化结构；损坏时返回空列表（不抛、不崩）。
export function getWatchlist() {
  return readWatchlist().data;
}

function write(next) {
  try {
    persist.writeStateJson(FILE, { ...next, updatedAt: new Date().toISOString() });
  } catch (e) {
    return { ok: false, error: 'write_failed', message: e?.message || String(e) };
  }
  return { ok: true, data: readWatchlist().data };
}

// 整体覆盖（用于迁移 / 批量更新）
export function setWatchlist(next) {
  if (!next || typeof next !== 'object') return { ok: false, error: 'invalid_body' };
  const companies = normalizeList(next.companies);
  const industries = normalizeList(next.industries);
  if (companies === null) return { ok: false, error: 'invalid_companies' };
  if (industries === null) return { ok: false, error: 'invalid_industries' };
  const cur = readWatchlist();
  if (!cur.ok) return { ok: false, error: cur.error, status: cur.status };
  return write({ companies, industries });
}

// 添加单个实体（幂等）
export function addEntity(type, id) {
  if (!WATCH_TYPES.includes(type)) return { ok: false, error: 'invalid_type' };
  if (typeof id !== 'string' || !id.trim()) return { ok: false, error: 'invalid_id' };
  const cur = readWatchlist();
  if (!cur.ok) return { ok: false, error: cur.error, status: cur.status };
  const list = cur.data[type];
  if (list.includes(id)) {
    return { ok: true, added: false, duplicate: true, data: cur.data };
  }
  const w = write({ ...cur.data, [type]: [...list, id] });
  if (!w.ok) return w;
  return { ok: true, added: true, duplicate: false, data: w.data };
}

// 删除单个实体（不存在时语义稳定：ok + notFound）
export function removeEntity(type, id) {
  if (!WATCH_TYPES.includes(type)) return { ok: false, error: 'invalid_type' };
  if (typeof id !== 'string' || !id.trim()) return { ok: false, error: 'invalid_id' };
  const cur = readWatchlist();
  if (!cur.ok) return { ok: false, error: cur.error, status: cur.status };
  const list = cur.data[type];
  if (!list.includes(id)) {
    return { ok: true, removed: false, notFound: true, data: cur.data };
  }
  const w = write({ ...cur.data, [type]: list.filter((x) => x !== id) });
  if (!w.ok) return w;
  return { ok: true, removed: true, notFound: false, data: w.data };
}

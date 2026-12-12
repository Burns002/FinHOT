// ============================================================================
// FinHOT Personal Digest Repository（Step 8.6.3）
//
// 【职责边界】
// - 只负责 Digest 的保存 / 读取 / 覆盖 / 查询。生成逻辑在 builder.js。
// - 复用 persist.js 的通用原语（stateFilePath / readStateJson / writeStateJson），
//   【不修改】persist.js，也不引入新的存储引擎。
// - 同样受 FINHOT_STATE_DIR 隔离约束（与项目其他状态文件一致）。
//
// 【持久化规范（对齐 persist 的 missing/empty/ok/corrupt 语义）】
// - 存储文件：personal_digests.json（对象，键为 digestId = personal-digest-${date}）。
// - 同日期 upsert：digestId 含日期，故同日覆盖、不产生重复逻辑记录。
// - 缺失 / 空文件：可安全初始化（视为 {} 后写入）。
// - 损坏文件：readStateJson 返回 'corrupt'，【不】被静默覆盖 —— saveDigest 返回明确错误，
//   由调用方决定恢复策略。
// - 写入失败：writeStateJson 抛错被捕获，返回明确错误（write_failed）。
// ============================================================================

import * as persist from '../persist.js';

const FILE = 'personal_digests.json';

function digestIdForDate(date) {
  return `personal-digest-${date}`;
}

export function getDigest(date) {
  const r = persist.readStateJson(FILE);
  const all = r.status === 'ok' ? r.data : {};
  return all[digestIdForDate(date)] || null;
}

export function listDigests() {
  const r = persist.readStateJson(FILE);
  const all = r.status === 'ok' ? r.data : {};
  return Object.values(all).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

// 按 digestId 幂等 upsert。
// 返回：{ ok:true } | { ok:false, error, ... }
export function saveDigest(digest) {
  if (!digest || !digest.digestId) return { ok: false, error: 'invalid_digest' };

  const cur = persist.readStateJson(FILE);
  // 损坏文件不得被静默覆盖：交给调用方处理，不写入新内容。
  if (cur.status === 'corrupt') {
    return { ok: false, error: 'corrupt_file', status: 'corrupt' };
  }
  const all = cur.status === 'ok' ? cur.data : {};

  // 明确覆盖策略：同 digestId（=同日期同版本）直接覆盖，不新增第二份逻辑摘要。
  all[digest.digestId] = digest;

  try {
    persist.writeStateJson(FILE, all);
  } catch (e) {
    return { ok: false, error: 'write_failed', message: e?.message || String(e) };
  }
  return { ok: true };
}

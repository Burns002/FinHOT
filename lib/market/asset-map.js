// ============================================================================
// Step 8.4.2 — Market Snapshot → Asset Registry 对齐（纯函数、只读）
//
// 【职责】把 Step 8.2 的 Market Snapshot 的每条 quote，经 Asset Registry 映射为
// 稳定的 assetId。**不接 Event、不做历史行情、不落盘、不联网、不调用 AI。**
//
// 【匹配规则】（严格使用 Registry，不自建第二套映射表）
//   1) 先看 quote.symbol（若有）  2) 再看 quote.name
//   - 两者都命中且交集唯一 → resolved（matchedBy='symbol+name'）
//   - 仅一方命中           → resolved（matchedBy='symbol' | 'name'）
//   - 交集为空（指向不同 Asset）→ conflict（reason='symbol_name_mismatch'，不猜）
//   - 交集/命中 >1 个 Asset  → ambiguous（保留 candidates，不猜）
//   - 都未命中              → unresolved
//   - resolved 后校验 quote.assetType / quote.market 与 Asset 的一致性，
//     明显冲突 → conflict（reason='asset_type_mismatch' | 'market_mismatch'）
//
// 【不变式】
//   - **不修改输入 snapshot / quote**；输出中的 quote 为其副本。
//   - 输出顺序与输入 `snapshot.quotes` **完全一致**；**不去重**（同 assetId 多条各自保留）。
//   - 不猜 symbol、不猜 exchange、不自动创建 asset。
//   - 时间语义沿用 snapshot（`updatedAt` / quote `timestamp`），本层不重新定义时间模型。
// ============================================================================

import { loadAssets, resolveAsset, getAssetById } from '../assets/registry.js';

const KNOWN_TYPES = new Set(['stock', 'index', 'commodity', 'fx']);

// 查询 → 候选 id 列表：null 表示「无查询信息」；[] 表示「无匹配」。
function resolveCandidates(query, assets) {
  if (typeof query !== 'string' || query.trim() === '') return null;
  const r = resolveAsset(query, assets);
  if (r === null) return [];
  if (r.status === 'ambiguous') return r.candidates.map((c) => c.id);
  return [r.asset.id];
}

function intersect(a, b) {
  const sb = new Set(b);
  return a.filter((x) => sb.has(x));
}

function quoteCopy(q) {
  return { ...q };
}

function baseResult(q, status, matchedBy) {
  return {
    assetId: null,
    status,
    matchedBy,
    sourceName: typeof q.name === 'string' ? q.name : null,
    assetType: KNOWN_TYPES.has(q.assetType) ? q.assetType : (q.assetType ?? null),
    market: q.market ?? null,
  };
}

// 单条 quote → 映射结果
function mapQuote(q, assets) {
  const symC = resolveCandidates(q.symbol, assets);
  const nameC = resolveCandidates(q.name, assets);

  let status = 'unresolved';
  let matchedBy = null;
  let assetId = null;
  let candidates = null;
  let reason = null;

  const hasSym = Array.isArray(symC) && symC.length > 0;
  const hasName = Array.isArray(nameC) && nameC.length > 0;

  if (hasSym && hasName) {
    const inter = intersect(symC, nameC);
    if (inter.length === 1) { status = 'resolved'; assetId = inter[0]; matchedBy = 'symbol+name'; }
    else if (inter.length > 1) { status = 'ambiguous'; candidates = inter; matchedBy = 'symbol+name'; }
    else { status = 'conflict'; reason = 'symbol_name_mismatch'; candidates = [...new Set([...symC, ...nameC])]; matchedBy = 'symbol+name'; }
  } else if (hasSym) {
    if (symC.length === 1) { status = 'resolved'; assetId = symC[0]; matchedBy = 'symbol'; }
    else { status = 'ambiguous'; candidates = symC; matchedBy = 'symbol'; }
  } else if (hasName) {
    if (nameC.length === 1) { status = 'resolved'; assetId = nameC[0]; matchedBy = 'name'; }
    else { status = 'ambiguous'; candidates = nameC; matchedBy = 'name'; }
  } else {
    status = 'unresolved';
  }

  // resolved 后做 assetType / market 一致性校验
  if (status === 'resolved') {
    const asset = getAssetById(assetId, assets);
    const qType = q.assetType;
    const qMarket = q.market;
    if (asset && KNOWN_TYPES.has(qType) && qType !== asset.assetType) {
      status = 'conflict'; reason = 'asset_type_mismatch'; candidates = [assetId]; assetId = null;
    } else if (asset && qMarket != null && asset.market != null && qMarket !== asset.market) {
      status = 'conflict'; reason = 'market_mismatch'; candidates = [assetId]; assetId = null;
    } else if (asset) {
      // resolved：assetType / market 以 Registry 为准
      const out = baseResult(q, status, matchedBy);
      out.assetId = assetId;
      out.assetType = asset.assetType;
      out.market = asset.market;
      out.quote = quoteCopy(q);
      return out;
    }
  }

  const out = baseResult(q, status, matchedBy);
  if (assetId) out.assetId = assetId;
  if (candidates) out.candidates = candidates;
  if (reason) out.reason = reason;
  out.quote = quoteCopy(q);
  return out;
}

// 主入口：Snapshot → 映射结果（不改输入）
export function mapMarketSnapshotToAssets(snapshot, opts = {}) {
  const assets = opts.assets ?? loadAssets().assets;
  const quotes = Array.isArray(snapshot?.quotes) ? snapshot.quotes : [];

  const mappings = quotes.map((q) => mapQuote(q && typeof q === 'object' ? q : {}, assets));

  const stats = { total: mappings.length, resolved: 0, ambiguous: 0, unresolved: 0, conflict: 0 };
  const resolvedAssetIds = [];
  for (const m of mappings) {
    stats[m.status] = (stats[m.status] || 0) + 1;
    if (m.status === 'resolved' && m.assetId && !resolvedAssetIds.includes(m.assetId)) resolvedAssetIds.push(m.assetId);
  }

  return {
    updatedAt: snapshot?.updatedAt ?? null,
    source: snapshot?.source ?? null,
    mappings,
    stats,
    resolvedAssetIds,
  };
}

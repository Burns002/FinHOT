// ============================================================================
// Step 8.4.3 — Event × Market 汇合层（纯函数、只读）
//
// 【职责】把 8.4.1 的 Event→Asset Association 与 8.4.2 的 Market→Asset 映射，
// 通过稳定 `assetId` **精确汇合**，产出 Event × Asset × Market 链接。
//
//   Event ──event.key──► Association ──assetId──► exact match ──assetId──► Market Mapping ──quote
//
// 【汇合条件】仅当
//   association.status === 'resolved'  且  market.status === 'resolved'
//   且 association.assetId === market.assetId（严格相等，无 name contains / fuzzy / 相似度 / LLM）
// 才生成正式 link。
//
// 【不变式】
//   - **不使用 `event.id`（evt-N）**；Event 稳定身份为 `event.key`。
//   - **linkKey = `${eventKey}|${assetId}`**：不含 quote 数值 / change / changePct / timestamp / 数组顺序
//     → 行情数值变化不改变 Link 身份。
//   - **不修改** events / snapshot / associations；不联网、不调用 AI、不写文件、不用 Date.now。
//   - **不新造时间语义**：仅透传 `event.firstSeen` / `event.lastUpdated` 与 `snapshot.updatedAt` / `quote.timestamp`。
//   - 同 Event 同 Asset 的多个来源（event_asset / company）**合并为一条 link**，保留来源集合。
// ============================================================================

import { buildAssetAssociations } from '../assets/association.js';
import { mapMarketSnapshotToAssets } from './asset-map.js';
import { loadAssets } from '../assets/registry.js';

// 从 events 建立 eventKey → { firstSeen, lastUpdated } 的透传表（不新造语义）
function buildEventTimeIndex(events) {
  const idx = new Map();
  for (const ev of Array.isArray(events) ? events : []) {
    const k = ev?.key;
    if (typeof k !== 'string' || !k) continue;
    idx.set(k, { firstSeen: ev.firstSeen ?? null, lastUpdated: ev.lastUpdated ?? null });
  }
  return idx;
}

export function buildEventMarketLinks(events, marketSnapshot, opts = {}) {
  const assets = opts.assets ?? loadAssets().assets;
  const associations = Array.isArray(opts.associations) ? opts.associations : buildAssetAssociations(events, { assets });
  const marketMap = mapMarketSnapshotToAssets(marketSnapshot, { assets });
  const eventTime = buildEventTimeIndex(events);
  const snapshotUpdatedAt = marketMap.updatedAt ?? null;

  // Market 侧索引
  const marketByAsset = new Map();   // assetId -> [resolved mappings]
  const marketConflictedAssets = new Set(); // 出现在 conflict 候选中的 assetId
  for (const m of marketMap.mappings) {
    if (m.status === 'resolved' && m.assetId) {
      if (!marketByAsset.has(m.assetId)) marketByAsset.set(m.assetId, []);
      marketByAsset.get(m.assetId).push(m);
    } else if (m.status === 'conflict' && Array.isArray(m.candidates)) {
      for (const c of m.candidates) marketConflictedAssets.add(c);
    }
  }

  const links = [];
  const unresolved = [];
  const ambiguous = [];
  const conflicts = [];
  const linkByKey = new Map();

  for (const a of associations) {
    const eventKey = a?.eventKey;
    if (typeof eventKey !== 'string' || !eventKey) continue;

    // Association 侧非 resolved → 不生成 link
    if (a.status === 'ambiguous') {
      ambiguous.push({ eventKey, assetId: null, status: 'ambiguous', reason: 'association_ambiguous', candidates: a.candidates ?? null, association: { status: a.status, source: a.source } });
      continue;
    }
    if (a.status === 'unresolved') {
      unresolved.push({ eventKey, assetId: null, status: 'association_unresolved', association: { status: a.status, source: a.source }, raw: a.raw ?? null });
      continue;
    }
    if (a.status === 'conflict') {
      conflicts.push({ eventKey, assetId: null, status: 'conflict', reason: 'association_conflict', candidates: a.candidates ?? null, association: { status: a.status, source: a.source } });
      continue;
    }

    const assetId = a.assetId;
    const hits = marketByAsset.get(assetId) || [];

    if (hits.length === 1) {
      const m = hits[0];
      const linkKey = `${eventKey}|${assetId}`;
      if (linkByKey.has(linkKey)) continue; // 同 eventKey+assetId 只保留一条
      const link = {
        linkKey,
        eventKey,
        assetId,
        association: { status: a.status, source: a.source },
        market: { status: m.status, matchedBy: m.matchedBy, quote: m.quote },
        eventTime: eventTime.get(eventKey) ?? { firstSeen: null, lastUpdated: null },
        snapshotUpdatedAt,
      };
      linkByKey.set(linkKey, link);
      links.push(link);
    } else if (hits.length > 1) {
      // §十五：同一 assetId 对应多个 quote → 不自行选择，标记 ambiguous
      ambiguous.push({ eventKey, assetId, status: 'ambiguous', reason: 'market_duplicate', duplicateCount: hits.length, association: { status: a.status, source: a.source } });
    } else if (marketConflictedAssets.has(assetId)) {
      conflicts.push({ eventKey, assetId, status: 'conflict', reason: 'market_conflict', association: { status: a.status, source: a.source } });
    } else {
      unresolved.push({ eventKey, assetId, status: 'market_unresolved', association: { status: a.status, source: a.source } });
    }
  }

  return { links, unresolved, ambiguous, conflicts, snapshotUpdatedAt };
}

// ============================================================================
// Step 8.4.1 — Event / Company → Asset Association（纯函数、只读）
//
// 【职责】把 Event 的原始实体（event.assets / event.companies）经 Asset Registry
// 标准化为稳定的 Asset Association。**不接行情、不做预测、不联网、不调用 AI、不落盘。**
//
// 【两条来源路径】
//   路径 A  source='event_asset'：event.assets[]  ──resolveAsset──► assetId
//   路径 B  source='company'    ：event.companies[].id ──getAssetsByCompany──► assetId(1:N)
//
// 【设计原则】
//   - **原始字段不变**：不修改 event.assets / event.companies / article._assets；
//     本模块只**读取** events 并**返回新的关联数组**。
//   - **不重做实体识别**：只接受 Registry 的精确结果（id→alias→name）；
//     不做 contains / startsWith / fuzzy / 同义词扩展 / 搜索 / AI。
//   - **不猜市场**：company → asset 为 1:N 时（如 alibaba → alibaba-hk / alibaba-us）
//     返回 `status:'ambiguous'` + `candidates`，**绝不自动选一个**。
//   - **稳定 identity**：associationKey 只由 `eventKey` + 来源 + `assetId`(或 raw) 派生；
//     **禁止使用 event.id（evt-N）**（其编号随事件排序漂移）。
//   - **按 Asset identity 去重 + 多来源合并**：同一 (eventKey, assetId) 若同时来自
//     event_asset 与 company，合并为一条并保留 `source` 集合。
//
// 【返回结构】（数组，顺序 = 事件顺序 + 路径顺序）
//   resolved   : { associationKey, eventKey, assetId, status:'resolved', source, [companyId], raw, [raws] }
//   ambiguous  : { associationKey, eventKey, status:'ambiguous', source, [companyId], raw, [raws], candidates }
//   unresolved : { associationKey, eventKey, status:'unresolved', source, [companyId], raw, [raws] }
//   source: 单一来源时为字符串 'event_asset'|'company'；多来源合并时为数组（按 event_asset→company 排序）
// ============================================================================

import { loadAssets, resolveAsset, getAssetsByCompany } from './registry.js';

const SOURCE_ORDER = ['event_asset', 'company'];

function sortSources(sources) {
  return [...new Set(sources)].sort((a, b) => SOURCE_ORDER.indexOf(a) - SOURCE_ORDER.indexOf(b));
}
function sortStrings(list) {
  return [...new Set(list)];
}
function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '';
}

// 合并同一 identity 的多个来源
function mergeInto(groups, identity, rec) {
  let g = groups.get(identity);
  if (!g) {
    g = { status: rec.status, assetId: rec.assetId, sources: [], raws: [], companyIds: [], candidates: rec.candidates };
    groups.set(identity, g);
  }
  if (!g.sources.includes(rec.source)) g.sources.push(rec.source);
  if (isNonEmptyString(rec.raw) && !g.raws.includes(rec.raw)) g.raws.push(rec.raw);
  if (isNonEmptyString(rec.companyId) && !g.companyIds.includes(rec.companyId)) g.companyIds.push(rec.companyId);
  if (!g.candidates && rec.candidates) g.candidates = rec.candidates;
}

// 组装最终 association（含稳定的 associationKey）
function finalize(eventKey, g) {
  const sources = sortSources(g.sources);
  const sourceKey = sources.join('+');
  const raw = g.raws[0] ?? null;
  const a = {
    associationKey: '',
    eventKey,
    status: g.status,
    source: sources.length === 1 ? sources[0] : sources,
  };
  if (g.status === 'resolved') a.assetId = g.assetId;

  const companyIds = sortStrings(g.companyIds);
  if (companyIds.length === 1) a.companyId = companyIds[0];
  else if (companyIds.length > 1) a.companyIds = companyIds;

  a.raw = raw;
  if (g.raws.length > 1) a.raws = g.raws;
  if (g.status === 'ambiguous') a.candidates = g.candidates;

  a.associationKey = g.status === 'resolved'
    ? `${eventKey}|${sourceKey}|${g.assetId}`
    : `${eventKey}|${sourceKey}|${raw}|${g.status}`;
  return a;
}

// 单个事件的关联
export function buildEventAssociations(event, opts = {}) {
  const assets = opts.assets ?? loadAssets().assets;
  const eventKey = event?.key;
  if (!isNonEmptyString(eventKey)) return []; // 无稳定 key → 跳过（不猜、不抛）

  const groups = new Map();

  // 路径 A：event.assets
  for (const raw of Array.isArray(event.assets) ? event.assets : []) {
    if (!isNonEmptyString(raw)) continue;
    const r = resolveAsset(raw, assets);
    if (r === null) mergeInto(groups, `u:${raw}`, { status: 'unresolved', source: 'event_asset', raw });
    else if (r.status === 'ambiguous') mergeInto(groups, `a:${raw}`, { status: 'ambiguous', source: 'event_asset', raw, candidates: r.candidates.map((c) => c.id) });
    else mergeInto(groups, `r:${r.asset.id}`, { status: 'resolved', source: 'event_asset', raw, assetId: r.asset.id });
  }

  // 路径 B：event.companies（companyId → asset，支持 1:N）
  for (const co of Array.isArray(event.companies) ? event.companies : []) {
    const companyId = co?.id;
    if (!isNonEmptyString(companyId)) continue;
    const name = isNonEmptyString(co?.name) ? co.name : companyId;
    const list = getAssetsByCompany(companyId, assets);
    if (list.length === 0) mergeInto(groups, `u:${name}`, { status: 'unresolved', source: 'company', raw: name, companyId });
    else if (list.length === 1) mergeInto(groups, `r:${list[0].id}`, { status: 'resolved', source: 'company', raw: name, companyId, assetId: list[0].id });
    else mergeInto(groups, `a:${name}`, { status: 'ambiguous', source: 'company', raw: name, companyId, candidates: list.map((x) => x.id) });
  }

  return [...groups.values()].map((g) => finalize(eventKey, g));
}

// 多个事件的关联（纯计算，不修改入参）
export function buildAssetAssociations(events, opts = {}) {
  const out = [];
  for (const ev of Array.isArray(events) ? events : []) out.push(...buildEventAssociations(ev, opts));
  return out;
}

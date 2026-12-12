// ============================================================================
// Step 8.5.5-B — Legacy Market Projection（标准 Snapshot → 旧 Market View）
//
// 【职责】只做一件事：把**已经确定好的**标准 Market Snapshot，转换成旧系统
// （reports.js / server.js /api/market / public/app.js）能继续消费的 Legacy View：
//
//     { updatedAt, source, groups: [{ market: 'A股', quotes: [{name,value,change,changePct}] }] }
//
// 【硬边界】本文件是**纯函数层**：
//   - 不 import repository / refresh / providers 目录 / http（不做 I/O、不落库）
//   - 不 import reports / tasks / pipeline / scheduler / store（不碰业务编排）
//   - 不调用 AI、不发起网络请求、不读 data/market.json、不写任何文件
//   - 不修改传入的 snapshot（只读；见测试 H 深度相等校验）
//
// 【不归本层管的事】（后续阶段）
//   - Snapshot status 由 refresh.js 决定，本层**只读不改、不重新判断**
//   - Last Known / 逐 Quote 回退属 8.5.6；本层只投影「当前 Snapshot 里已有的 Quote」
//   - Scheduler / 幂等刷新键 / 历史行情 / PostgreSQL 均不属于本层
//
// 【映射来源】反向映射由 normalize.js 的 GROUP_META **派生**（不另立第二张表），
//   保证「旧分组 ↔ 标准 assetType/market」永远只有一个事实来源：
//     index|CN       → A股
//     index|HK       → 港股
//     index|US       → 美股
//     commodity|GLOBAL → 大宗商品
//     fx|FX          → 外汇
//   13 只 stock 天然无映射 → 不进入 groups[]（8.5.3 D-4）。
//
// 【禁止】providerSymbol / provenance.{provider,method,ref} 一律不参与分组判断，
//   只用标准化字段 assetType + market（见测试 J）。
// ============================================================================

import { GROUP_META } from './normalize.js';

// 旧分组展示顺序：沿用 data/market.json 与 GROUP_META 的既有顺序，不重新排序。
export const LEGACY_GROUP_ORDER = Object.freeze(Object.keys(GROUP_META));

// (assetType, market) → 旧分组名。由 GROUP_META 反向派生，避免两张表漂移。
export const LEGACY_GROUP_BY_ASSET = Object.freeze(
  Object.fromEntries(
    Object.entries(GROUP_META).map(([name, meta]) => [`${meta.assetType}|${meta.market}`, name]),
  ),
);

/** 单条 Quote → 旧分组名；无法映射（含全部 stock / unknown）→ null。 */
export function resolveLegacyGroup(quote) {
  if (!quote || typeof quote !== 'object' || Array.isArray(quote)) return null;
  const assetType = typeof quote.assetType === 'string' ? quote.assetType.trim() : '';
  const market = typeof quote.market === 'string' ? quote.market.trim() : '';
  if (!assetType || !market) return null; // 缺任一 → 无法判定分组，跳过
  return LEGACY_GROUP_BY_ASSET[`${assetType}|${market}`] ?? null;
}

// 标准 Quote → 旧 Quote（4 字段）。undefined → null；null 保持 null；0 保持 0。
// ⚠️ 不做任何格式化（无 "+1.23%"、无 "-"、无字符串化），格式化属展示层。
function toLegacyQuote(quote) {
  return {
    name: typeof quote.name === 'string' ? quote.name.trim() : '',
    value: quote.value === undefined ? null : quote.value,
    change: quote.change === undefined ? null : quote.change,
    changePct: quote.changePct === undefined ? null : quote.changePct,
  };
}

// 业务时间：优先 updatedAt，其次 snapshotUpdatedAt（两者都是「数据口径时间」）。
// ⚠️ fetchedAt 是「本次请求完成时刻」，**绝不**充当 updatedAt；
//    STALE Snapshot 的 updatedAt 本就是 Last Known 的原值，原样透传即可。
function resolveUpdatedAt(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  return snapshot.updatedAt ?? snapshot.snapshotUpdatedAt ?? null;
}

/**
 * 标准 Market Snapshot → Legacy Market View（纯函数）。
 *
 * 规则：
 *   - 只有能映射到旧分组、且 name 非空的 Quote 才进入 groups[]（其余静默跳过）
 *   - 只为**实际有 Quote** 的分组创建 group（模式 A：不产出空 group）
 *   - group 顺序固定为 LEGACY_GROUP_ORDER；quote 顺序保持 Snapshot 原序，不排序
 *   - null 语义原样保留（changePct/value/change 的 null 不会变成 0）
 *
 * @param {object|null|undefined} snapshot
 * @returns {{updatedAt: string|null, source: string|null, groups: Array<{market:string, quotes:Array}>}}
 */
export function toLegacyMarketView(snapshot) {
  const quotes = Array.isArray(snapshot?.quotes) ? snapshot.quotes : [];

  const buckets = new Map();
  for (const q of quotes) {
    // 单条坏 Quote 不影响其它（§18/§19）：跳过即可，绝不整体抛错
    if (!q || typeof q !== 'object' || Array.isArray(q)) continue;
    const group = resolveLegacyGroup(q);
    if (!group) continue; // 未知 assetType / market / stock → 跳过
    const legacy = toLegacyQuote(q);
    if (!legacy.name) continue; // 无 name 无法展示 → 跳过
    if (!buckets.has(group)) buckets.set(group, []);
    buckets.get(group).push(legacy);
  }

  const groups = [];
  for (const market of LEGACY_GROUP_ORDER) {
    const list = buckets.get(market);
    if (list && list.length > 0) groups.push({ market, quotes: list });
  }

  return {
    updatedAt: resolveUpdatedAt(snapshot),
    source: snapshot?.source ?? null,
    groups,
  };
}

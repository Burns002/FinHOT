// ============================================================================
// Step 8.5.2 — Market Provider Manager
//
// 【职责】按 Registry 资产把请求分发给各 Provider Adapter，把 Provider 专属结果
// 合成**标准 Market Snapshot**，输出与 normalizeSnapshot 同构：
//
//     { updatedAt, source, quotes[], stats }
//
// 【完整链路】
//   data/assets.json → Asset Registry → Provider Adapter → provider-specific symbol
//                    → 真实 API → 标准 Quote → Market Snapshot
//
// 【硬边界（照 8.5.1 审计落地）】
//   - Provider 专属 secid（如 `105.NVDA`）**只存在于 Adapter 内部**；
//     本层输出的 quote.symbol 恒为 Registry symbol（NVDA），quote.name 恒为 Registry name。
//     → 下游 asset-map 仍走 Registry 精确匹配，链路不含任何 Provider 私有编码。
//   - **不改 Registry / 不改 data/assets.json / 不改 Snapshot 顶层 Schema**。
//   - **不接 Event × Market、不改 Pipeline / Scheduler / reports.js**。
//     「新 Snapshot 如何进入 state.market / Daily Report」是 8.5.x 的独立集成决策，本层不碰。
//   - 商品（gold/silver/wti/copper）无已验证的免费源 → **不产出 quote**，记为 unavailable，不猜价。
//   - 单 Provider 失败**不拖垮其它 Provider**（各自 try/catch 隔离）。
//   - 不联网之外的副作用：不写任何状态文件、不调用 AI、不引入新依赖。
//
// 【Quote 字段说明】
//   沿用 normalize 的标准字段（symbol/name/assetType/market/group/value/change/changePct/timestamp/source），
//   并**仅在 Quote 级**追加三个可观测字段（顶层 Snapshot 字段不变）：
//     - assetId：Registry 的稳定资产身份（8.5.6 逐 Quote Last Known 的 Join 键；
//       与 providerSymbol 无关、跨 Provider 恒定。index/commodity 的 symbol 为 null，故必须用 id）
//     - providerSymbol：本次实际使用的 Provider 侧代码（调试用，不参与 Registry 匹配）
//     - provenance：{ provider, method, inputs, ref, timestampKind }
//       method='cross' 表示该值是交叉计算得出（USD/JPY），**不是**源方原始字段。
// ============================================================================

import { loadAssets } from '../assets/registry.js';
import { toFiniteNumber, toIsoTimestamp } from './normalize.js';
import * as eastmoney from './providers/eastmoney.js';
import * as cfets from './providers/cfets.js';
import * as ecb from './providers/ecb.js';

// 已实现的 Provider（按优先级顺序）。腾讯 / 新浪作为 Secondary 尚未实现，故未注册。
export const DEFAULT_PROVIDERS = Object.freeze([eastmoney, cfets, ecb]);

export const SNAPSHOT_SOURCE = 'market-providers';

// 选出负责该资产的 Provider（取第一个 supports 命中的）；无 → null。
export function selectProvider(asset, providers = DEFAULT_PROVIDERS) {
  for (const p of providers) {
    if (typeof p?.supports === 'function' && p.supports(asset)) return p;
  }
  return null;
}

// Provider 结果 + Registry 资产 → 标准 Quote。value 非法 → null（丢弃）。
export function buildQuote(asset, r, providerName) {
  const value = toFiniteNumber(r?.value);
  if (!asset || value === null) return null; // 无价行情无意义 → 丢弃
  return {
    assetId: typeof asset.id === 'string' && asset.id.trim() ? asset.id : null, // 唯一稳定资产身份（8.5.6 逐 Quote Last Known 的 Join 键）
    symbol: typeof asset.symbol === 'string' && asset.symbol.trim() ? asset.symbol : null,
    name: asset.name ?? null,
    assetType: asset.assetType ?? null,
    market: asset.market ?? null,
    group: null,
    value,
    change: toFiniteNumber(r?.change),
    changePct: toFiniteNumber(r?.changePct),
    timestamp: toIsoTimestamp(r?.timestamp ?? null),
    source: providerName,
    providerSymbol: r?.providerSymbol ?? null,
    provenance: {
      provider: providerName,
      method: r?.method ?? 'direct',
      inputs: Array.isArray(r?.inputs) ? [...r.inputs] : null,
      ref: r?.ref ?? null,
      timestampKind: r?.timestampKind ?? 'unknown',
    },
  };
}

// 主入口：抓取并合成标准 Market Snapshot。**永不抛出网络异常**（逐 Provider 隔离）。
export async function fetchMarketSnapshot(opts = {}) {
  const assets = Array.isArray(opts.assets) ? opts.assets : loadAssets().assets;
  const providers = Array.isArray(opts.providers) ? opts.providers : DEFAULT_PROVIDERS;
  const ctx = { now: opts.now, signal: opts.signal, timeoutMs: opts.timeoutMs, retries: opts.retries, fetchImpl: opts.fetchImpl, headers: opts.headers };

  // 1) 分组：providerName -> assets[]；同时记录无人认领的资产
  const groups = new Map();
  const unclaimed = [];
  for (const a of assets) {
    if (!a || typeof a !== 'object') continue;
    const p = selectProvider(a, providers);
    if (!p) { unclaimed.push({ assetId: a.id ?? null, reason: 'no_provider' }); continue; }
    const key = p.PROVIDER_NAME ?? 'unknown';
    if (!groups.has(key)) groups.set(key, { provider: p, assets: [] });
    groups.get(key).assets.push(a);
  }

  // 2) 逐 Provider 抓取（失败隔离：单个失败不影响其它）
  const quotes = [];
  const seen = new Set();
  const providerStats = {};
  const unavailable = [...unclaimed];
  let dropped = 0;
  let duplicates = 0;

  for (const [key, g] of groups) {
    let res;
    try {
      res = await g.provider.fetchQuotes(g.assets, ctx);
    } catch (e) {
      res = { provider: key, results: [], error: e?.message || 'provider_threw', requested: g.assets.length };
    }
    const results = Array.isArray(res?.results) ? res.results : [];
    const byId = new Map(g.assets.map((a) => [a.id, a]));

    let quoted = 0;
    for (const r of results) {
      const asset = byId.get(r?.assetId);
      if (!asset) continue;
      if (seen.has(asset.id)) { duplicates++; continue; }
      const q = buildQuote(asset, r, key);
      if (!q) { dropped++; continue; }
      seen.add(asset.id);
      quotes.push(q);
      quoted++;
    }

    // 该 Provider 认领了但没返回结果的资产 → unavailable
    for (const a of g.assets) {
      if (seen.has(a.id)) continue;
      unavailable.push({ assetId: a.id, reason: res?.error ? `provider_error:${res.error}` : 'provider_no_data' });
    }

    providerStats[key] = {
      requested: g.assets.length,
      quoted,
      error: res?.error ?? null,
    };
  }

  // 3) Snapshot（顶层字段与 normalizeSnapshot 一致）
  const updatedAt = toIsoTimestamp(opts.now ?? new Date());
  return {
    updatedAt,
    source: opts.source ?? SNAPSHOT_SOURCE,
    quotes,
    stats: {
      total: assets.length,
      normalized: quotes.length,
      dropped,
      duplicates,
      unavailable,
      providers: providerStats,
    },
  };
}

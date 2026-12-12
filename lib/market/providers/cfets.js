// ============================================================================
// Step 8.5.2 — CFETS（中国外汇交易中心）Adapter：USD/CNY
//
// 【为什么用它】Tier 1 官方源，无需 API Key，返回人民币汇率**中间价**。
//   接口：https://www.chinamoney.com.cn/r/cms/www/chinamoney/data/fx/ccpr.json
//   结构：{ head: { ts: <epoch ms> }, records: [ { vrtEName: "USD/CNY", price: "6.7351", ... } ] }
//
// 【边界】
//   - **只覆盖人民币对**（USD/CNY）。EUR/USD、USD/JPY **不在**本源内，走 ECB Adapter。
//   - 不交叉计算任何东西：USD/CNY 是直取（method='direct'）。
//   - 日中间价，非实时盘口 → timestampKind='snapshot'，时间戳取 head.ts。
//   - 不认识 Event / Article；不写状态；不调用 AI；不引入新依赖。
// ============================================================================

import { fetchJson } from './http.js';
import { toFiniteNumber, parseProviderTimestamp } from '../normalize.js';

export const PROVIDER_NAME = 'cfets';

const API = 'https://www.chinamoney.com.cn/r/cms/www/chinamoney/data/fx/ccpr.json';

// 本 Adapter 支持的货币对（Registry symbol 精确匹配）
const SUPPORTED = Object.freeze(['USD/CNY']);

export function supports(asset) {
  return !!asset && asset.assetType === 'fx' && SUPPORTED.includes(asset.symbol);
}

// 本源直接用 Registry symbol（USD/CNY），无需额外编码转换。
export function providerSymbol(asset) {
  return supports(asset) ? asset.symbol : null;
}

export async function fetchQuotes(assets, opts = {}) {
  const list = Array.isArray(assets) ? assets : [];
  const wanted = list.filter(supports);
  if (wanted.length === 0) {
    return { provider: PROVIDER_NAME, results: [], error: null, requested: 0 };
  }

  const resp = await fetchJson(API, opts);
  if (!resp.ok) {
    return { provider: PROVIDER_NAME, results: [], error: resp.error || 'request_failed', requested: wanted.length };
  }

  const records = Array.isArray(resp.json?.records) ? resp.json.records : [];
  const headTs = toFiniteNumber(resp.json?.head?.ts);
  // 8.5.10：head.ts 是 Unix epoch 毫秒，走统一严格解析；缺失 / 非法 → null（不伪造）。
  const tsIso = headTs === null ? null : parseProviderTimestamp(headTs);
  // kind 必须与 timestamp 一致：解析不出时间就不能声称是源方数据时间。
  const tsKind = tsIso === null ? 'unknown' : 'snapshot';

  const results = [];
  for (const asset of wanted) {
    const rec = records.find((r) => r && r.vrtEName === asset.symbol);
    if (!rec) continue; // 该货币对本日无报价 → 不产出（不猜、不回填昨值）
    const value = toFiniteNumber(rec.price);
    if (value === null) continue;
    results.push({
      assetId: asset.id,
      value,
      change: null,       // 该接口不提供涨跌 → 留 null，不计算、不伪造
      changePct: null,
      timestamp: tsIso,
      timestampKind: tsKind,
      method: 'direct',
      inputs: null,
      ref: asset.symbol,
      providerSymbol: asset.symbol,
    });
  }

  return { provider: PROVIDER_NAME, results, error: null, requested: wanted.length };
}

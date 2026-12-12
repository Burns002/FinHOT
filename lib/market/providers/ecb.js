// ============================================================================
// Step 8.5.2 — ECB（欧洲央行）Adapter：EUR/USD 直取 + USD/JPY 交叉计算
//
// 【数据源语义（关键，勿混淆）】
//   https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml
//   ECB 只发布 **欧元基准** 报价：`<Cube currency="USD" rate="R"/>` 的含义是 **1 EUR = R USD**。
//   因此 ECB **不直接发布 USD/JPY**，必须交叉计算：
//
//     设同一 <Cube time="T"> 下：
//       R_usd = Cube[currency="USD"].rate   // 即 EUR/USD
//       R_jpy = Cube[currency="JPY"].rate   // 即 EUR/JPY
//     则：
//       EUR/USD = R_usd                     // 直取   → method='direct'
//       USD/JPY = R_jpy / R_usd             // 交叉   → method='cross'
//
// 【强制要求】（照 8.5.1 审计 §3.2.1 落地）
//   1. 两个 pair 必须取自 **同一个 <Cube time> 节点**，禁止跨日期混算。
//   2. 交叉值必须显式标 provenance.method='cross' 并保留 inputs（['EUR/USD','EUR/JPY']）与 ref（T）。
//      **禁止**把计算值伪装成 ECB 原始字段。
//   3. R_usd 缺失 / 非有限 / <= 0 → USD/JPY 直接不产出（unavailable），不近似、不回填昨值。
//   4. ECB 为每日参考价（非实时盘口）→ timestampKind='reference'。
//
// 【依赖】复用仓库既有依赖 fast-xml-parser（已由 lib/sources/rss.js 使用），**不新增依赖**。
// ============================================================================

import { XMLParser } from 'fast-xml-parser';
import { fetchText } from './http.js';
import { toFiniteNumber, parseProviderTimestamp } from '../normalize.js';

export const PROVIDER_NAME = 'ecb';

const API = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
});

// assetId → 取数方式
const PLAN = Object.freeze({
  'eur-usd': { method: 'direct', base: 'USD', quote: 'USD' },   // 1 EUR = R USD → EUR/USD
  'usd-jpy': { method: 'cross', base: 'JPY', quote: 'USD' },    // (EUR/JPY) / (EUR/USD)
});

export function supports(asset) {
  return !!asset && asset.assetType === 'fx' && Object.prototype.hasOwnProperty.call(PLAN, asset.id);
}

// Provider 侧标识：直接用货币代码（USD / JPY），不引入任何私有编码。
export function providerSymbol(asset) {
  if (!supports(asset)) return null;
  return PLAN[asset.id].method === 'direct' ? 'EUR/USD' : 'EUR/JPY÷EUR/USD';
}

const toArray = (v) => (v == null ? [] : (Array.isArray(v) ? v : [v]));

// 解析 ECB XML → { time, rates: { USD: 1.15, JPY: 182.3 }, error }
export function parseEcbXml(text) {
  if (typeof text !== 'string' || !text.trim()) return { time: null, rates: null, error: 'empty_xml' };
  let parsed;
  try {
    parsed = parser.parse(text);
  } catch {
    return { time: null, rates: null, error: 'malformed_xml' };
  }
  if (!parsed || typeof parsed !== 'object') return { time: null, rates: null, error: 'malformed_xml' };

  const env = parsed.Envelope ?? parsed['gesmes:Envelope'] ?? parsed;
  const timeCubes = [];
  for (const outer of toArray(env?.Cube)) timeCubes.push(...toArray(outer?.Cube));

  for (const tc of timeCubes) {
    const time = typeof tc?.['@_time'] === 'string' ? tc['@_time'].trim() : '';
    if (!time) continue;
    const rates = {};
    let n = 0;
    for (const c of toArray(tc?.Cube)) {
      const cur = typeof c?.['@_currency'] === 'string' ? c['@_currency'].trim() : '';
      const rate = toFiniteNumber(c?.['@_rate']);
      if (cur && rate !== null) { rates[cur] = rate; n++; }
    }
    if (n > 0) return { time, rates, error: null };
  }
  return { time: null, rates: null, error: 'no_rate_node' };
}

export async function fetchQuotes(assets, opts = {}) {
  const list = Array.isArray(assets) ? assets : [];
  const wanted = list.filter(supports);
  if (wanted.length === 0) {
    return { provider: PROVIDER_NAME, results: [], error: null, requested: 0 };
  }

  const resp = await fetchText(API, opts);
  if (!resp.ok) {
    return { provider: PROVIDER_NAME, results: [], error: resp.error || 'request_failed', requested: wanted.length };
  }

  const { time, rates, error } = parseEcbXml(resp.text);
  if (error || !rates) {
    return { provider: PROVIDER_NAME, results: [], error: error || 'no_rate_node', requested: wanted.length };
  }

  // 参考日 → ISO（ECB 的 time 为 YYYY-MM-DD，按 UTC 零点解释）。
  // 8.5.10：走统一严格解析 —— 无时区 / 非标准格式一律 → null，绝不按机器本地时区解释。
  const refIso = parseProviderTimestamp(time);
  // kind 必须与 timestamp 一致：解析不出时间就不能声称是源方参考时间。
  const refKind = refIso === null ? 'unknown' : 'reference';

  const rUsd = toFiniteNumber(rates.USD);
  const rJpy = toFiniteNumber(rates.JPY);

  const results = [];
  for (const asset of wanted) {
    const plan = PLAN[asset.id];

    if (plan.method === 'direct') {
      if (rUsd === null || rUsd <= 0) continue; // 缺参 → 不产出
      results.push({
        assetId: asset.id,
        value: rUsd,
        change: null,     // ECB 不提供日涨跌 → 留 null，不计算、不伪造
        changePct: null,
        timestamp: refIso,
        timestampKind: refKind,
        method: 'direct',
        inputs: ['EUR/USD'],
        ref: time,
        providerSymbol: 'USD',
      });
      continue;
    }

    // cross：必须由同一 time 节点的 EUR/JPY 与 EUR/USD 求得
    if (rUsd === null || rUsd <= 0 || rJpy === null) continue;
    results.push({
      assetId: asset.id,
      value: rJpy / rUsd,
      change: null,
      changePct: null,
      timestamp: refIso,
      timestampKind: refKind,
      method: 'cross',
      inputs: ['EUR/USD', 'EUR/JPY'],
      ref: time,
      providerSymbol: 'JPY/USD',
    });
  }

  return { provider: PROVIDER_NAME, results, error: null, requested: wanted.length };
}

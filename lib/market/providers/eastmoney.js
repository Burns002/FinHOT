// ============================================================================
// Step 8.5.2 — 东方财富行情 Adapter（A股 / 港股 / 美股：指数 + 个股）
//
// 【职责】把 Registry 资产 → Provider 专属 secid → 真实 API → 标准 Quote 输入。
//
//   assetId: nvidia
//   Registry symbol: NVDA          ← data/assets.json（唯一资产来源，不为此改动）
//        ↓ providerSymbol()
//   Eastmoney secid: 105.NVDA      ← **只存在于本文件内部**
//        ↓ Eastmoney API
//   { value, change, changePct }   ← 标准数值
//
// 【硬边界】
//   - `105.NVDA` 这类 secid **绝不写入 data/assets.json**，也绝不作为 quote.symbol 输出。
//     quote.symbol 恒为 Registry symbol（NVDA），保证下游 asset-map 仍走 Registry 精确匹配。
//   - 不认识 Event / Article；不写任何状态文件；不调用 AI；不引入新依赖。
//
// 【secid 核准记录】下表全部经 **真实 HTTP 请求逐条核准（2026-10-07，共 10 次请求）**，
//   未命中者不入表（招商银行曾误写 0.600036 → 实测应为 1.600036；HSTECH 为 124.HSTECH 而非 100.HSTECH）。
//
// 【timestamp 结论（沿用 8.5.1 审计 §7）】
//   批量接口 ulist.np 的 f86 语义跨市场不一致（A股为小数值、港股/美股指数为 0 或 '-'），
//   **不可当作 last trade 时间**。本 Adapter 一律输出 timestamp = null + timestampKind='unknown'，
//   由 Manager 用 response time 作为 snapshot.updatedAt —— **绝不把请求时间伪装成成交时间**。
// ============================================================================

import { fetchText } from './http.js';
import { toFiniteNumber } from '../normalize.js';

export const PROVIDER_NAME = 'eastmoney';

const API = 'https://push2.eastmoney.com/api/qt/ulist.np/get';
const FIELDS = 'f1,f2,f3,f4,f12,f13,f14,f86';
export const MAX_SECIDS_PER_REQUEST = 40;

// assetId → 东方财富 secid（Adapter 内部映射，2026-10-07 真实请求核准）
export const EASTMONEY_SECID = Object.freeze({
  // A股个股：1 = 上交所，0 = 深交所
  icbc: '1.601398',      // 工商银行
  cmbank: '1.600036',    // 招商银行
  byd: '0.002594',       // 比亚迪
  catl: '0.300750',      // 宁德时代

  // 港股个股：116
  tencent: '116.00700',    // 腾讯控股
  'alibaba-hk': '116.09988', // 阿里巴巴-W

  // 美股个股：105 = NASDAQ，106 = NYSE（实测核准，非推测）
  nvidia: '105.NVDA',     // 英伟达
  smci: '105.SMCI',       // 超微电脑
  pinduoduo: '105.PDD',   // 拼多多
  tsmc: '106.TSM',        // 台积电
  'alibaba-us': '106.BABA', // 阿里巴巴
  jpm: '106.JPM',         // 摩根大通
  novo: '106.NVO',        // 诺和诺德

  // A股指数
  'sh-comp': '1.000001',  // 上证指数
  'sz-comp': '0.399001',  // 深证成指
  chinext: '0.399006',    // 创业板指
  star50: '1.000688',     // 科创50
  csi300: '1.000300',     // 沪深300
  csi500: '1.000905',     // 中证500

  // 港股指数（实测：HSTECH 在 124 而非 100）
  hsi: '100.HSI',         // 恒生指数
  hscei: '100.HSCEI',     // 国企指数
  hstech: '124.HSTECH',   // 恒生科技指数

  // 美股指数（实测：纳斯达克综合 = 100.NDX，纳斯达克100 = 100.NDX100）
  dji: '100.DJIA',        // 道琼斯
  ixic: '100.NDX',        // 纳斯达克（综合）
  sp500: '100.SPX',       // 标普500
  ndx100: '100.NDX100',   // 纳斯达克100
});

// 本 Adapter 是否覆盖该资产（只看 Registry 的 assetType）。
export function supports(asset) {
  return !!asset && (asset.assetType === 'stock' || asset.assetType === 'index');
}

// Registry 资产 → Provider 专属 secid；无映射 → null（不猜、不构造）。
export function providerSymbol(asset) {
  if (!asset || typeof asset.id !== 'string') return null;
  return EASTMONEY_SECID[asset.id] ?? null;
}

// 解析响应体 → 行数组。坏数据不抛，返回 error。
function parseRows(text) {
  let j;
  try { j = JSON.parse(text); } catch { return { rows: [], error: 'malformed_json' }; }
  if (!j || typeof j !== 'object') return { rows: [], error: 'malformed_json' };
  const data = j.data;
  if (!data || typeof data !== 'object') {
    return { rows: [], error: j.rc != null && j.rc !== 0 ? `rc_${j.rc}` : 'no_data' };
  }
  const diff = data.diff;
  const rows = Array.isArray(diff) ? diff
    : (diff && typeof diff === 'object' ? Object.values(diff) : []);
  return { rows: rows.filter((r) => r && typeof r === 'object'), error: null };
}

// 主入口：assets → Provider 结果数组（不含 Registry 字段，由 Manager 合成标准 Quote）。
// 返回 { provider, results, error, requested }；**不抛**。
export async function fetchQuotes(assets, opts = {}) {
  const list = Array.isArray(assets) ? assets : [];
  const candidates = [];
  for (const a of list) {
    if (!supports(a)) continue;
    const secid = providerSymbol(a);
    if (secid) candidates.push({ asset: a, secid });
  }

  const results = [];
  if (candidates.length === 0) {
    return { provider: PROVIDER_NAME, results, error: null, requested: 0 };
  }

  const headers = { referer: 'https://quote.eastmoney.com/' };

  for (let i = 0; i < candidates.length; i += MAX_SECIDS_PER_REQUEST) {
    const chunk = candidates.slice(i, i + MAX_SECIDS_PER_REQUEST);
    const bySecid = new Map(chunk.map((c) => [c.secid, c.asset]));
    const url = `${API}?fltt=2&invt=2&fields=${FIELDS}&secids=${chunk.map((c) => c.secid).join(',')}`;

    const resp = await fetchText(url, { ...opts, headers });
    if (!resp.ok) {
      return { provider: PROVIDER_NAME, results, error: resp.error || 'request_failed', requested: candidates.length };
    }

    const { rows, error } = parseRows(resp.text);
    if (error) {
      return { provider: PROVIDER_NAME, results, error, requested: candidates.length };
    }

    for (const row of rows) {
      const secid = `${String(row.f13 ?? '')}.${String(row.f12 ?? '')}`;
      const asset = bySecid.get(secid);
      if (!asset) continue; // 非本次请求的标的 → 忽略
      const value = toFiniteNumber(row.f2);
      if (value === null) continue; // 停牌/无价 → 丢弃（沿用 normalize 的丢弃语义，不用 null quote 假装成功）
      results.push({
        assetId: asset.id,
        value,
        change: toFiniteNumber(row.f4),        // f4 = 涨跌额
        changePct: toFiniteNumber(row.f3),     // f3 = 涨跌幅
        timestamp: null,                       // f86 语义不可靠 → 不冒充成交时间（见文件头）
        timestampKind: 'unknown',
        method: 'direct',
        inputs: null,
        ref: null,
        providerSymbol: secid,
      });
    }
  }

  return { provider: PROVIDER_NAME, results, error: null, requested: candidates.length };
}

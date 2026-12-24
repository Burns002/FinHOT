// Global Ticker 渲染（纯函数，无 DOM / 无 fetch）。
//
// 浏览器：作为经典 <script> 加载，挂载到 window.buildTickerHTML 供 app.js 的 loadTicker 调用。
// 测试：被 tests/frontend-ticker.test.mjs 通过 new Function 提取，复用同一份逻辑。
//
// 【Step 8.5.19 边界】
//   - 只消费 m.groups（正常行情）与 m.marketQuality（已有质量摘要）。
//   - 不重新实现 Market Quality 规则；只读取 from / hasLastKnown / hasFreshnessStale / hasUnavailable。
//   - 不泄露内部字段（lastKnownFrom / snapshotId / provider / provenance / reasonCode / providerSymbol）。
//   - seed 不展示旧行情数字，改为明确提示；stale / unavailable 保留行情仅追加最小提示。

function _tickerEsc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function tickerQuoteSpan(q) {
  const nm = String(q?.name ?? '');
  const val = (q?.value == null) ? '-' : Number(q.value).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  const pct = (q?.changePct ?? 0);
  const cls = pct > 0 ? 'up' : pct < 0 ? 'down' : '';
  const sign = pct > 0 ? '+' : '';
  const pctStr = sign + Number(pct).toFixed(2) + '%';
  return `<span class="q"><span class="nm">${_tickerEsc(nm)}</span><span class="${cls}">${val} ${pctStr}</span></span>`;
}

function buildTickerHTML(m) {
  const groups = Array.isArray(m?.groups) ? m.groups : [];
  const quality = m?.marketQuality || null;

  // 情况 1：Seed → 不展示普通行情数字，改为明确提示
  if (quality && quality.from === 'seed') {
    return `<span class="q tk-hint">静态历史回退数据，非实时行情</span>`;
  }

  const items = groups
    .flatMap((g) => (Array.isArray(g?.quotes) ? g.quotes : []).map((q) => ({ ...q, market: g?.market })))
    .map(tickerQuoteSpan)
    .join('');

  // 情况 2 / 3：复用已有 flags，仅追加最小提示，不泄露内部字段
  if (quality) {
    const hints = [];
    if (quality.hasUnavailable) hints.push('部分行情暂不可用');
    if (quality.hasLastKnown || quality.hasFreshnessStale) hints.push('部分行情使用最近一次已知数据');
    if (hints.length) {
      return items + `<span class="q tk-hint">${_tickerEsc(hints.join(' · '))}</span>`;
    }
  }

  // 情况 4（正常 FRESH / CURRENT）与 情况 5（marketQuality 缺失）→ 完全保持原 ticker 展示
  return items;
}

if (typeof window !== 'undefined') window.buildTickerHTML = buildTickerHTML;
if (typeof module !== 'undefined' && module.exports) module.exports = { buildTickerHTML };

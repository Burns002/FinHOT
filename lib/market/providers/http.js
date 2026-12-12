// ============================================================================
// Step 8.5.2 — Provider 层共用 HTTP 工具（极薄，无新依赖）
//
// 【职责】给各 Adapter 提供「带超时 + 有限重试」的文本抓取。
// 【边界】
//   - 不解析业务数据、不认识资产、不写任何状态文件、不调用 AI。
//   - 只用 Node 内置能力（AbortController / global fetch），**不引入任何新依赖**。
//   - fetchImpl 可注入 → 测试可完全离线，无需真实网络、无需端口。
//
// 【重试策略】（沿用 Step 8.5.1 审计 §9 的设计，不在本层扩大）
//   - 默认 retries = 1（即最多 2 次尝试）。
//   - 仅网络错误 / 超时 / 429 / 500 / 502 / 503 / 504 才重试。
//   - 400 / 401 / 403 / 404 **不重试**（授权或路径问题，重试无意义）。
//   - 外部 signal 已 abort → 立即放弃，不重试。
// ============================================================================

export const DEFAULT_TIMEOUT_MS = 10000;
export const DEFAULT_RETRIES = 1;

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

// 是否可重试：有异常（网络错误/超时）→ 可；否则看状态码白名单。
export function isRetryable(status, err) {
  if (err) return true;
  return RETRYABLE_STATUS.has(Number(status));
}

// 抓取文本。永不抛出业务异常，统一返回 { ok, status, text, error }。
export async function fetchText(url, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const retries = Number.isInteger(opts.retries) && opts.retries >= 0 ? opts.retries : DEFAULT_RETRIES;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, status: null, text: null, error: 'fetch_unavailable' };
  }

  const external = opts.signal ?? null;
  if (external && external.aborted) {
    return { ok: false, status: null, text: null, error: 'aborted' };
  }

  let lastErr = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch { /* ignore */ } }, timeoutMs);
    const onAbort = () => { try { ctrl.abort(); } catch { /* ignore */ } };
    if (external) external.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await fetchImpl(url, {
        signal: ctrl.signal,
        headers: { 'user-agent': 'FinHOT/1.0 (market-provider)', ...(opts.headers || {}) },
      });
      clearTimeout(timer);
      if (external) external.removeEventListener('abort', onAbort);

      if (!res || typeof res.text !== 'function') throw new Error('invalid_response');

      const status = typeof res.status === 'number' ? res.status : null;
      const text = await res.text();
      const ok = status === null ? !!res.ok : status >= 200 && status < 300;

      if (!ok) {
        lastErr = new Error(`http_${status}`);
        if (isRetryable(status, null) && attempt < retries) continue;
        return { ok: false, status, text, error: `http_${status}` };
      }
      return { ok: true, status, text, error: null };
    } catch (e) {
      clearTimeout(timer);
      if (external) external.removeEventListener('abort', onAbort);
      lastErr = e;
      if (external && external.aborted) {
        return { ok: false, status: null, text: null, error: 'aborted' };
      }
      if (attempt < retries && isRetryable(null, e)) continue;
      const name = e && e.name === 'AbortError' ? 'timeout' : (e?.message || 'network_error');
      return { ok: false, status: null, text: null, error: name };
    }
  }

  return { ok: false, status: null, text: null, error: lastErr?.message || 'network_error' };
}

// 便捷：抓取并 JSON.parse。解析失败 → { ok:false, error:'malformed_json' }，不抛。
export async function fetchJson(url, opts = {}) {
  const r = await fetchText(url, opts);
  if (!r.ok) return { ...r, json: null };
  try {
    return { ...r, json: JSON.parse(r.text) };
  } catch {
    return { ok: false, status: r.status, text: r.text, json: null, error: 'malformed_json' };
  }
}

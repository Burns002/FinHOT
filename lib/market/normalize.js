// ============================================================================
// Step 8.2 — Market Normalizer（纯函数）
//
// 【职责】把「旧格式行情」（data/market.json 的 groups/quotes）规范化为标准
// Market Snapshot / Quote 结构。**不做任何 I/O**、不联网、不依赖 AI。
//
// 【8.2 边界】symbol 一律为 null —— 中文名 → 标准资产 → symbol 的映射属于
// Step 8.3 Asset Registry，8.2 【不猜 symbol】、不硬编码金融代码。
// assetType / market 仅由分组标签（A股/港股/美股/大宗商品/外汇）派生，属分类而非代码。
//
// 【容错原则】与 D3/D4 一致：单条坏数据【丢弃】或字段置 null，绝不让一条脏数据
// 导致整体失败；对空输入、缺字段、类型错误均不抛异常。
// ============================================================================

// 分组标签 → 资产分类 / 地区（显式、可维护；未知分组归入 unknown/null）
export const GROUP_META = {
  'A股': { assetType: 'index', market: 'CN' },
  '港股': { assetType: 'index', market: 'HK' },
  '美股': { assetType: 'index', market: 'US' },
  '大宗商品': { assetType: 'commodity', market: 'GLOBAL' },
  '外汇': { assetType: 'fx', market: 'FX' },
};

// 严格取数：仅接受有限数字，或可解析为有限数字的字符串（支持「数字字符串」）。
// 其它（boolean / 对象 / null / 空串 / NaN / Infinity / 非数字串）→ null。
export function toFiniteNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// 时间戳规范化：合法 → ISO(UTC)；非法/缺失 → null（不抛）。
// ⚠️ 这是**宽松**解析器（内部诊断/兼容用），会走 Date 的宽松语义；
//    Provider 业务时间请用下面的 parseProviderTimestamp（严格、不依赖机器本地时区）。
export function toIsoTimestamp(v) {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

// ---------------------------------------------------------------------------
// Step 8.5.10 — 时间语义（Timestamp & Freshness）
//
//   fetchedAt          FinHOT 本次请求完成时刻（ingestion 时间，不是市场数据时间）
//   quote.timestamp    该 Quote 自身对应的**数据时间**（有 Provider 业务时间则用它）
//   timestampKind      quote.timestamp 的口径：provider / fetched / unknown
//   snapshotUpdatedAt  本 Snapshot 有效 Quote 的**业务数据时间**（多 Provider 取最新）
//
// 【铁律】无法可靠解析的时间 → timestamp = null + timestampKind = 'unknown'，
//         绝不用 Date.now() 伪造，也绝不把抓取时间伪装成市场数据时间。
// ---------------------------------------------------------------------------

// 规范口径（唯一枚举；Provider 侧的 'snapshot' / 'reference' 是它的等价别名）
export const TIMESTAMP_KIND = Object.freeze({
  PROVIDER: 'provider', // Provider 业务时间（成交/发布/参考日）
  FETCHED: 'fetched',   // 抓取完成时间（明确不是市场数据时间）
  UNKNOWN: 'unknown',   // 无可靠时间 → timestamp 必须为 null
});

// Provider 原始 kind → 规范 kind（一张表，不另立第二套枚举）
const TIMESTAMP_KIND_ALIAS = Object.freeze({
  provider: TIMESTAMP_KIND.PROVIDER,
  snapshot: TIMESTAMP_KIND.PROVIDER,  // CFETS head.ts：源方数据时间
  reference: TIMESTAMP_KIND.PROVIDER, // ECB Cube time：源方参考日
  fetched: TIMESTAMP_KIND.FETCHED,
  unknown: TIMESTAMP_KIND.UNKNOWN,
});

/** Provider 声明的 kind → 规范 kind；未识别 / 非字符串 → unknown（不猜）。 */
export function normalizeTimestampKind(raw) {
  if (typeof raw !== 'string') return TIMESTAMP_KIND.UNKNOWN;
  return TIMESTAMP_KIND_ALIAS[raw.trim().toLowerCase()] ?? TIMESTAMP_KIND.UNKNOWN;
}

/** 业务时间口径？只有 provider 才是真正的市场数据时间。 */
export function isBusinessTimestampKind(kind) {
  return normalizeTimestampKind(kind) === TIMESTAMP_KIND.PROVIDER;
}

/**
 * Quote 的规范时间口径（唯一判定入口，保证 kind 与 timestamp 始终一致）：
 *   - timestamp 缺失 / 非法 → 一律 unknown（即使 Provider 声明了 provider / fetched）
 *   - timestamp 存在 → 取 Provider 声明的规范 kind
 */
export function quoteTimestampKind(quote) {
  if (!quote || typeof quote !== 'object') return TIMESTAMP_KIND.UNKNOWN;
  const ts = quote.timestamp;
  const ok = (typeof ts === 'string' && ts.trim() !== '') || (typeof ts === 'number' && Number.isFinite(ts));
  if (!ok) return TIMESTAMP_KIND.UNKNOWN;
  return normalizeTimestampKind(quote?.provenance?.timestampKind);
}

// --- 统一解析规则（严格、与运行机器本地时区无关） --------------------------
//
// 覆盖当前真实 Provider 会出现的格式：
//   1. ISO 8601 带 Z（ECB / 通用）                 2026-10-07T09:00:00Z
//   2. ISO 8601 带 UTC offset                      2026-10-07T09:00:00+02:00
//   3. 仅日期（ECB 参考日 <Cube time>）             2026-10-07 → UTC 零点
//   4. Unix epoch 毫秒（CFETS head.ts）            1760000000000
//   5. Unix epoch 秒（通用 Unix timestamp）         1760000000
//
// 明确**不接受**（→ null，不伪造）：无时区的日期时间、'2008/06/12 16:44'
// 这类非标准格式 —— 时区来源不可确认时，绝不擅自按 UTC 或 Asia/Shanghai 解释。

const RE_DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const RE_DATE_TIME_TZ = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|z|[+-]\d{2}:?\d{2})$/;
const RE_NUMERIC = /^-?\d+(?:\.\d+)?$/;
const EPOCH_SECONDS_LIMIT = 1e11; // 绝对值小于此值按秒解释，否则按毫秒（1973 年之后毫秒恒大于它）

function pad(n) { return String(n).padStart(2, '0'); }

function normalizeOffsetToken(z) {
  if (z === 'Z' || z === 'z') return 'Z';
  return z.includes(':') ? z : `${z.slice(0, 3)}:${z.slice(3)}`;
}

function isValidCalendar(y, mo, d, h = 0, mi = 0, s = 0) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  if (h < 0 || h > 23 || mi < 0 || mi > 59 || s < 0 || s > 59) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function epochToIso(n) {
  const ms = Math.abs(n) < EPOCH_SECONDS_LIMIT ? Math.round(n * 1000) : Math.round(n);
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/**
 * Provider 业务时间 → UTC ISO 8601；无法可靠解析 → null（绝不回退到当前时间）。
 * 所有分支都不经过「本地时区隐式解释」，同一输入在任意 TZ 环境下结果一致。
 */
export function parseProviderTimestamp(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : null;
  if (typeof v === 'boolean') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? epochToIso(v) : null;
  if (typeof v !== 'string') return null;

  const s = v.trim();
  if (!s) return null;

  if (RE_NUMERIC.test(s)) return epochToIso(Number(s));

  const m = RE_DATE_TIME_TZ.exec(s);
  if (m) {
    const [, y, mo, d, h, mi, sec, frac, tz] = m;
    if (!isValidCalendar(+y, +mo, +d, +h, +mi, +(sec ?? 0))) return null;
    const iso = `${y}-${mo}-${d}T${h}:${mi}:${pad(+(sec ?? 0))}${frac ? `.${frac}` : ''}${normalizeOffsetToken(tz)}`;
    const dt = new Date(iso);
    return Number.isFinite(dt.getTime()) ? dt.toISOString() : null;
  }

  const md = RE_DATE_ONLY.exec(s);
  if (md) {
    const [, y, mo, d] = md;
    if (!isValidCalendar(+y, +mo, +d)) return null;
    // 仅日期无时区：按 UTC 零点解释（ECB 参考日的既定约定，非本地时区）
    const dt = new Date(Date.UTC(+y, +mo - 1, +d));
    return Number.isFinite(dt.getTime()) ? dt.toISOString() : null;
  }

  return null; // 无时区 / 非标准格式 → 不解析、不猜测、不伪造
}

// 单条 quote → 标准 Quote；无法使用（非对象 / 缺 name / 缺合法 value）→ null（丢弃）。
export function normalizeQuote(rawQuote, meta = {}) {
  if (!rawQuote || typeof rawQuote !== 'object' || Array.isArray(rawQuote)) return null;
  const name = typeof rawQuote.name === 'string' ? rawQuote.name.trim() : '';
  if (!name) return null; // 缺 name → 丢弃
  const value = toFiniteNumber(rawQuote.value);
  if (value === null) return null; // 缺/非法 value → 丢弃（无价行情无意义）
  const gm = GROUP_META[meta.group] || { assetType: 'unknown', market: null };
  return {
    symbol: null, // 8.2 不猜 symbol；留给 8.3 Asset Registry
    name,
    assetType: gm.assetType,
    market: gm.market,
    group: meta.group ?? null,
    value,
    change: toFiniteNumber(rawQuote.change),       // 可选：非法 → null（保留记录）
    changePct: toFiniteNumber(rawQuote.changePct), // 可选：非法 → null（保留记录）
    timestamp: meta.timestamp ?? null,
    source: meta.source ?? null,
  };
}

// 整个快照 → 标准 Snapshot。含去重（同 group + name 保留首条）。
export function normalizeSnapshot(raw, opts = {}) {
  const source = opts.source ?? 'unknown';
  const groups = Array.isArray(raw?.groups) ? raw.groups : [];

  const rawUpdatedIso = toIsoTimestamp(raw?.updatedAt);
  // 顶层时间戳非法/缺失 → 回退注入的 now（默认当前时刻）；两者都非法 → null。
  const updatedAt = rawUpdatedIso ?? toIsoTimestamp(opts.now ?? new Date());

  const quotes = [];
  const seen = new Set();
  let total = 0;
  let dropped = 0;
  let duplicates = 0;

  for (const g of groups) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) continue; // 坏分组整体跳过
    const groupName = typeof g.market === 'string' ? g.market : null;
    const list = Array.isArray(g.quotes) ? g.quotes : [];
    for (const q of list) {
      total++;
      const nq = normalizeQuote(q, { group: groupName, timestamp: updatedAt, source });
      if (!nq) { dropped++; continue; }
      const key = `${nq.group ?? ''}|${nq.name}`;
      if (seen.has(key)) { duplicates++; continue; } // 重复 quote → 保留首条
      seen.add(key);
      quotes.push(nq);
    }
  }

  return {
    updatedAt,
    source,
    quotes,
    stats: { groups: groups.length, total, normalized: quotes.length, dropped, duplicates },
  };
}

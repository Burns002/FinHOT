// ============================================================================
// JSON List 采集器（Step 7-B2）
//
// 移植自 AIHOT packages/backend/src/sources/json-list.ts（已全文取证，逐函数对齐）。
//
// 【严格继承 AIHOT 语义，不自创 schema】
//   config 键（AIHOT config-keys.ts 中 json_list 允许集）：
//     url / method / headers / bodyJson / jsonKey / itemsPath / itemsObjectValues /
//     titlePaths / summaryPaths / summaryIsBody / authorPaths / publishedAtPath /
//     publishedAtUnit / externalIdPath / urlTemplate / urlTemplateFallback /
//     rawDropKeys / requireBoolean / minNumeric / mode
//
// 【与 RSS reader 的关键差异（AIHOT 真实实现如此，本实现照旧）】
//   1. json-list **没有** 304 / ETag / Last-Modified 条件请求。
//      AIHOT 代码：`if (res.status !== 200) throw new FetchError(\`HTTP ${res.status}\`)`
//      → 收到 304 视为 `HTTP 304` 错误。**不人为添加 RSS 的 validator 逻辑**。
//   2. 没有分页游标（cursor 语义），故本 reader 不产出 validator，collector 侧 cursor 保持不变。
//   3. publishedAtUnit 取值为 AIHOT 实际支持的 `epoch_ms` / `epoch_s` / `yyyymmdd`，
//      其余（含不填）走 Date.parse。
//   4. credential 只有一处 AIHOT 硬编码机制：URL 命中 `https://api.github.com/` 时
//      注入 `authorization: Bearer <credential("collectors","GITHUB_TOKEN")>`。
//      不存在通用 credential 配置项 —— 不发明其他注入方式。
//   5. mode 的 HTML 内嵌 JSON（`html_json_key` / `html_window_var`）在 AIHOT 由
//      embeddedJson() 实现；FinHOT 本阶段**未移植**（属 HTML 解析范畴，见交付说明），
//      遇到该 mode 抛出明确错误，而不是伪装成别的失败原因。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { FetchError, guardedFetch, collapseWhitespace, stripTags } from './rss.js';

// ---------------------------------------------------------------------------
// 路径取值（AIHOT getPath，含数组下标支持）
// ---------------------------------------------------------------------------
export function getPath(obj, p) {
  if (!p) return obj;
  let cur = obj;
  for (const seg of String(p).split('.')) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(seg)) cur = cur[Number(seg)];
    else if (typeof cur === 'object') cur = cur[seg];
    else return undefined;
  }
  return cur;
}

// AIHOT firstString：取第一个非空字符串；数字项按 String 返回
function firstString(obj, paths) {
  for (const p of paths ?? []) {
    const v = getPath(obj, p);
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number') return String(v);
  }
  return null;
}

// AIHOT renderTemplate：`{path}` URL 编码（但 %2F 还原为 /），`{raw:path}` 原样；
// 任一被引用值缺失 → 整个模板返回 null（该 item 因此被跳过，不会产出半截 URL）。
export function renderTemplate(template, item) {
  let missing = false;
  const out = String(template).replace(/\{(raw:)?([^}]+)\}/g, (_m, raw, p) => {
    const v = getPath(item, p);
    if (v === undefined || v === null || v === '') { missing = true; return ''; }
    return raw ? String(v) : encodeURIComponent(String(v)).replace(/%2F/g, '/');
  });
  return missing ? null : out;
}

// AIHOT toDate：unit 决定解析方式；yyyymmdd 视为 UTC 零点并做回环校验
export function toDate(v, unit) {
  if (v === null || v === undefined || v === '') return null;
  if (unit === 'epoch_ms') return new Date(Number(v));
  if (unit === 'epoch_s') return new Date(Number(v) * 1000);
  if (unit === 'yyyymmdd') {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(String(v).trim());
    const d = m ? new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`) : null;
    return d && Number.isFinite(d.getTime()) && d.toISOString().startsWith(`${m[1]}-${m[2]}-${m[3]}`) ? d : null;
  }
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t) : null;
}

// ---------------------------------------------------------------------------
// Credential（对齐 AIHOT config.ts）：环境变量优先，其次 AIHOT_CREDENTIALS_DIR/<group>.env
// 只被 json-list 的 GitHub 特例使用；不写进任何 config / state / 日志。
// ---------------------------------------------------------------------------
const GROUP_CACHE = new Map();
export function resetCredentialCache() { GROUP_CACHE.clear(); }

export function credential(group, name) {
  const env = process.env;
  const direct = env[name];
  if (direct !== undefined && direct.trim() !== '') return direct;
  if (!GROUP_CACHE.has(group)) {
    const dir = env.AIHOT_CREDENTIALS_DIR || '';
    let parsed = {};
    if (dir) {
      const file = path.join(dir, `${group}.env`);
      if (fs.existsSync(file)) parsed = parseEnv(fs.readFileSync(file, 'utf8'));
    }
    GROUP_CACHE.set(group, parsed);
  }
  const v = GROUP_CACHE.get(group)[name];
  return v && String(v).trim() !== '' ? String(v) : null;
}

// AIHOT 的唯一注入点（逐字同义）：仅 GitHub API 且取到 token 时才加 authorization。
export function buildHeaders(url, config) {
  const c = config ?? {};
  const headers = { accept: 'application/json, text/html;q=0.9', ...(c.headers ?? {}) };
  if (/^https:\/\/api\.github\.com\//.test(String(url || ''))) {
    const token = credential('collectors', 'GITHUB_TOKEN');
    if (token) headers.authorization = `Bearer ${token}`;
  }
  return headers;
}

// ---------------------------------------------------------------------------
// 主入口：与 AIHOT fetchJsonList 语义一致，返回 Candidate[]
// ---------------------------------------------------------------------------
export async function fetchJsonList(source) {
  const c = source?.config ?? {};
  const url = String(c.url ?? '');
  if (!url) throw new FetchError('url missing');

  const headers = buildHeaders(url, c);
  const res = await guardedFetch(url, {
    method: c.method ?? 'GET',
    headers: c.bodyJson ? { ...headers, 'content-type': 'application/json' } : headers,
    body: c.bodyJson ? JSON.stringify(c.bodyJson) : undefined,
    timeoutMs: 25000,
  });
  // AIHOT：json-list 无条件请求/304 协商，任何非 200 都是错误。
  if (res.status !== 200) throw new FetchError(`HTTP ${res.status}`, res.status);

  const text = await res.text();
  let data;
  if (c.mode === 'html_json_key' || c.mode === 'html_window_var') {
    // AIHOT 有 embeddedJson()，FinHOT 本阶段未移植，明确报错而非静默降级。
    throw new FetchError(`mode ${c.mode} not supported in FinHOT (AIHOT embedded-HTML mode not ported)`);
  }
  try { data = JSON.parse(text); } catch { throw new FetchError('response is not JSON'); }

  let items = c.itemsPath ? getPath(data, c.itemsPath) : (c.jsonKey ? getPath(data, c.jsonKey) : data);
  if (c.itemsObjectValues && items && typeof items === 'object' && !Array.isArray(items)) items = Object.values(items);
  if (!Array.isArray(items)) throw new FetchError('items path did not resolve to an array');

  const out = [];
  for (const item of items) {
    if (c.requireBoolean && getPath(item, c.requireBoolean.path) !== c.requireBoolean.equals) continue;
    if (c.minNumeric && !(Number(getPath(item, c.minNumeric.path)) >= Number(c.minNumeric.min))) continue;
    const title = firstString(item, c.titlePaths);
    const itemUrl = (c.urlTemplate && renderTemplate(c.urlTemplate, item))
      || (c.urlTemplateFallback && renderTemplate(c.urlTemplateFallback, item));
    if (!title || !itemUrl) continue;
    const externalId = c.externalIdPath ? getPath(item, c.externalIdPath) : null;
    const summary = firstString(item, c.summaryPaths);
    const summaryIsBody = c.summaryIsBody === true && !!summary;
    // 【与 AIHOT 源码一致，但需留痕】AIHOT json-list.ts 里先构造了 `const raw = {...item}`
    // 并应用 `rawDropKeys`，但 push 的对象字面量最后是 `raw: { externalId }`，把前者覆盖了 ——
    // 即 AIHOT 实际生效的产物是 `{ externalId }`，`rawDropKeys` 在当前 AIHOT 版本不构成效果。
    // FinHOT 按**实际生效语义**实现 raw = { externalId }，不复制死代码；rawDropKeys 暂无效果。
    out.push({
      url: itemUrl,
      title: collapseWhitespace(stripTags(title)),
      author: firstString(item, c.authorPaths),
      publishedAt: toDate(getPath(item, c.publishedAtPath), c.publishedAtUnit),
      excerpt: summary ? collapseWhitespace(stripTags(summary)).slice(0, 2000) : null,
      bodyText: summaryIsBody ? stripTags(summary) : null,
      bodyStatus: summaryIsBody ? 'ok' : 'pending',
      raw: { externalId: externalId ?? null },
    });
  }
  // AIHOT 的静默失败保护：列表非空却一条都没映射出来（且没配过滤器）时报错。
  if (items.length > 0 && out.length === 0 && !c.requireBoolean && !c.minNumeric) {
    throw new FetchError('no items mapped (check title/url paths)');
  }
  return out;
}

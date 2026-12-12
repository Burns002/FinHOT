// ============================================================================
// Step 8.3.2 — Asset Registry（确定性、只读、无 AI、无联网）
//
// 【职责】把「已明确识别出的实体文本 / id」标准化为稳定 assetId。
// 【边界】
//   - **只做精确匹配**（id → alias → name），**禁止** contains / startsWith / 模糊 / 相似度 / AI 猜测。
//   - **不重新做全文实体识别**：Registry 不认识「山东黄金」这类含资产名的复合实体，
//     它只标准化「已被上游 extractEntities 明确识别出来的实体」。`山东黄金 → 黄金` 属
//     editorial 的上游问题，本模块不处理、不放大。
//   - 歧义**安全返回**：一个 query 命中多个不同 asset 时，返回 `{ status:'ambiguous', candidates }`，
//     **绝不按数组顺序硬选**。
//   - 不联网、不调用 AI、不写任何状态文件、不改任何生产数据。
//
// 【返回结构】
//   resolveAsset(q) → { status:'ok', matchedBy, asset }
//                    | { status:'ambiguous', matchedBy, candidates:[...] }
//                    | null            // 无任何匹配
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// lib/assets/ → ../../data/assets.json
export const ASSETS_FILE = path.resolve(__dirname, '..', '..', 'data', 'assets.json');

// 读取 Registry（只读；返回 { version, assets }）。文件缺失/损坏 → 空表，不抛。
export function loadAssets() {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(ASSETS_FILE, 'utf-8'));
  } catch {
    raw = null;
  }
  return {
    version: raw?.version ?? 1,
    assets: Array.isArray(raw?.assets) ? raw.assets : [],
  };
}

// 按 id 精确取（找不到 → null）。
export function getAssetById(id, assets) {
  const list = assets ?? loadAssets().assets;
  return list.find((a) => a.id === id) ?? null;
}

// 按 companyId 取全部资产（Alibaba → 2 个；找不到 → []）。
export function getAssetsByCompany(companyId, assets) {
  const list = assets ?? loadAssets().assets;
  return list.filter((a) => a.companyId === companyId);
}

// ---------------------------------------------------------------------------
// 精确比较：ASCII 串大小写不敏感；CJK/其它字符精确匹配。
// ---------------------------------------------------------------------------
const isAscii = (s) => /^[\x00-\x7F]*$/.test(s);

function textEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = a.trim();
  const y = b.trim();
  if (x === y) return true; // 完全一致（含中文精确）
  if (x === '' || y === '') return false;
  if (isAscii(x) && isAscii(y)) return x.toLowerCase() === y.toLowerCase(); // 拉丁大小写不敏感
  return false;
}

function pick(matches, matchedBy) {
  if (matches.length === 0) return null;
  if (matches.length === 1) return { status: 'ok', matchedBy, asset: matches[0] };
  return { status: 'ambiguous', matchedBy, candidates: matches };
}

// 确定性解析：id exact → alias exact → name exact → null。
// assets 可选（测试注入临时表，避免污染生产 data/assets.json）。
export function resolveAsset(query, assets) {
  const list = assets ?? loadAssets().assets;
  if (typeof query !== 'string') return null;
  const q = query.trim();
  if (!q) return null;

  const byId = pick(list.filter((a) => textEq(a.id, q)), 'id');
  if (byId) return byId;

  const byAlias = pick(list.filter((a) => Array.isArray(a.aliases) && a.aliases.some((al) => textEq(al, q))), 'alias');
  if (byAlias) return byAlias;

  const byName = pick(list.filter((a) => textEq(a.name, q)), 'name');
  if (byName) return byName;

  return null;
}

// ============================================================================
// Step 8.2 — Local Market Provider
//
// 【职责】读取本地行情数据（默认 data/market.json），经 normalize 输出标准 Market Snapshot。
// 【边界】本地/离线，**不联网、不接入真实行情 API、不依赖 AI**；symbol 一律 null（8.3 再映射）。
// 【契约】getMarketSnapshot({ names?, groups?, now?, raw?, file?, source? }) → Promise<Snapshot>
//   - 省略 raw/file → 读取默认 seed（data/market.json）；
//   - 传入 raw → 直接规范化（便于测试注入，无 I/O）；
//   - names/groups 为可选过滤条件（按标准字段过滤，非 symbol 猜测）。
//
// 与 Step 7 的 AI 层【完全解耦】：本模块不 import 任何 AI 模块，也不触碰任何 AI 状态文件。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeSnapshot } from './normalize.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// lib/market/ → ../../data/market.json
export const SEED_FILE = path.resolve(__dirname, '..', '..', 'data', 'market.json');

// 读取本地原始行情（旧格式）。只读，不写入、不修改源文件。
export function readSeedRaw(file = SEED_FILE) {
  return JSON.parse(fs.readFileSync(file, 'utf-8'));
}

// 若给出过滤条件则裁剪（names 精确匹配标准 name；groups 匹配标准 group）。
function applyFilter(snapshot, { names, groups }) {
  const nameSet = Array.isArray(names) ? new Set(names.map((n) => String(n))) : null;
  const groupSet = Array.isArray(groups) ? new Set(groups) : null;
  if (!nameSet && !groupSet) return snapshot;
  const quotes = snapshot.quotes.filter(
    (q) => (!nameSet || nameSet.has(q.name)) && (!groupSet || groupSet.has(q.group)),
  );
  return {
    ...snapshot,
    quotes,
    stats: { ...snapshot.stats, normalized: quotes.length, filtered: snapshot.quotes.length - quotes.length },
  };
}

// 主入口：返回标准 Market Snapshot（async，便于未来替换为联网 provider 而不改调用点）。
export async function getMarketSnapshot(opts = {}) {
  const source = opts.source ?? 'seed';
  let raw = opts.raw;
  if (raw === undefined) raw = readSeedRaw(opts.file ?? SEED_FILE);
  const snapshot = normalizeSnapshot(raw, { source, now: opts.now });
  return applyFilter(snapshot, opts);
}

// 便捷：按标准 name 取单条 quote（无 → null）。
export async function getQuote(name, opts = {}) {
  const snapshot = await getMarketSnapshot({ ...opts, names: undefined });
  return snapshot.quotes.find((q) => q.name === name) || null;
}

// 便捷：列出全部分组标签（去重、保持出现顺序）。
export async function listGroups(opts = {}) {
  const snapshot = await getMarketSnapshot({ ...opts, names: undefined, groups: undefined });
  const out = [];
  for (const q of snapshot.quotes) if (q.group && !out.includes(q.group)) out.push(q.group);
  return out;
}

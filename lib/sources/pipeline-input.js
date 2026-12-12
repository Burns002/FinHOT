// ============================================================================
// Collected Store → Pipeline 输入适配层（Step 7-B3）
//
// 【职责边界】只做「读取 + 字段适配 + 健壮性过滤」，不复制 Collector 逻辑，
// 也不进入任何业务阶段算法。现有 pipeline 的各个阶段（dedup / prefilter /
// classify / extractEntities / scoreArticle / summarize / groupEvents /
// buildDailyReport）保持原样，一行未改。
//
// 【数据流】
//   collected store（persist.listCollected()）
//        ↓ toPipelineArticle()  字段适配 + 畸形记录过滤
//   seed articles（store.loadData().articles）
//        ↓ 合并（seed 在前，collected 在后）
//   pipeline 输入
//        ↓
//   既有 dedup → aiScreen → score → editorial → events → report
//
// 【去重语义（严格继承 B1/B2）】
//   - identityKey：URL 级身份幂等（由 collector/upsertCollected 保证）
//   - contentHash：内容版本检测（revisions）
//   - 本层**绝不**用 contentHash 判身份：不同 URL + 相同 contentHash 仍然是两篇。
//     至于这两篇在【现有 dedup】里是否因近重复被合并，那是既有 dedup 的规则，
//     与本层无关，也不在此处新增第二套 fuzzy dedup。
//
// 【seed 兼容】seed articles 不做任何转换直接透传，保证 data/*.json 不失效。
// ============================================================================

import { loadData } from '../store.js';
import * as persist from '../persist.js';

// collected 记录 → pipeline article。
// pipeline 现阶段实际消费的字段：id / sourceId / title / url / author / publishedAt / content
// （dedup 用 url+title+content+sourceId；scoreArticle 用 article.id 做确定性抖动；
//  groupEvents/buildDailyReport 用 publishedAt / _* 派生字段）
export function toPipelineArticle(record) {
  const identityKey = record?.identityKey ?? null;
  return {
    id: typeof record.id === 'string' && record.id ? record.id : `collected:${identityKey ?? 'unknown'}`,
    sourceId: record.sourceId ?? null,
    title: typeof record.title === 'string' ? record.title : '',
    url: record.url ?? null,
    author: record.author ?? null,
    // collector 已统一存 UTC ISO（或 null）；此处不做任何时区转换，时区只在展示层/日报键处理
    publishedAt: record.publishedAt ?? null,
    content: typeof record.content === 'string' ? record.content : '',
    // B1/B2 治理字段：透传用于诊断与后续阶段，不参与现有算法
    identityKey,
    contentHash: record.contentHash ?? null,
    revisions: Number.isFinite(record.revisions) ? record.revisions : 0,
    discoveredAt: record.discoveredAt ?? null,
    _collected: true,
    _raw: record.raw ?? null,
  };
}

// 健壮性过滤：collected store 是外部采集落库，允许存在残缺记录。
// 缺 url 或 title/content 全空的记录直接跳过，避免让 pipeline 处理无意义条目；
// 跳过计数会回传给调用方，便于观测。
export function isValidCollectedRecord(record) {
  if (!record || typeof record !== 'object') return false;
  if (!record.url) return false;
  if (!record.title && !record.content) return false;
  return true;
}

export function loadCollectedArticles() {
  const all = persist.listCollected();
  const articles = [];
  let skipped = 0;
  for (const rec of all) {
    if (!isValidCollectedRecord(rec)) { skipped++; continue; }
    articles.push(toPipelineArticle(rec));
  }
  return { articles, total: all.length, skipped };
}

// pipeline 的唯一文章入口：seed（现有种子数据）+ collected（B1/B2 采集结果）
export function loadPipelineArticles() {
  const seed = loadData().articles || [];
  const collected = loadCollectedArticles();
  return {
    articles: [...seed, ...collected.articles],
    seedCount: seed.length,
    collectedCount: collected.articles.length,
    collectedTotal: collected.total,
    skipped: collected.skipped,
  };
}

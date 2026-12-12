// ============================================================================
// Candidate → FinHOT Article 标准化（Step 7-B1）
//
// 严格两层语义（用户修正 #4）：
//   第一层 identityKey：URL/身份幂等 —— 同一篇（同 URL）不重复创建。
//   第二层 contentHash：内容版本检测 —— 判断内容是否变化，决定是否更新/形成版本，
//                        绝不把"不同 URL 但 contentHash 相近"的文章判为重复。
//                        Reuters 与 新华社 报道同一事件（不同 URL）→ MVP 保留两篇，
//                        由后续 event clustering 判断是否属于同一事件。
// ============================================================================

import { createHash } from 'node:crypto';
import { identityKeyForUrl } from './rss.js';

function normalizeText(s) {
  return (s || '')
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, '');
}

// 内容版本指纹：标题+正文+摘要 归一化后 sha256（与 AIHOT content_hash 语义一致）
export function contentHashOf(article) {
  return createHash('sha256')
    .update(normalizeText(article.title) + normalizeText(article.content) + normalizeText(article.excerpt))
    .digest('hex');
}

export function candidateToArticle(candidate, sourceId) {
  const identityKey = candidate.identityKey || identityKeyForUrl(candidate.url);
  const content = candidate.bodyText || candidate.excerpt || '';
  const article = {
    id: `collected:${identityKey}`,
    sourceId,
    title: candidate.title,
    url: candidate.url,
    author: candidate.author ?? null,
    publishedAt: candidate.publishedAt ? new Date(candidate.publishedAt).toISOString() : null,
    content,
    // 第一层：URL/身份幂等键（采集层 upsert 依据）
    identityKey,
    // 第二层：内容版本指纹（变化则更新，不新建）
    contentHash: contentHashOf({ title: candidate.title, content, excerpt: candidate.excerpt }),
    discoveredAt: new Date().toISOString(),
    media: candidate.media ?? null,
    categories: candidate.categories ?? null,
    raw: candidate.raw ?? null,
  };
  return article;
}

// ============================================================================
// RSS / RDF / Atom 采集器（Step 7-B1）
//
// 移植自 AIHOT packages/backend/src/sources/rss.ts，使用与 AIHOT 完全相同的
// fast-xml-parser，保持 RSS 解析行为与原项目一致（不自行编写 XML parser）。
//
// 职责：source.config.feedUrl → HTTP fetch → RSS/RDF/Atom 解析 → Candidate[]
// 处理：ETag / Last-Modified / 304（cursor 驱动，未修改则跳过）、CDATA、namespace、
//       entity、嵌套 author、content:encoded、多 link、XML 特殊字符。
// ============================================================================

import { XMLParser } from 'fast-xml-parser';
import { createHash } from 'node:crypto';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  textNodeName: '#text',
  cdataPropName: '#cdata',
  processEntities: true,
  htmlEntities: true,
  trimValues: true,
});

export class FetchError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = 'FetchError';
    this.status = status;
  }
}

function text(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  if (Array.isArray(v)) return text(v[0]);
  if (typeof v === 'object') {
    if ('#cdata' in v) return text(v['#cdata']);
    if ('#text' in v) return text(v['#text']);
  }
  return '';
}

function arr(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

// 文本工具与 path helper（同为共享：json-list.js 复用，语义与 AIHOT lib/text.ts 一致）
export function collapseWhitespace(s) {
  return (s || '').replace(/\s+/g, ' ').trim();
}

export function stripTags(s) {
  return (s || '').replace(/<[^>]+>/g, '');
}

// RFC 822 / ISO / 含中文星期等变体
function parseDate(v) {
  if (!v) return null;
  const t = Date.parse(v);
  if (Number.isFinite(t)) return new Date(t);
  const cleaned = String(v).replace(/星期[一二三四五六日天]/, '').replace(/\s+/g, ' ').trim();
  const t2 = Date.parse(cleaned);
  return Number.isFinite(t2) ? new Date(t2) : null;
}

function atomLink(links) {
  const list = arr(links);
  const alt = list.find((l) => typeof l === 'object' && (!l['@rel'] || l['@rel'] === 'alternate'));
  if (alt && typeof alt === 'object') return alt['@href'] ?? '';
  const first = list[0];
  return typeof first === 'string' ? first : (first?.['@href'] ?? '');
}

function imagesFrom(html, base) {
  const out = [];
  for (const m of String(html).matchAll(/<img\b[^>]*\bsrc="([^"]+)"/gi)) {
    try { out.push({ kind: 'image', url: new URL(m[1], base).toString() }); } catch { /* ignore */ }
    if (out.length >= 6) break;
  }
  return out;
}

const TEASER_BELOW = 1200;
const TEASER_MARKS = [
  /\bappeared first on\b/i, /\bread (?:the )?full (?:story|article)\b/i,
  /\bcontinue reading\b/i, /\bread more\b/i, /…\s*$/, /\[\s*(?:…|\.\.\.)\s*\]\s*$/,
];

function isTeaser(t) {
  const s = t.trim();
  return s.length < TEASER_BELOW && TEASER_MARKS.some((m) => m.test(s));
}

// 正文与摘要：正文足够长且非 teaser → 正文；否则仅摘要（teaser 时正文留待详情抓取）
function feedText(bodyHtml, summaryHtml, source) {
  const bodyText = bodyHtml ? stripTags(bodyHtml) : null;
  const teaser = !!bodyText && source?.participation_mode === 'editorial' && isTeaser(bodyText);
  const excerpt = summaryHtml
    ? collapseWhitespace(stripTags(summaryHtml)).slice(0, 2000)
    : (teaser ? collapseWhitespace(bodyText) : null);
  return bodyText && bodyText.length > 280 && !teaser
    ? { excerpt, bodyHtml, bodyText, bodyStatus: 'ok' }
    : { excerpt, bodyHtml: null, bodyText: null, bodyStatus: 'pending' };
}

export function identityKeyForUrl(url, { keepFragment = false } = {}) {
  let u;
  try { u = new URL(url); } catch { return 'raw:' + createHash('sha256').update(url).digest('hex').slice(0, 32); }
  const cleaned = `${u.origin}${u.pathname}${u.search}${keepFragment ? u.hash : ''}`;
  return 'url:' + createHash('sha256').update(cleaned).digest('hex').slice(0, 32);
}

// 共享 HTTP helper（对应 AIHOT lib/http-fetch.ts 的 guardedFetch）：rss.js 与 json-list.js 复用同一份
// 超时/中断语义，避免两个采集器各写一份。
export async function guardedFetch(url, opts) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 25000);
  try {
    return await fetch(url, {
      method: opts.method || 'GET',
      headers: opts.headers,
      body: opts.body,
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchRss(source, opts = {}) {
  const url = String(source.config?.feedUrl ?? '');
  if (!url) throw new FetchError('feedUrl missing');

  const configHash = createHash('sha256').update(JSON.stringify(source.config)).digest('hex');
  const previous = (!opts.force && source.cursor?.rss?.configHash === configHash) ? source.cursor.rss : null;
  const headers = { accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8' };
  if (previous?.etag) headers['if-none-match'] = previous.etag;
  if (previous?.lastModified) headers['if-modified-since'] = previous.lastModified;

  let res = await guardedFetch(url, { headers, timeoutMs: 25000 });
  // 重定向可能改变目标，其 ETag 命名空间与旧的不相关
  if (res.status === 304 && previous && res.url !== previous.responseUrl) {
    res = await guardedFetch(url, { headers: { accept: headers.accept }, timeoutMs: 25000 });
  }

  const validator = {
    configHash,
    responseUrl: res.url,
    etag: res.headers.get('etag') ?? (res.status === 304 ? previous?.etag ?? null : null),
    lastModified: res.headers.get('last-modified') ?? (res.status === 304 ? previous?.lastModified ?? null : null),
  };

  if (res.status === 304 && previous && (previous.etag || previous.lastModified) && res.url === previous.responseUrl) {
    return { candidates: [], validator, notModified: true };
  }
  if (res.status !== 200) throw new FetchError(`HTTP ${res.status}`, res.status);

  let doc;
  try { doc = parser.parse(await res.text()); } catch (e) {
    throw new FetchError(`feed parse error: ${String(e).slice(0, 200)}`);
  }

  const summaryIsBody = source.config?.summaryIsBody === true;
  const identity = (link) =>
    source.config?.preserveUrlFragment === true ? { identityKey: identityKeyForUrl(link, { keepFragment: true }) } : {};
  const out = [];

  const channel = doc.rss?.channel ?? doc['rdf:RDF'];
  if (channel) {
    for (const it of arr(doc.rss?.channel?.item ?? doc['rdf:RDF']?.item)) {
      const link = text(it.link) || text(it.guid);
      const title = collapseWhitespace(stripTags(text(it.title)));
      if (!link || !title) continue;
      const contentEncoded = text(it['content:encoded']);
      const description = text(it.description);
      const bodyHtmlRaw = contentEncoded || (summaryIsBody ? description : '');
      const bodyHtml = bodyHtmlRaw ? bodyHtmlRaw : null; // MVP：保留原始 HTML，正文清洗交由下游
      const enclosure = arr(it.enclosure).find((e) => /^image\//.test(e?.['@type'] ?? ''));
      const media = [
        ...(enclosure ? [{ kind: 'image', url: enclosure['@url'] }] : []),
        ...(bodyHtmlRaw ? imagesFrom(bodyHtmlRaw, link) : []),
      ];
      out.push({
        url: link,
        ...identity(link),
        title,
        author: text(it['dc:creator']) || text(it.author) || null,
        publishedAt: parseDate(text(it.pubDate) || text(it['dc:date']) || text(it.published)),
        ...feedText(bodyHtml, description, source),
        media: media.slice(0, 6),
        categories: arr(it.category).map((c) => text(c)).filter(Boolean),
        raw: { guid: text(it.guid) || null },
      });
    }
    return { candidates: out, validator, notModified: false };
  }

  const feed = doc.feed;
  if (feed) {
    for (const e of arr(feed.entry)) {
      const link = atomLink(e.link);
      const title = collapseWhitespace(stripTags(text(e.title)));
      if (!link || !title) continue;
      const content = text(e.content);
      const summary = text(e.summary);
      const bodyHtml = content || null;
      const entryUrl = new URL(link, url).toString();
      out.push({
        url: entryUrl,
        ...identity(entryUrl),
        title,
        author: text(arr(e.author)[0]?.name) || null,
        publishedAt: parseDate(text(e.published) || text(e.updated)),
        sourceUpdatedAt: parseDate(text(e.updated)),
        ...feedText(bodyHtml, summary, source),
        media: content ? imagesFrom(content, link) : [],
        categories: arr(e.category).map((c) => c?.['@term'] ?? text(c)).filter(Boolean),
        raw: { id: text(e.id) || null },
      });
    }
    return { candidates: out, validator, notModified: false };
  }

  throw new FetchError('not an RSS/Atom document');
}

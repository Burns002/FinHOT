// 去重：按 URL 精确去重 + 标题/正文近重复去重（避免同一事件被同一信源多次发文计重）。
// 对齐 AIHOT content/ 的“判重”步骤，并服务于“事件级热度”防止虚假热度。

function normalizeText(s) {
  return (s || '')
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, '')
    .replace(/[，。、；：！？“”‘’（）【】《》—…·]/g, '');
}

function jaccard(a, b) {
  if (!a.length || !b.length) return 0;
  const sa = new Set(a), sb = new Set(b);
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  const union = sa.size + sb.size - inter;
  return union ? inter / union : 0;
}

function shingles(text, k = 4) {
  const t = normalizeText(text);
  if (t.length <= k) return [t];
  const out = [];
  for (let i = 0; i <= t.length - k; i++) out.push(t.slice(i, i + k));
  return out;
}

// 返回 { items: 去重后的文章, dropped: 被合并掉的重复项计数 }
export function deduplicate(articles) {
  const byUrl = new Map();
  const seen = []; // {norm, sourceId, shingles, article}
  const kept = [];
  let dropped = 0;

  for (const art of articles) {
    if (art.url && byUrl.has(art.url)) {
      dropped++;
      continue;
    }
    if (art.url) byUrl.set(art.url, true);

    const norm = normalizeText(`${art.title} ${art.content}`);
    const sh = shingles(norm, 4);

    let dup = false;
    for (const s of seen) {
      // 同一信源 + 高标题相似 => 视为重复发文
      const titleSim = jaccard(shingles(normalizeText(art.title), 3), shingles(s.titleNorm, 3));
      const bodySim = jaccard(sh, s.shingles);
      if ((s.sourceId === art.sourceId && titleSim > 0.6) || bodySim > 0.82) {
        dup = true;
        break;
      }
    }
    if (dup) {
      dropped++;
      continue;
    }
    seen.push({ titleNorm: normalizeText(art.title), sourceId: art.sourceId, shingles: sh });
    kept.push(art);
  }
  return { items: kept, dropped };
}

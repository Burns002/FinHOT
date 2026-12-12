// ============================================================================
// FinHOT Personal Digest Builder（Step 8.6.3）
//
// 【职责边界】
// - 纯函数、确定性、可独立调用、可重复生成、可测试。
// - 不调用 LLM / 不发起 HTTP / 不访问 Provider / 不读 localStorage / 不写文件。
// - 仅接收「显式输入」，不在内部访问全局状态或任何后端数据。
//
// 【个性化数据真实性声明】
// - 当前项目【没有】后端自选 / 关注 / 账户 / 画像 / 订阅数据模型
//   （前端 watchlist 仅存于浏览器 localStorage，server.js:48 明确标注 digest/watchlist 未接入）。
// - 因此本 Builder 只能接收调用方【显式传入】的 watchlist（companies/industries id 列表）。
// - 若调用方未提供任何真实关注条件，Builder 不把全站热点冒充为个人关注内容，
//   而是返回 status = 'NO_PERSONALIZATION_DATA' 且各 section 为空。
//
// 【时间语义】
// - 复用 persist.shanghaiDate()（显式 Asia/Shanghai，不依赖本地时区）。
// - digestId 只依赖业务日期（personal-digest-${date}），与 generatedAt 解耦，
//   因此同日期重复生成得到同一逻辑摘要（幂等由 Repository 保证）。
// ============================================================================

import { shanghaiDate } from '../persist.js';

export const DIGEST_VERSION = 1;
export const STATUS = {
  SUCCESS: 'SUCCESS',
  NO_PERSONALIZATION_DATA: 'NO_PERSONALIZATION_DATA',
};
// 实际采用的匹配方式：仅按稳定实体 id 关联（公司 / 行业），不臆造其他维度。
export const MATCHING_MODE = 'company_and_industry_id';

// 从事件 / 文章对象抽取实体 id 集合（兼容事件顶层 companies/industries 与
// 文章管线附加的 _companies/_industries；缺字段安全返回空）。
function companyIdsOf(obj) {
  const arr = obj?.companies || obj?._companies || [];
  return arr.map((c) => c?.id).filter(Boolean);
}
function industryIdsOf(obj) {
  const arr = obj?.industries || obj?._industries || [];
  return arr.map((i) => i?.id).filter(Boolean);
}

function stableId(x) { return String(x?.id ?? ''); }

// ---------------------------------------------------------------------------
// 主入口：构建 Personal Digest
// ---------------------------------------------------------------------------
//
// input（全部可选，缺省安全）：
//   articles   : 已处理文章数组（含 _companies/_industries/_score/_selected/_summary 等）
//   events     : 已归组事件数组（含 id/companies/industries/hotness/relatedArticles 等）
//   reportRef  : 可选日报引用（{ date, ... }），用于 sourceRefs.reportDate 追溯
//   watchlist  : 显式个性化条件 { companies:[id...], industries:[id...] }（真实关注数据由调用方提供）
//   market     : 可选市场数据（本阶段无 watchlist↔市场 关联映射，仅接受、不据其伪造内容）
//   execTime   : 本次执行时间（Date）；用于 generatedAt 与业务日期计算
export function buildPersonalDigest(input = {}) {
  const {
    articles = [],
    events = [],
    reportRef = null,
    watchlist = null,
    // 本阶段不做 watchlist↔市场 关联，仅接受该可选输入，不据其伪造 marketHighlights。
    market = null,
    execTime = new Date(),
  } = input;
  void market; // 接口占位：当前未被用于个性化匹配（无关联映射，避免伪装）

  const watchedCompanyIds = new Set((watchlist?.companies || []).filter(Boolean));
  const watchedIndustryIds = new Set((watchlist?.industries || []).filter(Boolean));
  const watchlistAvailable = watchedCompanyIds.size > 0 || watchedIndustryIds.size > 0;

  const date = shanghaiDate(execTime);
  const digestId = `personal-digest-${date}`;

  // —— 没有真实个性化条件：明确标记，不伪装 ——
  if (!watchlistAvailable) {
    return {
      digestId,
      date,
      status: STATUS.NO_PERSONALIZATION_DATA,
      generatedAt: execTime.toISOString(),
      version: DIGEST_VERSION,
      criteria: {
        source: 'none',
        watchlistAvailable: false,
        matchingMode: null,
        marketLinked: false,
      },
      sections: {
        watchedAssets: [],
        relevantEvents: [],
        importantArticles: [],
        marketHighlights: [],
      },
      stats: {
        candidateCount: articles.length,
        matchedCount: 0,
        eventCount: 0,
        articleCount: 0,
      },
      sourceRefs: {
        reportDate: reportRef?.date || null,
        eventIds: [],
        articleIds: [],
      },
    };
  }

  // —— 真实个性化匹配（按稳定 id） ——

  // 事件匹配 + 去重（同一事件不重复展示）
  const seenEventIds = new Set();
  const matchedEvents = [];
  for (const ev of events) {
    const id = stableId(ev);
    if (!id || seenEventIds.has(id)) continue;
    const co = companyIdsOf(ev);
    const ind = industryIdsOf(ev);
    const hit = co.some((x) => watchedCompanyIds.has(x)) || ind.some((x) => watchedIndustryIds.has(x));
    if (hit) { seenEventIds.add(id); matchedEvents.push(ev); }
  }
  // 排序：热度降序；同热度按 id 稳定排序（确定性）
  matchedEvents.sort((a, b) => ((b.hotness || 0) - (a.hotness || 0)) || stableId(a).localeCompare(stableId(b)));

  // 文章匹配 + 去重
  const seenArticleIds = new Set();
  const matchedArticles = [];
  for (const art of articles) {
    const id = stableId(art);
    if (!id || seenArticleIds.has(id)) continue;
    const co = companyIdsOf(art);
    const ind = industryIdsOf(art);
    const hit = co.some((x) => watchedCompanyIds.has(x)) || ind.some((x) => watchedIndustryIds.has(x));
    if (hit) { seenArticleIds.add(id); matchedArticles.push(art); }
  }
  // 排序：评分降序；同分按 id 稳定排序（确定性）
  matchedArticles.sort((a, b) => ((b._score || 0) - (a._score || 0)) || stableId(a).localeCompare(stableId(b)));

  // 文章 → 关联事件（可追溯）
  const articleToEvents = new Map();
  for (const art of matchedArticles) {
    const aCo = companyIdsOf(art);
    const aInd = industryIdsOf(art);
    const rel = matchedEvents
      .filter((e) => companyIdsOf(e).some((x) => aCo.includes(x)) || industryIdsOf(e).some((x) => aInd.includes(x)))
      .map((e) => stableId(e));
    articleToEvents.set(stableId(art), rel);
  }

  // 被关注资产及其命中情况（真实 id 关联，无命中也列出，便于前端展示空状态）
  const watchedAssets = [];
  for (const id of watchedCompanyIds) {
    watchedAssets.push({
      id,
      type: 'company',
      matchedEventCount: matchedEvents.filter((e) => companyIdsOf(e).includes(id)).length,
      matchedArticleCount: matchedArticles.filter((a) => companyIdsOf(a).includes(id)).length,
    });
  }
  for (const id of watchedIndustryIds) {
    watchedAssets.push({
      id,
      type: 'industry',
      matchedEventCount: matchedEvents.filter((e) => industryIdsOf(e).includes(id)).length,
      matchedArticleCount: matchedArticles.filter((a) => industryIdsOf(a).includes(id)).length,
    });
  }

  const sections = {
    watchedAssets,
    relevantEvents: matchedEvents.map((e) => ({
      id: stableId(e),
      title: e.title || null,
      hotness: e.hotness ?? null,
      sourceCount: e.sourceCount ?? null,
      companies: companyIdsOf(e),
      industries: industryIdsOf(e),
      facts: e.facts || [],
      relatedArticleIds: (e.relatedArticles || []).map((r) => stableId(r)).filter(Boolean),
    })),
    importantArticles: matchedArticles.map((a) => ({
      id: stableId(a),
      title: a.title || null,
      url: a.url || null,
      sourceId: a.sourceId || null,
      sourceName: a._sourceName || a.sourceName || null,
      publishedAt: a.publishedAt || null,
      // 复用已有中文摘要（管线已生成），不重复编辑
      summary: a._summary?.whatHappened || null,
      score: a._score ?? null,
      relatedEventIds: articleToEvents.get(stableId(a)) || [],
    })),
    // 市场关联数据缺失（无 watchlist↔市场 映射），明确为空，不伪装成个人关注行情
    marketHighlights: [],
  };

  const eventIds = matchedEvents.map((e) => stableId(e));
  const articleIds = matchedArticles.map((a) => stableId(a));

  return {
    digestId,
    date,
    status: STATUS.SUCCESS,
    generatedAt: execTime.toISOString(),
    version: DIGEST_VERSION,
    criteria: {
      source: 'explicit_watchlist',
      watchlistAvailable: true,
      matchingMode: MATCHING_MODE,
      marketLinked: false,
    },
    sections,
    stats: {
      candidateCount: articles.length,
      matchedCount: articleIds.length,
      eventCount: eventIds.length,
      articleCount: articleIds.length,
    },
    sourceRefs: {
      reportDate: reportRef?.date || null,
      eventIds,
      articleIds,
    },
  };
}

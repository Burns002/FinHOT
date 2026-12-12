// 管线编排：采集(种子) → 去重 → 预筛 → 双次评分/分类/实体 → AI摘要 → 事件归组 → 事件级热度 → 财经日报。
// 输出“公开读取层” state，供 API 与页面统一读取（对齐 AIHOT publication/ 单一出口原则）。

import { loadData, loadIndustry } from './store.js';
// Step 8.5.7：state.market 的唯一来源改为「Repository Latest Snapshot → toLegacyMarketView()」，
// 无 Snapshot 时沿用 data/market.json seed。本文件不认识任何分组名，Projection 只在 market/service.js 内。
import { resolveMarketView } from './market/service.js';
import { deduplicate } from './dedup.js';
import { prefilter, classify, extractEntities, scoreArticle, summarize } from './editorial.js';
import { groupEvents } from './events.js';
import { buildDailyReport } from './reports.js';
import { isLLMEnabled, callLLM } from './providers.js';
// Step 7-B3：公开读取层同样纳入 collected store（与 tasks.js 的 ingest 保持同一输入源）
import { loadPipelineArticles } from './sources/pipeline-input.js';

export async function runPipeline() {
  const data = loadData();
  const ind = loadIndustry();
  const now = new Date();

  const sourceMap = {};
  for (const s of data.sources) {
    sourceMap[s.id] = { ...s, tier: s.tier, firstParty: !!s.firstParty, participationMode: s.participationMode || 'editorial' };
  }

  const ctx = {
    sourceMap,
    taxonomy: { ...ind.taxonomy, _companies: data.companies },
    topics: ind.topics,
    selection: ind.selection,
    features: ind.features,
    prompts: ind.prompts,
    companies: data.companies,
    industries: data.industries,
    now,
    llm: isLLMEnabled() ? (sys, user) => callLLM(sys, user, { json: true }) : null,
  };

  // 1) 输入（seed + collected）→ 2) 去重
  const ingestion = loadPipelineArticles();
  const { items: kept, dropped } = deduplicate(ingestion.articles);

  // 3) 预筛 → 4) 评分/分类/实体 → 5) 摘要
  const processed = [];
  for (const art of kept) {
    const pf = prefilter(art, ctx);
    if (!pf.pass) { art._prefilter = pf; continue; }
    const cls = classify(art, ctx.taxonomy);
    const ent = extractEntities(art, ctx);
    const sc = scoreArticle(art, ctx);
    art._category = cls.category;
    art._categoryLabel = cls.categoryLabel;
    art._companies = ent.companies;
    art._industries = ent.industries;
    art._assets = ent.assets;
    art._score = sc.score;
    art._selected = sc.selected;
    art._threshold = sc.threshold;
    art._tier = sc.tier;
    art._itemType = sc.itemType;
    art._marketImpact = sc.marketImpact;
    art._breakdown = sc.breakdown;
    art._sourceName = sourceMap[art.sourceId]?.name || art.sourceId;
    art._participationMode = sourceMap[art.sourceId]?.participationMode;
    art._summary = await summarize(art, ctx);
    processed.push(art);
  }

  // 6) 事件归组 → 7) 事件级热度
  let events = groupEvents(processed, ctx);
  events.sort((a, b) => b.hotness - a.hotness);

  // 8) 财经日报
  // Step 8.5.7 / 8.5.15：解析 Market View 与 Market Quality（同一接线，保证 Pipeline 与 Daily Report 一致）
  const marketView = await resolveMarketView(data.market);
  const state = {
    site: ind.site,
    taxonomy: ind.taxonomy,
    topics: ind.topics,
    features: ind.features,
    sources: data.sources,
    // Step 8.5.7：Repository 有 Snapshot → toLegacyMarketView(snapshot)；无 → data/market.json seed。
    // 结构仍是旧 Legacy View（{updatedAt, source, groups}），下游 API / 前端 / 日报零感知。
    market: marketView.view,
    // Step 8.5.15：独立 quality 通道，给 Daily Report 用（绝不混入 view.groups）
    marketQuality: marketView.quality,
    calendar: data.calendar,
    financials: data.financials,
    companies: data.companies,
    industries: data.industries,
    selected: processed.filter((a) => a._selected),
    allProcessed: processed,
    events,
    llmEnabled: isLLMEnabled(),
  };
  state.daily = buildDailyReport(state, ctx);

  // 聚合：公司 / 行业视图
  state.companyViews = buildCompanyViews(state);
  state.industryViews = buildIndustryViews(state);

  const stats = {
    raw: ingestion.articles.length,
    seed: ingestion.seedCount,
    collected: ingestion.collectedCount,
    afterDedup: kept.length,
    dropped,
    prefilterPass: processed.length,
    selected: state.selected.length,
    events: events.length,
    llmEnabled: isLLMEnabled(),
  };
  return { state, ctx, stats };
}

function toArticleView(a) {
  return {
    id: a.id, sourceId: a.sourceId, sourceName: a._sourceName, title: a.title, url: a.url,
    author: a.author, publishedAt: a.publishedAt,
    category: a._category, categoryLabel: a._categoryLabel,
    companies: a._companies.map((c) => ({ id: c.id, name: c.name })),
    industries: a._industries.map((i) => ({ id: i.id, name: i.name })),
    assets: a._assets,
    score: a._score, selected: a._selected, threshold: a._threshold,
    tier: a._tier, itemType: a._itemType, marketImpact: a._marketImpact, breakdown: a._breakdown,
    summary: a._summary,
  };
}

function buildCompanyViews(state) {
  const map = {};
  for (const c of state.companies) {
    const relEvents = state.events.filter((e) => e.companies.some((x) => x.id === c.id));
    const relNews = state.selected.filter((a) => a._companies.some((x) => x.id === c.id));
    // 关联财报
    const earnings = state.financials.filter((f) => f.companyId === c.id);
    map[c.id] = {
      company: c,
      events: relEvents.map((e) => ({ id: e.id, title: e.title, hotness: e.hotness })),
      news: relNews.map(toArticleView),
      earnings,
    };
  }
  return map;
}

function buildIndustryViews(state) {
  const map = {};
  for (const ind of state.industries) {
    const relEvents = state.events.filter((e) => e.industries.some((x) => x.id === ind.id));
    const relNews = state.selected.filter((a) => a._industries.some((x) => x.id === ind.id));
    const companies = ind.companies.map((id) => state.companies.find((c) => c.id === id)).filter(Boolean);
    map[ind.id] = {
      industry: ind,
      hotness: relEvents.reduce((s, e) => s + e.hotness, 0) + relNews.length * 5,
      events: relEvents.map((e) => ({ id: e.id, title: e.title, hotness: e.hotness })),
      news: relNews.map(toArticleView),
      companies,
    };
  }
  return map;
}

export { toArticleView };

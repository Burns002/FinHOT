// 事件归组与热度（对齐 AIHOT events/）：把多源报道聚成一个金融事件。
// 归组采用确定性“事件键”：公司 > 资产 > 行业+主题 > 分类。同一事件的多源报道共享同一键，
// 不同主题得到不同键，避免跨主题误并。热度用“事件级”而非文章数，防止同源重复发文虚高。

import { extractEntities } from './editorial.js';

const THEME_TOKENS = ['降准','降息','加息','财报','业绩','出口管制','金价','销量','光模块','GLP','非农','营收','PMI','分红','回购','估值修复'];
// 宏观/政策级主题：决定一个独立事件，优先于资产/行业；公司专属主题（财报/业绩等）仍按公司归并。
const MACRO_THEMES = ['降准','降息','加息','出口管制','非农','PMI','货币政策','财政'];

// 简化主题标签抽取（与 editorial 同源，避免循环依赖）
function extractTags(text) {
  const MAP = {'半导体':'semiconductor','新能源':'newenergy','AI':'ai','人工智能':'ai','汽车':'auto','医药':'pharma','消费':'consumer','地产':'realestate','房地产':'realestate','银行':'bank','券商':'broker','保险':'insurance','军工':'military','通信':'telecom','黄金':'gold','原油':'oil','外汇':'fx','债券':'bond','加密资产':'crypto','A股':'a_share','港股':'hk_share','美股':'us_share','央行':'central_bank','通胀':'inflation','利率':'rates','就业':'employment','GDP':'gdp','财政政策':'fiscal','货币政策':'monetary','中国经济':'china_econ','美国经济':'us_econ','欧洲经济':'euro_econ','全球经济':'global_econ'};
  const out = [];
  for (const [k, v] of Object.entries(MAP)) if (text.includes(k)) out.push(v);
  return out;
}
function themeTokens(text) {
  return THEME_TOKENS.filter((t) => text.includes(t));
}

// 英文宏观主题识别：让跨语言同一事件也能归并（真实部署可用多语言模型替换）
function englishMacroTheme(text) {
  const t = text.toLowerCase();
  if ((t.includes('central bank') || t.includes('federal reserve') || t.includes('people\'s bank')) &&
      (t.includes('cut') || t.includes('reserve requirement') || t.includes('easing'))) return '降准';
  if (t.includes('export control') || t.includes('export curb') || t.includes('export ban')) return '出口管制';
  if (t.includes('gold') || t.includes('bullion')) return '降息';
  return null;
}

// 计算一篇文章的确定性事件键
export function eventKey(article, ctx) {
  const e = extractEntities(article, ctx);
  const text = `${article.title}${article.content}`;
  const macroTh = themeTokens(text).find((t) => MACRO_THEMES.includes(t)) || englishMacroTheme(text);
  if (macroTh) return 'th:' + macroTh;
  if (e.companies.length) return 'co:' + e.companies[0].id;
  if (e.assets.length) return 'as:' + e.assets[0];
  if (e.industries.length) return 'in:' + e.industries[0].id;
  return 'cat:' + article._category;
}

export function groupEvents(articles, ctx) {
  const groups = new Map();
  for (const art of articles) {
    const key = eventKey(art, ctx);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(art);
  }
  const events = [];
  let i = 0;
  for (const [key, members] of groups) {
    const ev = buildEvent(key, members, i++, ctx);
    if (ev) events.push(ev);
  }
  return events;
}

function buildEvent(key, members, idx, ctx) {
  // 事件由全部过筛文章聚合（对齐 AIHOT：多源报道聚成一个事件）。
  // hot_signal（社媒补充）仅作热度证据，不计入公开“相关新闻”。
  const publicMembers = members.filter((m) => m._participationMode !== 'hot_signal');
  if (publicMembers.length === 0) return null;

  const firstSeen = members.reduce((a, m) => (new Date(m.publishedAt) < new Date(a) ? m.publishedAt : a), members[0].publishedAt);
  const lastUpdated = members.reduce((a, m) => (new Date(m.publishedAt) > new Date(a) ? m.publishedAt : a), members[0].publishedAt);

  const companies = new Map(), industries = new Map(), assets = new Set();
  for (const m of members) {
    const e = extractEntities(m, ctx);
    for (const c of e.companies) companies.set(c.id, c);
    for (const i of e.industries) industries.set(i.id, i);
    for (const a of e.assets) assets.add(a);
  }
  const sourceIds = new Set(members.map((m) => m.sourceId));
  const facts = [];
  for (const m of publicMembers) {
    for (const f of (m._summary?.facts || [])) if (f && !facts.includes(f)) facts.push(f);
  }

  const rep = publicMembers.slice().sort((a, b) => (b._score || 0) - (a._score || 0))[0];
  const title = deriveTitle(key, rep, [...companies.values()], [...assets]);
  const overview = deriveOverview(publicMembers);

  const maxImpact = Math.max(...members.map((m) => m._marketImpact || 0));
  const event = {
    id: `evt-${idx + 1}`,
    key,
    title,
    firstSeen,
    lastUpdated,
    memberCount: members.length,
    publicMemberCount: publicMembers.length,
    sourceCount: sourceIds.size,
    sourceIds: [...sourceIds],
    sourceNames: [...sourceIds].map((id) => ctx.sourceMap[id]?.name || id),
    companies: [...companies.values()],
    industries: [...industries.values()],
    assets: [...assets],
    facts: facts.slice(0, 4),
    overview,
    relatedArticles: publicMembers
      .slice()
      .sort((a, b) => (b._score || 0) - (a._score || 0))
      .map((m) => ({ id: m.id, title: m.title, sourceId: m.sourceId, sourceName: ctx.sourceMap[m.sourceId]?.name, url: m.url, publishedAt: m.publishedAt, summary: m._summary, score: m._score, selected: m._selected })),
    maxImpact,
  };
  event.hotness = computeHotness(event, ctx);
  return event;
}

// 标题依据事件键推导，避免被次要实体带偏
const MACRO_TITLE = { '降准': '央行宣布降准', '降息': '央行降息预期升温', '加息': '加息预期变化', '出口管制': '半导体出口管制升级', '非农': '美国非农数据', 'PMI': '制造业 PMI', '货币政策': '货币政策动向', '财政': '财政政策动向' };
function deriveTitle(key, rep, companies, assets) {
  if (key.startsWith('th:')) {
    const t = key.slice(3);
    return MACRO_TITLE[t] || `${t}相关动态`;
  }
  if (key.startsWith('co:') && companies.length) {
    return `${companies.map((c) => c.name).slice(0, 2).join('、')}相关动态`;
  }
  if (key.startsWith('as:') && assets.length) return `${assets[0]}相关动态`;
  if (key.startsWith('in:') && companies.length === 0) {
    const ind = rep._industries?.[0];
    return ind ? `${ind.name}行业动态` : `${rep._categoryLabel || ''}事件`;
  }
  if (companies.length) return `${companies.map((c) => c.name).slice(0, 2).join('、')}相关动态`;
  if (assets.length) return `${assets[0]}相关动态`;
  return `${rep._categoryLabel || ''}事件：${rep.title}`.slice(0, 32);
}
function deriveOverview(members) {
  const lead = members.slice().sort((a, b) => (b._score || 0) - (a._score || 0))[0];
  const what = lead._summary?.whatHappened || lead.title;
  const rest = members.filter((m) => m.id !== lead.id).map((m) => m._summary?.whatHappened || m.title);
  let ov = what;
  if (rest.length) ov += '；另有' + rest.slice(0, 2).join('；') + '。';
  return ov;
}

// 事件级热度：独立信源数 × 信源权重和 × 时间衰减 × (1+市场影响) × (1+增长率)
export function computeHotness(event, ctx) {
  const cfg = ctx.selection.hotness;
  const halfLife = cfg.timeDecay.halfLifeHours || 24;
  const hoursAgo = Math.max(0, (ctx.now.getTime() - new Date(event.lastUpdated).getTime()) / 3.6e6);
  const timeDecay = Math.max(cfg.timeDecay.min, Math.pow(0.5, hoursAgo / halfLife));

  let weightSum = 0;
  for (const id of event.sourceIds) weightSum += (ctx.selection.tiers[ctx.sourceMap[id]?.tier]?.weight || 0.5);

  const total = event.memberCount;
  const recent = event.relatedArticles.filter((a) => (ctx.now.getTime() - new Date(a.publishedAt).getTime()) / 3.6e6 <= 24).length;
  const growthRate = (recent / Math.max(1, total)) * (cfg.growthRateScale || 0.5);

  const hot = event.sourceCount * weightSum * timeDecay * (1 + (event.maxImpact || 0)) * (1 + growthRate);
  return Math.round(hot * 100) / 100;
}

// 判断与写作（对齐 AIHOT editorial/）：预筛 → 分类 → 实体抽取 → 双次评分 → 摘要。
// 未配置 LLM 时使用启发式实现；配置后用 prompts/ 中的金融行业 KnowHow。
// Step 7-D3：摘要改为“AI 内容结构化”（title/summary/tags/keyFacts），经 callLLM 唯一出口；
//            解析失败/字段缺失按字段回退启发式，不破坏现有数据模型与下游（events/reports）。
// Step 7-D4：新增“AI 双层评分”（Content Score + Impact Score，独立 operation=score）；
//            AI 只对各维度打分，代码校验范围并计算 Final Score；失败回退 heuristic；不重构下游排序。

import { companyByAlias, industryByAlias } from './store.js';
import { callLLM } from './providers.js'; // Step 7-D2：为摘要接入幂等回执 / 预算（article 上下文）

const ASSETS = ['黄金','白银','原油','铜','比特币','上证指数','深证成指','创业板指','科创50','沪深300','中证500','恒生指数','恒生科技','国企指数','道琼斯','纳斯达克','标普500','纳斯达克100','USD/CNY','EUR/USD','USD/JPY'];
const MAGNITUDE = ['创纪录','新高','新低','超预期','不及预期','暴跌','大涨','重磅','突发','首次','突破','暂停','加息','降息','降准','管制','制裁'];

const CAT_KW = {
  macro: ['央行','降准','降息','加息','利率','通胀','CPI','PPI','PMI','非农','GDP','财政','货币','就业','经济','统计局','美联储','欧洲央行','政策','流动性'],
  market: ['指数','上证','深证','创业板','科创','恒生','道琼斯','纳斯达克','标普','外汇','美元','汇率','A股','港股','美股','收盘','成交额','行情','上交所','深交所','交易所','上市公司','盘中','异动'],
  industry: ['半导体','芯片','新能源','AI','人工智能','汽车','医药','消费','地产','房地产','银行','券商','保险','军工','通信','产业链','光模块','电池','储能','光伏','面板','设备','材料'],
};
const COMPANY_FIN = ['营收','净利润','财报','业绩','每股收益','EPS','指引','分红','融资','回购','减持','增持','毛利率','市占率','订单'];

const TOPIC_LABEL = {
  '半导体':'semiconductor','新能源':'newenergy','AI':'ai','人工智能':'ai','汽车':'auto','医药':'pharma','消费':'consumer','地产':'realestate','房地产':'realestate','银行':'bank','券商':'broker','保险':'insurance','军工':'military','通信':'telecom',
  '黄金':'gold','原油':'oil','外汇':'fx','债券':'bond','加密资产':'crypto','A股':'a_share','港股':'hk_share','美股':'us_share',
  '央行':'central_bank','通胀':'inflation','利率':'rates','就业':'employment','GDP':'gdp','财政政策':'fiscal','货币政策':'monetary','中国经济':'china_econ','美国经济':'us_econ','欧洲经济':'euro_econ','全球经济':'global_econ',
};

function hitCount(text, words) {
  let n = 0;
  for (const w of words) if (text.includes(w)) n++;
  return n;
}

export function prefilter(article, ctx) {
  const t = `${article.title} ${article.content}`;
  const signals = [
    '央行','利率','通胀','PMI','CPI','PPI','非农','GDP','财政','货币','指数','黄金','原油','股价','营收','净利润','财报','业绩','半导体','芯片','新能源','AI','人工智能','汽车','医药','消费','地产','房地产','银行','券商','保险','军工','通信','产业链','光模块','电池','储能','光伏','面板','公司','经济','外汇','美元','政策','降准','降息','行情','就业','上市','销量','锂电','减重','糖尿病','药物','需求','订单','创新药',
    'central bank','rate','inflation','gdp','fed','earnings','revenue','semiconductor','chip','gold','oil','stock','nasdaq','dow','s&p','fed','ecb','yield','quantitative',
  ];
  if (hitCount(t, signals) > 0) return { pass: true, reason: '命中金融信号' };
  // 宽召回：若命中任何已知公司/行业/资产，也视为金融范畴
  if (ctx) {
    const ent = extractEntities(article, ctx);
    if (ent.companies.length || ent.industries.length || ent.assets.length) return { pass: true, reason: '命中金融实体' };
  }
  return { pass: false, reason: '未命中金融信号，非金融范畴' };
}

export function classify(article, taxonomy) {
  const t = `${article.title} ${article.content}`;
  const scores = {
    macro: hitCount(t, CAT_KW.macro),
    market: hitCount(t, CAT_KW.market),
    industry: hitCount(t, CAT_KW.industry),
    company: 0,
  };
  const co = companyByAlias(t, taxonomy._companies || []);
  if (co) scores.company += 3 + hitCount(t, COMPANY_FIN);
  let best = 'macro', bestScore = -1;
  for (const [k, v] of Object.entries(scores)) if (v > bestScore) { bestScore = v; best = k; }
  const labelMap = { macro: '宏观', market: '市场', industry: '行业', company: '公司' };
  return { category: bestScore > 0 ? best : 'macro', categoryLabel: labelMap[best], scores };
}

export function extractEntities(article, ctx) {
  const t = `${article.title} ${article.content}`;
  const companies = [];
  for (const c of ctx.companies) {
    if (companyByAlias(t, [c])) companies.push(c);
  }
  const industries = [];
  for (const i of ctx.industries) {
    if (industryByAlias(t, [i])) industries.push(i);
  }
  const assets = ASSETS.filter((a) => t.includes(a));
  return { companies, industries, assets };
}

function topicTags(text) {
  const tags = [];
  for (const [label, key] of Object.entries(TOPIC_LABEL)) {
    if (text.includes(label)) tags.push(key);
  }
  return [...new Set(tags)];
}

function hoursSince(iso, now) {
  const d = new Date(iso).getTime();
  return Math.max(0, (now.getTime() - d) / 3.6e6);
}

function timelinessScore(h) {
  if (h <= 6) return 1.0;
  if (h <= 24) return 0.85;
  if (h <= 48) return 0.6;
  if (h <= 96) return 0.4;
  return 0.2;
}

function marketImpactScore(text) {
  let s = 0;
  s += ASSETS.filter((a) => text.includes(a)).length * 0.18;
  s += MAGNITUDE.filter((m) => text.includes(m)).length * 0.2;
  if (text.match(/[+\-]?\d+(\.\d+)?%/)) s += 0.15;
  return Math.min(1, s);
}

// 5 维度启发式评分；双次独立评分（第二次加确定性抖动），取平均与门槛比较。
export function scoreArticle(article, ctx) {
  const t = `${article.title} ${article.content}`;
  const src = ctx.sourceMap[article.sourceId];
  const tier = src?.tier || 'B';
  const tierCfg = ctx.selection.tiers[tier] || ctx.selection.tiers['B'];
  const now = ctx.now;

  const h = hoursSince(article.publishedAt, now);
  const impact = marketImpactScore(t);
  const ent = extractEntities(article, ctx);
  const hasMajorCompany = ent.companies.length > 0;
  const firstParty = src?.firstParty;
  const itemType = inferItemType(article, t);

  function dims() {
    const isEarnings = ctx.selection.itemTypeWeights[itemType] >= 1.1;
    const importance = clamp01(0.42 + (hasMajorCompany ? 0.16 : 0) + (isEarnings ? 0.12 : 0) + (firstParty ? 0.1 : 0) + hitCount(t, ['宣布','超预期','创纪录','新高','降准','降息','管制','制裁','重磅','财报','业绩','指引']) * 0.05);
    const timeliness = timelinessScore(h);
    const imp = clamp01(impact + (t.includes('%') ? 0.1 : 0));
    const scarcity = clamp01(0.4 + (firstParty ? 0.3 : 0) + (t.match(/\d+(\.\d+)?\s*(亿美元|亿元|百万|美元)/) ? 0.15 : 0));
    const credibility = tierCfg.weight;
    return { importance, timeliness, impact: imp, scarcity, credibility };
  }
  const d1 = dims();
  // 第二次评分：确定性抖动（模拟独立模型调用），不改变结论分布
  const jitter = ((article.id.charCodeAt(article.id.length - 1) % 7) - 3) * 0.025;
  const d2 = {
    importance: clamp01(d1.importance + jitter),
    timeliness: clamp01(d1.timeliness - jitter * 0.5),
    impact: clamp01(d1.impact + jitter * 0.5),
    scarcity: d1.scarcity,
    credibility: d1.credibility,
  };
  const w = Object.fromEntries(ctx.selection.scoreDimensions.map((x) => [x.key, x.weight]));
  const raw = (d) => (d.importance * w.importance + d.timeliness * w.timeliness + d.impact * w.impact + d.scarcity * w.scarcity + d.credibility * w.credibility) * 100;

  // 内容类型权重
  const itw = ctx.selection.itemTypeWeights[itemType] || 1.0;
  let pass1 = Math.min(100, Math.round(raw(d1) * itw));
  let pass2 = Math.min(100, Math.round(raw(d2) * itw));
  const avg = Math.round((pass1 + pass2) / 2);
  const threshold = tierCfg.threshold;
  const selected = avg >= threshold;

  return {
    score: avg,
    pass1, pass2,
    threshold,
    selected,
    tier,
    itemType,
    marketImpact: round2(impact),
    breakdown: {
      importance: round2(d1.importance), timeliness: round2(d1.timeliness),
      impact: round2(d1.impact), scarcity: round2(d1.scarcity), credibility: round2(d1.credibility),
    },
  };
}

function inferItemType(article, t) {
  if (t.match(/降准|降息|加息|政策|公告|宣布/)) return 'policy';
  if (t.match(/营收|净利润|财报|业绩|EPS|每股收益/)) return 'earnings';
  if (article.sourceId === 'social') return 'social';
  if (t.match(/涨|跌|异动|新高|新低|收复|收盘/)) return 'market_move';
  if (t.match(/分析|解读|认为|预计|看好/)) return 'analysis';
  return 'event';
}

// ===========================================================================
// Step 7-D3：AI 内容结构化与摘要增强
// ---------------------------------------------------------------------------
// 输出 JSON schema（LLM 必须返回，禁止 Markdown/自由文本）：
//   { "title": "...", "summary": "...", "tags": ["..."], "keyFacts": ["..."] }
// - title     : 中文标题（简洁、保留核心事实、不夸张、不加原文没有的信息）
// - summary   : 中文摘要（只基于输入文章，保留核心事实/主体/事件/时间/数字；禁止推测）
// - tags      : 实体/主题标签，2~6 个；无可靠依据可为空数组
// - keyFacts  : 关键事实陈述，1~5 条；不含观点/投资建议/预测
//
// promptVersion 纳入 D2 receiptKey（receiptKey = sha256(articleId|operation|model|promptVersion)）。
// 版本化常量，修改 prompt 时递增 → 旧 receipt 不会错误复用。
// ===========================================================================
export const EDITORIAL_PROMPT_VERSION = 'editorial-structured-v1';

// 事实约束指令（D3 §4/§15）：只描述新闻与事实，不引入原文之外的信息。
const STRUCTURED_INSTRUCTION = [
  '你是财经内容编辑。只能依据给定的新闻原文生成结果，不得引入原文之外的事实、数字、人物、机构、时间、因果关系或预测。',
  '严格禁止：补充新闻背景、推断公司影响、预测股价、预测政策结果、给出投资建议、把模型常识写成新闻事实。',
  '不得使用“可能”“预计”等推测性表述伪装成新闻事实。若原文信息不足，宁可少输出，不要编造。',
  '严格只输出一个 JSON 对象，不要 Markdown 代码块，不要任何多余文字。字段定义：',
  '{"title":"中文标题：简洁、保留核心事实、不夸张","summary":"中文摘要：只基于原文，保留核心事实/主体/事件/时间/数字","tags":["实体或主题标签，2-6个，无可靠依据则返回空数组"],"keyFacts":["关键事实陈述，1-5条，不含观点或预测"]}',
].join('\n');

// 健壮 JSON 提取：正常 JSON / ```json 包裹 / 前后少量无关文本。
function extractJsonObject(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) s = fenced[1].trim();
  try { return JSON.parse(s); } catch { /* 继续尝试截取 */ }
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(s.slice(a, b + 1)); } catch { /* 仍失败 */ }
  }
  return null;
}

function asNonEmptyString(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}
function asStringArray(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const x of v) { const s = asNonEmptyString(x); if (s) out.push(s); }
  return out;
}

// 解析 + 字段校验。返回 null 表示“整体不可用”（→ 整体 fallback，_byLLM=false）；
// 返回对象表示“可用”，个别字段为 null 表示该字段缺失/类型错误（→ 该字段单独 fallback）。
export function parseStructured(raw) {
  const obj = extractJsonObject(raw);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const title = asNonEmptyString(obj.title);
  const summary = asNonEmptyString(obj.summary);
  const tags = asStringArray(obj.tags);
  const keyFacts = asStringArray(obj.keyFacts);
  if (title === null && summary === null && tags === null && keyFacts === null) return null;
  return { title, summary, tags, keyFacts };
}

// AI 摘要：结构化输出，失败按字段回退现有启发式（不丢弃整条结果）。
export async function summarize(article, ctx) {
  const t = `${article.title} ${article.content}`;
  const ent = extractEntities(article, ctx);
  const tags = topicTags(t);
  const sentences = (article.content || '').split(/(?<=[。！？])/).map((s) => s.trim()).filter(Boolean);

  const whatHappened = article.title.length <= 30 ? article.title : sentences[0] || article.title;
  const whyImportant = buildWhy(article, ent, ctx);
  const facts = sentences.slice(0, 2);
  const aiInterpretation = buildInterpretation(article, ent, ctx);

  const llm = ctx.llm;
  let content = null;
  if (llm) {
    const sys = ctx.prompts['content-understanding'] || '';
    const user = `${STRUCTURED_INSTRUCTION}\n\n资料标题：${article.title}\n资料正文：${article.content}\n信源：${ctx.sourceMap[article.sourceId]?.name || ''}`;
    // Step 7-D2/D3：经 callLLM 唯一出口（预算 / 幂等回执 / 超时 / 重试），article 上下文用于幂等键
    const out = await callLLM(sys, user, {
      articleId: article.id,
      operation: 'summarize',
      promptVersion: EDITORIAL_PROMPT_VERSION,
      json: true,
    });
    const parsed = parseStructured(out);
    if (parsed) {
      // 复用既有 _summary 字段承载 AI 结构化结果；缺失字段单独回退启发式，不覆盖正常字段。
      content = {
        title: parsed.title, // 新增字段：AI 中文标题（可为 null；下游不依赖，article.title 不受影响）
        whatHappened: parsed.summary || whatHappened,
        whyImportant,
        domains: parsed.tags !== null ? parsed.tags : tags,
        relatedAssets: ent.assets,
        facts: parsed.keyFacts !== null ? parsed.keyFacts : facts,
        aiInterpretation,
        _byLLM: true,
      };
    }
  }
  if (!content) {
    content = {
      title: null,
      whatHappened,
      whyImportant,
      domains: tags,
      relatedAssets: ent.assets,
      facts,
      aiInterpretation,
      _byLLM: false,
    };
  }

  // Step 7-D4：双层评分（独立 operation=score，经同一 callLLM 出口）。
  // 失败/未启用 → heuristic score；结果以加法式字段写入 _summary，不改变 _score/_selected（下游排序逻辑 D4 不重构）。
  const scoreBlock = await buildScoreBlock(article, ctx, llm);
  return { ...content, ...scoreBlock };
}

// ===========================================================================
// Step 7-D4：AI 双层评分（Content Score + Impact Score）
// ---------------------------------------------------------------------------
// 设计原则：
//   - AI 只对“各维度”打分，代码负责“校验范围 + 计算总分 + Final Score”（AI 不直接输出总分）。
//   - 双维度：Content Score（内容质量 0-100）、Impact Score（金融影响 0-100）。
//   - Final Score = Content×0.45 + Impact×0.55（仍为 0-100）。
//   - Impact Score 不是“预测涨跌概率”，只衡量潜在金融影响范围与重要程度；D4 不做投资预测。
//   - confidence 仅保存，第一版不参与 Final Score 计算（避免重要新闻因“AI 不确定”被人为压低）。
//   - 独立 operation='score' + promptVersion='editorial-score-v1'，与 D3 的 receipt 互不污染。
//
// 字段写入 _summary（加法式，不破坏下游）：
//   score / contentScore / impactScore / scoreConfidence / scoreSource('ai'|'heuristic') / scoreVersion
// ===========================================================================
export const SCORE_PROMPT_VERSION = 'editorial-score-v1';

const CONTENT_DIMS = { relevance: 25, credibility: 25, specificity: 20, timeliness: 15, completeness: 15 };
const IMPACT_DIMS = { marketRelevance: 25, scope: 20, magnitude: 20, transmission: 20, uncertainty: 15 };
const FINAL_WEIGHTS = { content: 0.45, impact: 0.55 };

// 评分硬约束（D4 §十）：只依据原文打分，不预测涨跌、不给投资建议、不补充原文外信息。
const SCORE_INSTRUCTION = [
  '你是财经内容评分器。只能依据给定的新闻原文评分，不得：',
  '1 添加原文不存在的事实；2 添加不存在的数字；3 添加不存在的人名；4 添加不存在的机构；',
  '5 推测原文没有提供的因果关系；6 根据常识补充新闻事实；7 预测未来市场涨跌；',
  '8 给出投资建议；9 根据股票涨跌预测进行评分。',
  'Impact Score 不是“预测市场涨跌概率”，仅是“根据原文已提供的信息，判断潜在金融影响范围与重要程度”。',
  '严格只输出一个 JSON 对象（不要 Markdown、不要多余文字），字段定义（所有分值必须为有限数字且不超出各自上限，不要自行计算总分）：',
  '{"contentScore":{"relevance":0-25,"credibility":0-25,"specificity":0-20,"timeliness":0-15,"completeness":0-15},',
  ' "impactScore":{"marketRelevance":0-25,"scope":0-20,"magnitude":0-20,"transmission":0-20,"uncertainty":0-15},',
  ' "confidence":0.0-1.0}',
].join('\n');

function validDim(v, max) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;
}
function sumDims(obj, dims) {
  let s = 0;
  for (const k of Object.keys(dims)) s += obj[k];
  return s;
}

// 解析 + 严格校验 AI 评分。任一分值非法（负数/超上限/字符串/NaN/Infinity/缺字段）→ 整组返回 null（整体 fallback）。
export function parseScore(raw) {
  const obj = extractJsonObject(raw);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const cs = obj.contentScore;
  const is = obj.impactScore;
  if (!cs || typeof cs !== 'object' || Array.isArray(cs)) return null;
  if (!is || typeof is !== 'object' || Array.isArray(is)) return null;
  for (const [k, max] of Object.entries(CONTENT_DIMS)) if (!validDim(cs[k], max)) return null;
  for (const [k, max] of Object.entries(IMPACT_DIMS)) if (!validDim(is[k], max)) return null;

  const contentScore = round2(sumDims(cs, CONTENT_DIMS));
  const impactScore = round2(sumDims(is, IMPACT_DIMS));
  const finalScore = round2(contentScore * FINAL_WEIGHTS.content + impactScore * FINAL_WEIGHTS.impact);

  let confidence = obj.confidence;
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) confidence = null;

  return { contentScore, impactScore, finalScore, confidence };
}

// 单次 AI 评分调用（独立 operation='score'）。返回 {contentScore,impactScore,finalScore,confidence} 或 null。
export async function scoreArticleAI(article, ctx) {
  const sys = ctx.prompts['content-understanding'] || '';
  const user = `${SCORE_INSTRUCTION}\n\n资料标题：${article.title}\n资料正文：${article.content}\n信源：${ctx.sourceMap[article.sourceId]?.name || ''}`;
  const out = await callLLM(sys, user, {
    articleId: article.id,
    operation: 'score',
    promptVersion: SCORE_PROMPT_VERSION,
    json: true,
  });
  return parseScore(out);
}

// heuristic fallback 评分块：score 沿用现有启发式主分数（article._score），标记来源。
function heuristicScoreBlock(article) {
  return {
    score: typeof article._score === 'number' ? article._score : null,
    contentScore: null,
    impactScore: null,
    scoreConfidence: null,
    scoreSource: 'heuristic',
    scoreVersion: null,
  };
}

// 组装 _summary 评分块。AI 未启用 / 失败（timeout / retry 失败 / budget 超限 / JSON 非法 / 字段非法）→ heuristic。
async function buildScoreBlock(article, ctx, llm) {
  if (!llm) return heuristicScoreBlock(article);
  try {
    const parsed = await scoreArticleAI(article, ctx);
    if (!parsed) return heuristicScoreBlock(article);
    return {
      score: parsed.finalScore,
      contentScore: parsed.contentScore,
      impactScore: parsed.impactScore,
      scoreConfidence: parsed.confidence,
      scoreSource: 'ai',
      scoreVersion: SCORE_PROMPT_VERSION,
    };
  } catch {
    return heuristicScoreBlock(article);
  }
}

function buildWhy(article, ent, ctx) {
  const cat = classify(article, ctx.taxonomy).categoryLabel;
  const names = ent.companies.map((c) => c.name).join('、');
  if (names) return `聚焦${names}的${cat}动态，可能影响相关资产与行业情绪。`;
  if (ent.assets.length) return `涉及${ent.assets.join('、')}等资产，属${cat}层面的重要信息。`;
  return `属于${cat}层面信息，对理解市场与行业变化有参考价值。`;
}

function buildInterpretation(article, ent, ctx) {
  const parts = [];
  if (ent.companies.length) parts.push(`关注${ent.companies.map((c) => c.name).join('、')}后续基本面与估值变化`);
  if (ent.industries.length) parts.push(`${ent.industries.map((i) => i.name).join('、')}产业链或受带动`);
  if (ent.assets.length) parts.push(`${ent.assets.join('、')}价格反应值得跟踪`);
  const s = parts.length ? parts.join('；') + '。' : '建议结合更多信源交叉验证。';
  return `【AI 解读，非事实】${s}以上为模型推断，不构成投资建议。`;
}

function clamp01(x) { return Math.max(0, Math.min(1, x)); }
function round2(x) { return Math.round(x * 100) / 100; }

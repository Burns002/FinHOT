// 数据加载层：读取种子数据与 FinHOT 行业包（industry/finhot/）。
// 真实部署时，种子文章会被 AIHOT 采集系统从 RSS/API/网页/官方公告拉取的结果替代，
// 行业包可原样迁移进克隆的 AIHOT 仓库的 industry/ 目录。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const INDUSTRY = path.join(ROOT, 'industry', 'finhot');

function readJSON(p) {
  return JSON.parse(fs.readFileSync(p, 'utf-8'));
}

export function loadData() {
  const sources = readJSON(path.join(DATA, 'sources.json')).sources;
  const articles = readJSON(path.join(DATA, 'articles.json')).articles;
  const companies = readJSON(path.join(DATA, 'companies.json')).companies;
  const industries = readJSON(path.join(DATA, 'industries.json')).industries;
  const market = readJSON(path.join(DATA, 'market.json'));
  const calendar = readJSON(path.join(DATA, 'calendar.json')).events;
  const financials = readJSON(path.join(DATA, 'financials.json')).earnings;
  return { sources, articles, companies, industries, market, calendar, financials };
}

export function loadIndustry() {
  const site = readJSON(path.join(INDUSTRY, 'site.json'));
  const taxonomy = readJSON(path.join(INDUSTRY, 'taxonomy.json'));
  const topics = readJSON(path.join(INDUSTRY, 'topics.json')).topics;
  const selection = readJSON(path.join(INDUSTRY, 'selection.json'));
  const features = readJSON(path.join(INDUSTRY, 'features.json'));
  // 读取 prompts/*.md
  const promptsDir = path.join(INDUSTRY, 'prompts');
  const prompts = {};
  for (const f of fs.readdirSync(promptsDir)) {
    if (f.endsWith('.md')) prompts[f.replace(/\.md$/, '')] = fs.readFileSync(path.join(promptsDir, f), 'utf-8');
  }
  return { site, taxonomy, topics, selection, features, prompts };
}

export function companyById(id, companies) {
  return companies.find((c) => c.id === id);
}
export function companyByAlias(text, companies) {
  const lower = text.toLowerCase();
  for (const c of companies) {
    for (const a of c.aliases) {
      const al = a.toLowerCase();
      if (al.length >= 2 && lower.includes(al)) return c;
    }
  }
  return null;
}
export function industryByAlias(text, industries) {
  for (const i of industries) {
    for (const a of i.aliases) {
      if (a.length >= 2 && text.includes(a)) return i;
    }
  }
  return null;
}

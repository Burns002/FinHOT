// FinHOT 前端 SPA（原生 JS，无构建步骤）。所有数据来自后端 /api 公开读取层。
const API = (p) => fetch('/api/' + p).then((r) => r.json());
const view = () => document.getElementById('view');

// ---------- 工具 ----------
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function pctClass(p) { return p > 0 ? 'up' : p < 0 ? 'down' : ''; }
function fmtPct(p) { return (p > 0 ? '+' : '') + (p ?? 0).toFixed(2) + '%'; }
function fmtNum(n) { return n == null ? '-' : Number(n).toLocaleString('zh-CN', { maximumFractionDigits: 2 }); }
function fmtDate(s) { try { return new Date(s).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); } catch { return s; } }
function timeAgo(s) { const d = (Date.now() - new Date(s).getTime()) / 6e4; if (d < 60) return Math.round(d) + '分钟前'; if (d < 1440) return Math.round(d / 60) + '小时前'; return Math.round(d / 1440) + '天前'; }

// API/数据库统一为 UTC；前端仅做“UTC 时刻 → Asia/Shanghai 展示”的格式化，
// 不自行推导/重算日期逻辑（时区由 Intl 显式指定，与后端一致）。
function fmtShanghai(s) {
  if (!s) return '-';
  const d = new Date(s);
  if (isNaN(d.getTime())) return String(s);
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
}
async function apiPost(p, body) {
  const r = await fetch('/api/' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body !== undefined ? JSON.stringify(body) : undefined });
  return r.json();
}
function statusClass(s) {
  return ({ RUNNING: 'running', SUCCESS: 'success', FAILED: 'failed', INTERRUPTED: 'interrupted', IDLE: 'idle', PAUSED: 'paused' }[s] || 'idle');
}

function setNav(route) {
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === route));
}
function loading() { view().innerHTML = '<div class="loading">加载中…</div>'; }

// ---------- 行情条 ----------
// Step 8.5.19：行情条消费 m.marketQuality（由 buildTickerHTML 纯函数处理 seed/stale/unavailable），
// 仍只把 m.groups 作为正常行情来源，不改变正常状态视觉。
async function loadTicker() {
  try {
    const m = await API('market');
    document.getElementById('marketTicker').innerHTML = window.buildTickerHTML
      ? window.buildTickerHTML(m)
      : '';
  } catch (e) {}
}

// ---------- 组件 ----------
function newsItem(a) {
  const s = a.summary || {};
  return `<div class="news-item">
    <div class="t"><a href="#/news">${esc(a.title)}</a></div>
    <div class="meta">
      <span>${esc(a.sourceName)}</span><span>${timeAgo(a.publishedAt)}</span>
      <span class="pill cat">${esc(a.categoryLabel)}</span>
      <span class="pill">评分 ${a.score}</span>
      ${(a.companies || []).map((c) => `<a class="pill tag" href="#/company/${c.id}">${esc(c.name)}</a>`).join('')}
    </div>
    ${s.whatHappened ? `<div class="summary"><b>发生了什么：</b>${esc(s.whatHappened)}<div class="why">为什么重要：${esc(s.whyImportant || '')}</div></div>` : ''}
    ${s.aiInterpretation ? `<div class="ai">${esc(s.aiInterpretation)}</div>` : ''}
    ${(s.facts && s.facts.length) ? `<div class="fact">事实：${s.facts.map((f) => esc(f)).join('；')}</div>` : ''}
  </div>`;
}

function eventCard(e) {
  return `<div class="card event-card" onclick="location.hash='#/event/${e.id}'">
    <div class="ht"><div class="t" style="font-weight:700">${esc(e.title)}</div><div class="v">热度 ${e.hotness}</div></div>
    <div class="meta" style="color:var(--muted);font-size:12px;margin-top:4px">
      <span>${e.sourceCount} 个独立信源</span><span>·</span><span>${e.memberCount} 篇报道</span>
      <span>·</span><span>${timeAgo(e.lastUpdated)}</span>
    </div>
    <div class="row" style="margin-top:6px">
      ${(e.companies || []).map((c) => `<a class="pill tag" href="#/company/${c.id}">${esc(c.name)}</a>`).join('')}
      ${(e.assets || []).slice(0, 4).map((a) => `<span class="pill">${esc(a)}</span>`).join('')}
    </div>
    <div class="summary" style="margin-top:6px">${esc(e.overview || '')}</div>
  </div>`;
}

// ---------- 页面 ----------
async function home() {
  setNav('home'); loading();
  const [h, site] = await Promise.all([API('home'), API('site')]);
  view().innerHTML = `
    <h1>${esc(site.site.homeTitle)}</h1>
    <div class="sub">${esc(site.site.tagline)}</div>
    <div class="grid cols-2">
      <div>
        <h2><span class="bar"></span>今日金融热点</h2>
        <div class="grid">${h.hotEvents.map(eventCard).join('')}</div>
        <h2><span class="bar"></span>最新精选</h2>
        <div class="card">${h.latest.map(newsItem).join('')}</div>
      </div>
      <div>
        <h2><span class="bar"></span>财经日报</h2>
        <div class="card">
          <div style="color:var(--muted);font-size:12px;margin-bottom:8px">${esc(h.daily.date)} · 自动生成</div>
          <b>今日最重要的 5 件事</b>
          <ol style="margin:8px 0;padding-left:20px">${h.daily.top5.map((e) => `<li><a href="#/event/${e.id}">${esc(e.title)}</a> <span class="pill">热度${e.hotness}</span></li>`).join('')}</ol>
          <b>明日值得关注</b>
          <ul style="margin:8px 0;padding-left:18px;color:#c4ccdb">${h.daily.tomorrow.map((c) => `<li>${esc(c.date)} · ${esc(c.title)} <span class="pill">${esc(c.region)}</span></li>`).join('') || '<li class="muted">暂无</li>'}</ul>
        </div>
        <h2><span class="bar"></span>行业热点</h2>
        <div class="card grid cols-3" style="gap:10px">
          ${h.industryHot.map((i) => `<div class="node" style="background:var(--card2);border:1px solid var(--border);border-radius:8px;padding:8px 10px"><a href="#/industry/${i.id}"><b>${esc(i.name)}</b></a><div class="v">热度 ${Math.round(i.hotness)}</div></div>`).join('')}
        </div>
        <h2><span class="bar"></span>财经事件日历</h2>
        <div class="card">${h.calendar.map((c) => `<div class="news-item" style="padding:8px 0"><div class="t" style="font-size:14px">${esc(c.title)}</div><div class="meta"><span>${esc(c.date)}</span><span class="pill">${esc(c.region)}</span><span class="pill">${esc(c.type)}</span></div></div>`).join('')}</div>
      </div>
    </div>`;
}

async function news() {
  setNav('news'); loading();
  const cat = new URL(location.href).searchParams.get('cat') || 'all';
  const [d, site] = await Promise.all([API('news' + (cat !== 'all' ? '?category=' + cat : '')), API('site')]);
  const cats = site.site ? [] : [];
  const tabs = [{ k: 'all', l: '全部' }].concat((d.categories || []).map((c) => ({ k: c.key, l: c.label })));
  view().innerHTML = `
    <h1>资讯</h1>
    <div class="tabs">${tabs.map((t) => `<button class="${t.k === cat ? 'active' : ''}" onclick="location.hash='#/news?cat=${t.k}'">${esc(t.l)}</button>`).join('')}</div>
    <div class="card">${d.items.length ? d.items.map(newsItem).join('') : '<div class="empty">暂无资讯</div>'}</div>`;
}

// ---------- 行情质量提示（Step 8.5.17） ----------
// 只消费 marketQuality 的**聚合结论**；绝不展示 provider / provenance / inputs / ref /
// URL / 原始报错 / snapshotId / runId 等内部字段。
// marketQuality 缺失（旧日报 / 历史数据）→ 返回空串：不报错、不阻塞渲染。
function marketQualityPill(q) {
  if (!q || typeof q !== 'object') return '';
  if (q.from === 'empty') return '';
  if (q.from === 'seed') return '<span class="pill" style="color:#fbbf24">当前使用静态历史回退数据，非实时行情</span>';
  const c = q.counts || {};
  if ((c.unavailable || 0) > 0) return '<span class="pill" style="color:#fca5a5">部分行情暂不可用</span>';
  if ((c.lastKnown || 0) > 0 || (c.stale || 0) > 0) return '<span class="pill" style="color:#fbbf24">部分行情使用最近一次已知数据</span>';
  if ((c.availabilityUnknown || 0) > 0) return '<span class="pill">行情数据状态未知</span>';
  return '<span class="pill">行情数据正常</span>';
}

async function market() {
  setNav('market'); loading();
  const m = await API('market');
  view().innerHTML = `<h1>市场行情</h1><div class="sub">数据时间 ${fmtDate(m.updatedAt)} · 红涨绿跌 ${marketQualityPill(m.marketQuality)}</div>` +
    m.groups.map((g) => `<div class="market-group"><h3>${esc(g.market)}</h3><div class="market-grid">${g.quotes.map((q) => `<div class="mq"><div class="nm">${esc(q.name)}</div><div class="val ${pctClass(q.changePct)}">${fmtNum(q.value)}</div><div class="chg ${pctClass(q.changePct)}">${fmtPct(q.changePct)}</div></div>`).join('')}</div></div>`).join('');
}

async function events() {
  setNav('events'); loading();
  const d = await API('events');
  view().innerHTML = `<h1>金融事件</h1><div class="sub">多源报道聚合成事件 · 按事件级热度排序（非文章数）</div><div class="grid cols-3">${d.items.map(eventCard).join('')}</div>`;
}

async function eventDetail(id) {
  setNav('events'); loading();
  const e = await API('events/' + id);
  if (e.error) { view().innerHTML = '<div class="empty">事件不存在</div>'; return; }
  view().innerHTML = `
    <a class="btn" href="#/events">← 返回事件列表</a>
    <h1 style="margin-top:12px">${esc(e.title)}</h1>
    <div class="row" style="margin:6px 0 14px">
      <span class="pill">事件热度 <b class="v">${e.hotness}</b></span>
      <span class="pill">独立信源 ${e.sourceCount}</span>
      <span class="pill">报道 ${e.memberCount}</span>
      <span class="pill">首次 ${fmtDate(e.firstSeen)}</span>
      <span class="pill">更新 ${timeAgo(e.lastUpdated)}</span>
    </div>
    <div class="grid cols-2">
      <div>
        <h2><span class="bar"></span>事件概述</h2>
        <div class="card">${esc(e.overview)}</div>
        <h2><span class="bar"></span>关键事实</h2>
        <div class="card">${e.facts.length ? '<ul>' + e.facts.map((f) => `<li>${esc(f)}</li>`).join('') + '</ul>' : '<div class="empty">暂无</div>'}</div>
        <h2><span class="bar"></span>相关新闻（原始来源）</h2>
        <div class="card">${e.relatedArticles.map(newsItem).join('')}</div>
      </div>
      <div>
        <h2><span class="bar"></span>相关资产 / 行业</h2>
        <div class="card">
          <div class="row">${(e.assets || []).map((a) => `<span class="pill">${esc(a)}</span>`).join('') || '<span class="muted">—</span>'}</div>
          <div class="row" style="margin-top:8px">${(e.industries || []).map((i) => `<a class="pill tag" href="#/industry/${i.id}">${esc(i.name)}</a>`).join('') || '<span class="muted">—</span>'}</div>
        </div>
        <h2><span class="bar"></span>涉及公司</h2>
        <div class="card grid cols-3" style="gap:10px">
          ${(e.companies || []).map((c) => `<a class="node" style="background:var(--card2);border:1px solid var(--border);border-radius:8px;padding:10px" href="#/company/${c.id}"><b>${esc(c.name)}</b><div class="muted" style="font-size:12px">${esc(c.ticker)} · ${esc(c.exchange)}</div></a>`).join('') || '<span class="muted">—</span>'}
        </div>
        <h2><span class="bar"></span>来源</h2>
        <div class="card">${(e.sourceNames || []).map((s) => `<span class="pill">${esc(s)}</span>`).join('')}</div>
      </div>
    </div>`;
}

async function companies() {
  setNav('companies'); loading();
  const d = await API('companies');
  view().innerHTML = `<h1>公司</h1><div class="grid cols-3">${d.items.map((c) => `<a class="card event-card" href="#/company/${c.id}"><div class="t" style="font-weight:700">${esc(c.name)}</div><div class="meta" style="color:var(--muted);font-size:12px;margin-top:4px"><span>${esc(c.ticker)}</span><span>·</span><span>${esc(c.exchange)}</span><span>·</span><span>${esc(c.industry)}</span></div></a>`).join('')}</div>`;
}

async function companyDetail(id) {
  setNav('companies'); loading();
  const v = await API('companies/' + id);
  if (v.error) { view().innerHTML = '<div class="empty">公司不存在</div>'; return; }
  const c = v.company;
  const w = await fetchWatch();
  const watched = (w.companies || []).includes(id);
  view().innerHTML = `
    <a class="btn" href="#/companies">← 返回公司</a>
    <div class="row" style="margin:12px 0">
      <h1 style="margin:0">${esc(c.name)}</h1>
      <span class="pill">${esc(c.ticker)}</span><span class="pill">${esc(c.exchange)}</span><span class="pill">${esc(c.industry)}</span>
      <button class="btn ${watched ? 'primary' : ''}" onclick="toggleWatch('companies','${c.id}','${esc(c.name)}')">${watched ? '★ 已自选' : '☆ 加自选'}</button>
    </div>
    <div class="card" style="margin-bottom:16px">${esc(c.profile)}</div>
    <div class="grid cols-2">
      <div>
        <h2><span class="bar"></span>相关金融事件</h2>
        <div class="grid">${v.events.length ? v.events.map(eventCard).join('') : '<div class="empty">暂无相关事件</div>'}</div>
        <h2><span class="bar"></span>相关新闻</h2>
        <div class="card">${v.news.length ? v.news.map(newsItem).join('') : '<div class="empty">暂无</div>'}</div>
      </div>
      <div>
        <h2><span class="bar"></span>最新财报</h2>
        <div class="card">${v.earnings.length ? v.earnings.map(earnRow).join('') : '<div class="empty">暂无财报</div>'}</div>
      </div>
    </div>`;
}

function earnRow(f) {
  const d = f.period + ' · ' + fmtDate(f.reportedAt);
  return `<div class="news-item" style="padding:10px 0">
    <div class="t" style="font-size:14px">${d} ${f.beat ? '<span class="pill tag">超预期</span>' : ''}</div>
    <div class="row" style="font-size:13px;margin-top:4px">
      <span>营收 ${fmtNum(f.revenue)}${f.revenueUnit}</span><span class="up">同比${fmtPct(f.revenueYoy * 100)}</span>
      <span>净利润 ${fmtNum(f.netProfit)}${f.netProfitUnit}</span><span class="up">同比${fmtPct(f.netProfitYoy * 100)}</span>
      <span>EPS ${f.eps}（预期 ${f.estimateEps}）</span>
    </div>
    <div class="fact">${esc(f.highlight)}</div>
  </div>`;
}

async function industries() {
  setNav('industries'); loading();
  const d = await API('industries');
  view().innerHTML = `<h1>行业</h1><div class="grid cols-3">${d.items.map((i) => `<a class="card event-card" href="#/industry/${i.id}"><div class="t" style="font-weight:700">${esc(i.name)}</div><div class="v" style="margin-top:4px">热度 ${Math.round(i.hotness)}</div></a>`).join('')}</div>`;
}

async function industryDetail(id) {
  setNav('industries'); loading();
  const v = await API('industries/' + id);
  if (v.error) { view().innerHTML = '<div class="empty">行业不存在</div>'; return; }
  const ind = v.industry;
  const w = await fetchWatch();
  const watched = (w.industries || []).includes(id);
  view().innerHTML = `
    <a class="btn" href="#/industries">← 返回行业</a>
    <div class="row" style="margin:12px 0">
      <h1 style="margin:0">${esc(ind.name)} 行业</h1>
      <span class="pill">热度 ${Math.round(v.hotness)}</span>
      <span class="pill">${v.events.length} 事件</span>
      <span class="pill">${v.news.length} 资讯</span>
      <button class="btn ${watched ? 'primary' : ''}" onclick="toggleWatch('industries','${ind.id}','${esc(ind.name)}')">${watched ? '★ 已自选' : '☆ 加自选'}</button>
    </div>
    <h2><span class="bar"></span>产业链（上游 → 中游 → 下游）</h2>
    <div class="card chain">${ind.chain.map((n, i) => (i ? '<span class="arrow">→</span>' : '') + `<span class="node">${esc(n)}</span>`).join('')}</div>
    <div class="grid cols-2">
      <div>
        <h2><span class="bar"></span>行业热点事件</h2>
        <div class="grid">${v.events.length ? v.events.map(eventCard).join('') : '<div class="empty">暂无</div>'}</div>
        <h2><span class="bar"></span>相关新闻</h2>
        <div class="card">${v.news.length ? v.news.map(newsItem).join('') : '<div class="empty">暂无</div>'}</div>
      </div>
      <div>
        <h2><span class="bar"></span>核心公司</h2>
        <div class="card grid cols-3" style="gap:10px">${v.companies.length ? v.companies.map((c) => `<a class="node" style="background:var(--card2);border:1px solid var(--border);border-radius:8px;padding:10px" href="#/company/${c.id}"><b>${esc(c.name)}</b><div class="muted" style="font-size:12px">${esc(c.ticker)}</div></a>`).join('') : '<span class="muted">—</span>'}</div>
      </div>
    </div>`;
}

async function search(q) {
  setNav(''); loading();
  const d = await API('search?q=' + encodeURIComponent(q));
  view().innerHTML = `<h1>搜索：${esc(q)}</h1>
    <h2><span class="bar"></span>公司</h2>
    <div class="grid cols-3">${(d.companies || []).map((c) => `<a class="card event-card" href="#/company/${c.id}"><b>${esc(c.name)}</b><div class="muted" style="font-size:12px">${esc(c.ticker)} · ${esc(c.exchange)}</div></a>`).join('') || '<div class="empty">无匹配公司</div>'}</div>
    <h2><span class="bar"></span>事件</h2>
    <div class="grid cols-3">${(d.events || []).map(eventCard).join('') || '<div class="empty">无匹配事件</div>'}</div>
    <h2><span class="bar"></span>资讯</h2>
    <div class="card">${(d.articles || []).map(newsItem).join('') || '<div class="empty">无匹配资讯</div>'}</div>`;
}

// ---------- 自选（Step 8.6.7：改为后端持久化；localStorage 仅保留一次性迁移） ----------
async function fetchWatch() {
  try { return await FinWatch.fetchList(); } catch (e) { return { companies: [], industries: [] }; }
}
async function toggleWatch(type, id) {
  const w = await fetchWatch();
  const watched = (w[type] || []).includes(id);
  try {
    if (watched) await FinWatch.remove(type, id); else await FinWatch.add(type, id);
  } catch (e) {
    // 失败必须明确提示，且【不】刷新/不假装保存成功
    alert((watched ? '取消自选失败：' : '添加自选失败：') + (e && e.message ? e.message : '请求失败，未保存到后端'));
    return;
  }
  location.reload();
}
async function generatePersonalDigest() {
  const btn = document.getElementById('genDigestBtn');
  if (btn) { btn.disabled = true; btn.textContent = '生成中…'; }
  try {
    const r = await apiPost('digest/generate');
    if (r.digest && r.digest.status === 'NO_PERSONALIZATION_DATA') {
      alert('当前自选列表为空，请先在公司或行业页添加至少一个关注项后再生成个人简报。');
    }
  } catch (e) {
    alert('生成个人简报失败：' + (e && e.message ? e.message : String(e)));
  }
  await watchlist();
}
function renderDigestCard(d) {
  if (!d) return '<div class="empty">尚未生成个人简报，点击上方“立即生成今日简报”</div>';
  if (d.status === 'NO_PERSONALIZATION_DATA') {
    return `<div class="card"><div class="muted">状态：无个性化关注数据（${esc(d.date)}，生成于 ${esc(fmtShanghai(d.generatedAt))}）—— 请先添加自选公司或行业。</div></div>`;
  }
  const evs = d.sections?.relevantEvents || [];
  const arts = d.sections?.importantArticles || [];
  return `<div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <b>${esc(d.date)} 个人简报</b>
      <span class="muted" style="font-size:12px">生成于 ${esc(fmtShanghai(d.generatedAt))} · 命中 ${evs.length} 事件 / ${arts.length} 资讯</span>
    </div>
    <div style="margin-bottom:10px">
      <div class="muted" style="font-size:12px;margin-bottom:4px">相关热点事件</div>
      ${evs.length ? evs.map((e) => `<div style="padding:6px 0;border-bottom:1px solid #f1f5f9"><a href="#/event/${esc(e.id)}"><b>${esc(e.title)}</b></a> <span class="muted" style="font-size:12px">热度 ${Math.round(e.hotness || 0)} · ${e.sourceCount || 0} 信源</span></div>`).join('') : '<div class="muted">暂无命中事件</div>'}
    </div>
    <div>
      <div class="muted" style="font-size:12px;margin-bottom:4px">重点资讯</div>
      ${arts.length ? arts.map((a) => `<div style="padding:6px 0;border-bottom:1px solid #f1f5f9"><a href="${esc(a.url || '#')}" target="_blank" rel="noopener"><b>${esc(a.title)}</b></a> <span class="muted" style="font-size:12px">${esc(a.sourceName || '')} · 评分 ${Math.round(a.score || 0)}</span>${a.summary ? `<div class="muted" style="font-size:12px;margin-top:2px">${esc(a.summary)}</div>` : ''}</div>`).join('') : '<div class="muted">暂无命中资讯</div>'}
    </div>
  </div>`;
}
async function watchlist() {
  setNav('watchlist'); loading();
  let notice = '';
  try {
    const mig = await FinWatch.migrateIfNeeded();
    if (mig.migrated) notice = `<div class="card" style="margin-bottom:12px">已从浏览器本地存储迁移 ${mig.count} 个自选到后端</div>`;
  } catch (e) {
    notice = `<div class="card" style="margin-bottom:12px">本地自选数据迁移失败，已保留浏览器本地数据：${esc(e && e.message ? e.message : '请求失败')}</div>`;
  }
  const w = await fetchWatch();
  const [companies, industries, digestData] = await Promise.all([
    API('companies'),
    API('industries'),
    API('digest').catch(() => ({ latest: null })),
  ]);
  const cViews = await Promise.all((w.companies || []).map((id) => API('companies/' + id)));
  const iViews = await Promise.all((w.industries || []).map((id) => API('industries/' + id)));
  view().innerHTML = `<h1>自选</h1><div class="sub">关注的公司与行业，自动聚合相关事件与资讯（后端持久化）</div>${notice}
    <h2><span class="bar"></span>自选公司</h2>
    ${(w.companies || []).length ? `<div class="grid cols-3">${cViews.map((v) => `<a class="card event-card" href="#/company/${v.company.id}"><b>${esc(v.company.name)}</b><div class="muted" style="font-size:12px">${v.events.length} 事件 · ${v.news.length} 资讯</div></a>`).join('')}</div>` : '<div class="empty">还没有自选公司，去公司页点击“加自选”</div>'}
    <h2><span class="bar"></span>自选行业</h2>
    ${(w.industries || []).length ? `<div class="grid cols-3">${iViews.map((v) => `<a class="card event-card" href="#/industry/${v.industry.id}"><b>${esc(v.industry.name)}</b><div class="muted" style="font-size:12px">热度 ${Math.round(v.hotness)} · ${v.events.length} 事件</div></a>`).join('')}</div>` : '<div class="empty">还没有自选行业，去行业页点击“加自选”</div>'}
    <div style="display:flex;justify-content:space-between;align-items:center;margin-top:20px">
      <h2 style="margin:0"><span class="bar"></span>个人每日简报</h2>
      <button id="genDigestBtn" onclick="generatePersonalDigest()">立即生成今日简报</button>
    </div>
    <div style="margin-top:10px">${renderDigestCard(digestData.latest)}</div>`;
}

// ---------- 后台 ----------
async function admin() {
  setNav('admin'); loading();
  const tab = new URL(location.href).searchParams.get('tab') || 'sources';
  const tabs = [['sources', '信源'], ['content', '内容'], ['events', '事件'], ['scores', 'AI评分']];
  let body = '';
  if (tab === 'sources') {
    const d = await API('admin/sources');
    body = `<table><thead><tr><th>信源</th><th>分级</th><th>类型</th><th>采集数</th><th>入选</th></tr></thead><tbody>${d.map((s) => `<tr><td>${esc(s.name)}</td><td>${esc(s.tier)}</td><td>${esc(s.kind)}</td><td>${s.total}</td><td>${s.selected}</td></tr>`).join('')}</tbody></table>`;
  } else if (tab === 'content') {
    const d = await API('admin/content');
    body = `<div class="sub">共 ${d.total} 条</div><table><thead><tr><th>标题</th><th>信源</th><th>分类</th><th>评分</th><th>门槛</th><th>入选</th></tr></thead><tbody>${d.items.map((a) => `<tr><td>${esc(a.title)}</td><td>${esc(a.sourceName)}</td><td>${esc(a.category)}</td><td>${a.score}</td><td>${a.threshold}</td><td>${a.selected ? '<span class="up">是</span>' : '<span class="down">否</span>'}</td></tr>`).join('')}</tbody></table>`;
  } else if (tab === 'events') {
    const d = await API('admin/events');
    body = `<table><thead><tr><th>事件</th><th>热度</th><th>信源数</th><th>报道数</th><th>公司/行业</th><th>来源</th></tr></thead><tbody>${d.map((e) => `<tr><td><a href="#/event/${e.id}">${esc(e.title)}</a></td><td>${e.hotness}</td><td>${e.sourceCount}</td><td>${e.memberCount}</td><td>${(e.companies || []).join('/')} ${(e.industries || []).join('/')}</td><td>${(e.sources || []).join('、')}</td></tr>`).join('')}</tbody></table>`;
  } else if (tab === 'scores') {
    const d = await API('admin/scores');
    body = `<table><thead><tr><th>标题</th><th>信源</th><th>评分</th><th>门槛</th><th>入选</th><th>市场影响</th><th>维度(重/时/影/稀/信)</th></tr></thead><tbody>${d.map((a) => `<tr><td>${esc(a.title)}</td><td>${esc(a.sourceName)}</td><td>${a.score}</td><td>${a.threshold}</td><td>${a.selected ? '<span class="up">是</span>' : '<span class="down">否</span>'}</td><td>${a.marketImpact}</td><td>${a.breakdown.importance}/${a.breakdown.timeliness}/${a.breakdown.impact}/${a.breakdown.scarcity}/${a.breakdown.credibility}</td></tr>`).join('')}</tbody></table>`;
  }
  view().innerHTML = `<h1>后台管理</h1>
    <div class="tabs">${tabs.map((t) => `<button class="${t[0] === tab ? 'active' : ''}" onclick="location.hash='#/admin?tab=${t[0]}'">${t[1]}</button>`).join('')}</div>
    <div class="card">${body}</div>`;
}

// ---------- 自动化调度（只读监控 + 手动触发，无新增业务能力）----------
// Step 8.5.9：新增「行情刷新」只读监控 + 手动触发区域（复用本页既有渲染/交互模式，
// 不新增页面、不新增轮询循环；状态只在按钮操作后重新 GET 一次）。
async function automation(flash, marketFlash, notifyFlash) {
  setNav('automation'); loading();
  const [data, runs, mkt, llm, ntf, alt] = await Promise.all([
    API('admin/automation'),
    API('admin/automation/runs'),
    API('admin/market').catch(() => null),
    API('admin/llm').catch(() => null),
    API('admin/notify').catch(() => null),
    API('admin/alerts').catch(() => null),
  ]);
  // Step 8.6.8：Digest 运行状态（只读展示）。请求失败 → 显示加载错误，绝不渲染成「空历史」。
  let digestHtml = '';
  if (window.FinDigestStatus) {
    const dm = await window.FinDigestStatus.fetchDigestStatus(fetch, 10);
    digestHtml = window.FinDigestStatus.renderDigestSection(dm);
  }
  const sch = data.scheduler || {};
  const tasks = data.tasks || {};
  const taskList = Object.values(tasks);
  const taskRows = taskList.map((t) => `
    <tr>
      <td><b>${esc(t.name)}</b></td>
      <td>${t.enabled ? '<span class="up">是</span>' : '<span class="muted">否</span>'}</td>
      <td><span class="status ${statusClass(t.status)}">${esc(t.status || 'IDLE')}</span></td>
      <td>${fmtShanghai(t.lastRunAt)}</td>
      <td>${fmtShanghai(t.nextRunAt)}</td>
      <td>${t.successCount || 0}</td>
      <td>${t.failureCount || 0}</td>
      <td>${t.retryCount || 0}</td>
      <td class="err">${esc(t.errorMessage || '')}</td>
    </tr>`).join('');
  const runRows = (runs || []).slice(-25).reverse().map((r) => `
    <tr>
      <td>${esc(r.taskName)}</td>
      <td><span class="status ${statusClass(r.status)}">${esc(r.status)}</span></td>
      <td>${fmtShanghai(r.startedAt)}</td>
      <td>${fmtShanghai(r.finishedAt)}</td>
      <td>${r.duration || 0}ms</td>
      <td>${r.processedCount || 0}</td>
      <td class="err">${esc(r.errorMessage || '')}</td>
    </tr>`).join('');
  // Step 8.5.9：行情刷新状态（只读）+ 立即刷新（后端 Market Lock 是最终并发保护）
  const ms = (mkt && mkt.scheduler) || {};
  const msnap = (mkt && mkt.snapshot) || {};
  const mLock = ms.multiInstanceLock ? '多实例锁' : '单进程锁';
  const mRuns = ((mkt && mkt.fetchRuns) || []).slice(0, 5).map((r) => `
    <tr>
      <td>${esc(r.runId || '')}</td>
      <td><span class="status ${statusClass(r.status)}">${esc(r.status || 'IDLE')}</span></td>
      <td>${esc(r.trigger || '')}</td>
      <td>${fmtShanghai(r.fetchedAt)}</td>
      <td>${r.quoted ?? 0}/${r.requested ?? 0}</td>
      <td>${r.durationMs ?? 0}ms</td>
      <td class="err">${esc(typeof r.error === 'string' ? r.error : '')}</td>
    </tr>`).join('');
  // Step 8.5.11：新鲜度与可用性是两个维度 —— status 说「值从哪来」，freshness 说「数据有多新」
  // Step 8.5.17：优先消费 8.5.12 的 quality（与 Daily Report 同一聚合来源），缺省退回旧 freshness
  const mq = msnap.quality || {};
  const mf = mq.freshness || msnap.freshness || {};
  const ma = mq.availability || {};
  const marketCard = `
    <h2><span class="bar"></span>行情刷新（Market Refresh）</h2>
    <div class="card">
      <div class="row" style="gap:18px;align-items:center;flex-wrap:wrap">
        <div class="metric"><span class="l">刷新调度</span><span class="n ${ms.running ? 'up' : 'down'}">${ms.enabled === false ? '已禁用' : (ms.running ? '运行中' : '已停止')}</span></div>
        <div class="metric"><span class="l">周期</span><span class="n" style="font-size:15px">${ms.intervalMinutes ?? '-'} 分钟</span></div>
        <div class="metric"><span class="l">上次刷新</span><span class="n" style="font-size:15px">${fmtShanghai(ms.lastRefreshAt)}</span></div>
        <div class="metric"><span class="l">下次刷新</span><span class="n" style="font-size:15px">${fmtShanghai(ms.nextRefreshAt)}</span></div>
        <div class="metric"><span class="l">上次结果</span><span class="n ${ms.lastStatus === 'FAILED' ? 'down' : 'up'}">${esc(ms.lastStatus || '-')}</span></div>
        <div class="metric"><span class="l">锁范围</span><span class="n" style="font-size:15px">${esc(mLock)}</span></div>
        <div class="row" style="margin-left:auto;gap:8px">
          <button class="btn primary" id="btnMarketRefresh">立即刷新</button>
        </div>
      </div>
      <div class="sub" style="margin-top:8px">
        快照状态 <b>${esc(msnap.status || '-')}</b>　·　数据时间 ${fmtShanghai(msnap.snapshotUpdatedAt || msnap.updatedAt) || '未知'}　·　抓取时间 ${fmtShanghai(msnap.fetchedAt)}　·　
        新鲜度（数据新旧）<b>${esc(mf.fresh ?? '-')}</b> 新 / <b>${esc(mf.stale ?? '-')}</b> 陈 / <b>${esc(mf.unknown ?? '-')}</b> 未知　·　
        来源（值从哪来）<b>${esc(ma.current ?? '-')}</b> 当前 / <b>${esc(ma.lastKnown ?? '-')}</b> 回退 / <b>${esc(ma.unavailable ?? '-')}</b> 不可用　·　
        快照 ${esc(msnap.snapshotId || '-')}
        ${ms.lastError ? `　·　<span class="err">${esc(ms.lastError)}</span>` : ''}
      </div>
      <div id="marketFlash" class="flash">${marketFlash || ''}</div>
    </div>
    <div class="card" style="overflow-x:auto;margin-top:12px">
      <table>
        <thead><tr><th>Run</th><th>状态</th><th>触发</th><th>抓取时间</th><th>取到/请求</th><th>耗时</th><th>错误信息</th></tr></thead>
        <tbody>${mRuns || '<tr><td colspan="7" class="muted">暂无刷新记录</td></tr>'}</tbody>
      </table>
    </div>`;
  const lb = (llm && llm.budget) || {};
  const llmCard = `
    <h2><span class="bar"></span>LLM 摘要/评分与每日预算</h2>
    <div class="card">
      <div class="row" style="gap:18px;align-items:center;flex-wrap:wrap">
        <div class="metric"><span class="l">LLM 状态</span><span class="n ${llm?.enabled ? 'up' : 'muted'}">${llm?.enabled ? '已启用' : '启发式回退'}</span></div>
        <div class="metric"><span class="l">模型</span><span class="n" style="font-size:15px">${esc(llm?.model || '-')}</span></div>
        <div class="metric"><span class="l">接口主机</span><span class="n" style="font-size:15px">${esc(llm?.baseHost || '未配置 .env')}</span></div>
        <div class="metric"><span class="l">今日调用</span><span class="n" style="font-size:15px">${lb.calls ?? 0} 次</span></div>
        <div class="metric"><span class="l">今日 Tokens</span><span class="n" style="font-size:15px">${lb.totalTokens ?? 0} / ${lb.maxTokensPerDay ?? 200000}</span></div>
        <div class="metric"><span class="l">熔断状态</span><span class="n ${lb.hardCapHit ? 'down' : 'up'}" style="font-size:15px">${lb.hardCapHit ? '已熔断' : '正常'}</span></div>
      </div>
    </div>`;
  const nc = (ntf && ntf.channels) || {};
  const ncfg = (ntf && ntf.config) || {};
  const nRuns = ((ntf && ntf.recentRuns) || []).slice(0, 8).map((r) => `
    <tr>
      <td>${esc(r.kind)}</td>
      <td>${esc(r.channel)}</td>
      <td>${esc(r.title)}</td>
      <td><span class="status ${statusClass(r.status)}">${esc(r.status)}</span></td>
      <td>${fmtShanghai(r.lastAttemptAt)}</td>
      <td class="err">${esc(r.error || '')}</td>
      <td>${r.status === 'FAILED' ? `<button class="btn" onclick="retryNotifyRun('${esc(r.id)}')">重试</button>` : '-'}</td>
    </tr>`).join('');
  const aRows = ((alt && alt.items) || []).slice(0, 8).map((a) => `
    <tr>
      <td><span class="status ${a.severity === 'critical' ? 'fail' : 'warn'}">${esc(a.severity)}</span></td>
      <td>${esc(a.code)}</td>
      <td>${esc(a.message)}</td>
      <td>${fmtShanghai(a.createdAt)}</td>
      <td>${a.notified ? '已推' : '未推'}</td>
      <td>${a.acknowledged ? '<span class="muted">已确认</span>' : `<button class="btn" onclick="ackAlertItem('${esc(a.id)}')">确认</button>`}</td>
    </tr>`).join('');
  const notifyAlertCard = `
    <h2><span class="bar"></span>推送与失败告警（Notification & Alerts）</h2>
    <div class="card">
      <div class="row" style="gap:14px;align-items:center;flex-wrap:wrap">
        <div>渠道：
          <span class="status ${nc.telegram ? 'ok' : ''}">Telegram ${nc.telegram ? '✓' : '未配'}</span>
          <span class="status ${nc.wechat ? 'ok' : ''}">企业微信 ${nc.wechat ? '✓' : '未配'}</span>
          <span class="status ${nc.email ? 'ok' : ''}">Email ${nc.email ? '✓' : '未配'}</span>
        </div>
        <label style="font-size:13px"><input type="checkbox" id="chkDailyPush" ${ncfg.dailyReportPush ? 'checked' : ''} /> 日报推送</label>
        <label style="font-size:13px"><input type="checkbox" id="chkDigestPush" ${ncfg.personalDigestPush ? 'checked' : ''} /> 简报推送</label>
        <label style="font-size:13px"><input type="checkbox" id="chkBreakingPush" ${ncfg.breakingNewsPush ? 'checked' : ''} /> 重大事件</label>
        <div class="row" style="margin-left:auto;gap:8px;flex-wrap:wrap">
          <button class="btn" id="btnNotifyTest">测试推送</button>
          <button class="btn" id="btnPushDaily">推今日日报</button>
          <button class="btn" id="btnPushBreaking">推重大事件</button>
          <button class="btn" id="btnEvalAlerts">检测告警(${alt?.unacknowledgedCount ?? 0})</button>
        </div>
      </div>
      <div id="notifyFlash" class="flash">${notifyFlash || ''}</div>
    </div>
    <div class="card" style="overflow-x:auto;margin-top:12px">
      <div class="muted" style="font-size:12px;margin-bottom:6px">最近推送记录</div>
      <table>
        <thead><tr><th>类型</th><th>渠道</th><th>标题</th><th>状态</th><th>时间</th><th>错误</th><th>操作</th></tr></thead>
        <tbody>${nRuns || '<tr><td colspan="7" class="muted">暂无推送记录</td></tr>'}</tbody>
      </table>
    </div>
    <div class="card" style="overflow-x:auto;margin-top:12px">
      <div class="muted" style="font-size:12px;margin-bottom:6px">失败告警记录（未确认 ${alt?.unacknowledgedCount ?? 0}）</div>
      <table>
        <thead><tr><th>级别</th><th>代码</th><th>信息</th><th>时间</th><th>通知</th><th>操作</th></tr></thead>
        <tbody>${aRows || '<tr><td colspan="6" class="muted">暂无告警</td></tr>'}</tbody>
      </table>
    </div>`;
  view().innerHTML = `
    <h1>自动化调度</h1>
    <div class="sub">调度器每日 08:00（Asia/Shanghai）生成财经日报；以下为只读监控与手动触发。</div>
    <div class="card">
      <div class="row" style="gap:18px;align-items:center;flex-wrap:wrap">
        <div class="metric"><span class="l">调度器状态</span><span class="n ${sch.running ? 'up' : 'down'}">${sch.running ? '运行中' : '已停止'}</span></div>
        <div class="metric"><span class="l">下次执行（北京）</span><span class="n" style="font-size:15px">${fmtShanghai(sch.nextRunAt)}</span></div>
        <div class="metric"><span class="l">上次执行（北京）</span><span class="n" style="font-size:15px">${fmtShanghai(sch.lastRunAt)}</span></div>
        <div class="metric"><span class="l">时区</span><span class="n" style="font-size:15px">${esc(sch.timezone || 'Asia/Shanghai')}</span></div>
        <div class="row" style="margin-left:auto;gap:8px">
          <button class="btn" id="btnStart">启动</button>
          <button class="btn" id="btnStop">停止</button>
          <button class="btn primary" id="btnRun">立即生成日报</button>
        </div>
      </div>
      <div id="autoFlash" class="flash">${flash || ''}</div>
    </div>
    ${marketCard}
    ${llmCard}
    ${notifyAlertCard}
    ${digestHtml}
    <h2><span class="bar"></span>任务（${taskList.length}）</h2>
    <div class="card" style="overflow-x:auto"><table>
      <thead><tr><th>任务</th><th>启用</th><th>状态</th><th>上次运行</th><th>下次运行</th><th>成功</th><th>失败</th><th>重试</th><th>错误信息</th></tr></thead>
      <tbody>${taskRows}</tbody>
    </table></div>
    <h2><span class="bar"></span>最近运行记录</h2>
    <div class="card" style="overflow-x:auto"><table>
      <thead><tr><th>任务</th><th>状态</th><th>开始</th><th>结束</th><th>耗时</th><th>处理数</th><th>错误信息</th></tr></thead>
      <tbody>${runRows}</tbody>
    </table></div>`;
  document.getElementById('btnStart').onclick = () => actAutomation('admin/automation/start', '已启动调度器');
  document.getElementById('btnStop').onclick = () => actAutomation('admin/automation/stop', '已停止调度器');
  document.getElementById('btnRun').onclick = () => runReport();
  const mBtn = document.getElementById('btnMarketRefresh');
  if (mBtn) mBtn.onclick = () => runMarketRefresh();
  const saveSwitches = async () => {
    await apiPost('admin/notify/config', {
      dailyReportPush: !!document.getElementById('chkDailyPush')?.checked,
      personalDigestPush: !!document.getElementById('chkDigestPush')?.checked,
      breakingNewsPush: !!document.getElementById('chkBreakingPush')?.checked,
    });
    automation(undefined, undefined, '推送开关已更新');
  };
  for (const id of ['chkDailyPush', 'chkDigestPush', 'chkBreakingPush']) {
    const el = document.getElementById(id);
    if (el) el.onchange = saveSwitches;
  }
  const bindNotify = (btnId, path, label) => {
    const b = document.getElementById(btnId);
    if (b) b.onclick = async () => {
      b.disabled = true;
      try {
        const r = await apiPost(path, {});
        const msg = r.reason === 'no_channels_configured'
          ? `${label}：尚未在 .env 配置推送渠道（Telegram / 企业微信 / Email）`
          : (r.ok ? `${label}完成` : `${label}失败：${r.error || r.reason || ''}`);
        automation(undefined, undefined, msg);
      } catch (e) {
        automation(undefined, undefined, `${label}失败：${e.message || e}`);
      }
    };
  };
  bindNotify('btnNotifyTest', 'admin/notify/test', '测试推送');
  bindNotify('btnPushDaily', 'admin/notify/push/daily', '日报推送');
  bindNotify('btnPushBreaking', 'admin/notify/push/breaking', '重大事件推送');
  bindNotify('btnEvalAlerts', 'admin/alerts/evaluate', '告警检测');
}
async function retryNotifyRun(id) {
  const r = await apiPost('admin/notify/retry/' + id, {});
  automation(undefined, undefined, r.ok ? '重试推送成功' : '重试仍失败：' + (r.run?.error || r.error || ''));
}
async function ackAlertItem(id) {
  await apiPost('admin/alerts/' + id + '/ack', {});
  automation(undefined, undefined, '已确认告警');
}
// Step 8.5.9：手动行情刷新。按钮期间 disabled（§二十三）；后端 Market Lock 是最终保护。
// SKIPPED 不等于失败（§二十四）；成功后整页重新 GET 一次刷新状态（§二十六）。
async function runMarketRefresh() {
  const btn = document.getElementById('btnMarketRefresh');
  const flashEl = document.getElementById('marketFlash');
  if (btn) { btn.disabled = true; btn.textContent = '刷新中…'; }
  if (flashEl) flashEl.textContent = '行情刷新中…';
  let r;
  try { r = await apiPost('admin/market/refresh', {}); } catch (e) { r = { status: 'FAILED', error: String(e) }; }
  const msg = r.status === 'SUCCESS' ? '行情刷新成功'
    : (r.status === 'SKIPPED'
      ? (r.reason === 'already_running' ? '正在刷新，请稍后查看状态' : '刷新已跳过：' + (r.reason || ''))
      : '行情刷新失败：' + (r.error || ''));
  automation(undefined, msg);
}
async function actAutomation(p, msg) {
  try { await apiPost(p, {}); } catch (e) {}
  automation(msg);
}
async function runReport() {
  const flash = document.getElementById('autoFlash');
  if (flash) flash.textContent = '日报生成中…';
  let r;
  try { r = await apiPost('admin/automation/run/report', {}); } catch (e) { r = { ok: false, error: String(e) }; }
  const msg = r.ok ? '日报生成成功' : (r.skipped ? '跳过：任务进行中（单进程锁）' : '生成失败：' + (r.error || ''));
  automation(msg);
}

// ---------- 财经日报（只读历史浏览 + 切换，复用现有 daily 历史接口）----------
let _dailiesCache = null;
async function daily() {
  setNav('daily'); loading();
  const list = await API('admin/automation/daily');
  _dailiesCache = list || [];
  if (!_dailiesCache.length) { view().innerHTML = '<h1>财经日报</h1><div class="empty">暂无日报记录</div>'; return; }
  const sel = _dailiesCache[0].date;
  view().innerHTML = `<h1>财经日报</h1><div class="sub">按上海自然日归档 · 共 ${_dailiesCache.length} 期</div>
    <div class="datechips" id="dailyChips">${_dailiesCache.map((d) => `<button class="chip ${d.date === sel ? 'active' : ''}" data-d="${esc(d.date)}">${esc(d.date)}</button>`).join('')}</div>
    <div id="dailyDetail"></div>`;
  renderDailyDetail(sel);
  document.querySelectorAll('#dailyChips .chip').forEach((b) => (b.onclick = () => {
    document.querySelectorAll('#dailyChips .chip').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    renderDailyDetail(b.dataset.d);
  }));
}
function renderDailyDetail(date) {
  const d = (_dailiesCache || []).find((x) => x.date === date);
  const el = document.getElementById('dailyDetail');
  if (!el || !d) return;
  const s = d.sections || {};
  const top5 = (s.top5 || []).map((e) => `<li><b>${esc(e.title)}</b> <span class="pill">热度 ${e.hotness || 0}</span></li>`).join('');
  const markets = (s.markets || []).map((g) => `
    <div class="market-group"><h3>${esc(g.market)}</h3><div class="market-grid">
      ${(g.quotes || []).map((q) => `<div class="mq"><div class="nm">${esc(q.name)}</div><div class="val">${fmtNum(q.value)}</div><div class="chg ${pctClass(q.changePct)}">${fmtPct(q.changePct)}</div></div>`).join('')}
    </div></div>`).join('');
  const macro = (s.macro || []).map((a) => `<div class="news-item" style="padding:8px 0"><div class="t" style="font-size:14px">${esc(a.title)}</div><div class="meta"><span>${esc(a.sourceName || '')}</span></div></div>`).join('');
  const industries = (s.industries || []).map((i) => `<div class="node" style="background:var(--card2);border:1px solid var(--border);border-radius:8px;padding:8px 10px"><b>${esc(i.name)}</b><div class="muted" style="font-size:12px">热度 ${Math.round(i.hotness || 0)} · ${i.eventCount || 0} 事件</div></div>`).join('');
  const tomorrow = (s.tomorrow || []).map((c) => `<li>${esc(c.date)} · ${esc(c.title)} <span class="pill">${esc(c.region || '')}</span></li>`).join('') || '<li class="muted">暂无</li>';
  el.innerHTML = `
    <div class="card" style="margin-bottom:16px">
      <div class="row" style="justify-content:space-between;align-items:baseline">
        <h2 style="margin:0"><span class="bar"></span>${esc(d.title || d.date)}</h2>
        <span class="pill">${esc(d.status || 'OK')}</span>
      </div>
      <div class="sub" style="margin:8px 0">${esc(d.summary || '')}　·　更新于 ${fmtShanghai(d.updatedAt)}</div>
    </div>
    <div class="grid cols-2">
      <div>
        <h2><span class="bar"></span>今日最重要的 5 件事</h2>
        <div class="card"><ol style="margin:0;padding-left:20px">${top5}</ol></div>
        <h2><span class="bar"></span>宏观要点</h2>
        <div class="card">${macro || '<div class="empty">暂无</div>'}</div>
        <h2><span class="bar"></span>明日值得关注</h2>
        <div class="card"><ul style="margin:0;padding-left:18px">${tomorrow}</ul></div>
      </div>
      <div>
        <h2><span class="bar"></span>全球市场</h2>
        <div class="sub" style="margin:0 0 8px">${marketQualityPill(s.marketQuality)}</div>
        <div class="card">${markets || '<div class="empty">暂无</div>'}</div>
        <h2><span class="bar"></span>行业热度</h2>
        <div class="card grid cols-3" style="gap:10px">${industries || '<div class="empty">暂无</div>'}</div>
      </div>
    </div>`;
}

// ---------- 路由 ----------
function router() {
  const h = location.hash.replace(/^#\/?/, '');
  const [path, qs] = h.split('?');
  const parts = path.split('/').filter(Boolean);
  const q = new URLSearchParams(qs || '');
  if (parts[0] === '' || parts[0] === 'home') return home();
  if (parts[0] === 'news') return news();
  if (parts[0] === 'market') return market();
  if (parts[0] === 'events' || parts[0] === 'event') return parts[1] ? eventDetail(parts[1]) : events();
  if (parts[0] === 'companies' || parts[0] === 'company') return parts[1] ? companyDetail(parts[1]) : companies();
  if (parts[0] === 'industries' || parts[0] === 'industry') return parts[1] ? industryDetail(parts[1]) : industries();
  if (parts[0] === 'search') return search(q.get('q') || '');
  if (parts[0] === 'watchlist') return watchlist();
  if (parts[0] === 'admin' && parts[1] === 'automation') return automation();
  if (parts[0] === 'daily') return daily();
  if (parts[0] === 'admin') return admin();
  home();
}

window.doSearch = () => { const v = document.getElementById('searchInput').value.trim(); if (v) location.hash = '#/search?q=' + encodeURIComponent(v); };
window.toggleWatch = toggleWatch;
window.addEventListener('hashchange', router);
loadTicker();
router();

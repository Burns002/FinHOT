// 财经日报（对齐 AIHOT reports/）：今日 5 件事 + 全球市场 + 宏观 + 行业 + 明日关注。
// “明日值得关注”只做事件提醒，不预测资产涨跌。

export function buildDailyReport(state, ctx) {
  const now = ctx.now;
  const events = [...state.events].sort((a, b) => b.hotness - a.hotness);

  const top5 = events.slice(0, 5).map((e) => ({
    id: e.id, title: e.title, hotness: e.hotness, sourceCount: e.sourceCount,
  }));

  const markets = state.market.groups.map((g) => ({
    market: g.market,
    quotes: g.quotes.map((q) => ({ name: q.name, value: q.value, changePct: q.changePct })),
  }));

  const macro = state.selected
    .filter((a) => a._category === 'macro')
    .sort((a, b) => (b._score || 0) - (a._score || 0))
    .slice(0, 4)
    .map((a) => ({ id: a.id, title: a.title, sourceName: a._sourceName }));

  // 行业热度：按事件覆盖 + 入选文章数
  const indHeat = state.industries.map((ind) => {
    const relEvents = events.filter((e) => e.industries.some((i) => i.id === ind.id));
    const relArticles = state.selected.filter((a) => (a._industries || []).some((i) => i.id === ind.id));
    return { id: ind.id, name: ind.name, hotness: relEvents.reduce((s, e) => s + e.hotness, 0) + relArticles.length * 5, eventCount: relEvents.length };
  }).sort((a, b) => b.hotness - a.hotness).slice(0, 6);

  const tomorrow = state.calendar
    .filter((c) => {
      const d = new Date(c.date + 'T00:00:00');
      const diff = (d.getTime() - new Date(now.toDateString()).getTime()) / 8.64e7;
      return diff >= 0 && diff <= 4;
    })
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 8);

  return {
    date: now.toISOString().slice(0, 10),
    top5,
    markets,
    // Step 8.5.15：独立 quality 通道（Market 数据性质透明度），不混入 markets 结构。
    // 缺省 null：旧调用方 / 直连测试未传 marketQuality 时向后兼容。
    marketQuality: state.marketQuality ?? null,
    macro,
    industries: indHeat,
    tomorrow,
    generatedAt: now.toISOString(),
  };
}

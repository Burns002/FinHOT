// watchlist-digest.test.mjs（Step 8.6.7）—— 后端 Watchlist 接入 Personal Digest 的集成测试。
// 隔离：FINHOT_STATE_DIR 临时目录；不访问网络 / 不调用 AI / 不发送通知 / 不改 data/*。
// 覆盖：真实公司 ID 匹配 / 真实行业 ID 匹配 / 空关注列表不伪造 /
//       更新关注列表后下一次生成使用新数据 / 来源引用与稳定 ID /
//       已有 SUCCESS 不被空列表降级 / Step 8.6.6 的日报缺失与等待语义回归。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-wldigest-'));
process.env.FINHOT_STATE_DIR = TMP;

const persist = await import('../lib/persist.js');
const ds = await import('../lib/digest/scheduler.js');
const drepo = await import('../lib/digest/repository.js');
const builder = await import('../lib/digest/builder.js');
const wlRepo = await import('../lib/watchlist/repository.js');

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}  ${extra}`); }
}

// 确定性时间：北京 2026-09-29 08:10（UTC 00:10Z），上海业务日 2026-09-29
const NOW_0810 = '2026-09-29T00:10:00Z';
const SH_ISO = '2026-09-29';
const realClock = { now: () => new Date(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) };

// 受控数据：一个公司相关事件/文章（nvidia），一个行业相关事件/文章（ai）
const CO_ID = 'nvidia';
const IND_ID = 'ai';
const EVT_CO = 'evt-co';
const EVT_IN = 'evt-in';
const ART_CO = 'art-co';
const ART_IN = 'art-in';
function makeState() {
  return {
    allProcessed: [
      { id: ART_CO, title: '英伟达财报超预期', url: 'u1', sourceId: 's1', _companies: [{ id: CO_ID, name: '英伟达' }], _industries: [], _score: 0.9, _selected: true, _summary: { whatHappened: '英伟达财报超预期' }, publishedAt: NOW_0810, _sourceName: 'src' },
      { id: ART_IN, title: 'AI 行业融资升温', url: 'u2', sourceId: 's2', _companies: [], _industries: [{ id: IND_ID, name: '人工智能' }], _score: 0.8, _selected: true, _summary: { whatHappened: 'AI 行业融资升温' }, publishedAt: NOW_0810, _sourceName: 'src' },
    ],
    events: [
      { id: EVT_CO, title: '英伟达相关动态', companies: [{ id: CO_ID, name: '英伟达' }], industries: [], hotness: 10, sourceCount: 3, facts: ['f'], relatedArticles: [{ id: ART_CO }] },
      { id: EVT_IN, title: 'AI 行业动态', companies: [], industries: [{ id: IND_ID, name: '人工智能' }], hotness: 5, sourceCount: 2, facts: ['f'], relatedArticles: [{ id: ART_IN }] },
    ],
  };
}
function fakePipeline(state) { return async () => ({ state, ctx: {}, stats: {} }); }
function deps() { return { runPipeline: fakePipeline(makeState()), buildPersonalDigest: builder.buildPersonalDigest, saveDigest: drepo.saveDigest }; }

function setDaily(date) { persist.upsertDaily({ date, title: 't', summary: 's', sections: {}, status: 'OK' }); }
function clearDaily() { fs.writeFileSync(path.join(TMP, 'daily_history.json'), '{}'); }
function clearDigests() { fs.writeFileSync(path.join(TMP, 'personal_digests.json'), '{}'); }

// --------------------------------------------------------------------------
console.log('\n[1] 预置当日日报 + 占位摘要，启动 Scheduler 并注入后端 Watchlist 读取函数');
setDaily(SH_ISO);
clearDigests();
// 先写一份占位摘要，使 start 不立即补跑（catchUp=false），仅做注入与排程
drepo.saveDigest(builder.buildPersonalDigest({ articles: [], events: [], reportRef: { date: SH_ISO }, watchlist: null, execTime: new Date(NOW_0810) }));
ds._resetForTest();
{
  const r = ds.startDigestScheduler({ now: NOW_0810, clock: realClock, getWatchlist: () => wlRepo.getWatchlist() });
  check('start 成功（已存在摘要 → 不补跑）', r.started === true && r.catchUp === false, JSON.stringify(r));
}

// --------------------------------------------------------------------------
console.log('\n[2] 真实公司 ID（nvidia）→ 匹配相关事件与文章');
{
  wlRepo.setWatchlist({ companies: [CO_ID], industries: [] });
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), deps: deps() });
  check('ok 且 status=SUCCESS', r.ok === true && r.status === builder.STATUS.SUCCESS, JSON.stringify({ ok: r.ok, status: r.status, reason: r.reason }));
  const evIds = r.digest.sections.relevantEvents.map((e) => e.id);
  const artIds = r.digest.sections.importantArticles.map((a) => a.id);
  check('relevantEvents 含公司事件 evt-co', evIds.includes(EVT_CO), JSON.stringify(evIds));
  check('relevantEvents 不含无关行业事件', !evIds.includes(EVT_IN));
  check('importantArticles 含公司文章 art-co', artIds.includes(ART_CO), JSON.stringify(artIds));
  check('watchedAssets 含 nvidia(type=company) 且有命中', r.digest.sections.watchedAssets.some((w) => w.id === CO_ID && w.type === 'company' && w.matchedEventCount >= 1));
  check('sourceRefs.eventIds 可追溯（稳定 id）', r.digest.sourceRefs.eventIds.includes(EVT_CO));
  check('sourceRefs.articleIds 可追溯', r.digest.sourceRefs.articleIds.includes(ART_CO));
  check('sourceRefs.reportDate = 当日日报日期', r.digest.sourceRefs.reportDate === SH_ISO);
  check('已持久化到 Digest Repository', drepo.getDigest(SH_ISO)?.status === builder.STATUS.SUCCESS);
}

// --------------------------------------------------------------------------
console.log('\n[3] 更新关注列表为公司→行业后，下一次生成使用新数据（真实行业 ID ai）');
{
  wlRepo.setWatchlist({ companies: [], industries: [IND_ID] });
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), deps: deps() });
  check('ok 且 status=SUCCESS', r.ok === true && r.status === builder.STATUS.SUCCESS, JSON.stringify({ ok: r.ok, reason: r.reason }));
  const evIds = r.digest.sections.relevantEvents.map((e) => e.id);
  const artIds = r.digest.sections.importantArticles.map((a) => a.id);
  check('relevantEvents 含行业事件 evt-in', evIds.includes(EVT_IN), JSON.stringify(evIds));
  check('relevantEvents 不再含已取消关注的公司事件', !evIds.includes(EVT_CO));
  check('importantArticles 含行业文章 art-in', artIds.includes(ART_IN), JSON.stringify(artIds));
  check('watchedAssets 含 ai(type=industry)', r.digest.sections.watchedAssets.some((w) => w.id === IND_ID && w.type === 'industry'));
  check('同日仍只有 1 份逻辑摘要（upsert）', drepo.listDigests().length === 1, `len=${drepo.listDigests().length}`);
}

// --------------------------------------------------------------------------
console.log('\n[4] 已有 SUCCESS 不被空关注列表降级覆盖');
{
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), deps: deps() }); // 此时 watchlist 仍为 [ai]，先确保 SUCCESS
  wlRepo.setWatchlist({ companies: [], industries: [] }); // 清空关注
  const r2 = await ds.runDigestNow({ now: new Date(NOW_0810), deps: deps() });
  check('空列表生成返回 KEEP_EXISTING_PERSONALIZED', r2.reason === 'KEEP_EXISTING_PERSONALIZED', r2.reason);
  check('已持久化的 SUCCESS 摘要未被降级', drepo.getDigest(SH_ISO)?.status === builder.STATUS.SUCCESS, drepo.getDigest(SH_ISO)?.status);
}

// --------------------------------------------------------------------------
console.log('\n[5] 无关注项且无既有 SUCCESS → NO_PERSONALIZATION_DATA，不伪造个性化内容');
{
  clearDigests();
  wlRepo.setWatchlist({ companies: [], industries: [] });
  setDaily(SH_ISO);
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), deps: deps() });
  check('status=NO_PERSONALIZATION_DATA', r.status === builder.STATUS.NO_PERSONALIZATION_DATA, r.status);
  check('criteria.watchlistAvailable=false', r.digest.criteria.watchlistAvailable === false);
  check('sections 全空（未把全站热点伪装为个人关注）',
    r.digest.sections.relevantEvents.length === 0 && r.digest.sections.importantArticles.length === 0 && r.digest.sections.watchedAssets.length === 0);
  check('已保存且状态为 NO_PERSONALIZATION_DATA', drepo.getDigest(SH_ISO)?.status === builder.STATUS.NO_PERSONALIZATION_DATA);
}

// --------------------------------------------------------------------------
console.log('\n[6] Step 8.6.6 回归：日报缺失语义与 dailyWait 仍然生效（不因本阶段被破坏）');
{
  clearDaily();
  clearDigests();
  wlRepo.setWatchlist({ companies: [CO_ID], industries: [] });
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), deps: deps(), dailyWait: { maxAttempts: 0 } });
  check('日报缺失 → DAILY_REPORT_NOT_FOUND（不写伪成功）', r.ok === false && r.reason === 'DAILY_REPORT_NOT_FOUND', r.reason);
  check('未写入 Digest', drepo.listDigests().length === 0);
  setDaily(SH_ISO); // 恢复，供后续隔离检查
}

// --------------------------------------------------------------------------
console.log('\n[7] 隔离：测试未污染默认 data/state');
{
  check('默认 data/state/watchlist.json 不存在', !fs.existsSync(path.resolve('data', 'state', 'watchlist.json')));
  check('默认 data/state/personal_digests.json 不存在', !fs.existsSync(path.resolve('data', 'state', 'personal_digests.json')));
  check('TMP 下存在 watchlist.json', fs.existsSync(path.join(TMP, 'watchlist.json')));
}

ds.stopDigestScheduler();
console.log(`\n==== watchlist-digest.test 结果：通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：', fails.join(' | '));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

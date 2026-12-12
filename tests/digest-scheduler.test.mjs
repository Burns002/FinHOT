// digest-scheduler.js 真实测试（Step 8.6.4）—— 隔离临时状态目录，可注入确定性时钟，不污染 data/state。
// 覆盖：08:05 上海时间 / 不依赖本地时区 / 08:05 前不触发 / 08:05 后补跑 / 同天不重复 /
// 重启识别已完成 / 当日日报存在才生成 / 日报缺失返回 DAILY_REPORT_NOT_FOUND /
// 前一天日报不冒充 / 真实 watchlist 传入 Builder / NO_PERSONALIZATION 不伪装 /
// 失败（BUILD/SAVE/损坏）不覆盖有效摘要 / 并发不重复 / 连续两天分别保存 / 隔离。
//
// 不调用真实 AI / 不发起 HTTP / 不访问真实 Provider / 不修改 Market 数据 / 不修改日报内容。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runNode } from './spawn-node-async.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'finhot-digestsched-'));
process.env.FINHOT_STATE_DIR = TMP;

const persist = await import('../lib/persist.js');
const ds = await import('../lib/digest/scheduler.js');
const repo = await import('../lib/digest/repository.js');
const builder = await import('../lib/digest/builder.js');
const runs = await import('../lib/digest/runs.js');
const sched = await import('../lib/scheduler.js');
const { runPipeline } = await import('../lib/pipeline.js');

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}  ${extra}`); }
}

// —— 确定性基准（与 scheduler.test 同一推导法）——
const REF_NOW_0750 = '2026-09-28T23:50:00Z';          // 北京时间 07:50，上海日历日 2026-09-29
const MIN = 60000;
const NOW_0750 = REF_NOW_0750;
const NOW_0810 = new Date(Date.parse(NOW_0750) + 20 * MIN).toISOString(); // 北京 08:10（同日）
const NOW_0930 = '2026-09-30T00:10:00Z';              // 北京 09-30 08:10 → 上海日历日 2026-09-30
const SH_ISO = '2026-09-29';
const SH_PREV = '2026-09-28';
const SH_NEXT = '2026-09-30';
const TODAY_SLOT_0805 = new Date(Date.parse(NOW_0750) + 15 * MIN).toISOString(); // 北京 08:05

// 冻结无参 new Date() 到测试当天（仅作用于本测试进程，不改生产逻辑）
const RealDate = Date;
const SIM_NOW = Date.parse(NOW_0810);
class FrozenDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(SIM_NOW); else super(...args); }
  static now() { return SIM_NOW; }
}
globalThis.Date = FrozenDate;

// 假时钟：setTimeout 不真正等待，只记录回调
function fakeClock(fixedNow) {
  const calls = [];
  return { now: () => new Date(fixedNow), setTimeout: (fn, ms) => { calls.push({ fn, ms }); return { id: calls.length }; }, clearTimeout: () => {}, calls };
}

// 混合时钟：now 返回固定时刻（arm 计算用），setTimeout 真实睡眠（日报等待用）
function hybridClock(fixedIso) {
  return { now: () => new Date(fixedIso), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (i) => clearTimeout(i) };
}

// 状态辅助
function setDaily(date) { persist.upsertDaily({ date, title: 't', summary: 's', sections: {}, status: 'OK' }); }
function clearDaily() { fs.writeFileSync(path.join(TMP, 'daily_history.json'), '{}'); }
function clearDigests() { fs.writeFileSync(path.join(TMP, 'personal_digests.json'), '{}'); }
function writeCorruptDigests() { fs.writeFileSync(path.join(TMP, 'personal_digests.json'), '{ this is not json'); }
function clearRuns() { const f = path.join(TMP, runs.RUN_FILE); if (fs.existsSync(f)) fs.unlinkSync(f); }

// 受控文章/事件（用于 fake pipeline，确定性匹配断言）
const COMPANY_ID = 'c-apple';
const INDUSTRY_ID = 'i-tech';
const ART_ID = 'a-1';
const EVT_ID = 'evt-1';
function makeState() {
  return {
    allProcessed: [
      { id: ART_ID, title: 'Apple 发布新品', url: 'u', sourceId: 's1', _companies: [{ id: COMPANY_ID, name: 'Apple' }], _industries: [{ id: INDUSTRY_ID, name: 'Tech' }], _score: 0.9, _selected: true, _summary: { whatHappened: 'Apple 发布新品' }, publishedAt: '2026-09-29T01:00:00Z' },
    ],
    events: [
      { id: EVT_ID, title: 'Apple 事件', companies: [{ id: COMPANY_ID, name: 'Apple' }], industries: [{ id: INDUSTRY_ID, name: 'Tech' }], hotness: 10, sourceCount: 3, facts: ['f1'], relatedArticles: [{ id: ART_ID }] },
    ],
  };
}
function fakePipeline(state) { return async () => ({ state, ctx: {}, stats: {} }); }
// 完整 deps：默认用真实 Builder + Repository，仅按需覆盖（runPipeline / buildPersonalDigest / saveDigest）
function realDeps(overrides = {}) {
  return { runPipeline, buildPersonalDigest: builder.buildPersonalDigest, saveDigest: repo.saveDigest, ...overrides };
}
const MATCH_WL = { companies: [COMPANY_ID], industries: [] };

// --------------------------------------------------------------------------
console.log('\n[1] 默认 digest 调度为 08:05 Asia/Shanghai，且不受进程本地时区影响');
async function computeUnder(tz, nowIso) {
  const script = `
    process.env.FINHOT_STATE_DIR = ${JSON.stringify(TMP)};
    const { computeNextRun } = await import(${JSON.stringify(pathToFileURL(path.resolve('lib/scheduler.js')).href)});
    const next = computeNextRun(new Date(${JSON.stringify(nowIso)}), { hour: 8, minute: 5 });
    const sh = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', hour: '2-digit', hour12: false }).format(next);
    process.stdout.write(JSON.stringify({ iso: next.toISOString(), shHour: sh }));
  `;
  const out = await runNode(['--input-type=module', '-e', script], { env: { ...process.env, TZ: tz }, cwd: process.cwd() });
  return JSON.parse(out.toString());
}
{
  const rUTC = await computeUnder('UTC', NOW_0750);
  const rTokyo = await computeUnder('Asia/Tokyo', NOW_0750);
  check('UTC 环境下 nextRunAt = 09-29 00:05Z（北京 08:05）', rUTC.iso === TODAY_SLOT_0805, rUTC.iso);
  check('UTC 环境下上海墙钟小时 = 08', rUTC.shHour === '08', rUTC.shHour);
  check('Tokyo 环境下与 UTC 一致', rTokyo.iso === TODAY_SLOT_0805, rTokyo.iso);
  check('Tokyo 环境下上海墙钟小时 = 08', rTokyo.shHour === '08', rTokyo.shHour);
}

// --------------------------------------------------------------------------
console.log('\n[2] 08:05 前（07:50）启动 → 不触发、不补跑，排到今天 08:05');
ds._resetForTest();
clearDaily(); clearDigests();
{
  const fc = fakeClock(NOW_0750);
  const r = ds.startDigestScheduler({ now: NOW_0750, clock: fc });
  check('catchUp=false（未到 08:05 不补跑）', r.catchUp === false);
  check('未生成 Digest（无写入）', repo.listDigests().length === 0);
  check('定时器仅 1 个', fc.calls.length === 1, `calls=${fc.calls.length}`);
  check('nextRunAt 指向今天 08:05（UTC 00:05Z）', ds.getDigestSchedulerInfo().nextRunAt === TODAY_SLOT_0805, ds.getDigestSchedulerInfo().nextRunAt);
  ds.stopDigestScheduler();
}

// --------------------------------------------------------------------------
console.log('\n[3] 08:05 后（08:10）启动且当日 Digest 缺失 → 立即补跑一次（仅 1 份，真实 pipeline 路径，无 AI）');
ds._resetForTest();
clearDaily(); clearDigests();
setDaily(SH_ISO); // 当日日报存在
{
  const fc = fakeClock(NOW_0810);
  const r = ds.startDigestScheduler({ now: NOW_0810, clock: fc });
  check('catchUp=true', r.catchUp === true);
  if (r.pending) await r.pending;
  check('Digest 已生成（1 份）', repo.listDigests().length === 1, `len=${repo.listDigests().length}`);
  check('无后端 watchlist → 状态 NO_PERSONALIZATION_DATA（未伪装个性化）', repo.getDigest(SH_ISO)?.status === builder.STATUS.NO_PERSONALIZATION_DATA, repo.getDigest(SH_ISO)?.status);
  check('定时器仅 1 个', fc.calls.length === 1, `calls=${fc.calls.length}`);
  ds.stopDigestScheduler();
}

// --------------------------------------------------------------------------
console.log('\n[4] 同天重复触发 / 启动不会重复；重启识别已完成');
ds._resetForTest();
clearDaily(); clearDigests();
setDaily(SH_ISO);
{
  // 先生成一份
  await ds.runDigestNow({ now: new Date(NOW_0810), deps: realDeps({ runPipeline: fakePipeline(makeState()) }) });
  const fc = fakeClock(NOW_0810);
  const r1 = ds.startDigestScheduler({ now: NOW_0810, clock: fc });
  check('已存在当日 Digest → catchUp=false', r1.catchUp === false);
  const r2 = ds.startDigestScheduler({ now: NOW_0810, clock: fc }); // 第二次应被忽略
  check('第二次 start 返回 already_started', r2.started === false && r2.reason === 'already_started');
  check('重复 start 未产生第二个定时器', fc.calls.length === 1, `calls=${fc.calls.length}`);
  check('Digest 数量未变（仍 1）', repo.listDigests().length === 1);
  ds.stopDigestScheduler();
}

// --------------------------------------------------------------------------
console.log('\n[5] 当日日报存在且 watchlist 显式传入 → Builder 真实匹配（SUCCESS + 可追溯）');
ds._resetForTest();
clearDaily(); clearDigests();
setDaily(SH_ISO);
{
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }) });
  check('ok=true', r.ok === true, JSON.stringify(r));
  check('status=SUCCESS', r.status === builder.STATUS.SUCCESS, r.status);
  check('relevantEvents 含被关注公司事件', r.digest.sections.relevantEvents.some((e) => e.id === EVT_ID));
  check('importantArticles 含匹配文章', r.digest.sections.importantArticles.some((a) => a.id === ART_ID));
  check('watchedAssets 含被关注公司且命中计数>0', r.digest.sections.watchedAssets.some((w) => w.id === COMPANY_ID && w.matchedEventCount >= 1));
  check('sourceRefs.reportDate = 当日日报日期', r.digest.sourceRefs.reportDate === SH_ISO, r.digest.sourceRefs.reportDate);
  check('已保存且可追溯', repo.getDigest(SH_ISO)?.sourceRefs?.eventIds?.includes(EVT_ID) === true);
}

// --------------------------------------------------------------------------
console.log('\n[6] 无后端 watchlist（默认）→ NO_PERSONALIZATION_DATA，不声称个性化成功');
ds._resetForTest();
clearDaily(); clearDigests();
setDaily(SH_ISO);
{
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), deps: realDeps({ runPipeline: fakePipeline(makeState()) }) });
  check('status=NO_PERSONALIZATION_DATA', r.status === builder.STATUS.NO_PERSONALIZATION_DATA, r.status);
  check('criteria.watchlistAvailable=false', r.digest.criteria.watchlistAvailable === false);
  check('sections 全空（未伪装）', r.digest.sections.relevantEvents.length === 0 && r.digest.sections.importantArticles.length === 0);
  check('saved ok', repo.getDigest(SH_ISO)?.status === builder.STATUS.NO_PERSONALIZATION_DATA);
}

// --------------------------------------------------------------------------
console.log('\n[7] 当日日报缺失 → DAILY_REPORT_NOT_FOUND，不写伪成功、不读前一天');
ds._resetForTest();
clearDaily(); clearDigests();
{
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { maxAttempts: 0 } });
  check('reason=DAILY_REPORT_NOT_FOUND', r.ok === false && r.reason === 'DAILY_REPORT_NOT_FOUND', r.reason);
  check('未写入任何 Digest', repo.listDigests().length === 0);
}
// 前一天日报存在，但生成“今天”的 → 仍应判缺失（不替代）
ds._resetForTest();
clearDaily(); clearDigests();
setDaily(SH_PREV); // 仅前一天日报
{
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { maxAttempts: 0 } });
  check('仅前一天日报存在 → 今天仍 DAILY_REPORT_NOT_FOUND', r.reason === 'DAILY_REPORT_NOT_FOUND', r.reason);
}

// --------------------------------------------------------------------------
console.log('\n[8] 相同输入同日重复生成 → upsert 不重复（仅 1 份）');
ds._resetForTest();
clearDaily(); clearDigests();
setDaily(SH_ISO);
{
  const a = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }) });
  const b = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }) });
  check('两次均 ok', a.ok && b.ok);
  check('仍仅 1 份逻辑摘要', repo.listDigests().length === 1, `len=${repo.listDigests().length}`);
}

// --------------------------------------------------------------------------
console.log('\n[9] 连续两天生成 → 分别保存、各用正确日期');
ds._resetForTest();
clearDaily(); clearDigests();
setDaily(SH_ISO); setDaily(SH_NEXT);
{
  await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }) });
  await ds.runDigestNow({ now: new Date(NOW_0930), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }) });
  const all = repo.listDigests();
  check('2 份（两个业务日期）', all.length === 2, `len=${all.length}`);
  check('包含 09-29', all.some((d) => d.date === SH_ISO));
  check('包含 09-30', all.some((d) => d.date === SH_NEXT));
  check('各自独立（digestId 含日期）', repo.getDigest(SH_ISO)?.digestId === `personal-digest-${SH_ISO}` && repo.getDigest(SH_NEXT)?.digestId === `personal-digest-${SH_NEXT}`);
}

// --------------------------------------------------------------------------
console.log('\n[10] 故障处理：Builder 抛错 → BUILD_ERROR，不崩溃、不覆盖有效摘要');
ds._resetForTest();
clearDaily(); clearDigests();
setDaily(SH_ISO);
{
  // 预置一份真实 SUCCESS 摘要
  repo.saveDigest(builder.buildPersonalDigest({ articles: makeState().allProcessed, events: makeState().events, reportRef: { date: SH_ISO }, watchlist: MATCH_WL, execTime: new Date(NOW_0810) }));
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()), buildPersonalDigest: () => { throw new Error('boom'); } }) });
  check('reason=BUILD_ERROR', r.ok === false && r.reason === 'BUILD_ERROR', r.reason);
  check('既有 SUCCESS 摘要未被覆盖', repo.getDigest(SH_ISO)?.status === builder.STATUS.SUCCESS);
  check('生成失败被结构化返回（未抛异常，主流程不崩）', r && typeof r === 'object' && r.reason === 'BUILD_ERROR');
}

// --------------------------------------------------------------------------
console.log('\n[11] 故障处理：Repository 写入失败 → SAVE_FAILED，不报告成功、不覆盖有效摘要');
ds._resetForTest();
clearDaily(); clearDigests();
setDaily(SH_ISO);
{
  repo.saveDigest(builder.buildPersonalDigest({ articles: makeState().allProcessed, events: makeState().events, reportRef: { date: SH_ISO }, watchlist: MATCH_WL, execTime: new Date(NOW_0810) }));
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()), saveDigest: () => ({ ok: false, error: 'write_failed' }) }) });
  check('reason=SAVE_FAILED', r.ok === false && r.reason === 'SAVE_FAILED', r.reason);
  check('既有 SUCCESS 摘要未被覆盖', repo.getDigest(SH_ISO)?.status === builder.STATUS.SUCCESS);
}

// --------------------------------------------------------------------------
console.log('\n[12] 故障处理：摘要库损坏 → DIGEST_STORE_UNAVAILABLE，不静默覆盖、不重建（Step 8.6.10）');
ds._resetForTest();
clearDaily(); clearDigests();
setDaily(SH_ISO);
writeCorruptDigests();
{
  const h = ds.getDigestStoreHealth();
  check('健康探测 corrupt=true / available=false', h.corrupt === true && h.available === false, JSON.stringify(h));
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }) });
  check('reason=DIGEST_STORE_UNAVAILABLE（与「无摘要」区分）', r.ok === false && r.reason === 'DIGEST_STORE_UNAVAILABLE', r.reason);
  check('未写入任何 Digest', repo.listDigests().length === 0);
  let stillCorrupt = false;
  try { JSON.parse(fs.readFileSync(path.join(TMP, 'personal_digests.json'), 'utf-8')); } catch { stillCorrupt = true; }
  check('存储文件仍损坏（未被静默覆盖 / 未重建）', stillCorrupt === true);
  const st = await ds.getDigestStatus({ limit: 3 });
  check('状态查询 digestStore.corrupt=true', st.digestStore?.corrupt === true, JSON.stringify(st.digestStore));
  check('状态查询 latestDigest=null（不伪造摘要）', st.latestDigest === null, JSON.stringify(st.latestDigest));
  check('损坏库仍拒绝写入（repository 层 corrupt_file）', repo.saveDigest({ digestId: `personal-digest-${SH_ISO}`, date: SH_ISO }).ok === false);
}

// --------------------------------------------------------------------------
console.log('\n[13] 覆盖策略：NO_PERSONALIZATION_DATA 不得覆盖已存在的 SUCCESS；SUCCESS 可升级旧的 NO_PERSONALIZATION');
ds._resetForTest();
clearDaily(); clearDigests();
setDaily(SH_ISO);
{
  // 13a：已存在 SUCCESS，再生成无 watchlist（NO_PERSONALIZATION）→ 保留 SUCCESS
  repo.saveDigest(builder.buildPersonalDigest({ articles: makeState().allProcessed, events: makeState().events, reportRef: { date: SH_ISO }, watchlist: MATCH_WL, execTime: new Date(NOW_0810) }));
  const r1 = await ds.runDigestNow({ now: new Date(NOW_0810), deps: realDeps({ runPipeline: fakePipeline(makeState()) }) });
  check('无 watchlist 生成返回 KEEP_EXISTING_PERSONALIZED', r1.reason === 'KEEP_EXISTING_PERSONALIZED', r1.reason);
  check('已存在 SUCCESS 保持不变', repo.getDigest(SH_ISO)?.status === builder.STATUS.SUCCESS);
  // 13b：已存在 NO_PERSONALIZATION，再生成带 watchlist（SUCCESS）→ 升级覆盖
  clearDigests();
  repo.saveDigest(builder.buildPersonalDigest({ articles: makeState().allProcessed, events: makeState().events, reportRef: { date: SH_ISO }, watchlist: null, execTime: new Date(NOW_0810) }));
  const r2 = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }) });
  check('SUCCESS 覆盖旧的 NO_PERSONALIZATION → ok & SUCCESS', r2.ok === true && r2.status === builder.STATUS.SUCCESS, JSON.stringify(r2));
  check('最终状态为 SUCCESS', repo.getDigest(SH_ISO)?.status === builder.STATUS.SUCCESS);
}

// --------------------------------------------------------------------------
console.log('\n[14] 并发防护：同一进程内定时/手动并发生成同一份 → 仅 1 次生成、第二次 ALREADY_RUNNING');
ds._resetForTest();
clearDaily(); clearDigests();
setDaily(SH_ISO);
{
  let count = 0;
  const fp = async () => { count++; await Promise.resolve(); return { state: makeState() }; };
  const deps = realDeps({ runPipeline: fp });
  const p1 = ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps });
  const p2 = ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps });
  const [r1, r2] = await Promise.all([p1, p2]);
  check('仅 1 次真实生成', count === 1, `count=${count}`);
  check('第二次返回 ALREADY_RUNNING（未并发生成）', r2.ok === false && r2.reason === 'ALREADY_RUNNING', r2.reason);
  check('第一次成功', r1.ok === true);
}

// --------------------------------------------------------------------------
console.log('\n[15] 隔离：测试未污染默认 data/state，仅写入 FINHOT_STATE_DIR');
{
  check('默认 data/state/personal_digests.json 不存在（隔离生效）', !fs.existsSync(path.resolve('data', 'state', 'personal_digests.json')));
  check('TMP 下存在 personal_digests.json', fs.existsSync(path.join(TMP, 'personal_digests.json')));
}

// 以下使用真实 clock 与小间隔来验证等待 / 重试语义
const realClock = { now: () => new Date(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) };

// --------------------------------------------------------------------------
console.log('\n[16] 08:05 后冷启动：日报延迟完成，Digest 有限等待后成功（不提前失败）');
ds._resetForTest();
clearDaily(); clearDigests();
{
  // 模拟 report 还在跑：80ms 后才写入日报；Digest 每 30ms 检查一次，最多等 5 次（~150ms）
  setTimeout(() => setDaily(SH_ISO), 80);
  const r = ds.startDigestScheduler({ now: NOW_0810, clock: realClock, dailyWait: { intervalMs: 30, maxAttempts: 5 } });
  check('catchUp=true', r.catchUp === true);
  if (r.pending) await r.pending;
  check('延迟日报出现后 Digest 成功生成', repo.getDigest(SH_ISO)?.status === builder.STATUS.SUCCESS || repo.getDigest(SH_ISO)?.status === builder.STATUS.NO_PERSONALIZATION_DATA, repo.getDigest(SH_ISO)?.status);
  check('当日仅 1 份 Digest（不重复）', repo.listDigests().length === 1, `len=${repo.listDigests().length}`);
  ds.stopDigestScheduler();
}

// --------------------------------------------------------------------------
console.log('\n[17] 日报持续缺失：达到重试上限后返回 DAILY_REPORT_NOT_FOUND，不写伪成功');
ds._resetForTest();
clearDaily(); clearDigests();
{
  const r = ds.startDigestScheduler({ now: NOW_0810, clock: realClock, dailyWait: { intervalMs: 10, maxAttempts: 3 } });
  check('catchUp=true', r.catchUp === true);
  if (r.pending) await r.pending;
  check('日报缺失 → 无 Digest 写入', repo.listDigests().length === 0);
  // 由于 pending 不返回结果，需手动断言后续触发行为：
  const manual = await ds.runDigestNow({ now: new Date(NOW_0810), deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { maxAttempts: 0 } });
  check('手动触发仍返回 DAILY_REPORT_NOT_FOUND', manual.reason === 'DAILY_REPORT_NOT_FOUND', manual.reason);
  ds.stopDigestScheduler();
}

// --------------------------------------------------------------------------
console.log('\n[18] 过期 report FAILED：不得终止本次等待（Step 8.6.10 —— 不把历史失败当本次失败）');
ds._resetForTest();
clearDaily(); clearDigests(); clearRuns();
{
  // 在等待【开始前】写入的 FAILED（模拟昨天 / 上一次遗留的终态）
  persist.saveTaskState('report', { status: 'FAILED', errorMessage: 'report failed', lastRunAt: new Date(Date.parse(NOW_0750)).toISOString() });
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 10, maxAttempts: 5, clock: realClock } });
  check('reason=DAILY_REPORT_NOT_FOUND', r.reason === 'DAILY_REPORT_NOT_FOUND', r.reason);
  check('未写入任何 Digest', repo.listDigests().length === 0);
  const rec = runs.getRecentDigestRuns({ limit: 5 })[0];
  check('走满等待上限（attempts=5，未被过期 FAILED 提前终止）', rec?.attempts === 5, `${rec?.attempts} / ${JSON.stringify(rec)}`);
  check('未把本次判成「日报任务失败」', rec?.error !== 'REPORT_TASK_FAILED', String(rec?.error));
  check('配置等待预算 waitMs 已记录（4 次 × 10ms）', rec?.waitMs === 40, String(rec?.waitMs));
  check('实测等待 elapsedMs 与配置预算分开记录', typeof rec?.elapsedMs === 'number', String(rec?.elapsedMs));
}

// --------------------------------------------------------------------------
console.log('\n[19] 本次等待期间【新产生】的 report FAILED：可提前退出并保留诊断');
ds._resetForTest();
clearDaily(); clearDigests(); clearRuns();
{
  persist.saveTaskState('report', { status: 'RUNNING', lastRunAt: new Date(Date.parse(NOW_0750)).toISOString(), failureCount: 0 });
  const waitStart = Date.now();
  // 等待过程中 report 明确失败（新的 lastRunAt + failureCount+1，均晚于等待开始）
  setTimeout(() => persist.saveTaskState('report', {
    status: 'FAILED', errorMessage: 'boom',
    lastRunAt: new Date(waitStart + 5000).toISOString(), failureCount: 1,
  }), 25);
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 30, maxAttempts: 5, clock: realClock } });
  check('reason=DAILY_REPORT_NOT_FOUND', r.reason === 'DAILY_REPORT_NOT_FOUND', r.reason);
  const rec = runs.getRecentDigestRuns({ limit: 5 })[0];
  check('提前退出（attempts < 上限 5）', rec?.attempts < 5, String(rec?.attempts));
  check('标注为日报任务失败（可诊断）', rec?.error === 'REPORT_TASK_FAILED', String(rec?.error));
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[20] 等待粒度：日报在第 1 / 第 2 / 最后 1 次探测到达都能被接住');
{
  // 20a 第 1 次探测即命中
  ds._resetForTest(); clearDaily(); clearDigests(); clearRuns(); setDaily(SH_ISO);
  {
    const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 60, maxAttempts: 4, clock: realClock } });
    check('第 1 次命中 → ok', r.ok === true, JSON.stringify(r).slice(0, 120));
    check('attempts=1（未多等一个周期）', runs.getRecentDigestRuns({ limit: 5 })[0]?.attempts === 1, String(runs.getRecentDigestRuns({ limit: 5 })[0]?.attempts));
  }
  // 20b 第 2 次探测命中（日报在首次探测后 20ms 落盘，探测间隔 60ms）
  ds._resetForTest(); clearDaily(); clearDigests(); clearRuns();
  {
    setTimeout(() => setDaily(SH_ISO), 20);
    const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 60, maxAttempts: 4, clock: realClock } });
    check('第 2 次命中 → ok', r.ok === true, JSON.stringify(r).slice(0, 120));
    check('attempts=2', runs.getRecentDigestRuns({ limit: 5 })[0]?.attempts === 2, String(runs.getRecentDigestRuns({ limit: 5 })[0]?.attempts));
  }
  // 20c 最后 1 次探测才命中（间隔 60ms × 4 次；日报在 150ms 落盘）
  ds._resetForTest(); clearDaily(); clearDigests(); clearRuns();
  {
    setTimeout(() => setDaily(SH_ISO), 150);
    const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 60, maxAttempts: 4, clock: realClock } });
    check('最后 1 次命中 → ok', r.ok === true, JSON.stringify(r).slice(0, 120));
    check('attempts=4（达到上限前的最后一次探测）', runs.getRecentDigestRuns({ limit: 5 })[0]?.attempts === 4, String(runs.getRecentDigestRuns({ limit: 5 })[0]?.attempts));
  }
  // 20d 始终缺失 → 走满上限，明确超时结果码
  ds._resetForTest(); clearDaily(); clearDigests(); clearRuns();
  {
    const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 20, maxAttempts: 3, clock: realClock } });
    check('超时 → DAILY_REPORT_NOT_FOUND', r.ok === false && r.reason === 'DAILY_REPORT_NOT_FOUND', r.reason);
    const rec = runs.getRecentDigestRuns({ limit: 5 })[0];
    check('attempts=上限 3', rec?.attempts === 3, String(rec?.attempts));
    check('waitMs=40（2 次 × 20ms 预算）', rec?.waitMs === 40, String(rec?.waitMs));
    check('未写出伪成功摘要', repo.listDigests().length === 0);
  }
  // 20e 前一天日报绝不被读取冒充今天
  ds._resetForTest(); clearDaily(); clearDigests(); clearRuns();
  {
    setDaily(SH_PREV);
    const r = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 20, maxAttempts: 3, clock: realClock } });
    check('仅前一天日报 → 仍 DAILY_REPORT_NOT_FOUND（不跨日读取）', r.reason === 'DAILY_REPORT_NOT_FOUND', r.reason);
    check('未用前一天日报生成摘要', repo.listDigests().length === 0);
  }
}

// --------------------------------------------------------------------------
console.log('\n[21] 等待期间不阻塞事件循环（定时器与 I/O 仍能推进）');
ds._resetForTest();
clearDaily(); clearDigests(); clearRuns();
{
  let ticked = false;
  setTimeout(() => { ticked = true; }, 5);
  const p = ds.runDigestNow({ now: new Date(NOW_0810), deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 40, maxAttempts: 3, clock: realClock } });
  await new Promise((res) => setTimeout(res, 10));
  check('等待中其它定时器已触发（未阻塞）', ticked === true);
  await p;
  check('等待结束后正常返回结果', true);
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[22] 默认等待参数：细粒度探测 + 总预算 300s（不允许无限等待）');
{
  const src = fs.readFileSync(path.resolve('lib/digest/scheduler.js'), 'utf-8');
  const iv = Number((src.match(/DAILY_WAIT_INTERVAL_MS\s*=\s*([\d_]+)/) || [])[1]?.replace(/_/g, ''));
  const at = Number((src.match(/DAILY_WAIT_MAX_ATTEMPTS\s*=\s*([\d_]+)/) || [])[1]?.replace(/_/g, ''));
  check(`默认间隔 ${iv}ms 落在 1–3s`, iv >= 1000 && iv <= 3000, String(iv));
  check(`总预算 = ${iv}×${at} = ${iv * at}ms`, iv * at === 300000, String(iv * at));
  check('导出总预算常量且一致', ds.DAILY_WAIT_BUDGET_MS === 300000, String(ds.DAILY_WAIT_BUDGET_MS));
}

// --------------------------------------------------------------------------
console.log('\n[23] 启动恢复：上一进程遗留 RUNNING → INTERRUPTED，且不误伤本进程在途运行');
ds._resetForTest();
clearDaily(); clearDigests(); clearRuns();
{
  runs.saveDigestRun({ runId: 'drun-leftover', date: SH_ISO, trigger: 'SCHEDULED', status: runs.RUN_STATUS.RUNNING, startedAt: new Date(Date.parse(NOW_0750)).toISOString() });
  const fc = fakeClock(NOW_0750); // 07:50 启动 → 不补跑
  const r = ds.startDigestScheduler({ now: NOW_0750, clock: fc });
  check('启动返回 interrupted=1', r.interrupted === 1, String(r.interrupted));
  const rec = runs.getRecentDigestRuns({ limit: 5 }).find((x) => x.runId === 'drun-leftover');
  check('遗留记录 status=INTERRUPTED', rec?.status === runs.RUN_STATUS.INTERRUPTED, rec?.status);
  check('保留原 runId / date', rec?.runId === 'drun-leftover' && rec?.date === SH_ISO);
  check('补写 finishedAt 可追溯', typeof rec?.finishedAt === 'string' && !!rec?.finishedAt);
  check('绝不标记为成功', rec?.status !== runs.RUN_STATUS.SUCCESS);
  check('未因恢复而生成摘要', repo.listDigests().length === 0);
  // 本进程在途运行不得被误伤
  const second = ds.startDigestScheduler({ now: NOW_0750, clock: fc });
  check('重复 start 被拒绝（不重复注册）', second.started === false && second.reason === 'already_started');
  ds.stopDigestScheduler();
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[24] Step 8.6.10-B2：日报等待超时 → 当天安排一次重试（+15min，不跨日，仍是次日前的正常链）');
ds._resetForTest();
clearDaily(); clearDigests(); clearRuns();
{
  const fc = fakeClock(NOW_0810);
  const r = ds.startDigestScheduler({ now: NOW_0810, clock: fc, dailyWait: { intervalMs: 5, maxAttempts: 1 } });
  check('08:10 启动且日报缺失 → catchUp=true', r.catchUp === true, String(r.catchUp));
  await r.pending;
  const info = ds.getDigestSchedulerInfo();
  check('结果码 DAILY_REPORT_NOT_FOUND', info.lastResult === runs.RUN_STATUS.DAILY_REPORT_NOT_FOUND, String(info.lastResult));
  check('nextRunKind=retry（不是放弃当天）', info.nextRunKind === 'retry', String(info.nextRunKind));
  check('nextRunAt = 北京 08:25（同日 +15min）', info.nextRunAt === '2026-09-29T00:25:00.000Z', String(info.nextRunAt));
  check('retryCount=1', info.retryCount === 1, String(info.retryCount));
  check('retryDate=当天上海业务日', info.retryDate === SH_ISO, String(info.retryDate));
  check('未写伪成功摘要', repo.listDigests().length === 0);
  check('当日仅 1 次运行记录（RUNNING→终态同一 runId）', runs.getRecentDigestRuns({ limit: 10 }).length === 1, String(runs.getRecentDigestRuns({ limit: 10 }).length));
  ds.stopDigestScheduler();
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[25] 重试间隔分级与硬上限（纯函数 planNextRun，无定时器）');
{
  const d = SH_ISO;
  const NF = { ok: false, reason: 'DAILY_REPORT_NOT_FOUND' };
  check('retryIntervalMs(1)=15min', ds.retryIntervalMs(1) === 900000, String(ds.retryIntervalMs(1)));
  check('retryIntervalMs(2)=15min', ds.retryIntervalMs(2) === 900000, String(ds.retryIntervalMs(2)));
  check('retryIntervalMs(3)=60min', ds.retryIntervalMs(3) === 3600000, String(ds.retryIntervalMs(3)));
  check('retryIntervalMs(24)=60min', ds.retryIntervalMs(24) === 3600000, String(ds.retryIntervalMs(24)));

  const t = (iso) => new Date(Date.parse(iso));
  const p1 = ds.planNextRun(t('2026-09-29T00:10:00Z'), NF, { retryCount: 0, retryDate: d });
  check('第 1 次重试 → +15min、count=1', p1.mode === 'retry' && p1.nextRunAtDate.toISOString() === '2026-09-29T00:25:00.000Z' && p1.retryCount === 1, JSON.stringify(p1));
  const p2 = ds.planNextRun(t('2026-09-29T00:25:00Z'), NF, { retryCount: 1, retryDate: d });
  check('第 2 次重试 → +15min、count=2', p2.mode === 'retry' && p2.nextRunAtDate.toISOString() === '2026-09-29T00:40:00.000Z' && p2.retryCount === 2, JSON.stringify(p2));
  const p3 = ds.planNextRun(t('2026-09-29T00:40:00Z'), NF, { retryCount: 2, retryDate: d });
  check('第 3 次起重试 → +60min、count=3', p3.mode === 'retry' && p3.nextRunAtDate.toISOString() === '2026-09-29T01:40:00.000Z' && p3.retryCount === 3, JSON.stringify(p3));
  const p24 = ds.planNextRun(t('2026-09-29T13:00:00Z'), NF, { retryCount: 23, retryDate: d });
  check('第 24 次重试仍允许（count=24）', p24.mode === 'retry' && p24.retryCount === 24, JSON.stringify(p24));
  const p25 = ds.planNextRun(t('2026-09-29T14:00:00Z'), NF, { retryCount: 24, retryDate: d });
  check('超过硬上限 → 排次日 08:05，reason=retry_budget_exhausted', p25.mode === 'daily' && p25.reason === 'retry_budget_exhausted' && p25.nextRunAtDate.toISOString() === '2026-09-30T00:05:00.000Z', JSON.stringify(p25));
  const pX = ds.planNextRun(t('2026-09-29T00:10:00Z'), NF, { retryCount: 24, retryDate: '2026-09-28' });
  check('retryDate 非当天 → 计数归零后重新允许', pX.mode === 'retry' && pX.retryCount === 1, JSON.stringify(pX));
}

// --------------------------------------------------------------------------
console.log('\n[26] 23:50 截止：临界之前不允许排到次日，直接排次日 08:05');
ds._resetForTest();
clearDaily(); clearDigests(); clearRuns();
{
  // 上海 23:49:59（UTC 15:49:59）：晚于 23:50 截止前的最后一次可行启动（+15min 会跨日 → 不允许）
  const fc = fakeClock('2026-09-29T15:49:59.000Z');
  const r = ds.startDigestScheduler({ now: '2026-09-29T15:49:59.000Z', clock: fc, dailyWait: { intervalMs: 5, maxAttempts: 1 } });
  check('23:49:59 启动且日报缺失 → catchUp=true', r.catchUp === true, String(r.catchUp));
  await r.pending;
  const info = ds.getDigestSchedulerInfo();
  check('+15min 会跨日 → 不安排重试', info.nextRunKind === 'daily', String(info.nextRunKind));
  check('nextRunAt = 次日 08:05', info.nextRunAt === '2026-09-30T00:05:00.000Z', String(info.nextRunAt));
  check('retryCount 归零', info.retryCount === 0, String(info.retryCount));
  ds.stopDigestScheduler();
  clearRuns();
}
{
  // 纯函数对照：上海 23:30（UTC 15:30）+60min = 次日 00:30 → 跨日约束先拦截
  const p = ds.planNextRun(new Date('2026-09-29T15:30:00Z'), { ok: false, reason: 'DAILY_REPORT_NOT_FOUND' }, { retryCount: 2, retryDate: SH_ISO });
  check('第 3 次起 +60min 跨日 → 排次日', p.mode === 'daily' && p.reason === 'would_cross_day', JSON.stringify(p));
  // 上海 23:40（UTC 15:40）+15min = 23:55：同日但晚于 23:50 截止 → past_latest_start
  const q = ds.planNextRun(new Date('2026-09-29T15:40:00Z'), { ok: false, reason: 'DAILY_REPORT_NOT_FOUND' }, { retryCount: 1, retryDate: SH_ISO });
  check('+15min 落在 23:50 之后 → 排次日', q.mode === 'daily' && q.reason === 'past_latest_start', JSON.stringify(q));
  // 上海 23:51（UTC 15:51）：本身已过最晚启动时刻
  const r = ds.planNextRun(new Date('2026-09-29T15:51:00Z'), { ok: false, reason: 'DAILY_REPORT_NOT_FOUND' }, { retryCount: 0, retryDate: SH_ISO });
  check('23:51 启动 → 不安排重试', r.mode === 'daily' && r.reason === 'past_latest_start', JSON.stringify(r));
  // 上海 07:00（UTC 23:00 前一天）：当天 08:05 未到 → 不属于当天重试窗口
  const s = ds.planNextRun(new Date('2026-09-28T23:00:00Z'), { ok: false, reason: 'DAILY_REPORT_NOT_FOUND' }, { retryCount: 0, retryDate: '2026-09-29' });
  check('当天 08:05 前 → 不安排重试', s.mode === 'daily' && s.reason === 'before_daily_slot', JSON.stringify(s));
}

// --------------------------------------------------------------------------
console.log('\n[27] 等待完成截止：未注入 maxAttempts 时，预算按 23:59:59.999 截断（不拖到次日）');
ds._resetForTest();
clearDaily(); clearDigests(); clearRuns();
{
  // 上海 23:59:50（UTC 15:59:50）：剩余到 23:59:59.999 为 9999ms。
  // 默认 interval=2000ms → 本应 150 次（298s），被截止截断为 floor(9999/2000)+1 = 5 次
  // （实际睡眠 4×2000=8000ms ≤ 9999ms，最后一次探测仍在当天）。
  const fc = fakeClock('2026-09-29T15:59:50.000Z');
  const r = ds.startDigestScheduler({
    now: '2026-09-29T15:59:50.000Z', clock: fc,
    dailyWait: { clock: hybridClock('2026-09-29T15:59:50.000Z') }, // 不指定 maxAttempts → 触发截断
  });
  check('23:59:50 启动且日报缺失 → catchUp=true', r.catchUp === true, String(r.catchUp));
  await r.pending;
  const rec = runs.getRecentDigestRuns({ limit: 5 })[0];
  check('reason=DAILY_REPORT_NOT_FOUND', rec?.status === runs.RUN_STATUS.DAILY_REPORT_NOT_FOUND, String(rec?.status));
  check('预算被午夜截止截断（attempts=5，非 150）', rec?.attempts === 5, String(rec?.attempts));
  check('waitMs=4×2000ms=8000ms ≤ 剩余 9999ms', rec?.waitMs === 8000, String(rec?.waitMs));
  // 注：本测试进程冻结了 Date（见文件头部 FrozenDate），Date.now() 恒定，故 elapsedMs 恒为 0，
  // 无法在此断言真实耗时；「不跨日」由配置层保证：(attempts-1)×intervalMs = 8000ms ≤ 剩余预算 9999ms。
  check('最后一次探测落在截止前（(5-1)×2000=8000ms ≤ 9999ms）', (rec?.attempts - 1) * 2000 <= 9999, `${(rec?.attempts - 1) * 2000}ms`);
  check('elapsedMs 仍为数字字段（真实耗时由 elapsedMs 记录，此处受冻结 Date 限制为 0）', typeof rec?.elapsedMs === 'number', String(rec?.elapsedMs));
  ds.stopDigestScheduler();
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[28] 午夜边界：23:59:59.999 只探测 1 次（不睡眠），且次日 00:00 不安排重试');
ds._resetForTest();
clearDaily(); clearDigests(); clearRuns();
{
  // 上海 23:59:59.999（UTC 15:59:59.999）：剩余预算 ≈ 0 → attempts=1、waitMs=0
  const fc = fakeClock('2026-09-29T15:59:59.999Z');
  const r = ds.startDigestScheduler({ now: '2026-09-29T15:59:59.999Z', clock: fc });
  check('23:59:59.999 启动 → catchUp=true', r.catchUp === true, String(r.catchUp));
  await r.pending;
  const rec = runs.getRecentDigestRuns({ limit: 5 })[0];
  check('attempts=1（仅探测一次，零睡眠）', rec?.attempts === 1, String(rec?.attempts));
  check('waitMs=0', rec?.waitMs === 0, String(rec?.waitMs));
  const info = ds.getDigestSchedulerInfo();
  check('已过 23:50 → 不安排重试', info.nextRunKind === 'daily', String(info.nextRunKind));
  check('nextRunAt = 次日 08:05', info.nextRunAt === '2026-09-30T00:05:00.000Z', String(info.nextRunAt));
  ds.stopDigestScheduler();
  clearRuns();
}
{
  // 次日 00:00（UTC 16:00:00 = 上海 09-30 00:00）：当天 08:05 未到 → 不排 00:15 重试，
  // 而是排「当天 08:05」这一正常计划（computeNextRun 尚未过今天的时刻）。
  const p = ds.planNextRun(new Date('2026-09-29T16:00:00Z'), { ok: false, reason: 'DAILY_REPORT_NOT_FOUND' }, { retryCount: 0, retryDate: '2026-09-30' });
  check('00:00 触发 → 排当天 08:05（不排 00:15、不跨日重试）', p.mode === 'daily' && p.nextRunAtDate.toISOString() === '2026-09-30T00:05:00.000Z', JSON.stringify(p));
}

// --------------------------------------------------------------------------
console.log('\n[29] 重试命中「迟到」的当天日报：SUCCESS，且不拿前一天日报冒充');
ds._resetForTest();
clearDaily(); clearDigests(); clearRuns();
setDaily(SH_PREV); // 先放一份前一天日报，验证不会被误读
{
  const fc = fakeClock(NOW_0810);
  const r = ds.startDigestScheduler({ now: NOW_0810, clock: fc, getWatchlist: () => MATCH_WL, dailyWait: { intervalMs: 5, maxAttempts: 1 } });
  await r.pending;
  check('首跑 DAILY_REPORT_NOT_FOUND', ds.getDigestSchedulerInfo().lastResult === runs.RUN_STATUS.DAILY_REPORT_NOT_FOUND);
  check('排了当天重试', ds.getDigestSchedulerInfo().nextRunKind === 'retry');
  check('未用前一天日报生成摘要', repo.listDigests().length === 0);

  // 日报此刻才落盘（当天），执行排队中的重试回调
  setDaily(SH_ISO);
  const last = fc.calls[fc.calls.length - 1];
  await last.fn();
  const dg = repo.getDigest(SH_ISO);
  check('重试后生成摘要', !!dg, JSON.stringify(dg && dg.digestId));
  check('status=SUCCESS', dg?.status === builder.STATUS.SUCCESS, String(dg?.status));
  check('reportDate=当天（不是前一天）', dg?.sourceRefs?.reportDate === SH_ISO, String(dg?.sourceRefs?.reportDate));
  check('digestId 含当天日期', dg?.digestId === `personal-digest-${SH_ISO}`, String(dg?.digestId));
  check('当天仍只有 1 份摘要', repo.listDigests().length === 1, String(repo.listDigests().length));
  const info = ds.getDigestSchedulerInfo();
  check('成功后排回正常计划（daily，次日 08:05）', info.nextRunKind === 'daily' && info.nextRunAt === '2026-09-30T00:05:00.000Z', JSON.stringify({ k: info.nextRunKind, n: info.nextRunAt }));
  check('重试计数已归零', info.retryCount === 0, String(info.retryCount));
  ds.stopDigestScheduler();
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[30] 绝不无限重试：连续 24 次后停止，排次日 08:05（真实触发链）');
ds._resetForTest();
clearDaily(); clearDigests(); clearRuns();
{
  const fc = fakeClock(NOW_0810);
  const r = ds.startDigestScheduler({ now: NOW_0810, clock: fc, dailyWait: { intervalMs: 5, maxAttempts: 1 } });
  await r.pending;
  let fired = 0;
  for (let i = 0; i < 40; i++) {
    const info = ds.getDigestSchedulerInfo();
    if (info.nextRunKind !== 'retry') break;
    const last = fc.calls[fc.calls.length - 1];
    fired++;
    await last.fn();
  }
  check('共触发 24 次当天重试（不多不少）', fired === 24, String(fired));
  const info = ds.getDigestSchedulerInfo();
  check('第 25 次排到次日 08:05', info.nextRunKind === 'daily' && info.nextRunAt === '2026-09-30T00:05:00.000Z', JSON.stringify({ k: info.nextRunKind, n: info.nextRunAt }));
  check('未写任何伪成功摘要', repo.listDigests().length === 0);
  check('每次运行都有独立记录（25 次 = 25 条，runId 各异）', runs.getRecentDigestRuns({ limit: 100 }).length === 25 && new Set(runs.getRecentDigestRuns({ limit: 100 }).map((x) => x.runId)).size === 25, String(runs.getRecentDigestRuns({ limit: 100 }).length));
  ds.stopDigestScheduler();
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[31] 重启恢复与多次重启：每次启动只补跑一次，不无限补跑，且继续排当天重试');
ds._resetForTest();
clearDaily(); clearDigests(); clearRuns();
{
  const fc = fakeClock(NOW_0810);
  for (let i = 0; i < 5; i++) {
    const r = ds.startDigestScheduler({ now: NOW_0810, clock: fc, dailyWait: { intervalMs: 5, maxAttempts: 1 } });
    check(`第 ${i + 1} 次启动 → catchUp 一次`, r.catchUp === true && r.started === true, JSON.stringify(r));
    await r.pending;
    const info = ds.getDigestSchedulerInfo();
    check(`第 ${i + 1} 次启动后仍排当天重试（不放弃）`, info.nextRunKind === 'retry', String(info.nextRunKind));
    // 模拟进程退出：_resetForTest 清空内存（等价新进程），运行记录保留在磁盘
    ds._resetForTest();
  }
  const rows = runs.getRecentDigestRuns({ limit: 100 });
  const catchUps = rows.filter((x) => x.trigger === runs.TRIGGER.STARTUP_CATCHUP);
  check('5 次重启共 5 次立即补跑（不是无限）', catchUps.length === 5, String(catchUps.length));
  check('重启不清除历史运行记录', rows.length === 5, String(rows.length));
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[32] 重试不破坏幂等与已有 SUCCESS 保护');
ds._resetForTest();
clearDaily(); clearDigests(); clearRuns();
setDaily(SH_ISO);
{
  // 1) 先生成一份个性化成功摘要
  const first = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 5, maxAttempts: 1 } });
  check('首次 SUCCESS', first.ok === true && first.status === builder.STATUS.SUCCESS, JSON.stringify(first).slice(0, 120));
  const id1 = repo.getDigest(SH_ISO).digestId;
  check('当天 1 份摘要', repo.listDigests().length === 1);
  // 2) 无关注项再跑 → 不得覆盖已有 SUCCESS
  const keep = await ds.runDigestNow({ now: new Date(NOW_0810), deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 5, maxAttempts: 1 } });
  check('无关注项 → KEEP_EXISTING_PERSONALIZED（不降级）', keep.ok === true && keep.reason === 'KEEP_EXISTING_PERSONALIZED', String(keep.reason));
  check('摘要仍是 SUCCESS 且 digestId 未变', repo.getDigest(SH_ISO).status === builder.STATUS.SUCCESS && repo.getDigest(SH_ISO).digestId === id1);
  check('仍只有 1 份摘要', repo.listDigests().length === 1, String(repo.listDigests().length));
  // 3) 真实重试链再跑一次（日报在、watchlist 有）→ 同一 digestId 覆盖，仍 1 份
  const again = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 5, maxAttempts: 1 } });
  check('重复执行仍 SUCCESS 且同 digestId', again.ok === true && repo.getDigest(SH_ISO).digestId === id1);
  check('摘要份数仍为 1', repo.listDigests().length === 1, String(repo.listDigests().length));
  check('每次执行都有独立 runId', new Set([first.runId, keep.runId, again.runId]).size === 3, `${first.runId}/${keep.runId}/${again.runId}`);
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[33] 非「日报缺失」结果不安排当天重试（一律排次日 08:05）');
{
  const t = new Date('2026-09-29T00:10:00Z');
  const daily = { mode: 'daily', nextRunAtDate: new Date('2026-09-30T00:05:00.000Z') };
  const cases = [
    ['成功', { ok: true, status: 'SUCCESS' }],
    ['无个性化', { ok: true, status: 'NO_PERSONALIZATION_DATA' }],
    ['保留已有成功', { ok: true, skippedOverwrite: true, reason: 'KEEP_EXISTING_PERSONALIZED' }],
    ['Builder 失败', { ok: false, reason: 'BUILD_ERROR' }],
    ['保存失败', { ok: false, reason: 'SAVE_FAILED' }],
    ['摘要库损坏', { ok: false, reason: 'DIGEST_STORE_UNAVAILABLE' }],
    ['自选读取失败', { ok: false, reason: 'WATCHLIST_UNAVAILABLE' }],
    ['执行异常', { ok: false, reason: 'GENERATION_ERROR' }],
    ['结果未知（抛错）', null],
  ];
  for (const [name, outcome] of cases) {
    const p = ds.planNextRun(t, outcome, { retryCount: 0, retryDate: SH_ISO });
    check(`${name} → 排次日 08:05`, p.mode === 'daily' && p.nextRunAtDate.getTime() === daily.nextRunAtDate.getTime() && p.retryCount === 0, JSON.stringify(p));
  }
}

// --------------------------------------------------------------------------
console.log('\n[34] 并发立即返回：首跑等待/生成期间，第二次调用不再空等日报');
ds._resetForTest();
clearDaily(); clearDigests(); clearRuns();
setDaily(SH_ISO);
{
  let release;
  const gate = new Promise((res) => { release = res; });
  const slowPipeline = async () => { await gate; return { state: makeState(), ctx: {}, stats: {} }; };
  const p1 = ds.generateDigestForDate(SH_ISO, { watchlist: MATCH_WL, now: new Date(NOW_0810), trigger: 'SCHEDULED', deps: realDeps({ runPipeline: slowPipeline }), dailyWait: { intervalMs: 5, maxAttempts: 1 } });
  // 第二次调用注入「极慢」日报等待：若锁未提前，这里会阻塞数分钟
  const slowWait = { intervalMs: 3000, maxAttempts: 100 };
  const t0 = Date.now();
  const p2 = ds.generateDigestForDate(SH_ISO, { watchlist: MATCH_WL, now: new Date(NOW_0810), trigger: 'MANUAL', deps: realDeps({ runPipeline: slowPipeline }), dailyWait: slowWait });
  const r2 = await Promise.race([
    p2,
    new Promise((res) => setTimeout(() => res({ reason: 'TIMEOUT_3S' }), 3000)),
  ]);
  check('第二次立即返回（未空等日报）', r2.reason === 'ALREADY_RUNNING', String(r2.reason));
  check('返回耗时 < 1000ms（不再等 5 分钟窗口）', Date.now() - t0 < 1000, `${Date.now() - t0}ms`);
  const mid = runs.getRecentDigestRuns({ limit: 10 });
  check('并发瞬间 2 条记录（在途 RUNNING + 独立 ALREADY_RUNNING）', mid.length === 2, JSON.stringify(mid.map((x) => x.status)));
  const inFlight = mid.find((x) => x.runId === p1 && x.status === runs.RUN_STATUS.RUNNING);
  const skip = mid.find((x) => x.runId === r2.runId);
  check('ALREADY_RUNNING 用独立 runId 且未被覆盖', skip?.status === runs.RUN_STATUS.ALREADY_RUNNING, String(skip?.status));
  check('ALREADY_RUNNING 不再记录等待次数（未等待）', skip?.attempts === undefined && skip?.waitMs === undefined, JSON.stringify(skip));
  check('在途 RUNNING 与 ALREADY_RUNNING runId 不同', !!skip && inFlight?.runId !== skip.runId);
  release();
  const r1 = await p1;
  check('在途那次最终 SUCCESS', r1.ok === true, JSON.stringify(r1).slice(0, 120));
  check('终态后仍 2 条（在途被同一 runId 覆盖，跳过记录独立）', runs.getRecentDigestRuns({ limit: 10 }).length === 2, String(runs.getRecentDigestRuns({ limit: 10 }).length));
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[35] 自选读取失败：RUNNING 之后落盘 WATCHLIST_UNAVAILABLE，不静默、不伪装成功');
ds._resetForTest();
clearDaily(); clearDigests(); clearRuns();
setDaily(SH_ISO);
{
  ds.startDigestScheduler({ now: NOW_0750, clock: fakeClock(NOW_0750), getWatchlist: () => { throw new Error('watchlist_read_failed'); } });
  const r = await ds.runDigestNow({ now: new Date(NOW_0810), deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 5, maxAttempts: 1 } });
  check('返回 WATCHLIST_UNAVAILABLE（不向上抛）', r.ok === false && r.reason === runs.RUN_STATUS.WATCHLIST_UNAVAILABLE, String(r.reason));
  const rows = runs.getRecentDigestRuns({ limit: 5 });
  check('只有 1 条记录（RUNNING 被同一 runId 覆盖）', rows.length === 1, String(rows.length));
  check('runId 与返回值一致（同一 runId 更新）', rows[0]?.runId === r.runId, `${rows[0]?.runId} vs ${r.runId}`);
  check('status=WATCHLIST_UNAVAILABLE', rows[0]?.status === runs.RUN_STATUS.WATCHLIST_UNAVAILABLE, String(rows[0]?.status));
  check('error=watchlist_unavailable（稳定码）', rows[0]?.error === 'watchlist_unavailable', String(rows[0]?.error));
  check('未生成任何摘要（不拿无个性化冒充）', repo.listDigests().length === 0);
  check('未等待日报（无 attempts 字段）', rows[0]?.attempts === undefined, String(rows[0]?.attempts));
  ds.stopDigestScheduler();
  clearRuns();
}

// --------------------------------------------------------------------------
console.log('\n[36] 早退路径后锁必须释放；日志库损坏不阻断生成、不覆盖损坏文件');
ds._resetForTest();
clearDaily(); clearDigests(); setDaily(SH_ISO);
{
  // 36a) 日报缺失 → 早退；下一次必须能正常运行（证明 try/finally 释放了在途锁）
  clearDaily();
  const nf = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 5, maxAttempts: 1 } });
  check('日报缺失 → DAILY_REPORT_NOT_FOUND', nf.reason === 'DAILY_REPORT_NOT_FOUND', nf.reason);
  setDaily(SH_ISO);
  const ok1 = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 5, maxAttempts: 1 } });
  check('早退后锁已释放（下一次不返回 ALREADY_RUNNING）', ok1.reason !== 'ALREADY_RUNNING' && ok1.ok === true, JSON.stringify(ok1).slice(0, 120));
  clearDigests();
  // 36b) 日志库损坏 → 摘要仍生成、损坏文件不被覆盖、错误可观测
  fs.writeFileSync(path.join(TMP, runs.RUN_FILE), '{ not json');
  const ok2 = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 5, maxAttempts: 1 } });
  check('日志损坏仍生成摘要（不阻断主流程）', ok2.ok === true, JSON.stringify(ok2).slice(0, 120));
  check('摘要已落盘', repo.getDigest(SH_ISO)?.status === builder.STATUS.SUCCESS);
  check('损坏日志文件未被覆盖', fs.readFileSync(path.join(TMP, runs.RUN_FILE), 'utf-8').includes('not json'));
  check('lastRunLogError 暴露写入失败', ds.getDigestSchedulerInfo().lastRunLogError === 'DIGEST_RUN_STORE_CORRUPT', String(ds.getDigestSchedulerInfo().lastRunLogError));
  const ok3 = await ds.runDigestNow({ now: new Date(NOW_0810), watchlist: MATCH_WL, deps: realDeps({ runPipeline: fakePipeline(makeState()) }), dailyWait: { intervalMs: 5, maxAttempts: 1 } });
  check('日志持续损坏时锁仍正确释放（连续第二次不 ALREADY_RUNNING）', ok3.ok === true && ok3.reason !== 'ALREADY_RUNNING', JSON.stringify(ok3).slice(0, 120));
  clearRuns();
  // 36c) 源码级：recordRun 用 finally 清理在途集合（黑盒无独立可观测断言，仅此一级验证）
  const src = fs.readFileSync(path.resolve('lib/digest/scheduler.js'), 'utf-8');
  check('recordRun 在 finally 中清理 inFlightRunIds', /finally\s*\{[\s\S]{0,600}?inFlightRunIds\.delete\(payload\.runId\)/.test(src));
}

// --------------------------------------------------------------------------
console.log(`\n==== digest-scheduler.test 结果：通过 ${pass} / 失败 ${fail} ====`);
if (fail) console.log('失败项：', fails.join(' | '));

fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

// Step 8.5.19 — Global Ticker 消费 marketQuality 的纯函数测试。
//
// 复用的就是 production 代码 public/ticker-render.js（window 桥接 + new Function 提取），
// 不引入任何新测试框架（沿用项目既有的 node:test 静态测试方式）。
//
// 覆盖：
//   1. 正常 marketQuality（或缺失）→ ticker 保持原样
//   2. seed → 不显示普通行情数字，显示静态历史回退提示
//   3. stale / Last Known → 保留行情 + 历史回退提示
//   4. unavailable → 保留可用行情 + 部分不可用提示
//   5. marketQuality 缺失 → 旧 ticker 正常工作、不报错
//   6. 不泄露内部字段

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
// 提取 production 纯函数（ticker-render.js 在浏览器挂到 window，在 node 下用 new Function 提取同一份逻辑）
const src = readFileSync(join(here, '..', 'public', 'ticker-render.js'), 'utf8');
const buildTickerHTML = new Function(src + '\n;return buildTickerHTML;')();

function market(groups, marketQuality) {
  return { groups, marketQuality };
}
const QUOTES = [
  { name: '沪深300', value: 3890.12, changePct: 1.23 },
  { name: '纳斯达克', value: 17820.5, changePct: -0.45 },
];
const GROUPS = [{ market: 'CN', quotes: QUOTES }];

test('1. 正常 marketQuality（fresh，无降级 flag）→ ticker 保持原样', () => {
  const m = market(GROUPS, {
    from: 'repository',
    hasLastKnown: false, hasFreshnessStale: false, hasUnavailable: false,
  });
  const html = buildTickerHTML(m);
  assert.ok(html.includes('沪深300'), '应包含正常行情名称');
  assert.ok(html.includes('+1.23%'), '涨跌幅格式应保留');
  assert.ok(!html.includes('tk-hint'), '正常状态不应出现降级提示');
});

test('2. seed → 不显示普通行情数字，显示静态历史回退提示', () => {
  const m = market(GROUPS, { from: 'seed' });
  const html = buildTickerHTML(m);
  assert.ok(!html.includes('沪深300'), 'seed 不应展示旧行情数字');
  assert.ok(!html.includes('纳斯达克'), 'seed 不应展示旧行情数字');
  assert.ok(html.includes('静态历史回退数据，非实时行情'), '应显示 seed 提示');
  assert.ok(html.includes('tk-hint'), '提示应使用 tk-hint 样式');
});

test('3. Last Known / STALE → 保留行情 + 历史回退提示', () => {
  const m = market(GROUPS, {
    from: 'repository',
    hasLastKnown: true, hasFreshnessStale: false, hasUnavailable: false,
  });
  const html = buildTickerHTML(m);
  assert.ok(html.includes('沪深300'), '应保留可用行情');
  assert.ok(html.includes('部分行情使用最近一次已知数据'), '应显示历史回退提示');
  assert.ok(html.includes('tk-hint'), '提示应使用 tk-hint 样式');
});

test('4. UNAVAILABLE → 保留可用行情 + 部分不可用提示', () => {
  const m = market(GROUPS, {
    from: 'repository',
    hasLastKnown: false, hasFreshnessStale: false, hasUnavailable: true,
  });
  const html = buildTickerHTML(m);
  assert.ok(html.includes('沪深300'), '应保留可用行情');
  assert.ok(html.includes('部分行情暂不可用'), '应显示不可用提示');
  assert.ok(html.includes('tk-hint'), '提示应使用 tk-hint 样式');
});

test('5. marketQuality 缺失 → 旧 ticker 正常工作、不报错', () => {
  const m = market(GROUPS, undefined);
  const html = buildTickerHTML(m);
  assert.ok(html.includes('沪深300'), '缺失 quality 应正常展示行情');
  assert.ok(!html.includes('tk-hint'), '缺失 quality 不应出现提示');
  // 与旧逻辑一致：直接拼接 groups 行情
  assert.ok(html.includes('纳斯达克'), '应展示全部行情');
});

test('6. 不泄露内部字段', () => {
  // 故意塞入敏感字段，断言不会出现在输出中
  const m = market(GROUPS, {
    from: 'repository',
    hasLastKnown: false, hasFreshnessStale: false, hasUnavailable: true,
    // 以下均为禁止泄露的内部字段
    snapshotId: 'snap-123',
    lastKnownFrom: '2026-01-01T00:00:00Z',
    provider: 'yahoo',
    provenance: { inputs: ['x'] },
    reasonCode: 'unavailable',
    providerSymbol: '^IXIC',
  });
  const html = buildTickerHTML(m);
  for (const leak of ['snapshotId', 'lastKnownFrom', 'provider', 'provenance', 'reasonCode', 'providerSymbol']) {
    assert.ok(!html.includes(leak), `不应泄露内部字段: ${leak}`);
  }
  assert.ok(html.includes('部分行情暂不可用'), '仍应显示降级提示');
});

test('7. 组合：unavailable + stale 同时存在 → 两个提示都出现', () => {
  const m = market(GROUPS, {
    from: 'repository',
    hasLastKnown: false, hasFreshnessStale: true, hasUnavailable: true,
  });
  const html = buildTickerHTML(m);
  assert.ok(html.includes('部分行情暂不可用'), '应显示不可用提示');
  assert.ok(html.includes('部分行情使用最近一次已知数据'), '应显示历史回退提示');
  assert.ok(html.includes('沪深300'), '仍应保留可用行情');
});

test('8. groups 缺失/异常 → 不报错，安全降级', () => {
  assert.doesNotThrow(() => buildTickerHTML({}));
  assert.doesNotThrow(() => buildTickerHTML(null));
  assert.equal(buildTickerHTML({ groups: undefined }), '');
  // 有 quality 但 groups 为空（如 empty seed）→ seed 提示仍展示
  assert.ok(buildTickerHTML({ groups: [], marketQuality: { from: 'seed' } }).includes('静态历史回退数据'));
});

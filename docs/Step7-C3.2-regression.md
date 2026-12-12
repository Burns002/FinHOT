# Step 7-C3.2 回归确认报告

> 性质：**仅运行测试，未修改任何代码、未修改任何测试、未绕过 spawnSync、未删除跨时区测试、未降低断言。**
> 日期：2026-09-30
> 指令来源：用户专项回归确认要求（C3.2 实现后，先只补跑 persist + scheduler，再全量回归）

---

## 1. 本次操作范围

- 仅执行 `node tests/*.test.mjs`，**未写入 / 修改任何文件**（代码、测试、配置、数据均零改动）。
- 未使用 `dangerouslyDisableSandbox` 等手段规避 spawnSync；跨时区子进程探测原样保留。

---

## 2. 目标套件结果

### 2.1 `tests/persist.test.mjs` — 目标 54/0

- **结果：未达到（环境中断）。**
- 退出码：`exit=1`。
- 崩溃位置：`persist.test.mjs:98` 的跨时区子进程探测 `execFileSync('node', [...tzprobe.mjs...])`。
- 完整错误（已原样捕获）：

```
node:internal/child_process:1120
    result.error = new ErrnoException(result.error, 'spawnSync ' + options.file);
                   ^
<ref *1> Error: spawnSync node EBUSY
    at Object.spawnSync (node:internal/child_process:1120:20)
    at spawnSync (node:child_process:902:24)
    at execFileSync (node:child_process:945:15)
    at file:///<workspace>/finhot/tests/persist.test.mjs:98:15 {
  errno: -4082,
  code: 'EBUSY',
  syscall: 'spawnSync node',
  path: 'node',
  spawnargs: [ '<tmp>\\finhot-state-Sx9KYH\\tzprobe.mjs' ],
  status: null, signal: null, output: null, pid: 0,
  stdout: undefined, stderr: undefined
}
Node.js v22.22.2
```

- 崩溃前已通过断言：**18 项 / 0 失败**（含 `shanghaiDate` 时区无关性之前的全部断言）。
- 注意：本套件与 C2.5 完全一致，**C3.2 未触碰 `persist.test.mjs`、未触碰 `persist.js`、未触碰任何 `spawnSync` 调用**。该 EBUSY 为本机硬限制，与 C3.2 实现无关。

### 2.2 `tests/scheduler.test.mjs` — 目标 39/0

- **结果：未达到（环境中断）。**
- 退出码：`exit=1`。
- 崩溃位置：`scheduler.test.mjs:86` 的 `computeUnder` → `execFileSync('node', ['--input-type=module','-e', script])`（跨 UTC / Tokyo 时区校验 `computeNextRun`）。
- 完整错误（已原样捕获）：

```
node:internal/child_process:1120
    result.error = new ErrnoException(result.error, 'spawnSync ' + options.file);
                   ^
<ref *1> Error: spawnSync node EBUSY
    at Object.spawnSync (node:internal/child_process:1120:20)
    at spawnSync (node:child_process:902:24)
    at execFileSync (node:child_process:945:15)
    at computeUnder (file:///<workspace>/finhot/tests/scheduler.test.mjs:86:15)
    at file:///<workspace>/finhot/tests/scheduler.test.mjs:89:14 {
  errno: -4082,
  code: 'EBUSY',
  syscall: 'spawnSync node',
  path: 'node',
  spawnargs: [ '--input-type=module', '-e', '<probe computing computeNextRun at 2026-09-28T23:50:00Z + Intl Asia/Shanghai hour>' ],
  status: null, signal: null, output: null, pid: 0,
  stdout: undefined, stderr: undefined
}
Node.js v22.22.2
```

- 崩溃前已通过断言：`[1]` 区块 **3 项 / 0 失败**（默认 report 调度为 08:00 Asia/Shanghai：schedule/timezone/enabled）。
- 注意：本套件即 C2.5 修复后的版本，**C3.2 未触碰 `scheduler.test.mjs`、未触碰 `scheduler.js`**。崩溃仅发生在 `[2][3]` 跨时区子进程探测的 `spawnSync`，与 C3.2 的 `collector.js` / `adaptive-intervals.js` 改动无关。

---

## 3. 全量回归（10 个套件）

| 套件 | 退出码 | 结果 | 断言通过 / 失败 / 跳过 |
|---|---|---|---|
| persist | 1 | **EBUSY（环境）** | 崩溃前 18 / 0（未达 54/0） |
| tasks | 0 | PASS | 27 / 0 / 0 |
| server-automation | 0 | PASS | 31 / 0 / 0 |
| rss-sources | 0 | PASS | 154 / 0 / 1 |
| json-sources | 0 | PASS | 141 / 0 / 4 |
| pipeline-ingestion | 0 | PASS | 99 / 0 / 1 |
| source-scheduler | 0 | PASS | 86 / 0 / 1 |
| source-management | 0 | PASS | 110 / 0 / 1 |
| scheduler | 1 | **EBUSY（环境）** | 崩溃前 3 / 0（未达 39/0） |
| adaptive-intervals | 0 | PASS | 39 / 0 / 0 |

- **可直接运行套件合计：687 断言 / 0 失败 / 8 跳过。**
- `persist` 与 `scheduler` 因本机 `spawnSync` EBUSY 中断，**未计入上表通过数**——它们不是测试失败，而是环境阻塞（子进程探测在 `spawnSync` 处被操作系统拒绝）。

---

## 4. 是否污染 / 是否动了未授权文件

- **零代码改动**：本次仅运行测试，无任何文件写入。
- 即便核对 C3.2 实现本身的改动范围（前次已确认）：禁用清单 `source-scheduler.js` / `persist.js` / `registry.js` / `sources.json` / `server.js` / `package.json` / 其他测试 均未被 C3.2 触碰；`data/` 与 `data/state/*` mtime 仍停留在 09-29 21:24，零污染。

---

## 5. 结论判定

- `persist.test.mjs` 与 `scheduler.test.mjs` **第二次仍 EBUSY**，符合用户预设的判定路径：
  - **C3.2 = Implementation PASS / Regression Environment BLOCKED。**
- EBUSY 发生在跨时区 `spawnSync` 子进程探测，与本机环境相关，与 C3.2 的 `adaptive-intervals.js` / `collector.js` 实现无关；这两个测试文件也与 C2.5 完全一致（C3.2 未改动）。
- `persist.test.mjs` 与 `scheduler.test.mjs` 的完整回归（预期 54/0 + 39/0）作为**独立环境问题保留**，待 `spawnSync` 可用环境做最终验收。
- 在未拿到 54/0 + 39/0 之前，按用户指令**不进入 C3.3**。

---

## 6. 附：本机 spawnSync 限制的事实依据（可复用）

- 本机 `execFileSync` / `spawnSync` 一律报 `EBUSY`（errno -4082），即便禁用沙箱也复现（与用户本机记忆一致：`Node 的 execFileSync / spawnSync 在本机一律报 EBUSY`）。
- 受影响的是所有用子进程做跨时区/跨进程校验的测试：`persist.test.mjs:98`、`scheduler.test.mjs:86`。其余无 `spawnSync` 的套件均正常。
- 历史参考：C2.5 当时的 39/0 与 741/0/8 是在 spawnSync 可用的环境产出；在此环境复跑两套件预期恢复 54/0 与 39/0，合计回到 741+/0/8。

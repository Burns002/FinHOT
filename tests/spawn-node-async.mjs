// tests/spawn-node-async.mjs — Step 8.5.20 统一异步子进程封装
//
// 本机环境下 execFileSync / spawnSync 一律返回 EBUSY（errno -4082），而异步 spawn 正常工作。
// 此封装提供与 `execFileSync('node', args, { encoding: 'utf8' })` 等价的异步版本：
//   - 返回 stdout 字符串（utf8）
//   - 子进程非零退出时抛出（携带 status / stderr），与 spawnSync 的 throw 语义一致
//   - 不新增任何依赖、不改变调用方测试语义
//
// 使用 process.execPath 直接复用当前 node 可执行文件，避免 PATH 解析差异。

import { spawn } from 'node:child_process';

export function runNode(args, opts = {}) {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => reject(err));
    child.on('close', (code, signal) => {
      if (code === 0) { resolve(stdout); return; }
      const e = new Error(
        `node ${args.join(' ')} 退出码 ${code}${signal ? ` (signal ${signal})` : ''}\n${stderr}`
      );
      e.status = code;
      e.signal = signal;
      e.stderr = stderr;
      reject(e);
    });
  });
}

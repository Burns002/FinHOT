// 轻量 .env 加载器（零依赖）：仅在变量未在 process.env 设置时注入，
// 保持命令行环境变量优先。文件缺失时静默跳过。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ENV_PATH = path.resolve(__dirname, '..', '.env');

export function loadDotEnv(envPath = DEFAULT_ENV_PATH) {
  if (!fs.existsSync(envPath)) return { loaded: false, path: envPath, count: 0 };
  const raw = fs.readFileSync(envPath, 'utf-8');
  const parsed = parseEnv(raw);
  let count = 0;
  for (const [k, v] of Object.entries(parsed)) {
    if (process.env[k] === undefined) {
      process.env[k] = v;
      count++;
    }
  }
  return { loaded: true, path: envPath, count };
}

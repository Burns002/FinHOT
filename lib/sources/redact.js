// ============================================================================
// Secret 脱敏（Step 7-C1）
//
// 目的：任何对外返回的 source definition（含 config）都不得携带凭证。
// 覆盖：headers.Authorization / apiKey / accessToken / token / secret / cookie /
//       Bearer|Basic 前缀字符串值。
// 原则：**按 key 名 + 按值形态双重判断**，避免只看 key 名漏掉自定义字段名，
//       也避免只看值把正常长文本误判为凭证。
// ============================================================================

// key 名归一化后命中的敏感词（去 -_ 空格并小写）
const SENSITIVE_KEYS = new Set([
  'authorization', 'proxyauthorization', 'wwwauthenticate',
  'apikey', 'apiaccesskey', 'accesskeyid', 'accesskeysecret',
  'accesstoken', 'refreshtoken', 'idtoken', 'token', 'githubtoken', 'ghp', 'ghs',
  'secret', 'clientsecret', 'appsecret', 'privatekey', 'sessionkey', 'sessionid',
  'password', 'passwd', 'pwd',
  'cookie', 'setcookie', 'auth', 'credential', 'credentials',
]);

// 命中方式：① 归一化后精确命中集合；② 归一化后【包含】高危词根。
// ② 用于覆盖 X-Api-Key / x_api_key / access-token 这类带厂商前缀的自定义头名。
const KEY_ROOTS = ['authorization', 'apikey', 'accesstoken', 'refreshtoken', 'token', 'secret', 'password', 'passwd', 'cookie', 'credential', 'privatekey'];

export function isSensitiveKey(key) {
  const norm = String(key).toLowerCase().replace(/[-_\s.]/g, '');
  if (SENSITIVE_KEYS.has(norm)) return true;
  return KEY_ROOTS.some((root) => norm.includes(root));
}

// 值形态：Bearer / Basic / Token 前缀；或 gh*/sk- 等典型 token 前缀
const VALUE_PATTERNS = [
  /^(bearer|basic|token|jwt)\s+\S+/i,
  /^(gh[pousr]_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})$/,
];

export function looksLikeSecretValue(v) {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  return VALUE_PATTERNS.some((re) => re.test(s));
}

export const REDACTED = '<redacted>';

/** 深拷贝 + 脱敏；非对象原样返回。数组逐项处理。 */
export function redactSecrets(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (typeof value !== 'object') {
    return looksLikeSecretValue(value) ? REDACTED : value;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (isSensitiveKey(k)) { out[k] = REDACTED; continue; }
    out[k] = redactSecrets(v);
  }
  return out;
}

/**
 * 子进程环境变量：默认继承系统环境，剔除密钥/令牌类变量（含各类 *_KEY、*_TOKEN 与传入配置的 apiKeyEnv）及 TY_/QH_ 私有变量，
 * 既保留 HTTP(S)_PROXY、JAVA_HOME 等开发工具变量，也防止子进程读取主进程密钥。
 */
const SECRET_KEY_RE = /(?:API_?KEY|ACCESS_KEY|PRIVATE_?KEY|AUTH_COOKIE|(?:^|_)KEY(?:$|_)|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i
const PRIVATE_PREFIX_RE = /^(?:TY|QH)_/i

export function safeChildEnv(extra = {}, secretEnvNames = []) {
  const names = new Set((Array.isArray(secretEnvNames) ? secretEnvNames : [secretEnvNames])
    .map((x) => String(x || '').trim().toLowerCase()).filter(Boolean))
  const out = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== 'string') continue
    if (PRIVATE_PREFIX_RE.test(k) || SECRET_KEY_RE.test(k) || names.has(k.toLowerCase())) continue
    out[k] = v
  }
  for (const [k, v] of Object.entries(extra || {})) {
    if (typeof v === 'string' && !/\0/.test(v)) out[k] = v
  }
  return out
}

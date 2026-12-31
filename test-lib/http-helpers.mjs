import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const rawFetch = globalThis.fetch.bind(globalThis)

function tokenOf() {
  const dirs = [process.env.TY_DATA_DIR, join(process.cwd(), 'data')].filter(Boolean)
  for (const dir of dirs) {
    try {
      const t = readFileSync(join(dir, '.session-token'), 'utf8').trim()
      if (t) return t
    } catch { /* 尝试下一个目录 */ }
  }
  return ''
}

if (!globalThis.__tyTestFetchPatched) {
  globalThis.__tyTestFetchPatched = true
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input)
    if (/^http:\/\/(?:127\.0\.0\.1|localhost):/i.test(url)) {
      const headers = new Headers(init.headers || (input && input.headers) || undefined)
      if (!headers.has('authorization')) {
        const token = tokenOf()
        if (token) headers.set('authorization', `Bearer ${token}`)
      }
      const method = String(init.method || (input && input.method) || 'GET').toUpperCase()
      if (method !== 'GET' && method !== 'HEAD' && !headers.has('content-type')) headers.set('content-type', 'application/json')
      init = { ...init, headers }
    }
    return rawFetch(input, init)
  }
}

/**
 * 工作循环失败守卫：识别工具执行失败，同一失败（同工具、同错误类型/错误文本，即使参数改过）
 * 连续出现达到上限（默认 3 次）时，通知主循环停止任务并询问用户，避免无限换参数重试。
 */
export const SAME_FAILURE_LIMIT = 3

function normalizeFailure(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[a-z]:[\\/][^\s"'<>|]+/gi, '<path>')
    .replace(/\b\d+(?:\.\d+)?\b/g, '#')
    .replace(/[0-9a-f]{8,}/g, '<hex>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180)
}

function clip(text, max = 600) {
  const s = String(text || '').replace(/\r/g, '').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

const SOFT_RE = /^(?:写入被拒绝|查看被拒绝|删除被拒绝|永久删除被拒绝|已拒绝|权限不足)/

function extractShellError(text) {
  const raw = String(text || '').replace(/\r/g, '')
  const idx = raw.indexOf('\n输出：')
  const header = idx >= 0 ? raw.slice(0, idx) : raw
  if (!/^成功：否\s*$/m.test(header)) return ''
  const out = idx >= 0 ? raw.slice(idx + '\n输出：'.length).trim() : raw
  const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  const meaningful = lines.find((l) => !/^(退出码|成功|工作目录|用时|状态|输出)[:：]/.test(l)) || lines[0] || '命令执行失败'
  return meaningful
}

/** 判断一次工具结果是否属于失败，并给出稳定的失败签名与可读说明。 */
export function detectToolFailure(name, resultText, argErr = '') {
  const tool = String(name || 'unknown')
  let detail = String(argErr ? `工具参数不是合法 JSON：${argErr}` : resultText || '').trim()
  let kind = ''
  if (argErr) {
    kind = '工具参数不是合法 JSON'
  } else if (tool === 'run_powershell') {
    const shellErr = extractShellError(detail)
    if (shellErr) { kind = 'PowerShell 执行失败'; detail = shellErr }
  } else if (tool === 'dispatch_task' && detail.includes('【子任务回执】') && /-\s*状态：未完成/.test(detail)) {
    kind = '子任务未完成'
    const bodyIdx = detail.indexOf('——子领域交付内容——')
    detail = bodyIdx >= 0 ? detail.slice(bodyIdx + '——子领域交付内容——'.length).trim() : detail
  }
  if (!kind) {
    const m = detail.match(/^(?:尚未获得用户确认|工具执行出错|电脑操控失败|网页抓取失败|网络搜索失败|读取失败|写入被拒绝|删除失败|彻底删除失败|移入回收站失败|删除被拒绝|永久删除被拒绝|执行失败|创建自定义工具失败|自定义工具 .* 执行失败|派单失败|文件过大|目录不存在|文件不存在|路径不存在|路径不合法|权限不足|未知工具|子领域只能使用|已拒绝)[^\n]*/)
    if (!m) return null
    kind = m[0].split(/[：:，,（(]/)[0].trim() || '工具执行失败'
  }
  const soft = SOFT_RE.test(detail) || /^(?:权限不足|写入被拒绝|查看被拒绝|删除被拒绝|永久删除被拒绝|已拒绝)/.test(kind)
  const signature = soft ? `${tool}|${kind}|<soft>` : `${tool}|${kind}|${normalizeFailure(detail)}`
  return { signature, label: `${tool} · ${kind}`, detail: clip(detail, 340), soft }
}

export function createFailureGuard(limit = SAME_FAILURE_LIMIT) {
  const counts = new Map()
  let last = null
  let lastBatchKey = ''
  let batchSeen = new Map()
  return {
    limit,
    record(name, resultText, argErr = '', opts = {}) {
      const tool = String(name || 'unknown')
      const hit = detectToolFailure(name, resultText, argErr)
      if (!hit) {
        // 只有原失败工具自己成功执行，才清掉该工具的失败计数；无关工具成功不再清零
        for (const key of [...counts.keys()]) {
          if (key.startsWith(tool + '|')) counts.delete(key)
        }
        return null
      }
      const batchKey = String(opts && opts.batchKey || '')
      if (batchKey && batchKey !== lastBatchKey) {
        lastBatchKey = batchKey
        batchSeen = new Map()
      }
      if (batchKey && batchSeen.has(hit.signature)) return batchSeen.get(hit.signature)
      const count = (counts.get(hit.signature) || 0) + 1
      counts.set(hit.signature, count)
      const entry = { ...hit, count, limit, reached: count >= limit }
      last = entry
      if (batchKey) batchSeen.set(hit.signature, entry)
      return entry
    },
    reset() { counts.clear(); last = null; lastBatchKey = ''; batchSeen = new Map() },
    get last() { return last },
  }
}

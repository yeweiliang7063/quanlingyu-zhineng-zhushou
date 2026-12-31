/**
 * 工作循环步数不设上限：由任务真正完成、用户停止或失败守卫（同一失败连续 3 次）结束，
 * 不按轮次/步数硬停或提前收尾；连续 60 步没有新交付时只注入软提醒，不 return。
 */
export const STEP_LIMIT_RULE_TEXT =
  '步骤不设上限，持续做到真正完成或按规则停下；不要因为轮次或步数主动收尾，只有任务真正完成、用户停止或触发同一失败 3 次守卫时结束。'

export const NO_PROGRESS_STEP_LIMIT = 60

/** 连续无新交付达到 60 的整数倍时返回一条汇报提醒；不停止任务。 */
export function noProgressReminder(streak) {
  const n = Number(streak)
  if (!Number.isInteger(n) || n <= 0 || n % NO_PROGRESS_STEP_LIMIT !== 0) return ''
  return `【系统提醒】已连续 ${n} 步没有产生新的交付物或关键进展（如反复搜索、重复读目录）。请不要继续同样的空转操作：先停下检查当前方法，必要时换策略；同时向用户简要汇报已完成内容、当前卡点与下一步建议，再继续任务。`
}

const PROGRESS_TOOL_RE = {
  write_file: /^已(?:写入|追加)：/,
  delete_file: /^(?:已彻底删除|已移入回收站)/,
  dispatch_task: /状态：完成/,
}

/** 判断一次工具调用结果是否算“新交付/关键进展”，用于连续 60 步无进展软提醒。 */
export function isProgressToolResult(name, resultText, args = {}) {
  const text = String(resultText || '')
  if (!text) return false
  if (name === 'write_file') return !/^写入被拒绝|^工具执行出错/.test(text) && PROGRESS_TOOL_RE.write_file.test(text)
  if (name === 'delete_file') return !/失败|拒绝/.test(text) && PROGRESS_TOOL_RE.delete_file.test(text)
  if (name === 'dispatch_task') return PROGRESS_TOOL_RE.dispatch_task.test(text) && !/-\s*状态：未完成/.test(text)
  if (name === 'tool_manager') {
    const action = String(args?.action || '').trim().toLowerCase()
    if (!['create', 'delete', 'report_bug', 'fix_bug', 'run_tests'].includes(action)) return false
    return !/失败|被拒绝|未通过|保持 open/.test(text)
  }
  return false
}

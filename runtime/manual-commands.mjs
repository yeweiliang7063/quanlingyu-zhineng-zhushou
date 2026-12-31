/**
 * 聊天框手动维护命令：不经过模型，直接执行上下文压缩或临时垃圾清理。
 * 只识别明确的短命令，避免把普通自然语言误当成命令。
 */
const COMPACT_COMMANDS = new Set(['/compact', '/compress', '/压缩上下文', '压缩上下文', '压缩会话', '/压缩会话'])
const CLEANUP_COMMANDS = new Set(['/clean', '/cleanup', '/clean-temp', '清理临时垃圾', '/清理临时垃圾', '清理临时文件', '/清理临时文件', '清理临时', '/清理临时'])

export function parseManualCommand(text) {
  const raw = String(text || '').trim().replace(/[。.!！]+$/g, '').trim()
  if (!raw) return null
  const key = raw.toLowerCase().replace(/\s+/g, ' ')
  if (COMPACT_COMMANDS.has(key)) return { name: 'compact', command: raw }
  if (CLEANUP_COMMANDS.has(key)) return { name: 'cleanup', command: raw }
  return null
}

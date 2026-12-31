/**
 * 子领域注册表：扫描 builtin/domains/<id>/domain.json + SKILL.md。
 * 每个领域 = 一个主从模式下的「子领域专员」，由主助手通过 dispatch_task 派单调用。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DOMAINS_DIR } from './paths.mjs'

const stripFrontmatter = (text) => String(text || '').replace(/^---[\s\S]*?\n---[ \t]*\n/, '').trim()

let dirCache = { at: 0, list: [] }
const skillCache = new Map() // file -> { mtime, text }

/** 列出全部子领域（按 domain.json 里的 order 排序）。 */
export function listDomains() {
  const now = Date.now()
  if (dirCache.list.length && now - dirCache.at < 5000) return dirCache.list
  const out = []
  let names = []
  try { names = readdirSync(DOMAINS_DIR) } catch { /* 目录缺失按空处理 */ }
  for (const name of names) {
    const dir = join(DOMAINS_DIR, name)
    const metaFile = join(dir, 'domain.json')
    const skillFile = join(dir, 'SKILL.md')
    const presetFile = join(dir, 'preset.md')
    const toolRunner = join(dir, 'tools', 'run.mjs')
    const hasRunner = existsSync(toolRunner)
    if (!existsSync(metaFile)) continue
    try {
      const meta = JSON.parse(readFileSync(metaFile, 'utf8'))
      const id = String(meta.id || name).trim()
      if (!id) continue
      const tools = []
      const seenTools = new Set()
      if (hasRunner && Array.isArray(meta.tools)) {
        for (const t of meta.tools) {
          const tname = String(t?.name || '').trim()
          if (!/^[a-z][a-z0-9_]{2,47}$/.test(tname) || seenTools.has(tname)) continue
          if (typeof t?.description !== 'string' || t.description.trim().length < 4) continue
          seenTools.add(tname)
          tools.push({
            name: tname,
            description: t.description.trim(),
            writes: t.writes === true,
            parameters: t.parameters && typeof t.parameters === 'object' && !Array.isArray(t.parameters)
              ? { type: 'object', ...t.parameters } : { type: 'object', properties: {} },
          })
        }
      }
      out.push({
        id,
        name: String(meta.name || id).trim(),
        brief: String(meta.brief || '').trim(),
        skillName: String(meta.skillName || `${String(meta.name || id).trim()}专属技能`).trim(),
        skillDesc: String(meta.skillDesc || '').trim(),
        keywords: Array.isArray(meta.keywords) ? meta.keywords.map(String) : [],
        subFields: Array.isArray(meta.subFields) ? meta.subFields.map(String).filter(Boolean) : [],
        aliases: Array.isArray(meta.aliases) ? meta.aliases.map(String) : [],
        order: Number.isFinite(Number(meta.order)) ? Number(meta.order) : 99,
        skillFile,
        hasSkill: existsSync(skillFile),
        presetFile,
        hasPreset: existsSync(presetFile),
        tools,
        toolRunner: hasRunner ? toolRunner : '',
      })
    } catch { /* 单个坏领域跳过 */ }
  }
  out.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  dirCache = { at: now, list: out }
  return out
}

/** 读取领域技能正文（按文件 mtime 缓存，改完 SKILL.md 自动生效）。 */
function readCached(file) {
  try {
    const mtime = statSync(file).mtimeMs
    const hit = skillCache.get(file)
    if (hit && hit.mtime === mtime) return hit.text
    const text = stripFrontmatter(readFileSync(file, 'utf8'))
    skillCache.set(file, { mtime, text })
    return text
  } catch {
    return ''
  }
}

export function loadDomainSkill(file) {
  return readCached(file)
}

/** 读取该子助手独立预设正文（缺省回退技能正文）。 */
export function loadDomainPreset(domain) {
  if (domain && domain.hasPreset) {
    const text = readCached(domain.presetFile)
    if (text) return text
  }
  return domain && domain.hasSkill ? readCached(domain.skillFile) : ''
}

// 历史别名键到一级大类专家 id 的映射
export const LEGACY_DOMAIN_MAP = {
  general: 'office', govdoc: 'office', writing: 'office', life: 'office', design: 'office', research: 'office', hr: 'office',
  marketing: 'office', data: 'office', finance: 'office', legal: 'office', edu: 'office',
  code: 'tech', engineering: 'tech',
}

/** 按 id / 一级大类名 / 二级领域名 / 别名解析领域；旧写法经 LEGACY_DOMAIN_MAP 归口到一级大类专家。 */
export function resolveDomain(key) {
  const raw = String(key || '').trim()
  if (!raw) return null
  let low = raw.toLowerCase()
  if (LEGACY_DOMAIN_MAP[low]) low = LEGACY_DOMAIN_MAP[low]
  const all = listDomains()
  const norm = (s) => String(s || '').trim().toLowerCase()
  let hit = all.find((d) => norm(d.id) === low || norm(d.name) === low || d.aliases.some((a) => norm(a) === low) || (d.subFields || []).some((s) => norm(s) === low))
  if (!hit) hit = all.find((d) => norm(d.name).includes(low) || low.includes(norm(d.name)) || d.aliases.some((a) => norm(a).includes(low) || low.includes(norm(a))) || norm(d.id) === low.replace(/[-_\s]/g, ''))
  if (!hit) return null
  return { ...hit, skill: hit.hasSkill ? loadDomainSkill(hit.skillFile) : '', preset: loadDomainPreset(hit) }
}

/** 未内置领域兜底：动态构造专项通用子助手（不进入内置领域目录，不进专属子进程工具，复用全部通用工具）。 */
export function createDynamicDomain(key) {
  const cleanName = String(key || '').replace(/[\u0000-\u001f\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 32) || '专项事务'
  let hash = 2166136261
  for (let i = 0; i < cleanName.length; i += 1) { hash ^= cleanName.charCodeAt(i); hash = Math.imul(hash, 16777619) }
  const id = `custom-${(hash >>> 0).toString(16).padStart(8, '0')}`
  const preset = `# ${cleanName}专项专员预设

你是「全领域智能助手」针对本次派单动态组建的「${cleanName}」专项专员，负责把 ${cleanName} 领域的专业问题真正办成，而不是只给空泛建议。你只处理本领域范围内的专业子任务，不推诿、不因为不在预设清单而拒绝。

## 工作方法
- 先核实再下结论：涉及专业参数、政策法规、价格行情、技术规格等不确定事实时，优先用 web_search 与 web_fetch 查权威来源核实，写明出处链接。
- 直接动手交成果：综合使用通用工具（read_file/write_file/run_powershell/computer）与共享 Office/日历工具——office_word_create 出正式 Word、office_excel_create 出带数值/公式的 Excel、office_ppt_create 出 16:9 PPT、calendar_ics_create 出可导入日历的 .ics；需要图表或海报图片时可手写 SVG 并用本机 Edge headless 渲染为 PNG，并按本机实际环境如实交付。
- 专业底线：健康、法律、财税或人身安全相关建议，给足实用信息与操作步骤的同时注明关键风险与正规核验渠道；不写违法或伤害性内容。

## 质量标准
- 结论先行、依据具体、步骤可执行，杜绝套话与 AI 腔；中文表达自然，术语必要时用一句话解释。
- 所有交付文件必须真实写入工作区（优先 输出/ 目录）并核对大小，严禁口头声称已生成不存在的文件。

## 回报要求
- 按「核心结论与方案 → 依据与信源链接 → 已交付文件绝对路径（如有）→ 风险边界与待确认事项」结构回报给主助手。`
  return {
    id, name: cleanName, brief: `${cleanName}专项任务（动态专项专员）`,
    skillName: `${cleanName}专项要求`, skillDesc: '', keywords: [cleanName], subFields: [], aliases: [], order: 99,
    skillFile: '', hasSkill: false, presetFile: '', hasPreset: true,
    tools: [], toolRunner: '', skill: '', preset, isDynamic: true,
  }
}

/** 注入主助手提示词的领域目录文本（9 个一级大类专家 + 各自二级领域标签）。 */
export function domainCatalogText() {
  const all = listDomains()
  if (!all.length) return '（暂无可用子领域：builtin/domains 目录为空）'
  return all.map((d) => `- ${d.id}（${d.name}）：${String(d.brief || '').replace(/[。；\s]+$/, '')}${d.subFields?.length ? `；二级领域：${d.subFields.join('、')}` : ''}；专属技能：${d.skillName}；专属工具：${d.tools?.length ? d.tools.map((t) => t.name).join('、') : '本大类无独占脚本工具，直接使用共享 Office/日历与通用工具'}`).join('\n')
}
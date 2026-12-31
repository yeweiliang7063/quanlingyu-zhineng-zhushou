/** 自适应工具加载：核心工具常驻 schema，非核心工具按任务相关性预载，其余通过 load_tools 按需拉入。
 * 本地执行层能力不受 schema 裁剪影响：即使模型直接调用未预载工具名，也会照常执行并自动加入下一轮 schema。
 */
export const LOAD_TOOLS_NAME = 'load_tools'

export const LOAD_TOOLS_SCHEMA = {
  type: 'function',
  function: {
    name: LOAD_TOOLS_NAME,
    description:
      '按需加载未展开的工具 schema（节省上下文）。当前只常驻核心工具与按任务匹配的部分工具；当你需要调用目录中其他工具（如 office_*、日历、电脑操控 computer、自定义工具等）时，传 names 指定工具名或 keyword 指定用途关键词加载，下一轮起即可直接调用。',
    parameters: {
      type: 'object',
      properties: {
        names: { type: 'array', items: { type: 'string' }, description: '要加载的精确工具名数组，如 ["office_word_create"]' },
        keyword: { type: 'string', description: '按用途关键词批量加载匹配工具，如「海报」「PDF」「日程」「去AI味」' },
      },
    },
  },
}

const SKIP_TOKENS = new Set(['office', 'govdoc', 'copy', 'life', 'code', 'legal', 'data', 'finance', 'hr', 'design', 'marketing', 'edu', 'engineering', 'research', 'create', 'read', 'write', 'file', 'files', 'check', 'scan', 'audit', 'calc', 'export', 'render', 'apply', 'summary', 'tool', 'tools'])

const CN_TRIGGERS = {
  word: ['word', 'docx', '文档', '报告', '合同'], excel: ['excel', 'xlsx', '表格', '工作簿', '报表', '预算表'],
  sheet: ['sheet', '工作表'], ppt: ['ppt', 'pptx', '幻灯片', '演示文稿', '汇报'], convert: ['pdf', '格式转换', '转pdf', '导出pdf'],
  calendar: ['日历', '日程', '会议', '提醒'], ics: ['ics', '日历', '日程'],
  redhead: ['红头', '公文', '通知', '发文'], govdoc: ['公文', '红头', '请示', '批复', '函', '通告', '通知', '文种', '机关'], type: ['文种'], format: ['格式', '排版', '格式检查'],
  deai: ['去ai味', 'ai味', '降ai', 'ai 味', '人味', '洗稿'], copy: ['文案', '软文', '推文', '稿件', '宣传语'], title: ['标题'], text: ['文案', '文本审查', '违禁词'],
  clause: ['条款', '合同', '合同审查'], legal: ['法律', '合同', '法务', '法规'], revision: ['修订对照', '合同修订', '修订', '谈判修改'],
  pivot: ['透视', '分组汇总', '聚合'], profile: ['数据画像', '概览', '统计csv'], chart: ['图表', '柱状图', '折线图', '饼图', '趋势图', '画图'],
  poster: ['海报', '封面图', '宣传图', 'banner', '主视觉', '小红书图'], palette: ['配色', '色板', '色调'], contrast: ['对比度', '可读性', 'wcag'], color: ['颜色', '配色'],
  exam: ['试卷', '考试', '试题', '出题', '考卷', '卷子'], blueprint: ['双向细目', '命题蓝图', '组卷'], rubric: ['评分量规', '量规', '打分标准'],
  loan: ['贷款', '房贷', '还款', '月供', '等额本息', '等额本金'], finance: ['财务', '财报'], ratio: ['比率', '偿债', '毛利率', '净利率'], npv: ['npv', '净现值', 'irr', '现金流', '回收期'],
  cashflow: ['现金流'], payroll: ['工资', '薪酬', '薪资', '个税', '社保', '公积金'], jd: ['招聘', 'jd', '岗位描述', '职位描述'], hr: ['人事', '招聘', '候选人', '简历'],
  weighted: ['加权评分', '权重评分', '候选人排名'], marketing: ['营销', '推广方案', '活动策划', '促销', '市场方案'], funnel: ['漏斗', '转化率', '获客成本'],
  compliance: ['极限词', '违禁词', '广告法合规', '绝对化用语'], code: ['代码', '编程', '源码'], syntax: ['语法检查', '语法错误'], symbol: ['函数名', '类名', '符号定义', '查找定义'], replace: ['批量替换', '跨文件替换', '批量改名'],
  diff: ['diff', '补丁', 'patch'], research: ['调研', '检索'], source: ['信源', '来源核验', '交叉核验', '虚假消息'], report: ['调研报告', '研究报告'],
  boq: ['工程量', '清单计价', '造价', '计价表'], material: ['钢筋', '混凝土', '水泥', '砖'], power: ['电力', '负荷', '功率', '电流'],
  trip: ['旅游', '旅行', '行程', '差旅', '出行'], budget: ['预算', '经费'], csv: ['csv'], formula: ['公式'], app: ['本机办公软件', 'wps装没装'],
  computer: ['电脑操控', '鼠标', '键盘', '点击', '截屏', '截图看屏', '窗口操作', '录屏', '操作桌面', '打开软件'],
  tool_manager: ['自定义工具', '工具管理', '自我进化', '自我修复', '新增工具', '开发工具', '融合工具'],
  delete_file: ['删除文件', '删掉', '清理文件'],
}

const DESC_STOP = new Set(['工具', '文件', '生成', '读取', '计算', '分析', '用于', '支持', '输出', '返回', '直接', '结果', '参数', '检查', '内容', '信息', '数据'])

function escapeReg(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

function buildTerms(name, description) {
  const terms = new Map() // text -> weight
  const add = (term, w) => { const t = term.trim().toLowerCase(); if (t.length >= 2 && !DESC_STOP.has(t)) terms.set(t, Math.max(terms.get(t) || 0, w)) }
  for (const tok of String(name).toLowerCase().split(/[^a-z0-9]+/)) {
    if (!tok || SKIP_TOKENS.has(tok)) continue
    if (tok.length >= 2 && CN_TRIGGERS[tok]) add(tok, 3)
    else if (tok.length >= 4) add(tok, 3)
    for (const cn of CN_TRIGGERS[tok] || []) add(cn, 4)
  }
  // 从描述首段（前 50 字）抽取中文名词短语块，补充通用语义匹配
  const firstSeg = String(description || '').slice(0, 50)
  for (const part of firstSeg.split(/[^\u4e00-\u9fa5a-zA-Z0-9]+/)) {
    if (/^[\u4e00-\u9fa5]{2,10}$/.test(part)) {
      add(part, 2)
      for (let i = 0; i + 2 <= Math.min(part.length, 8); i += 1) add(part.slice(i, i + 2), 1)
    }
  }
  return [...terms.entries()].map(([t, w]) => ({ t, w, isAscii: /^[a-z0-9]+$/.test(t), re: /^[a-z0-9]+$/.test(t) ? new RegExp(`(^|[^a-z0-9])${escapeReg(t)}([^a-z0-9]|$)`, 'i') : null }))
}

function shortDesc(desc) {
  const s = String(desc || '').replace(/\s+/g, ' ').split(/[。；（(]/)[0].trim()
  return s.length > 42 ? s.slice(0, 42) + '…' : s
}

export function createAdaptiveToolset({ coreNames = [], contextText = '', domainNames = [], maxAuto = 5 } = {}) {
  const catalog = new Map() // name -> { schema, desc, terms }
  const active = new Set()
  const fixedCore = new Set([...coreNames, LOAD_TOOLS_NAME])
  const coreOrder = []

  const scoreTerms = (terms, text) => {
    if (!text) return 0
    const hay = String(text).toLowerCase()
    let score = 0
    for (const item of terms) {
      if (item.isAscii) { if (item.re.test(hay)) score += item.w } else if (hay.includes(item.t)) score += item.w
    }
    return score
  }

  const api = {
    setSchemas(schemas) {
      const seen = new Set()
      for (const s of schemas || []) {
        const name = s?.function?.name
        if (!name) continue
        seen.add(name)
        const desc = s.function.description || ''
        const isNew = !catalog.has(name)
        catalog.set(name, { schema: s, desc, terms: buildTerms(name, desc) })
        if (isNew && fixedCore.has(name)) { active.add(name); coreOrder.push(name) }
      }
      // 同步移除已不存在的工具（如被删除的自定义工具），避免旧 schema/目录残留影响调用与提示词前缀稳定。
      for (const name of [...catalog.keys()]) {
        if (name === LOAD_TOOLS_NAME || seen.has(name)) continue
        catalog.delete(name)
        active.delete(name)
        const idx = coreOrder.indexOf(name)
        if (idx >= 0) coreOrder.splice(idx, 1)
      }
      if (!catalog.has(LOAD_TOOLS_NAME)) catalog.set(LOAD_TOOLS_NAME, { schema: LOAD_TOOLS_SCHEMA, desc: LOAD_TOOLS_SCHEMA.function.description, terms: [] })
      active.add(LOAD_TOOLS_NAME)
    },
    /** 按上下文自动预载高相关非核心工具（返回新激活的工具名列表）。 */
    autoLoad(text = contextText, { limit = maxAuto, domainOnly = false } = {}) {
      const scored = []
      for (const [name, item] of catalog.entries()) {
        if (fixedCore.has(name) || active.has(name)) continue
        if (domainOnly && domainNames.length && !domainNames.includes(name)) continue
        const score = scoreTerms(item.terms, text)
        if (score >= 4) scored.push({ name, score })
      }
      scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
      const picked = scored.slice(0, limit).map((x) => x.name)
      for (const n of picked) active.add(n)
      return picked
    },
    getSchemas() {
      const out = []
      for (const [name, item] of catalog.entries()) if (active.has(name)) out.push(item.schema)
      if (!out.some((s) => s.function.name === LOAD_TOOLS_NAME)) out.push(LOAD_TOOLS_SCHEMA)
      return out
    },
    has(name) { return catalog.has(name) || name === LOAD_TOOLS_NAME },
    isActive(name) { return active.has(name) },
    activate(name) {
      if (name === LOAD_TOOLS_NAME) return true
      if (!catalog.has(name)) return false
      active.add(name)
      return true
    },
    handleLoadTools(args = {}) {
      const rawNames = Array.isArray(args?.names) ? args.names.map((x) => String(x || '').trim()).filter(Boolean) : []
      const keyword = String(args?.keyword || '').trim()
      const matched = new Set()
      const notFound = []
      for (const raw of rawNames) {
        if (raw === LOAD_TOOLS_NAME) continue
        const exact = catalog.get(raw) ? raw : [...catalog.keys()].find((k) => k.toLowerCase() === raw.toLowerCase())
        if (exact) matched.add(exact)
        else notFound.push(raw)
      }
      if (keyword) {
        const scored = []
        for (const [name, item] of catalog.entries()) {
          if (name === LOAD_TOOLS_NAME) continue
          const sc = scoreTerms(item.terms, keyword) + (item.desc.toLowerCase().includes(keyword.toLowerCase()) ? 4 : 0)
          if (sc >= 3) scored.push({ name, sc })
        }
        scored.sort((a, b) => b.sc - a.sc)
        for (const x of scored.slice(0, 8)) matched.add(x.name)
      }
      if (!matched.size) {
        const lines = [...catalog.entries()]
          .filter(([n]) => !fixedCore.has(n))
          .map(([n, it]) => `- ${n}：${shortDesc(it.desc)}`)
        return [
          rawNames.length || keyword ? `未找到与 ${[...rawNames.join(', '), keyword].filter(Boolean).join(' / ')} 匹配的可加载工具。以下是可加载工具目录，请换精确 names 再调 load_tools：` : '可加载工具目录（把需要的精确工具名放进 load_tools 的 names 数组即可加载）：',
          ...lines.slice(0, 80),
          ...(lines.length > 80 ? [`…共 ${lines.length} 个可加载工具，可用 keyword 缩小范围`] : []),
        ].join('\n')
      }
      for (const n of matched) active.add(n)
      const loadedList = [...matched].map((n) => `- ${n}：${shortDesc(catalog.get(n)?.desc || '')}`)
      return [
        `已加载 ${matched.size} 个工具 schema（下一轮请求起可直接调用）：`,
        ...loadedList,
        ...(notFound.length ? [`未找到这些工具名：${notFound.join('、')}（可调 load_tools 不带参数查看目录）`] : []),
      ].join('\n')
    },
    /** 注入系统提示词的静态工具目录说明（不随轮次变化，利于缓存命中）。excludeNames 用于排除已在上文完整列出的领域工具，避免同一名称与说明重复两遍。 */
    catalogPrompt({ includeActive = false, excludeNames = [], domainExcluded = false } = {}) {
      const excluded = new Set(excludeNames || [])
      const nonCore = [...catalog.entries()].filter(([n]) => !excluded.has(n) && !fixedCore.has(n) && (includeActive || !active.has(n)))
      if (!nonCore.length) return domainExcluded ? '共享与自定义工具均已在本轮 tools 列表中；领域专属工具清单见上方【领域专属工具】。' : '当前全部工具均已直接加载在 tools 列表中。'
      const lines = nonCore.map(([n, it]) => `- ${n}：${shortDesc(it.desc)}`)
      if (includeActive) {
        return [
          '## 自适应工具目录（保持会话前缀稳定以复用缓存）',
          '为节省上下文，当前只展开核心工具、本会话已预载/按需加载的工具 schema。下方是全部可加载工具目录（含已加载的工具，仅用于说明用途；已在 tools 列表里的可直接调用）。',
          ...(domainExcluded ? ['上方【领域专属工具】已完整列出的工具不在下表重复罗列，未展开的同样可直接调用或用 load_tools 加载。'] : []),
          '需要其中某个工具而它不在本轮 tools 列表中时：调用 `load_tools`（传 `names` 数组精确加载，或传 `keyword` 按用途加载），下一轮请求即可使用。即使直接凭名称调用未展开的工具，运行时也允许执行并会自动补入后续轮次。',
          ...lines,
        ].join('\n')
      }
      return [
        '## 自适应工具加载（用不到的不加载，需要时 load_tools 拉取）',
        '为节省上下文、减少无关工具干扰，当前只向模型展开核心工具与按本任务预匹配的工具 schema。下方列出其余已就绪但未展开 schema 的工具（领域专属工具的完整清单见上方【领域专属工具】，此处列共享工具与自定义工具等）。',
        '需要其中某个工具而它不在本轮 tools 列表中时：调用 `load_tools`（传 `names` 数组精确加载，或传 `keyword` 按用途加载），下一轮请求即可使用。即使直接凭名称调用未展开的工具，运行时也允许执行并会自动补入后续轮次。',
        ...lines,
      ].join('\n')
    },
  }
  return api
}

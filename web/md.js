/**
 * 轻量 Markdown 渲染（无依赖）：标题、粗体、斜体、行内代码、围栏代码块、表格、列表、引用、分隔线、链接。
 * 所有原文先转义，再套标签，不执行任何脚本。
 */
const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

const inline = (s) => {
  const codes = []
  const held = String(s).replace(/`([^`]+)`/g, (_m, code) => {
    codes.push(code)
    return `\u0000CODE${codes.length - 1}\u0000`
  })
  return esc(held)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => '<code>' + esc(codes[Number(i)]) + '</code>')
}

export function renderMarkdown(src) {
  let text = String(src || '').replace(/\r\n/g, '\n')
  const fences = []
  text = text.replace(/```[^\n`]*\n([\s\S]*?)```/g, (_m, code) => {
    fences.push(code)
    return `\u0000FENCE${fences.length - 1}\u0000`
  })

  const lines = text.split('\n')
  const out = []
  let i = 0
  const isTableSep = (l) => /^\s*\|?\s*:?-{2,}/.test(l)

  while (i < lines.length) {
    const line = lines[i]
    const fence = line.match(/^\u0000FENCE(\d+)\u0000\s*$/)
    if (fence) {
      out.push('<pre class="code-block"><code>' + esc(fences[Number(fence[1])].replace(/\n+$/, '')) + '</code></pre>')
      i += 1
      continue
    }
    if (!line.trim()) { i += 1; continue }
    let m
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      const lv = m[1].length
      out.push(`<h${lv}>${inline(m[2])}</h${lv}>`)
      i += 1
      continue
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { out.push('<hr>'); i += 1; continue }
    if (/^\s*>\s?/.test(line)) {
      const buf = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i += 1 }
      out.push('<blockquote>' + buf.map(inline).join('<br>') + '</blockquote>')
      continue
    }
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim())
      const head = cells(line)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) { rows.push(cells(lines[i])); i += 1 }
      out.push(
        '<div class="table-wrap"><table><thead><tr>' +
          head.map((c) => `<th>${inline(c)}</th>`).join('') +
          '</tr></thead><tbody>' +
          rows.map((r) => '<tr>' + r.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>').join('') +
          '</tbody></table></div>',
      )
      continue
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items = []
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*[-*]\s+/, '')); i += 1 }
      out.push('<ul>' + items.map((t) => `<li>${inline(t)}</li>`).join('') + '</ul>')
      continue
    }
    if (/^\s*\d+[.、)]\s*/.test(line)) {
      const items = []
      while (i < lines.length && /^\s*\d+[.、)]\s*/.test(lines[i])) { items.push(lines[i].replace(/^\s*\d+[.、)]\s*/, '')); i += 1 }
      out.push('<ol>' + items.map((t) => `<li>${inline(t)}</li>`).join('') + '</ol>')
      continue
    }
    const buf = [line]
    i += 1
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6}\s|\s*[-*]\s+|\s*\d+[.、)]\s*|\s*>|\u0000FENCE)/.test(lines[i]) &&
      !lines[i].includes('|')
    ) {
      buf.push(lines[i])
      i += 1
    }
    out.push('<p>' + buf.map(inline).join('<br>') + '</p>')
  }
  return out.join('\n')
}